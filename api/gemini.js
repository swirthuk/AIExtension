/*
 * Google Gemini API client (native generateContent endpoint, free tier).
 * https://ai.google.dev/gemini-api/docs/text-generation
 *
 * Authentication uses a user-supplied API key from Google AI Studio stored in
 * chrome.storage.local. No Google cookies or web-chat sessions are read.
 */

import { MiniAiError } from './prompt.js';

const DEFAULT_MODEL = 'gemini-2.5-flash';
const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';

function normalizeModel(value) {
  const model = String(value || DEFAULT_MODEL)
    .trim()
    .replace(/^models\//, '');
  return model || DEFAULT_MODEL;
}

function buildBody(settings, messages, includeJsonMode) {
  const system = messages
    .filter((message) => message.role === 'system')
    .map((message) => String(message.content || ''))
    .join('\n\n')
    .trim();
  const contents = messages
    .filter((message) => message.role !== 'system')
    .map((message) => ({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(message.content || '') }]
    }));

  const generationConfig = {
    temperature: Math.max(0, Math.min(2, Number(settings.temperature ?? 0.2))),
    maxOutputTokens: Math.max(64, Math.min(8192, Number(settings.maxTokens ?? 512)))
  };
  if (includeJsonMode) generationConfig.responseMimeType = 'application/json';

  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents,
    generationConfig
  };
}

export function mapGeminiError(status, detail) {
  const suffix = detail ? `: ${detail}` : '';
  if (status === 400) return new MiniAiError('bad_request', `Gemini отклонил запрос${suffix}`, { status });
  if (status === 401 || status === 403) {
    return new MiniAiError(
      'unauthorized',
      'Неверный API-ключ Gemini или доступ к выбранной модели закрыт. Проверьте ключ и имя модели в настройках.',
      { status }
    );
  }
  if (status === 404) {
    return new MiniAiError('bad_request', `Модель Gemini не найдена${suffix}. Проверьте имя модели в настройках.`, { status });
  }
  if (status === 429) {
    return new MiniAiError(
      'rate_limited',
      'Лимит Gemini исчерпан или слишком много запросов. Повторите позже или выберите другую модель.',
      { status }
    );
  }
  if (status >= 500) return new MiniAiError('server_error', `Сервер Gemini временно недоступен (HTTP ${status}).`, { status });
  return new MiniAiError('http_error', `Ошибка Gemini (HTTP ${status})${suffix}`, { status });
}

async function readErrorDetail(response) {
  try {
    const text = await response.text();
    if (!text) return '';
    try {
      const data = JSON.parse(text);
      return String(data?.error?.message || data?.message || text).slice(0, 240);
    } catch {
      return text.slice(0, 240);
    }
  } catch {
    return '';
  }
}

/**
 * @param {object} settings provider settings (geminiApiKey, geminiModel, temperature…)
 * @param {Array} messages chat messages (system + user)
 * @param {{signal?: AbortSignal}} options
 * @returns {Promise<string>} raw assistant message content
 */
export async function requestGemini(settings, messages, { signal } = {}) {
  const apiKey = String(settings.geminiApiKey || '').trim();
  if (!apiKey) {
    throw new MiniAiError('no_api_key', 'Не задан API-ключ Gemini. Откройте настройки расширения.');
  }

  const model = normalizeModel(settings.geminiModel);
  const url = `${ENDPOINT}/${encodeURIComponent(model)}:generateContent`;

  const send = (includeJsonMode) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(buildBody(settings, messages, includeJsonMode)),
      signal
    });

  let response;
  try {
    response = await send(true);
    // Some models do not accept responseMimeType: retry once without JSON mode
    // — parseOpenAnswers/parseAnswers still strip markdown fences.
    if (response.status === 400) {
      const detail = await readErrorDetail(response.clone());
      if (/responseMimeType|response_mime_type|json/i.test(detail)) response = await send(false);
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new MiniAiError(
      'network_error',
      'Не удалось связаться с Gemini API. Проверьте подключение к интернету.'
    );
  }

  if (!response.ok) {
    throw mapGeminiError(response.status, await readErrorDetail(response));
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new MiniAiError('invalid_response', 'Gemini вернул некорректный ответ.');
  }

  const content = (data?.candidates?.[0]?.content?.parts || [])
    .filter((part) => !part?.thought)
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .join('');
  if (!content.trim()) {
    const finishReason = data?.candidates?.[0]?.finishReason;
    const blockReason = data?.promptFeedback?.blockReason;
    if (finishReason === 'MAX_TOKENS') {
      throw new MiniAiError(
        'empty_response',
        'Ответ Gemini обрезан по лимиту токенов. Увеличьте «Максимум токенов» в настройках.'
      );
    }
    if (blockReason || finishReason === 'SAFETY' || finishReason === 'RECITATION') {
      throw new MiniAiError('empty_response', 'Gemini отклонил запрос из-за фильтра безопасности.');
    }
    throw new MiniAiError('empty_response', 'Gemini вернул пустой ответ.');
  }
  return content;
}
