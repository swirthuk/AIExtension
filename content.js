/*
 * Mini AI — content script (classic script, isolated world).
 *
 * Injected on demand by the service worker after the user clicks the toolbar
 * icon. Extracts every question group on the page, keeps the option elements in
 * memory and highlights one option per group when the answers arrive.
 */
(() => {
  'use strict';

  if (globalThis.__miniAI) return;

  const Extract = globalThis.MiniAiExtract;
  if (!Extract) return;

  const HIGHLIGHT_CLASS = 'mini-ai-answer-highlight';
  const NOTICE_ID = 'mini-ai-notice-host';
  const POLL_INTERVAL_MS = 400;

  const state = {
    groups: [],
    highlightedEls: [],
    lastError: ''
  };

  function normalize(value) {
    return Extract.normalize(value);
  }

  function optionTextOf(el) {
    return Extract.optionTextOf(el);
  }

  function serialize(result) {
    if (!result) return { ok: false, reason: 'not_found' };
    if (!result.ok) {
      return { ok: false, reason: result.reason || 'not_found', hints: result.hints || null };
    }
    return {
      ok: true,
      groupCount: result.groupCount,
      groups: result.groups.map((group) => ({
        question: group.question,
        options: group.options,
        hash: group.hash,
        score: group.score,
        kind: group.kind
      }))
    };
  }

  function remember(result) {
    state.groups = result.groups.map((group) => ({
      hash: group.hash,
      question: group.question,
      optionTexts: group.options.map((option) => option.text),
      optionEls: group.refs.optionEls.slice(),
      container: group.refs.container
    }));
  }

  /**
   * Extract immediately; if the page has not rendered the question yet, watch
   * for DOM changes for a short while (dynamically loaded quizzes).
   */
  function analyze(options = {}) {
    const waitMs = Math.max(0, Math.min(10000, Number(options.waitMs) || 4000));
    const immediate = Extract.extract();
    if (immediate.ok) {
      remember(immediate);
      return Promise.resolve(serialize(immediate));
    }

    return new Promise((resolve) => {
      let finished = false;
      let lastAttempt = 0;
      let pollTimer = null;
      let deadlineTimer = null;
      let observer = null;

      const finish = (result) => {
        if (finished) return;
        finished = true;
        if (observer) observer.disconnect();
        if (pollTimer) clearInterval(pollTimer);
        if (deadlineTimer) clearTimeout(deadlineTimer);
        resolve(serialize(result || { ok: false, reason: 'not_found' }));
      };

      // Mutations can be very chatty on SPA pages: throttle the re-scan so the
      // page's main thread is not blocked.
      const attempt = () => {
        if (finished) return;
        const now = performance.now();
        if (now - lastAttempt < 120) return;
        lastAttempt = now;
        const result = Extract.extract();
        if (result.ok) {
          remember(result);
          finish(result);
        }
      };

      try {
        observer = new MutationObserver(() => attempt());
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden', 'aria-hidden']
        });
      } catch {
        /* MutationObserver unavailable — polling below still works */
      }

      pollTimer = setInterval(attempt, POLL_INTERVAL_MS);
      deadlineTimer = setTimeout(() => {
        const result = Extract.extract();
        if (result.ok) remember(result);
        finish(result.ok ? result : { ok: false, reason: result.reason || 'not_found', hints: result.hints });
      }, waitMs);
    });
  }

  function highlightTarget(el) {
    if (!el || !el.isConnected) return null;
    if (el.matches('input')) {
      const label = el.closest('label') || (el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null);
      return label || el;
    }
    return el;
  }

  function clearHighlight() {
    for (const el of state.highlightedEls) {
      el.classList.remove(HIGHLIGHT_CLASS);
      el.removeAttribute('data-mini-ai-highlight');
    }
    state.highlightedEls = [];
  }

  function notify(message) {
    if (!message || window.top !== window) return;
    try {
      document.getElementById(NOTICE_ID)?.remove();
      const host = document.createElement('div');
      host.id = NOTICE_ID;
      host.style.cssText =
        'all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; pointer-events: none;';
      const root = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = [
        '.toast{font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;',
        'background:rgba(24,26,32,.94);color:#e6e8ee;padding:9px 13px;border-radius:9px;',
        'border:1px solid rgba(255,255,255,.14);box-shadow:0 6px 24px rgba(0,0,0,.28);',
        'max-width:320px;opacity:0;transform:translateY(6px);transition:opacity .2s ease,transform .2s ease}',
        '.toast.show{opacity:1;transform:translateY(0)}'
      ].join('');
      const toast = document.createElement('div');
      toast.className = 'toast';
      toast.textContent = `Mini AI: ${message}`;
      root.append(style, toast);
      document.documentElement.appendChild(host);
      requestAnimationFrame(() => toast.classList.add('show'));
      setTimeout(() => host.remove(), 4500);
    } catch {
      /* notices are best-effort */
    }
  }

  /** Resolve one option of one group, preferring the exact index + text pair. */
  function resolveOption(group, payload) {
    const expected = normalize(payload.optionText || '');
    const textAt = (index) => normalize(optionTextOf(group.optionEls[index]));
    let index = Number.isInteger(payload.optionIndex) ? payload.optionIndex : -1;

    if (index >= 0 && index < group.optionEls.length) {
      const candidate = highlightTarget(group.optionEls[index]);
      if (candidate && candidate.isConnected && (!expected || textAt(index) === expected)) {
        return { target: candidate, index };
      }
    }

    const matches = [];
    group.optionEls.forEach((el, i) => {
      if (expected && normalize(optionTextOf(el)) === expected) matches.push(i);
    });
    if (matches.length !== 1) return { target: null, reason: matches.length ? 'ambiguous' : 'not_found' };
    const target = highlightTarget(group.optionEls[matches[0]]);
    return target && target.isConnected ? { target, index: matches[0] } : { target: null, reason: 'not_found' };
  }

  /**
   * Apply answers for all groups at once. `items` is a list of
   * {hash, optionIndex, optionText}; every entry is verified independently, so
   * a stale or mismatched answer can never highlight the wrong option.
   */
  function applyResults(items = []) {
    const payloads = Array.isArray(items) ? items : [items];
    let groups = state.groups;

    if (!groups.length || payloads.some((item) => !groups.some((group) => group.hash === item.hash))) {
      const fresh = Extract.extract();
      if (!fresh.ok) return { ok: false, applied: [], failed: payloads.map((item) => ({ hash: item.hash, reason: 'stale' })) };
      remember(fresh);
      groups = state.groups;
    }

    const applied = [];
    const failed = [];
    const claimed = [];

    for (const payload of payloads) {
      const group = groups.find((candidate) => candidate.hash === payload.hash);
      if (!group) {
        failed.push({ hash: payload.hash, reason: 'not_found' });
        continue;
      }
      const resolved = resolveOption(group, payload);
      if (!resolved.target) {
        failed.push({ hash: payload.hash, reason: resolved.reason || 'not_found' });
        continue;
      }
      if (!claimed.includes(resolved.target)) claimed.push(resolved.target);
      applied.push({ hash: payload.hash, optionIndex: resolved.index, matchedText: optionTextOf(group.optionEls[resolved.index]) });
    }

    clearHighlight();
    for (const target of claimed) {
      target.classList.add(HIGHLIGHT_CLASS);
      target.setAttribute('data-mini-ai-highlight', '');
    }
    state.highlightedEls = claimed;

    return { ok: applied.length > 0, applied, failed };
  }

  function clear() {
    clearHighlight();
    document.getElementById(NOTICE_ID)?.remove();
    return { ok: true };
  }

  function getState() {
    const alive = state.highlightedEls.filter((el) => el.isConnected);
    if (alive.length !== state.highlightedEls.length) {
      state.highlightedEls = alive;
      for (const el of state.highlightedEls) el.setAttribute('data-mini-ai-highlight', '');
    }
    return {
      ready: true,
      applied: state.highlightedEls.length,
      groupCount: state.groups.length,
      question: state.groups[0]?.question.slice(0, 160) || '',
      hashes: state.groups.map((group) => group.hash)
    };
  }

  globalThis.__miniAI = { analyze, applyResults, clear, getState, notify, version: '2.2.0' };
})();
