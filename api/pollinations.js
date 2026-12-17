/*
 * Fallback provider: the public keyless endpoint the previous version of this
 * extension used (text.pollinations.ai, OpenAI-compatible).
 *
 * It is kept as an explicit opt-in so the extension stays usable without a
 * DeepSeek account. It is not affiliated with DeepSeek and may be rate limited.
 */

import { MiniAiError } from './prompt.js';

const ENDPOINT = 'https://text.pollinations.ai/openai';

export async function requestPollinations(settings, messages, { signal } = {}) {
  let response;
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai',
        messages,
        temperature: Math.max(0, Math.min(2, Number(settings.temperature ?? 0.2))),
        max_tokens: Math.max(64, Math.min(4096, Number(settings.maxTokens ?? 512))),
        stream: false
      }),
      signal
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new MiniAiError('network_error', 'Нет связи с публичным ИИ-сервисом. Проверьте интернет или задайте API-ключ DeepSeek.');
  }

  if (!response.ok) {
    if (response.status === 429) throw new MiniAiError('rate_limited', 'Публичный сервис ограничил частоту запросов. Повторите позже.');
    throw new MiniAiError('http_error', `Публичный ИИ-сервис ответил HTTP ${response.status}.`);
  }

  const text = await response.text();
  if (!text.trim()) throw new MiniAiError('empty_response', 'Публичный сервис вернул пустой ответ.');

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // Some deployments answer with plain text instead of an OpenAI envelope.
    return text;
  }

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string' && content.trim()) return content;
  if (typeof data === 'string' && data.trim()) return data;

  throw new MiniAiError('empty_response', 'Публичный сервис вернул пустой ответ.');
}
