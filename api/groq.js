/*
 * Groq API client (OpenAI-compatible chat completions, free tier with limits).
 * https://console.groq.com/docs/openai
 *
 * Authentication uses a user-supplied Groq API key stored in
 * chrome.storage.local. No web-chat sessions or cookies are read.
 */

import { MiniAiError } from './prompt.js';

const DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1';
const DEFAULT_MODEL = 'llama-3.3-70b-versatile';

function normalizeBaseUrl(value) {
  const raw = String(value || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  return raw || DEFAULT_BASE_URL;
}

function buildBody(settings, messages, includeJsonMode) {
  const body = {
    model: String(settings.groqModel || DEFAULT_MODEL).trim() || DEFAULT_MODEL,
    messages,
    temperature: Math.max(0, Math.min(2, Number(settings.temperature ?? 0.2))),
    max_tokens: Math.max(64, Math.min(8192, Number(settings.maxTokens ?? 512))),
    stream: false
  };
  if (includeJsonMode) body.response_format = { type: 'json_object' };
  return body;
}

export function mapGroqError(status, detail) {
  const suffix = detail ? `: ${detail}` : '';
  if (status === 400) return new MiniAiError('bad_request', `Groq отклонил запрос${suffix}`, { status });
  if (status === 401 || status === 403) {
    return new MiniAiError('unauthorized', 'Неверный API-ключ Groq. Проверьте ключ в настройках.', { status });
  }
  if (status === 404) {
    return new MiniAiError('bad_request', `Модель Groq не найдена${suffix}. Проверьте имя модели в настройках.`, { status });
  }
  if (status === 429) {
    return new MiniAiError(
      'rate_limited',
      'Лимит бесплатного тарифа Groq исчерпан или слишком много запросов. Повторите позже или выберите другую модель.',
      { status }
    );
  }
  if (status >= 500) return new MiniAiError('server_error', `Сервер Groq временно недоступен (HTTP ${status}).`, { status });
  return new MiniAiError('http_error', `Ошибка Groq (HTTP ${status})${suffix}`, { status });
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
 * @param {object} settings provider settings (groqApiKey, groqModel, temperature…)
 * @param {Array} messages chat messages
 * @param {{signal?: AbortSignal}} options
 * @returns {Promise<string>} raw assistant message content
 */
export async function requestGroq(settings, messages, { signal } = {}) {
  const apiKey = String(settings.groqApiKey || '').trim();
  if (!apiKey) {
    throw new MiniAiError('no_api_key', 'Не задан API-ключ Groq. Откройте настройки расширения.');
  }

  const baseUrl = normalizeBaseUrl(settings.groqBaseUrl);
  const send = (includeJsonMode) =>
    fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(buildBody(settings, messages, includeJsonMode)),
      signal
    });

  let response;
  try {
    response = await send(true);
    // Not every Groq model supports JSON mode: retry once without it, since
    // the parsers still isolate a JSON object from plain text.
    if (response.status === 400) {
      const detail = await readErrorDetail(response.clone());
      if (/response_format|json/i.test(detail)) response = await send(false);
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new MiniAiError('network_error', 'Не удалось связаться с Groq API. Проверьте подключение к интернету.');
  }

  if (!response.ok) {
    throw mapGroqError(response.status, await readErrorDetail(response));
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new MiniAiError('invalid_response', 'Groq вернул некорректный ответ.');
  }

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    const reason = data?.choices?.[0]?.finish_reason;
    throw new MiniAiError(
      'empty_response',
      reason === 'length'
        ? 'Ответ Groq обрезан по лимиту токенов. Увеличьте «Максимум токенов» в настройках.'
        : 'Groq вернул пустой ответ.'
    );
  }
  return content;
}
