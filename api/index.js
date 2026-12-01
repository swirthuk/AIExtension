/*
 * Provider-agnostic entry point: prompt -> request -> tolerant JSON parse ->
 * strict option matching, for one or several questions at once.
 */

import { MiniAiError, buildMessages, parseAnswer, parseAnswers } from './prompt.js';
import { resolveAnswer } from './match.js';
import { requestDeepSeek } from './deepseek.js';
import { requestPollinations } from './pollinations.js';

const RETRY_DELAY_MS = 900;
const MAX_QUESTIONS_PER_REQUEST = 8;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pickProvider(settings) {
  return settings?.provider === 'pollinations' ? requestPollinations : requestDeepSeek;
}

function isRetryable(error) {
  return error instanceof MiniAiError && ['network_error', 'server_error'].includes(error.code);
}

async function callProvider(settings, messages, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), timeoutMs);
  const provider = pickProvider(settings);
  try {
    return await provider(settings, messages, { signal: controller.signal });
  } catch (error) {
    if (error?.name === 'TimeoutError' || (error?.name === 'AbortError' && !error?.code)) {
      throw new MiniAiError('timeout', `ИИ не ответил за ${Math.round(timeoutMs / 1000)} с. Попробуйте ещё раз.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the model's answer against the option texts of one question.
 * Ambiguity is never resolved by guessing.
 */
function matchAnswer(parsed, optionTexts) {
  const byIndex =
    Number.isInteger(parsed.answerIndex) && parsed.answerIndex >= 0 && parsed.answerIndex < optionTexts.length
      ? parsed.answerIndex
      : null;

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
      return { ...parsed, optionIndex: match.index, matchMethod: match.method };
    }
    if (byIndex !== null) return { ...parsed, optionIndex: byIndex, matchMethod: 'index' };
    throw new MiniAiError('answer_not_matched', 'Модель выбрала вариант, которого нет на странице.', {
      answer: parsed.answer,
      options: optionTexts
    });
  }

  if (byIndex !== null) return { ...parsed, optionIndex: byIndex, matchMethod: 'index' };
  throw new MiniAiError('no_answer', 'Модель не смогла выбрать вариант ответа.', { explanation: parsed.explanation });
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
 * @param {Array<{question:string, options:string[]}>} questions 1..8 questions
 * @returns {Promise<Array<{ok:boolean, answer?:string, confidence?:number, explanation?:string,
 *   optionIndex?:number, matchMethod?:string, code?:string, message?:string}>>}
 *   One entry per input question, in the same order.
 */
export async function requestAnswers(settings, questions) {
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

  let raw;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      raw = await callProvider(callSettings, messages, timeoutMs);
      break;
    } catch (error) {
      if (attempt === 0 && isRetryable(error)) {
        await delay(RETRY_DELAY_MS);
        continue;
      }
      throw error;
    }
  }

  const parsedList = parseAnswers(
    raw,
    list.length,
    list.map((question) => question.options.length)
  );

  return parsedList.map((parsed, index) => {
    if (!parsed || (!parsed.answer && !Number.isInteger(parsed.answerIndex))) {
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
        answer: matched.answer,
        confidence: matched.confidence,
        explanation: matched.explanation,
        optionIndex: matched.optionIndex,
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
