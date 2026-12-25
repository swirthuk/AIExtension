/*
 * Vision / OCR fallback for text that cannot be read from the DOM: a question
 * drawn on <canvas>, baked into an image, or otherwise rasterised.
 *
 * Only used when normal text extraction finds nothing. Requires the DeepSeek
 * `deepseek-flash` model (the only vision-capable one) and sends a screenshot of
 * the visible tab; this is called out in the settings and the README.
 */

import { MiniAiError, buildVisionMessages, parseVisionAnswers } from './prompt.js';
import { mapHttpError, readErrorDetail } from './deepseek.js';
import { cancelledError, createAbortContext, isCancelled, throwIfAborted } from './abort.js';

const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const VISION_MODEL = 'deepseek-flash';

export function canUseVision(settings) {
  return (
    settings?.provider === 'deepseek' &&
    Boolean(String(settings.apiKey || '').trim()) &&
    /flash/i.test(String(settings.model || VISION_MODEL))
  );
}

/**
 * @param {object} settings
 * @param {string} imageDataUrl JPEG/PNG data URL of the visible tab
 * @returns {Promise<Array<{question:string, answer:string, confidence:number, explanation:string}>>}
 */
export async function requestVisionAnswers(settings, imageDataUrl, { signal } = {}) {
  throwIfAborted(signal);
  const apiKey = String(settings.apiKey || '').trim();
  if (!apiKey) throw new MiniAiError('no_api_key', 'Не задан API-ключ DeepSeek.');
  if (!imageDataUrl || !/^data:image\/(jpeg|png|webp);base64,/i.test(imageDataUrl)) {
    throw new MiniAiError('vision_failed', 'Не удалось получить скриншот страницы.');
  }

  const baseUrl = String(settings.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '') || DEFAULT_BASE_URL;
  const timeoutMs = Math.max(5000, Math.min(120000, Number(settings.timeoutMs) || 30000));
  const context = createAbortContext(timeoutMs, signal);
  let rejectOnAbort = null;
  const aborted = new Promise((_, reject) => {
    rejectOnAbort = () => reject(cancelledError());
    if (signal?.aborted) rejectOnAbort();
    else signal?.addEventListener('abort', rejectOnAbort, { once: true });
  });

  try {
    let response;
    try {
      response = await Promise.race([
        fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model: VISION_MODEL,
            messages: buildVisionMessages(imageDataUrl),
            temperature: 0.1,
            max_tokens: 1200,
            response_format: { type: 'json_object' },
            stream: false
          }),
          signal: context.signal
        }),
        aborted
      ]);
    } catch (error) {
      if (isCancelled(error, signal)) throw cancelledError();
      if (context.timedOut() || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new MiniAiError('timeout', `ИИ не ответил за ${Math.round(timeoutMs / 1000)} с.`);
      }
      throw new MiniAiError('network_error', 'Не удалось связаться с api.deepseek.com.');
    }

    throwIfAborted(signal);
    if (!response.ok) throw mapHttpError(response.status, await readErrorDetail(response));
    throwIfAborted(signal);

    let data;
    try {
      data = await Promise.race([response.json(), aborted]);
    } catch (error) {
      if (isCancelled(error, signal)) throw cancelledError();
      if (context.timedOut() || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new MiniAiError('timeout', `ИИ не ответил за ${Math.round(timeoutMs / 1000)} с.`);
      }
      throw new MiniAiError('invalid_response', 'DeepSeek вернул некорректный ответ.');
    }
    throwIfAborted(signal);

    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new MiniAiError('empty_response', 'Модель не прочитала текст на скриншоте.');
    }
    return parseVisionAnswers(content);
  } finally {
    context.cleanup();
    signal?.removeEventListener('abort', rejectOnAbort);
  }
}
