/*
 * Provider-agnostic entry point: prompt -> request -> tolerant JSON parse ->
 * strict option matching, for one or several questions at once.
 */

import {
  MiniAiError,
  buildMessages,
  buildOpenMessages,
  buildSelectionMessages,
  codeLanguageMismatch,
  isCodingTask,
  parseAnswer,
  parseAnswers,
  parseOpenAnswers,
  parseSelectionAnswer,
  preferredCodeLanguage
} from './prompt.js';
import { resolveAnswer } from './match.js';
import { requestDeepSeek } from './deepseek.js';
import { requestGemini } from './gemini.js';
import { requestGroq } from './groq.js';
import { requestPollinations } from './pollinations.js';
import {
  abortableDelay,
  cancelledError,
  createAbortContext,
  isCancelled,
  throwIfAborted
} from './abort.js';

const RETRY_DELAY_MS = 900;
const MAX_QUESTIONS_PER_REQUEST = 8;

function pickProvider(settings) {
  if (settings?.provider === 'pollinations') return requestPollinations;
  if (settings?.provider === 'gemini') return requestGemini;
  if (settings?.provider === 'groq') return requestGroq;
  return requestDeepSeek;
}

function isRetryable(error) {
  return error instanceof MiniAiError && ['network_error', 'server_error'].includes(error.code);
}

async function callProvider(settings, messages, timeoutMs, signal) {
  throwIfAborted(signal);
  const context = createAbortContext(timeoutMs, signal);
  const provider = pickProvider(settings);
  let rejectOnAbort = null;
  // Race even providers whose fetch implementation ignores AbortSignal, so
  // cancellation always returns control immediately.
  const aborted = new Promise((_, reject) => {
    rejectOnAbort = () => reject(cancelledError());
    if (signal?.aborted) rejectOnAbort();
    else signal?.addEventListener('abort', rejectOnAbort, { once: true });
  });
  try {
    return await Promise.race([provider(settings, messages, { signal: context.signal }), aborted]);
  } catch (error) {
    if (isCancelled(error, signal)) throw cancelledError();
    if (context.timedOut() || error?.name === 'TimeoutError' || (error?.name === 'AbortError' && !error?.code)) {
      throw new MiniAiError('timeout', `ИИ не ответил за ${Math.round(timeoutMs / 1000)} с. Попробуйте ещё раз.`);
    }
    throw error;
  } finally {
    context.cleanup();
    signal?.removeEventListener('abort', rejectOnAbort);
  }
}

/** One provider call with a single retry for network/5xx failures. */
async function callWithRetry(callSettings, messages, timeoutMs, signal) {
  throwIfAborted(signal);
  let raw;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      raw = await callProvider(callSettings, messages, timeoutMs, signal);
      break;
    } catch (error) {
      if (isCancelled(error, signal)) throw cancelledError();
      if (attempt === 0 && isRetryable(error)) {
        await abortableDelay(RETRY_DELAY_MS, signal);
        continue;
      }
      throw error;
    }
  }
  return raw;
}

/** Re-ask once when the model ignored the selected programming language. */
function withLanguageReminder(messages, language) {
  const note =
    `\n\nВАЖНО: предыдущий ответ был не на языке ${language}. ` +
    `Перепиши ответ и весь код — строго на языке ${language}, без другого языка.`;
  return messages.map((message, index) =>
    index === 0 ? { ...message, content: `${message.content}${note}` } : message
  );
}

function needsLanguageRetry(parsed, task, settings) {
  return Boolean(
    parsed?.answer &&
      isCodingTask(task) &&
      preferredCodeLanguage(settings) &&
      codeLanguageMismatch(parsed.answer, settings)
  );
}

function validIndexes(list, optionCount) {
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    if (!Number.isInteger(entry) || entry < 0 || entry >= optionCount || out.includes(entry)) continue;
    out.push(entry);
  }
  return out;
}

/**
 * Resolve the model's answer against the option texts of one question.
 * A question may carry one answer or, for multiple-answer tasks, a list of
 * answers/indexes. Ambiguity is never resolved by guessing.
 */
