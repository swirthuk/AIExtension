/*
 * Cancellation helpers shared by the provider pipeline and vision fallback.
 *
 * A user double-click aborts the AbortController owned by the background job.
 * MiniAiError('cancelled') is deliberately distinct from a timeout/network
 * failure: the UI treats it as a normal, silent stop instead of an error.
 */

import { MiniAiError } from './prompt.js';

export const CANCELLED_MESSAGE = 'Анализ отменён.';

export function cancelledError() {
  return new MiniAiError('cancelled', CANCELLED_MESSAGE);
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw cancelledError();
}

export function isCancelled(error, signal) {
  return Boolean(signal?.aborted) || error?.code === 'cancelled';
}

/** Delay that wakes immediately when the job is cancelled. */
export function abortableDelay(ms, signal) {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(cancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
  });
}

/**
 * Combine a provider timeout with an optional caller-owned AbortSignal.
 * Returns the signal to hand to fetch plus a timedOut() predicate and cleanup().
 */
export function createAbortContext(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('timeout', 'TimeoutError'));
  }, timeoutMs);

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  };
}
