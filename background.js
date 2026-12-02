/*
 * Mini AI — MV3 service worker.
 *
 * One toolbar click runs the whole pipeline: read the visible question group,
 * ask the provider, match the answer, highlight it. No popup is involved.
 * A second click on the same page removes the highlight.
 */

import { requestAnswers } from './api/index.js';
import { canUseVision, requestVisionAnswers } from './api/vision.js';
import { MiniAiError } from './api/prompt.js';
import { getSettings } from './lib/settings.js';

const ANALYSIS_WAIT_MS = 4000;
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX_ENTRIES = 40;
const HIGHLIGHT_MIN_CONFIDENCE = 0.3;
const MAX_QUESTIONS = 15;
// The API returns strict JSON; 15 answers in one object risk truncation and are
// harder for the model to keep straight, so questions are sent in two chunks.
const REQUEST_CHUNK_SIZE = 8;
const DEFAULT_TITLE = 'Mini AI — проанализировать вопросы на странице';

const jobs = new Map();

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

// ---------------------------------------------------------------------------
// Vision fallback for rasterised (uncopyable) text
// ---------------------------------------------------------------------------

async function runVisionFallback(tabId, settings) {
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
  if (!image) throw new MiniAiError('vision_failed', 'Не удалось сделать скриншот страницы.');

  await setBadge(tabId, 'asking', 'Mini AI: распознаю текст на изображении…');
  const answers = await requestVisionAnswers(settings, image);
  if (!answers.length) throw new MiniAiError('no_answer', 'На скриншоте не удалось прочитать вопросы.');

  const summary = answers
    .slice(0, 4)
    .map((answer, index) => `${index + 1}) ${answer.answer}`)
    .join('; ');
  const tail = answers.length > 4 ? `; ещё ${answers.length - 4}` : '';
  await notifyFrame(tabId, `Текст на странице — изображение. Ответы: ${summary}${tail}`.slice(0, 320));
  await setBadge(tabId, 'result', `Mini AI: прочитано со скриншота, ответов: ${answers.length}`);

  return { status: 'vision', total: answers.length, answers };
}

// ---------------------------------------------------------------------------
// Error messages
// ---------------------------------------------------------------------------

