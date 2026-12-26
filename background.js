/*
 * Mini AI — MV3 service worker.
 *
 * One toolbar click runs the whole pipeline: read the visible question group,
 * ask the provider, match the answer, highlight it. No popup is involved.
 * A second click on the same page removes the highlight.
 */

import { requestAnswers, requestOpenAnswers, requestSelectionAnswer } from './api/index.js';
import { canUseVision, requestVisionAnswers } from './api/vision.js';
import {
  MiniAiError,
  codeLanguageMismatch,
  isCodingTask,
  preferredCodeLanguage
} from './api/prompt.js';
import { STORAGE_KEY, getSettings } from './lib/settings.js';
import { googleAiUrl } from './lib/google-ai.js';
import { isCancelled, throwIfAborted } from './api/abort.js';

const ANALYSIS_WAIT_MS = 4000;
// Two toolbar clicks closer than this are a double-click: abort the job and
// remove its result instead of starting another analysis.
const DOUBLE_CLICK_WINDOW_MS = 350;
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX_ENTRIES = 40;
const HIGHLIGHT_MIN_CONFIDENCE = 0.3;
const MAX_TASKS = 15;
// The API returns strict JSON; 15 answers in one object risk truncation and are
// harder for the model to keep straight, so questions are sent in two chunks.
const REQUEST_CHUNK_SIZE = 8;
const SELECTION_MAX_LENGTH = 4000;
const DEFAULT_TITLE = 'Mini AI — клик: анализ, двойной клик: отменить';
const MENU_SELECTION = 'mini-ai-selection';
const MENU_GOOGLE_AI = 'mini-ai-google-ai';
const MENU_PAGE = 'mini-ai-page';
const MENU_SETTINGS = 'mini-ai-settings';

const jobs = new Map();
const selectionJobs = new Map();
const lastActionClick = new Map();
let menuIds = [];

// ---------------------------------------------------------------------------
// Action badge
// ---------------------------------------------------------------------------

async function setBadge(tabId, state, title) {
  const table = {
    idle: { text: '', color: '#6366f1', title: DEFAULT_TITLE },
    reading: { text: '…', color: '#6366f1', title: 'Mini AI: читаю вопрос на странице…' },
    asking: { text: '…', color: '#0ea5e9', title: 'Mini AI: отправляю запрос модели…' },
    result: { text: '✓', color: '#16a34a', title: 'Mini AI: ответ найден и подсвечен' },
    error: { text: '!', color: '#dc2626', title: 'Mini AI: не удалось получить ответ' }
  };
  const badge = table[state] || table.idle;
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: badge.color });
    await chrome.action.setBadgeText({ tabId, text: badge.text });
    await chrome.action.setTitle({ tabId, title: title || badge.title });
  } catch {
    /* the tab may have been closed */
  }
}

// ---------------------------------------------------------------------------
// In-page helpers
// ---------------------------------------------------------------------------

/** Run an injection in every frame, falling back to the main frame only. */
async function executeInFrames(tabId, spec) {
  try {
    return await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, ...spec });
  } catch {
    return chrome.scripting.executeScript({ target: { tabId }, ...spec });
  }
}

async function injectIntoFrames(tabId) {
  try {
    await chrome.scripting.insertCSS({ target: { tabId, allFrames: true }, files: ['content.css'] });
  } catch {
    try {
      await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
    } catch {
      /* styles are optional: the highlight still shows, just less subtle */
    }
  }
  await executeInFrames(tabId, {
    files: ['lib/dom-extract.js', 'content.js'],
    injectImmediately: true
  });
}

async function readFrameStates(tabId) {
  try {
    const results = await executeInFrames(tabId, {
      func: () => (globalThis.__miniAI ? globalThis.__miniAI.getState() : null)
    });
    return results.map((entry) => ({ frameId: entry.frameId, ...(entry.result || {}) })).filter((entry) => entry.ready);
  } catch {
    return [];
  }
}

async function analyzeFrames(tabId, waitMs) {
  const results = await executeInFrames(tabId, {
    func: (ms) => (globalThis.__miniAI ? globalThis.__miniAI.analyze({ waitMs: ms }) : null),
    args: [waitMs]
  });

  const frames = results
    .map((entry) => ({ frameId: entry.frameId, result: entry.result }))
    .filter((entry) => entry.result && entry.result.ok);
  frames.sort((a, b) => (b.result.score || 0) - (a.result.score || 0) || a.frameId - b.frameId);
  return frames;
}