function matchAnswer(parsed, optionTexts) {
  const count = optionTexts.length;
  const byIndex =
    Number.isInteger(parsed.answerIndex) && parsed.answerIndex >= 0 && parsed.answerIndex < count
      ? parsed.answerIndex
      : null;
  const isMultiple =
    parsed.answers !== undefined ||
    parsed.answerIndexes !== undefined ||
    (Array.isArray(parsed.answer) && parsed.answer.length > 1);
  const textList = Array.isArray(parsed.answers)
    ? parsed.answers
    : Array.isArray(parsed.answer)
      ? parsed.answer
      : parsed.answer
        ? [parsed.answer]
        : [];

  if (!isMultiple) {
    if (parsed.answer) {
      const match = resolveAnswer(parsed.answer, optionTexts);
      if (match.ambiguous) {
        throw new MiniAiError('ambiguous_answer', 'Ответ ИИ нельзя однозначно сопоставить с вариантами на странице.', {
          candidates: match.candidates,
          answer: parsed.answer
        });
      }
      if (Number.isInteger(match.index)) {
        // Prefer the model's explicit index only when the text agrees with it.
        if (byIndex !== null && byIndex !== match.index) {
          throw new MiniAiError('ambiguous_answer', 'Ответ ИИ противоречит выбранному варианту на странице.', {
            answer: parsed.answer,
            answerIndex: byIndex,
            textIndex: match.index
          });
        }
        return { ...parsed, optionIndex: match.index, optionIndexes: [match.index], matchMethod: match.method };
      }
      if (byIndex !== null) {
        return { ...parsed, optionIndex: byIndex, optionIndexes: [byIndex], matchMethod: 'index' };
      }
      throw new MiniAiError('answer_not_matched', 'Модель выбрала вариант, которого нет на странице.', {
        answer: parsed.answer,
        options: optionTexts
      });
    }

    if (byIndex !== null) {
      return { ...parsed, optionIndex: byIndex, optionIndexes: [byIndex], matchMethod: 'index' };
    }
    throw new MiniAiError('no_answer', 'Модель не смогла выбрать вариант ответа.', { explanation: parsed.explanation });
  }

  const rawExplicit = Array.isArray(parsed.answerIndexes)
    ? parsed.answerIndexes.map((entry) =>
        Number.isInteger(entry) && entry >= 0 && entry < count ? entry : null
      )
    : [];
  const explicitIndexes = validIndexes(rawExplicit.filter((entry) => entry !== null), count);
  const matchedIndexes = [];
  const methods = [];

  textList.forEach((rawText, position) => {
    const text = String(rawText || '').trim();
    if (!text) {
      const fallback = rawExplicit[position];
      if (fallback !== null && fallback !== undefined) {
        if (!matchedIndexes.includes(fallback)) matchedIndexes.push(fallback);
        methods.push('index');
      }
      return;
    }
    const match = resolveAnswer(text, optionTexts);
    if (match.ambiguous) {
      throw new MiniAiError('ambiguous_answer', 'Ответ ИИ нельзя однозначно сопоставить с вариантами на странице.', {
        candidates: match.candidates,
        answer: text
      });
    }
    const fallback = rawExplicit[position];
    if (Number.isInteger(match.index)) {
      if (fallback !== null && fallback !== undefined && fallback !== match.index) {
        throw new MiniAiError('ambiguous_answer', 'Ответ ИИ противоречит выбранному варианту на странице.', {
          answer: text,
          answerIndex: fallback,
          textIndex: match.index
        });
      }
      if (!matchedIndexes.includes(match.index)) matchedIndexes.push(match.index);
      methods.push(match.method);
      return;
    }
    if (fallback !== null && fallback !== undefined) {
      if (!matchedIndexes.includes(fallback)) matchedIndexes.push(fallback);
      methods.push('index');
      return;
    }
    throw new MiniAiError('answer_not_matched', 'Модель выбрала вариант, которого нет на странице.', {
      answer: text,
      options: optionTexts
    });
  });

  if (!textList.length && explicitIndexes.length) {
    explicitIndexes.forEach((index) => matchedIndexes.push(index));
    methods.push('index');
  }
  if (!matchedIndexes.length) {
    throw new MiniAiError('no_answer', 'Модель не смогла выбрать варианты ответа.', { explanation: parsed.explanation });
  }

  // When both texts and indexes are present they must describe the same set.
  if (textList.length && explicitIndexes.length) {
    const matchedSet = [...matchedIndexes].sort((a, b) => a - b).join(',');
    const explicitSet = [...explicitIndexes].sort((a, b) => a - b).join(',');
    if (matchedSet !== explicitSet) {
      throw new MiniAiError('ambiguous_answer', 'Ответ ИИ противоречит выбранным вариантам на странице.', {
        answerIndexes: explicitIndexes,
        textIndexes: matchedIndexes
      });
    }
  }

  matchedIndexes.sort((a, b) => a - b);
  const method = methods.every((entry) => entry === methods[0]) ? methods[0] : 'mixed';
  return {
    ...parsed,
    optionIndex: matchedIndexes[0],
    optionIndexes: matchedIndexes,
    matchMethod: method
  };
}