function friendlyMessage(error) {
  if (error instanceof MiniAiError) {
    const table = {
      no_api_key: 'Укажите API-ключ DeepSeek в настройках расширения.',
      unauthorized: 'Неверный API-ключ DeepSeek.',
      insufficient_balance: 'На балансе DeepSeek недостаточно средств.',
      rate_limited: 'Слишком много запросов. Повторите через минуту.',
      server_error: 'Сервер DeepSeek временно недоступен.',
      network_error: 'Нет связи с сервисом ИИ. Проверьте интернет.',
      timeout: 'ИИ не ответил вовремя. Попробуйте ещё раз.',
      invalid_json: 'Модель вернула некорректный JSON. Попробуйте ещё раз.',
      empty_response: 'Модель вернула пустой ответ. Попробуйте ещё раз.',
      no_answer: 'Модель не смогла выбрать вариант ответа.',
      answer_not_matched: 'Выбранный моделью вариант не найден на странице.',
      ambiguous_answer: 'Ответ неоднозначен — подсветка отключена.',
      no_options: 'Не удалось найти варианты ответа на странице.',
      bad_request: 'DeepSeek отклонил запрос. Проверьте модель в настройках.'
    };
    return table[error.code] || error.message || 'Не удалось получить ответ.';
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
  jobs.set(tabId, { startedAt: Date.now() });

  let keepAlive = null;
  try {
    // Second click on an already highlighted page removes the highlight.
    if (!force) {
      const states = await readFrameStates(tabId);
      if (states.some((entry) => Number(entry.applied) > 0)) {
        await clearFrames(tabId);
        await setBadge(tabId, 'idle');
        return { status: 'cleared' };
      }
    }

    const settings = await getSettings();
    if (settings.provider === 'deepseek' && !settings.apiKey.trim()) {
      await setBadge(tabId, 'error', 'Mini AI: задайте API-ключ DeepSeek в настройках');
      await notifyFrame(tabId, 'Укажите API-ключ DeepSeek в настройках расширения.');
      await chrome.runtime.openOptionsPage();
      return { status: 'no_api_key' };
    }

    await setBadge(tabId, 'reading');
    await injectIntoFrames(tabId);

    // Fast path first; only wait for late-rendered quizzes when nothing was found.
    let found = await analyzeFrames(tabId, 0);
    if (!found.length) found = await analyzeFrames(tabId, ANALYSIS_WAIT_MS);
    if (!found.length) {
      // Nothing readable in the DOM: try reading the page as an image.
      if (settings.visionFallback && canUseVision(settings)) {
        try {
          return await runVisionFallback(tabId, settings);
        } catch (error) {
          const visionMessage = friendlyMessage(error);
          await setBadge(tabId, 'error', `Mini AI: ${visionMessage}`);
          await notifyFrame(tabId, visionMessage);
          return { status: 'error', code: error?.code || 'vision_failed', message: visionMessage };
        }
      }

      const message = 'Не удалось найти вопрос и варианты ответа на странице.';
      await setBadge(tabId, 'error', `Mini AI: ${message}`);
      await notifyFrame(tabId, message);
      return { status: 'not_found' };
    }

    const { frameId, result } = found[0];
    const groups = result.groups.slice(0, MAX_QUESTIONS);

    // Serve what is already cached; ask the model only about new questions.
    const answers = [];
    const pending = [];
    for (const group of groups) {
      const optionTexts = group.options.map((option) => option.text);
      const cached = await readCache(group.hash, optionTexts);
      if (cached) answers.push({ group, optionTexts, answer: cached, cached: true });
      else pending.push({ group, optionTexts });
    }

    const failures = [];
    if (pending.length) {
      await setBadge(tabId, 'asking');
      keepAlive = setInterval(() => {
        chrome.runtime.getPlatformInfo().catch(() => {});
      }, 20000);

      const chunks = [];
      for (let index = 0; index < pending.length; index += REQUEST_CHUNK_SIZE) {
        chunks.push(pending.slice(index, index + REQUEST_CHUNK_SIZE));
      }

      const settled = await Promise.allSettled(
        chunks.map((chunk) =>
          requestAnswers(
            settings,
            chunk.map((entry) => ({ question: entry.group.question, options: entry.optionTexts }))
          )
        )
      );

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
            options: entry.optionTexts,
            optionIndex: response.optionIndex,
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
    }

    const highlights = [];
    const skipped = [];
    for (const entry of answers) {
      const { group, optionTexts, answer } = entry;
      if (!Number.isInteger(answer.optionIndex) || answer.optionIndex < 0 || answer.optionIndex >= optionTexts.length) {
        failures.push({ hash: group.hash, code: 'answer_not_matched' });
        continue;
      }
      if (Number(answer.confidence) < HIGHLIGHT_MIN_CONFIDENCE) {
        skipped.push({ hash: group.hash, code: 'low_confidence', confidence: answer.confidence });
        continue;
      }
      highlights.push({
        hash: group.hash,
        optionIndex: answer.optionIndex,
        optionText: optionTexts[answer.optionIndex],
        confidence: answer.confidence,
        explanation: answer.explanation,
        cached: entry.cached
      });
    }

    if (!highlights.length) {
      if (!failures.length && skipped.length) {
        const message = 'Модель не уверена в ответе — подсветка отключена.';
        await setBadge(tabId, 'error', `Mini AI: ${message}`);
        await notifyFrame(tabId, message, frameId);
        return { status: 'low_confidence', confidence: skipped[0].confidence };
      }
      const failure = failures[0] || { code: 'no_answer' };
      const friendly = friendlyMessage(new MiniAiError(failure.code, failure.message || ''));
      await setBadge(tabId, 'error', `Mini AI: ${friendly}`);
      await notifyFrame(tabId, friendly, frameId);
      return { status: 'error', code: failure.code, message: friendly };
    }

    const applied = await applyHighlights(
      tabId,
      frameId,
      highlights.map(({ hash, optionIndex, optionText }) => ({ hash, optionIndex, optionText }))
    );
    if (!applied.ok || !applied.applied.length) {
      const reason = applied.failed[0]?.reason;
      const message = reason === 'ambiguous' ? 'Ответ неоднозначен — подсветка отключена.' : 'Не удалось подсветить ответ на странице.';
      await setBadge(tabId, 'error', `Mini AI: ${message}`);
      await notifyFrame(tabId, message, frameId);
      return { status: 'highlight_failed', reason };
    }

    const total = groups.length;
    const averageConfidence = Math.round(
      (highlights.reduce((sum, entry) => sum + Number(entry.confidence || 0), 0) / highlights.length) * 100
    );
    const firstExplanation = String(highlights[0].explanation || '').slice(0, 120);
    const badgeTitle =
      `Mini AI: ${applied.applied.length} из ${total} · уверенность ${averageConfidence}%` +
      `${skipped.length ? ` · пропущено ${skipped.length}` : ''}` +
      `${failures.length ? ` · ошибок ${failures.length}` : ''}` +
      `${firstExplanation ? ` · ${firstExplanation}` : ''}`;
    await setBadge(tabId, 'result', badgeTitle);

    return {
      status: 'highlighted',
      highlighted: applied.applied.length,
      total,
      questions: groups.map((group) => group.question),
      results: applied.applied,
      skipped,
      failed: [
        ...failures,
        ...applied.failed.map((entry) => ({ hash: entry.hash, code: entry.reason }))
      ],
      cached: highlights.every((entry) => entry.cached),
      frameId
    };
  } catch (error) {
    const message = friendlyMessage(error);
    await setBadge(tabId, 'error', `Mini AI: ${message}`);
    await notifyFrame(tabId, message);
    return { status: 'error', code: error?.code || 'unknown', message };
  } finally {
    if (keepAlive) clearInterval(keepAlive);
    jobs.delete(tabId);
  }
}

chrome.action.onClicked.addListener((tab) => {
  void runForTab(tab);
  return false;
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    // Configuration is mandatory for the DeepSeek provider, so open it once.
    chrome.runtime.openOptionsPage().catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  jobs.delete(tabId);
});

// Test hook: lets the end-to-end harness drive the exact production flow,
// because CDP cannot click the browser toolbar icon.
globalThis.__miniAiRunForTab = runForTab;