async function applyHighlights(tabId, frameId, items) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: (data) =>
      globalThis.__miniAI ? globalThis.__miniAI.applyResults(data) : { ok: false, applied: [], failed: [] },
    args: [items]
  });
  return results[0]?.result || { ok: false, applied: [], failed: [] };
}

async function clearFrames(tabId) {
  try {
    await executeInFrames(tabId, {
      func: () => (globalThis.__miniAI ? globalThis.__miniAI.clear() : null)
    });
  } catch {
    /* nothing injected yet */
  }
}

/** Inject only content.js into the main frame (the panel needs no extractor). */
async function injectPanel(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: ['content.js'],
      injectImmediately: true
    });
  } catch {
    /* the tab may be unsupported; the caller turns this into a friendly error */
  }
}

async function applyOpenAnswers(tabId, frameId, items) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: (data) =>
      globalThis.__miniAI ? globalThis.__miniAI.applyOpenAnswers(data) : { ok: false, applied: [], failed: [] },
    args: [items]
  });
  return results[0]?.result || { ok: false, applied: [], failed: [] };
}

async function showPanel(tabId, payload) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: (data) => (globalThis.__miniAI ? globalThis.__miniAI.showPanel(data) : null),
      args: [payload]
    });
    return results[0]?.result || null;
  } catch {
    return null;
  }
}

async function notifyFrame(tabId, message, frameId = 0) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: (text) => (globalThis.__miniAI ? globalThis.__miniAI.notify(text) : null),
      args: [message]
    });
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// Answer cache (chrome.storage.session, cleared when the browser closes)
// ---------------------------------------------------------------------------

async function readCache(hash, optionTexts) {
  try {
    const key = `cache:${hash}`;
    const data = await chrome.storage.session.get(key);
    const entry = data[key];
    if (!entry || !Array.isArray(entry.options)) return null;
    if (Date.now() - entry.ts > CACHE_TTL_MS) return null;
    // Guard against a hash collision highlighting an option from another page.
    if (entry.options.length !== optionTexts.length) return null;
    if (entry.options.some((text, index) => text !== optionTexts[index])) return null;
    return entry;
  } catch {
    return null;
  }
}

async function readOpenCache(hash) {
  try {
    const key = `cache:${hash}`;
    const data = await chrome.storage.session.get(key);
    const entry = data[key];
    if (!entry || entry.kind !== 'open' || typeof entry.answer !== 'string' || !entry.answer) return null;
    if (Date.now() - entry.ts > CACHE_TTL_MS) return null;
    return entry;
  } catch {
    return null;
  }
}

async function writeCache(hash, entry) {
  if (!hash) return;
  try {
    const key = `cache:${hash}`;
    await chrome.storage.session.set({ [key]: { ...entry, ts: Date.now() } });
    const all = await chrome.storage.session.get(null);
    const keys = Object.keys(all).filter((name) => name.startsWith('cache:'));
    if (keys.length > CACHE_MAX_ENTRIES) {
      await chrome.storage.session.remove(keys.slice(0, keys.length - CACHE_MAX_ENTRIES));
    }
  } catch {
    /* cache is an optimisation only */
  }
}