function assertQuestions(questions) {
  if (!Array.isArray(questions) || !questions.length) {
    throw new MiniAiError('no_options', 'На странице не найдено вопросов.');
  }
  for (const question of questions) {
    if (!Array.isArray(question.options) || question.options.length < 2) {
      throw new MiniAiError('no_options', 'На странице не найдено вариантов ответа.');
    }
  }
}

/**
 * Ask the model about one or several questions in a single request.
 *
 * @param {object} settings
 * @param {Array<{question:string, options:string[], multiple?:boolean}>} questions 1..8 questions
 * @returns {Promise<Array<{ok:boolean, answer?:string, confidence?:number, explanation?:string,
 *   optionIndex?:number, optionIndexes?:number[], matchMethod?:string, code?:string, message?:string}>>}
 *   One entry per input question, in the same order.
 */
export async function requestAnswers(settings, questions, { signal } = {}) {
  throwIfAborted(signal);
  if (!Array.isArray(questions) || questions.length > MAX_QUESTIONS_PER_REQUEST) {
    throw new MiniAiError('too_many_questions', `За один запрос можно спросить не более ${MAX_QUESTIONS_PER_REQUEST} вопросов.`);
  }
  const list = questions;
  assertQuestions(list);

  const messages = buildMessages(settings, list);
  const timeoutMs = Math.max(5000, Math.min(120000, Number(settings.timeoutMs) || 30000));

  // A batch of 8 answers needs more room than the single-question default,
  // otherwise JSON mode truncates the array and the whole batch is lost.
  const estimatedTokens = Math.min(4096, Math.max(Number(settings.maxTokens) || 512, 200 + list.length * 110));
  const callSettings = { ...settings, maxTokens: estimatedTokens };

  const raw = await callWithRetry(callSettings, messages, timeoutMs, signal);
  throwIfAborted(signal);

  const parsedList = parseAnswers(
    raw,
    list.length,
    list.map((question) => question.options.length)
  );

  return parsedList.map((parsed, index) => {
    const hasText =
      Boolean(parsed?.answer) ||
      (Array.isArray(parsed?.answers) && parsed.answers.length > 0);
    const hasIndex =
      Number.isInteger(parsed?.answerIndex) ||
      (Array.isArray(parsed?.answerIndexes) && parsed.answerIndexes.length > 0);
    if (!parsed || (!hasText && !hasIndex)) {
      return {
        ok: false,
        code: 'no_answer',
        message: parsed?.explanation || 'Модель не смогла выбрать вариант ответа.'
      };
    }
    try {
      const matched = matchAnswer(parsed, list[index].options.map((option) => String(option)));
      return {
        ok: true,
        answer: Array.isArray(matched.answers) && matched.answers.length
          ? matched.answers.join('; ')
          : matched.answer,
        confidence: matched.confidence,
        explanation: matched.explanation,
        optionIndex: matched.optionIndex,
        optionIndexes: matched.optionIndexes,
        matchMethod: matched.matchMethod
      };
    } catch (error) {
      return {
        ok: false,
        code: error?.code || 'error',
        message: error?.message || 'Не удалось сопоставить ответ.',
        details: error?.details
      };
    }
  });
}

/**
 * Ask the model about open-ended tasks (no answer options to match against).
 *
 * @param {object} settings
 * @param {Array<{question:string}>} tasks 1..8 tasks
 * @returns {Promise<Array<{ok:boolean, answer?:string, explanation?:string, confidence?:number,
 *   code?:string, message?:string}>>}
 */
