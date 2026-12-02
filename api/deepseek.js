/*
 * DeepSeek official API client (OpenAI-compatible chat completions).
 * https://api-docs.deepseek.com/api/create-chat-completion
 *
 * No session cookies or tokens are read: authentication uses a user-supplied
 * API key stored in chrome.storage.local.
 */

import { MiniAiError } from './prompt.js';

const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const MODELS_WITH_THINKING_PARAM = /^deepseek-(flash|v4-pro|v4)/;

function normalizeBaseUrl(value) {
  const raw = String(value || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  return raw || DEFAULT_BASE_URL;
}

function buildBody(settings, messages, includeThinking) {
  const body = {
    model: String(settings.model || 'deepseek-flash').trim(),
    messages,
    temperature: Math.max(0, Math.min(2, Number(settings.temperature ?? 0.2))),
    max_tokens: Math.max(64, Math.min(4096, Number(settings.maxTokens ?? 512))),
    response_format: { type: 'json_object' },
    stream: false
  };
  if (includeThinking) body.thinking = { type: settings.thinking ? 'enabled' : 'disabled' };
  return body;
}

export function mapHttpError(status, detail) {
  const suffix = detail ? `: ${detail}` : '';
  if (status === 401) return new MiniAiError('unauthorized', 'Неверный API-ключ DeepSeek. Проверьте ключ в настройках.', { status });
  if (status === 402) return new MiniAiError('insufficient_balance', 'На балансе DeepSeek недостаточно средств.', { status });
  if (status === 429) return new MiniAiError('rate_limited', 'Слишком много запросов к DeepSeek. Повторите через минуту.', { status });
  if (status === 400) return new MiniAiError('bad_request', `DeepSeek отклонил запрос${suffix}`, { status });
  if (status >= 500) return new MiniAiError('server_error', `Сервер DeepSeek временно недоступен (HTTP ${status}).`, { status });
  return new MiniAiError('http_error', `Ошибка DeepSeek (HTTP ${status})${suffix}`, { status });
}

export async function readErrorDetail(response) {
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
 * @param {object} settings provider settings (apiKey, model, baseUrl, temperature…)
 * @param {Array} messages chat messages
 * @param {{signal?: AbortSignal}} options
 * @returns {Promise<string>} raw assistant message content
 */
export async function requestDeepSeek(settings, messages, { signal } = {}) {
  const apiKey = String(settings.apiKey || '').trim();
  if (!apiKey) {
    throw new MiniAiError('no_api_key', 'Не задан API-ключ DeepSeek. Откройте настройки расширения.');
  }

  const baseUrl = normalizeBaseUrl(settings.baseUrl);
  const model = String(settings.model || 'deepseek-flash');
  const includeThinking = MODELS_WITH_THINKING_PARAM.test(model);

  const send = async (withThinking) => {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(buildBody(settings, messages, withThinking)),
      signal
    });
    return response;
  };

  let response;
  try {
    response = await send(includeThinking);
    // Older API deployments do not know the `thinking` parameter: retry once
    // without it instead of failing the whole click.
    if (response.status === 400 && includeThinking) {
      const detail = await readErrorDetail(response.clone());
      if (/thinking|reasoning/i.test(detail)) response = await send(false);
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new MiniAiError('network_error', 'Не удалось связаться с api.deepseek.com. Проверьте подключение к интернету.');
  }

  if (!response.ok) {
    throw mapHttpError(response.status, await readErrorDetail(response));
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new MiniAiError('invalid_response', 'DeepSeek вернул некорректный ответ.');
  }

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    const reason = data?.choices?.[0]?.finish_reason;
    throw new MiniAiError(
      'empty_response',
      reason === 'length'
        ? 'Ответ модели обрезан по лимиту токенов. Увеличьте «Максимум токенов» в настройках.'
        : 'Модель вернула пустой ответ.'
    );
  }
  return content;
}