/** Valid zero-based option indexes of a single- or multiple-answer result. */
function optionIndexesOf(answer, optionCount) {
  const raw =
    Array.isArray(answer?.optionIndexes) && answer.optionIndexes.length
      ? answer.optionIndexes
      : Number.isInteger(answer?.optionIndex)
        ? [answer.optionIndex]
        : [];
  const out = [];
  for (const index of raw) {
    if (!Number.isInteger(index) || index < 0 || index >= optionCount || out.includes(index)) continue;
    out.push(index);
  }
  return out.sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Vision fallback for rasterised (uncopyable) text
// ---------------------------------------------------------------------------

async function runVisionFallback(tabId, settings, signal) {
  throwIfAborted(signal);
  await setBadge(tabId, 'reading', 'Mini AI: читаю текст со скриншота…');

  const tab = await chrome.tabs.get(tabId);
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});

  // captureVisibleTab can hang when the window is not focused; never let that
  // block the whole click.
  let timer = null;
  const image = await Promise.race([
    chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 }),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), 5000);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  throwIfAborted(signal);
  if (!image) throw new MiniAiError('vision_failed', 'Не удалось сделать скриншот страницы.');

  await setBadge(tabId, 'asking', 'Mini AI: распознаю текст на изображении…');
  const answers = await requestVisionAnswers(settings, image, { signal });
  throwIfAborted(signal);
  if (!answers.length) throw new MiniAiError('no_answer', 'На скриншоте не удалось прочитать вопросы.');

  await showPanel(tabId, {
    title: 'Текст на странице — изображение',
    subtitle: 'Ответы распознаны по скриншоту',
    items: answers.map((answer) => ({
      question: answer.question || '',
      answer: answer.answer,
      explanation: answer.explanation,
      confidence: answer.confidence
    }))
  });
  throwIfAborted(signal);
  await setBadge(tabId, 'result', `Mini AI: прочитано со скриншота, ответов: ${answers.length}`);

  return { status: 'vision', total: answers.length, answers };
}

// ---------------------------------------------------------------------------
// Error messages
// ---------------------------------------------------------------------------

function providerName(settings) {
  if (settings?.provider === 'groq') return 'Groq';
  if (settings?.provider === 'gemini') return 'Gemini';
  if (settings?.provider === 'deepseek') return 'DeepSeek';
  return 'сервиса ИИ';
}

function missingProviderKeyMessage(settings) {
  if (settings?.provider === 'deepseek' && !String(settings.apiKey || '').trim()) {
    return 'Укажите API-ключ DeepSeek в настройках или выберите бесплатный режим без ключа.';
  }
  if (settings?.provider === 'gemini' && !String(settings.geminiApiKey || '').trim()) {
    return 'Укажите API-ключ Gemini в настройках или выберите другого провайдера.';
  }
  if (settings?.provider === 'groq' && !String(settings.groqApiKey || '').trim()) {
    return 'Укажите API-ключ Groq в настройках или выберите другого провайдера.';
  }
  return '';
}