export async function requestOpenAnswers(settings, tasks, { signal } = {}) {
  throwIfAborted(signal);
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > MAX_QUESTIONS_PER_REQUEST) {
    throw new MiniAiError('too_many_questions', `За один запрос можно спросить не более ${MAX_QUESTIONS_PER_REQUEST} заданий.`);
  }
  const list = tasks.map((task) => ({ question: String(typeof task === 'string' ? task : task?.question || '') }));
  if (list.some((task) => !task.question.trim())) {
    throw new MiniAiError('no_answer', 'Пустое задание.');
  }

  const messages = buildOpenMessages(settings, list);
  const hasCoding = list.some((task) => isCodingTask(task.question));
  const baseTimeout = Math.max(5000, Math.min(120000, Number(settings.timeoutMs) || 30000));
  // Writing a full program takes longer than a one-word answer.
  const timeoutMs = hasCoding ? Math.max(baseTimeout, 60000) : baseTimeout;
  const estimatedTokens = Math.min(
    4096,
    Math.max(Number(settings.maxTokens) || 512, 400 + list.length * 180, hasCoding ? 3000 : 0)
  );
  const callSettings = { ...settings, maxTokens: estimatedTokens };

  const raw = await callWithRetry(callSettings, messages, timeoutMs, signal);
  throwIfAborted(signal);
  let parsedList = parseOpenAnswers(raw, list.length);

  // Some models still answer in C++/Python from training bias. When the user
  // picked a concrete language, re-ask once with an explicit correction.
  const language = preferredCodeLanguage(settings);
  if (language && parsedList.some((parsed, index) => needsLanguageRetry(parsed, list[index].question, settings))) {
    try {
      const retryRaw = await callWithRetry(
        callSettings,
        withLanguageReminder(messages, language),
        timeoutMs,
        signal
      );
      throwIfAborted(signal);
      const retried = parseOpenAnswers(retryRaw, list.length);
      if (retried.some((parsed) => parsed?.answer)) parsedList = retried;
    } catch (error) {
      if (isCancelled(error, signal)) throw cancelledError();
      // Keep the first answer: a failed correction must not lose a valid reply.
    }
  }
  throwIfAborted(signal);

  return parsedList.map((parsed) => {
    if (!parsed) {
      return { ok: false, code: 'no_answer', message: 'Модель не смогла ответить на задание.' };
    }
    return {
      ok: true,
      answer: parsed.answer,
      explanation: parsed.explanation,
      confidence: parsed.confidence
    };
  });
}

/**
 * Answer an arbitrary selected text fragment (context-menu action).
 *
 * @param {object} settings
 * @param {string} text selected page text
 * @returns {Promise<{answer:string, explanation:string, confidence:number}>}
 */
export async function requestSelectionAnswer(settings, text, { signal } = {}) {
  throwIfAborted(signal);
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new MiniAiError('no_selection', 'Не выделен текст.');
  const messages = buildSelectionMessages(settings, trimmed);
  const hasCoding = isCodingTask(trimmed);
  const baseTimeout = Math.max(5000, Math.min(120000, Number(settings.timeoutMs) || 30000));
  const timeoutMs = hasCoding ? Math.max(baseTimeout, 60000) : baseTimeout;
  const estimatedTokens = Math.min(4096, Math.max(Number(settings.maxTokens) || 512, hasCoding ? 3000 : 900));
  const callSettings = { ...settings, maxTokens: estimatedTokens };

  const raw = await callWithRetry(callSettings, messages, timeoutMs, signal);
  throwIfAborted(signal);
  let parsed = parseSelectionAnswer(raw);
  const language = preferredCodeLanguage(settings);
  if (hasCoding && language && codeLanguageMismatch(parsed.answer, settings)) {
    try {
      const retryRaw = await callWithRetry(
        callSettings,
        withLanguageReminder(messages, language),
        timeoutMs,
        signal
      );
      throwIfAborted(signal);
      const retried = parseSelectionAnswer(retryRaw);
      if (retried.answer) parsed = retried;
    } catch (error) {
      if (isCancelled(error, signal)) throw cancelledError();
      // Keep the first answer: a failed correction must not lose a valid reply.
    }
  }
  throwIfAborted(signal);
  return parsed;
}

/** Cheap connectivity probe for the options page. */
export async function testConnection(settings) {
  const provider = pickProvider(settings);
  const timeoutMs = Math.max(5000, Math.min(60000, Number(settings.timeoutMs) || 30000));
  const messages = buildMessages(settings, {
    question: 'Сколько будет 2 + 2?',
    options: ['3', '4', '5']
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), timeoutMs);
  try {
    const raw = await provider(settings, messages, { signal: controller.signal });
    const parsed = parseAnswer(raw, 3);
    const match = parsed.answer ? resolveAnswer(parsed.answer, ['3', '4', '5']) : { index: null };
    return {
      ok: true,
      answer: parsed.answer,
      confidence: parsed.confidence,
      resolvedIndex: Number.isInteger(match.index) ? match.index : null
    };
  } finally {
    clearTimeout(timer);
  }
}