function friendlyMessage(error, settings) {
  if (error instanceof MiniAiError) {
    const provider = providerName(settings);
    // Provider clients already build specific Russian messages (e.g. "Неверный
    // API-ключ Groq"); keep them instead of replacing them with a generic
    // DeepSeek-only text.
    const own = String(error?.message || '').trim();
    if (own) return own;
    const table = {
      no_api_key: `Укажите API-ключ ${provider} в настройках расширения.`,
      unauthorized: `Неверный API-ключ ${provider}.`,
      insufficient_balance: 'На балансе DeepSeek недостаточно средств.',
      rate_limited: 'Слишком много запросов. Повторите через минуту.',
      server_error: `Сервер ${provider} временно недоступен.`,
      network_error: 'Нет связи с сервисом ИИ. Проверьте интернет.',
      timeout: 'ИИ не ответил вовремя. Попробуйте ещё раз.',
      invalid_json: 'Модель вернула некорректный JSON. Попробуйте ещё раз.',
      empty_response: 'Модель вернула пустой ответ. Попробуйте ещё раз.',
      no_answer: 'Модель не смогла ответить на задание.',
      answer_not_matched: 'Выбранный моделью вариант не найден на странице.',
      ambiguous_answer: 'Ответ неоднозначен — подсветка отключена.',
      no_options: 'Не удалось найти варианты ответа на странице.',
      no_selection: 'Не выделен текст. Выделите задание и повторите.',
      bad_request: `${provider} отклонил запрос. Проверьте модель в настройках.`,
    };
    return table[error.code] || 'Не удалось получить ответ.';
  }
  const raw = String(error?.message || '');
  if (/Cannot access (contents|a chrome|the contents)|extensions gallery|Missing host permission|The page cannot be scripted/i.test(raw)) {
    return 'На этой странице расширение работать не может (служебные страницы Chrome и веб-магазин).';
  }
  if (/No tab with id|The tab was closed/i.test(raw)) return 'Вкладка была закрыта.';
  return 'Не удалось получить ответ. Попробуйте ещё раз.';
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

async function runForTab(tab, { force = false } = {}) {
  const tabId = tab?.id;
  if (tabId == null) return { status: 'no_tab' };
  if (jobs.has(tabId)) return { status: 'busy' };
  const controller = new AbortController();
  const job = { startedAt: Date.now(), controller };
  const signal = controller.signal;
  jobs.set(tabId, job);

  let keepAlive = null;
  let settings = null;
  try {
    throwIfAborted(signal);
    // Second click on an already annotated page removes highlights and the panel.
    if (!force) {
      const states = await readFrameStates(tabId);
      throwIfAborted(signal);
      if (states.some((entry) => Number(entry.applied) > 0 || entry.panel)) {
        await clearFrames(tabId);
        await setBadge(tabId, 'idle');
        return { status: 'cleared' };
      }
    }

    settings = await getSettings();
    throwIfAborted(signal);
    const missingKey = missingProviderKeyMessage(settings);
    if (missingKey) {
      await setBadge(tabId, 'error', `Mini AI: ${missingKey}`);
      await notifyFrame(tabId, missingKey);
      await chrome.runtime.openOptionsPage();
      return { status: 'no_api_key', message: missingKey };
    }

    await setBadge(tabId, 'reading');
    throwIfAborted(signal);
    await injectIntoFrames(tabId);
    throwIfAborted(signal);

    // Fast path first; only wait for late-rendered quizzes when nothing was found.
    let found = await analyzeFrames(tabId, 0);
    throwIfAborted(signal);
    if (!found.length) {
      found = await analyzeFrames(tabId, ANALYSIS_WAIT_MS);
      throwIfAborted(signal);
    }
    if (!found.length) {
      // Nothing readable in the DOM: try reading the page as an image.
      if (settings.visionFallback && canUseVision(settings)) {
        try {
          return await runVisionFallback(tabId, settings, signal);
        } catch (error) {
          if (isCancelled(error, signal)) throw error;
          const visionMessage = friendlyMessage(error, settings);
          await setBadge(tabId, 'error', `Mini AI: ${visionMessage}`);
          await notifyFrame(tabId, visionMessage);
          return { status: 'error', code: error?.code || 'vision_failed', message: visionMessage };
        }
      }

      const message = 'Не удалось найти задания на странице.';
      await setBadge(tabId, 'error', `Mini AI: ${message}`);
      await notifyFrame(tabId, message);
      return { status: 'not_found' };
    }

    const { frameId, result } = found[0];
    const groups = result.groups.slice(0, MAX_TASKS);
    const openEnabled = settings.openTasks !== false;
    const choiceGroups = groups.filter((group) => Array.isArray(group.options) && group.options.length >= 2);
    const openGroups = openEnabled
      ? groups.filter((group) => !Array.isArray(group.options) || group.options.length === 0)
      : [];

    if (!choiceGroups.length && !openGroups.length) {
      const message = 'Не удалось найти задания на странице.';
      await setBadge(tabId, 'error', `Mini AI: ${message}`);
      await notifyFrame(tabId, message);
      return { status: 'not_found' };
    }

    const failures = [];
    const startKeepAlive = () => {
      if (keepAlive) return;
      keepAlive = setInterval(() => {
        chrome.runtime.getPlatformInfo().catch(() => {});
      }, 20000);
    };

    // Serve what is already cached; ask the model only about new tasks.
    const answers = [];
    const pending = [];
    for (const group of choiceGroups) {
      const optionTexts = group.options.map((option) => option.text);
      const cached = await readCache(group.hash, optionTexts);
      if (cached) answers.push({ group, optionTexts, answer: cached, cached: true });
      else pending.push({ group, optionTexts });
    }

    const openAnswers = [];
    const openPending = [];
    for (const group of openGroups) {
      const cached = await readOpenCache(group.hash);
      // A cached code answer in another language must not block the selected
      // language (e.g. Python saved before the user switched to Java).
      const cachedLanguageOk =
        !cached ||
        !preferredCodeLanguage(settings) ||
        !isCodingTask(group.question) ||
        !codeLanguageMismatch(cached.answer, settings);
      if (cached && cachedLanguageOk) {
        openAnswers.push({
          group,
          answer: {
            answer: cached.answer,
            explanation: cached.explanation,
            confidence: cached.confidence,
            code: cached.code != null ? Boolean(cached.code) : isCodingTask(group.question)
          },
          cached: true
        });
      } else {
        openPending.push({ group });
      }
    }

    if (pending.length || openPending.length) {
      await setBadge(tabId, 'asking');
      throwIfAborted(signal);
      startKeepAlive();
    }

    const askChoice = async () => {
      if (!pending.length) return;
      const chunks = [];
      for (let index = 0; index < pending.length; index += REQUEST_CHUNK_SIZE) {
        chunks.push(pending.slice(index, index + REQUEST_CHUNK_SIZE));
      }

      const settled = await Promise.allSettled(
        chunks.map((chunk) =>
          requestAnswers(
            settings,
            chunk.map((entry) => ({
              question: entry.group.question,
              options: entry.optionTexts,
              multiple: Boolean(entry.group.multiple)
            })),
            { signal }
          )
        )
      );
      throwIfAborted(signal);

      const writes = [];
      settled.forEach((outcome, chunkIndex) => {
        const chunk = chunks[chunkIndex];
        if (outcome.status === 'rejected') {
          const error = outcome.reason;
          failures.push({ hash: chunk[0].group.hash, code: error?.code || 'error', message: error?.message });
          return;
        }
        outcome.value.forEach((response, index) => {
          const entry = chunk[index];
          if (!response?.ok) {
            failures.push({ hash: entry.group.hash, code: response?.code || 'error', message: response?.message });
            return;
          }
          const optionIndexes = optionIndexesOf(response, entry.optionTexts.length);
          const answer = {
            options: entry.optionTexts,
            optionIndex: optionIndexes[0] ?? response.optionIndex,
            optionIndexes,
            confidence: response.confidence,
            explanation: response.explanation,
            matchMethod: response.matchMethod,
            provider: settings.provider
          };
          answers.push({ group: entry.group, optionTexts: entry.optionTexts, answer, cached: false });
          writes.push(writeCache(entry.group.hash, answer));
        });
      });
      await Promise.all(writes);
    };

    const askOpen = async () => {
      if (!openPending.length) return;
      // Programming tasks produce long answers, so each one is sent alone:
      // truncation would break the JSON and lose the whole batch.
      const chunks = [];
      let batch = [];
      for (const entry of openPending) {
        if (isCodingTask(entry.group.question)) {
          if (batch.length) {
            chunks.push(batch);
            batch = [];
          }
          chunks.push([entry]);
          continue;
        }
        batch.push(entry);
        if (batch.length >= REQUEST_CHUNK_SIZE) {
          chunks.push(batch);
          batch = [];
        }
      }
      if (batch.length) chunks.push(batch);

      const settled = await Promise.allSettled(
        chunks.map((chunk) =>
          requestOpenAnswers(
            settings,
            chunk.map((entry) => ({ question: entry.group.question })),
            { signal }
          )
        )
      );
      throwIfAborted(signal);

      const writes = [];
      settled.forEach((outcome, chunkIndex) => {
        const chunk = chunks[chunkIndex];
        if (outcome.status === 'rejected') {
          const error = outcome.reason;
          failures.push({ hash: chunk[0].group.hash, code: error?.code || 'error', message: error?.message });
          return;
        }
        outcome.value.forEach((response, index) => {
          const entry = chunk[index];
          if (!response?.ok) {
            failures.push({ hash: entry.group.hash, code: response?.code || 'error', message: response?.message });
            return;
          }
          const answer = {
            kind: 'open',
            answer: response.answer,
            explanation: response.explanation,
            confidence: response.confidence,
            code: isCodingTask(entry.group.question),
            provider: settings.provider
          };
          openAnswers.push({ group: entry.group, answer, cached: false });
          writes.push(writeCache(entry.group.hash, answer));
        });
      });
      await Promise.all(writes);
    };

    // Choice questions and open tasks are independent: ask both in parallel.
    await Promise.all([askChoice(), askOpen()]);
    throwIfAborted(signal);

    const highlights = [];
    const skipped = [];
    for (const entry of answers) {
      const { group, optionTexts, answer } = entry;
      const optionIndexes = optionIndexesOf(answer, optionTexts.length);
      if (!optionIndexes.length) {
        failures.push({ hash: group.hash, code: 'answer_not_matched' });
        continue;
      }
      if (Number(answer.confidence) < HIGHLIGHT_MIN_CONFIDENCE) {
        skipped.push({ hash: group.hash, code: 'low_confidence', confidence: answer.confidence });
        continue;
      }
      highlights.push({
        hash: group.hash,
        optionIndexes,
        optionIndexTexts: optionIndexes.map((index) => optionTexts[index]),
        confidence: answer.confidence,
        explanation: answer.explanation,
        cached: entry.cached
      });
    }

    let applied = null;
    if (highlights.length) {
      throwIfAborted(signal);
      applied = await applyHighlights(
        tabId,
        frameId,
        highlights.map(({ hash, optionIndexes, optionIndexTexts }) => ({
          hash,
          optionIndex: optionIndexes[0],
          optionIndexes,
          optionText: optionIndexTexts[0],
          optionTexts: optionIndexTexts,
          options: optionIndexes.map((index, position) => ({ index, text: optionIndexTexts[position] }))
        }))
      );
      throwIfAborted(signal);
    }

    throwIfAborted(signal);
    const openResult = openAnswers.length
      ? await applyOpenAnswers(
          tabId,
          frameId,
          openAnswers.map(({ group, answer }) => ({
            hash: group.hash,
            question: group.question,
            answer: answer.answer,
            explanation: answer.explanation,
            confidence: answer.confidence,
            code: Boolean(answer.code)
          }))
        )
      : { ok: false, applied: [], failed: [] };
    throwIfAborted(signal);

    const highlightedCount = applied?.ok ? applied.applied.length : 0;
    const answeredCount = openResult.applied?.length || 0;

    if (!highlightedCount && !answeredCount) {
      if (applied && (!applied.ok || !applied.applied.length)) {
        const reason = applied.failed[0]?.reason;
        const message =
          reason === 'ambiguous' ? 'Ответ неоднозначен — подсветка отключена.' : 'Не удалось подсветить ответ на странице.';
        await setBadge(tabId, 'error', `Mini AI: ${message}`);
        await notifyFrame(tabId, message, frameId);
        return { status: 'highlight_failed', reason };
      }
      if (!failures.length && skipped.length) {
        const message = 'Модель не уверена в ответе — подсветка отключена.';
        await setBadge(tabId, 'error', `Mini AI: ${message}`);
        await notifyFrame(tabId, message, frameId);
        return { status: 'low_confidence', confidence: skipped[0].confidence };
      }
      const failure = failures[0] || { code: 'no_answer' };
      const friendly = friendlyMessage(new MiniAiError(failure.code, failure.message || ''), settings);
      await setBadge(tabId, 'error', `Mini AI: ${friendly}`);
      await notifyFrame(tabId, friendly, frameId);
      return { status: 'error', code: failure.code, message: friendly };
    }

    const total = groups.length;
    const titleParts = [];
    if (highlightedCount) {
      const averageConfidence = Math.round(
        (highlights.reduce((sum, entry) => sum + Number(entry.confidence || 0), 0) / highlights.length) * 100
      );
      titleParts.push(`${highlightedCount} из ${choiceGroups.length} · уверенность ${averageConfidence}%`);
      const firstExplanation = String(highlights[0].explanation || '').slice(0, 120);
      if (firstExplanation) titleParts.push(firstExplanation);
    }
    if (answeredCount) titleParts.push(`ответов на задания: ${answeredCount}`);
    if (skipped.length) titleParts.push(`пропущено ${skipped.length}`);
    if (failures.length) titleParts.push(`ошибок ${failures.length}`);
    throwIfAborted(signal);
    await setBadge(tabId, 'result', `Mini AI: ${titleParts.join(' · ')}`);

    return {
      status: highlightedCount ? 'highlighted' : 'answered',
      highlighted: highlightedCount,
      answered: answeredCount,
      total,
      questions: groups.map((group) => group.question),
      results: applied?.applied || [],
      openResults: openResult.applied || [],
      skipped,
      failed: [
        ...failures,
        ...(applied?.failed || []).map((entry) => ({ hash: entry.hash, code: entry.reason })),
        ...(openResult.failed || []).map((entry) => ({ hash: entry.hash, code: entry.reason }))
      ],
      cached: [...highlights, ...openAnswers].every((entry) => entry.cached),
      frameId
    };
  } catch (error) {
    if (isCancelled(error, signal)) {
      await clearFrames(tabId);
      await setBadge(tabId, 'idle', 'Mini AI: анализ отменён');
      return { status: 'cancelled' };
    }
    const message = friendlyMessage(error, settings);
    await setBadge(tabId, 'error', `Mini AI: ${message}`);
    await notifyFrame(tabId, message);
    return { status: 'error', code: error?.code || 'unknown', message };
  } finally {
    if (keepAlive) clearInterval(keepAlive);
    if (jobs.get(tabId) === job) jobs.delete(tabId);
  }
}

// ---------------------------------------------------------------------------
// Context menu: "find the answer" for selected text
// ---------------------------------------------------------------------------

async function runSelection(tabId, rawText) {
  if (tabId == null) return { status: 'no_tab' };
  const text = String(rawText || '').trim().slice(0, SELECTION_MAX_LENGTH);
  if (!text) return { status: 'no_selection' };
  if (selectionJobs.has(tabId)) return { status: 'busy' };
  const controller = new AbortController();
  const job = { startedAt: Date.now(), controller };
  const signal = controller.signal;
  selectionJobs.set(tabId, job);

  let keepAlive = null;
  let settings = null;
  try {
    throwIfAborted(signal);
    settings = await getSettings();
    throwIfAborted(signal);
    const missingKey = missingProviderKeyMessage(settings);
    if (missingKey) {
      await setBadge(tabId, 'error', `Mini AI: ${missingKey}`);
      await injectPanel(tabId);
      await showPanel(tabId, { title: 'Поиск ответа', error: missingKey });
      await chrome.runtime.openOptionsPage().catch(() => {});
      return { status: 'no_api_key', message: missingKey };
    }

    await setBadge(tabId, 'asking', 'Mini AI: ищу ответ на выделенный текст…');
    throwIfAborted(signal);
    await injectPanel(tabId);
    throwIfAborted(signal);
    const shown = await showPanel(tabId, {
      title: 'Поиск ответа',
      subtitle: text.length > 160 ? `${text.slice(0, 160)}…` : text,
      loading: true
    });
    throwIfAborted(signal);
    if (!shown) {
      const message = 'На этой странице расширение работать не может.';
      await setBadge(tabId, 'error', `Mini AI: ${message}`);
      return { status: 'error', code: 'unsupported_page', message };
    }

    keepAlive = setInterval(() => {
      chrome.runtime.getPlatformInfo().catch(() => {});
    }, 20000);

    const result = await requestSelectionAnswer(settings, text, { signal });
    throwIfAborted(signal);
    const code = isCodingTask(text);
    await showPanel(tabId, {
      title: 'Ответ на выделенный текст',
      subtitle: text.length > 160 ? `${text.slice(0, 160)}…` : text,
      items: [{ answer: result.answer, explanation: result.explanation, confidence: result.confidence, code }]
    });
    throwIfAborted(signal);
    await setBadge(tabId, 'result', 'Mini AI: ответ на выделенный текст готов');
    return { status: 'answered', code, ...result };
  } catch (error) {
    if (isCancelled(error, signal)) {
      await clearFrames(tabId);
      await setBadge(tabId, 'idle', 'Mini AI: анализ отменён');
      return { status: 'cancelled' };
    }
    const message = friendlyMessage(error, settings);
    await showPanel(tabId, { title: 'Ответ на выделенный текст', error: message });
    await setBadge(tabId, 'error', `Mini AI: ${message}`);
    return { status: 'error', code: error?.code || 'unknown', message };
  } finally {
    if (keepAlive) clearInterval(keepAlive);
    if (selectionJobs.get(tabId) === job) selectionJobs.delete(tabId);
  }
}

async function syncContextMenus() {
  menuIds = [];
  if (!chrome.contextMenus) return;
  try {
    await chrome.contextMenus.removeAll();
  } catch {
    /* nothing to remove */
  }

  let enabled = true;
  try {
    enabled = (await getSettings()).contextMenu !== false;
  } catch {
    enabled = true;
  }
  if (!enabled) return;

  const items = [
    { id: MENU_SELECTION, title: 'Mini AI: найти ответ', contexts: ['selection'] },
    { id: MENU_GOOGLE_AI, title: 'Mini AI: спросить в Google AI', contexts: ['selection'] },
    { id: MENU_PAGE, title: 'Mini AI: разобрать задания на странице', contexts: ['page', 'frame'] },
    { id: MENU_SETTINGS, title: 'Настройки Mini AI', contexts: ['action'] }
  ];
  for (const item of items) {
    try {
      await new Promise((resolve) => {
        chrome.contextMenus.create(item, () => {
          // Reading lastError prevents "Unchecked runtime.lastError" noise.
          void chrome.runtime.lastError;
          resolve();
        });
      });
      menuIds.push(item.id);
    } catch {
      /* duplicate id or unsupported context — skip */
    }
  }
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

function cancelTabJobs(tabId) {
  let cancelled = false;
  for (const map of [jobs, selectionJobs]) {
    const job = map.get(tabId);
    if (job && !job.controller.signal.aborted) {
      job.controller.abort();
      cancelled = true;
    }
  }
  return cancelled;
}

/**
 * The toolbar icon has no popup: a click (or shortcut) starts analysis, while
 * two clicks within DOUBLE_CLICK_WINDOW_MS abort the running request and clear
 * its result. Every click is timestamped per tab, so a double-click works both
 * while the model is thinking and when the answer is already on the page.
 */
async function handleActionClick(tab) {
  const tabId = tab?.id;
  if (tabId == null) return { status: 'no_tab' };
  const now = Date.now();
  const previous = lastActionClick.get(tabId) || 0;
  const isDoubleClick = now - previous <= DOUBLE_CLICK_WINDOW_MS;
  lastActionClick.set(tabId, now);

  if (isDoubleClick) {
    const cancelled = cancelTabJobs(tabId);
    await clearFrames(tabId);
    await setBadge(tabId, 'idle', cancelled ? 'Mini AI: анализ отменён' : 'Mini AI: ответ убран');
    return { status: 'cancelled', cancelled };
  }

  if (jobs.has(tabId) || selectionJobs.has(tabId)) return { status: 'busy' };
  return runForTab(tab);
}

chrome.action.onClicked.addListener((tab) => {
  void handleActionClick(tab);
  return false;
});

chrome.contextMenus?.onClicked.addListener((info, tab) => {
  const tabId = tab?.id;
  if (tabId == null) return;
  if (info.menuItemId === MENU_SELECTION) {
    void runSelection(tabId, info.selectionText || '');
  } else if (info.menuItemId === MENU_GOOGLE_AI) {
    const url = googleAiUrl(info.selectionText || '');
    if (url) void chrome.tabs.create({ url });
  } else if (info.menuItemId === MENU_PAGE) {
    void runForTab(tab, { force: true });
  } else if (info.menuItemId === MENU_SETTINGS) {
    void chrome.runtime.openOptionsPage();
  }
});

chrome.runtime.onInstalled.addListener((details) => {
  void syncContextMenus();
  if (details.reason === 'install') {
    // Configuration is mandatory for the DeepSeek provider, so open it once.
    chrome.runtime.openOptionsPage().catch(() => {});
  }
});

chrome.runtime.onStartup.addListener(() => {
  void syncContextMenus();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes[STORAGE_KEY]) return;
  void syncContextMenus();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  cancelTabJobs(tabId);
  jobs.delete(tabId);
  selectionJobs.delete(tabId);
  lastActionClick.delete(tabId);
});

void syncContextMenus();

// Test hooks: let the end-to-end harness drive the exact production flows,
// because CDP cannot click the browser toolbar icon or open a native menu.
globalThis.__miniAiRunForTab = runForTab;
globalThis.__miniAiRunSelection = runSelection;
globalThis.__miniAiHandleActionClick = handleActionClick;
globalThis.__miniAiGetMenuIds = () => menuIds.slice();
globalThis.__miniAiSyncMenus = syncContextMenus;
globalThis.__miniAiGoogleAiUrl = googleAiUrl;
