/*
 * Mini AI — content script (classic script, isolated world).
 *
 * Injected on demand by the service worker after the user clicks the toolbar
 * icon (or uses the context menu). Extracts every task on the page, keeps the
 * DOM references in memory, highlights the chosen option of choice questions
 * and shows open-ended answers in a floating panel.
 *
 * The panel works without lib/dom-extract.js: selection answers only need the
 * overlay, so the service worker can inject this file alone.
 */
(() => {
  'use strict';

  if (globalThis.__miniAI) return;

  // Resolved lazily: the panel can be injected alone (selection answer) and the
  // extractor may arrive later, on the toolbar click.
  function extractApi() {
    return globalThis.MiniAiExtract || null;
  }

  const HIGHLIGHT_CLASS = 'mini-ai-answer-highlight';
  const NOTICE_ID = 'mini-ai-notice-host';
  const PANEL_ID = 'mini-ai-panel-host';
  const POLL_INTERVAL_MS = 400;
  const MAX_ANSWER_LENGTH = 12000;
  const PANEL_MIN_WIDTH = 240;
  const PANEL_MIN_HEIGHT = 120;
  const PANEL_VIEWPORT_GAP = 16;

  /** Remove markdown code fences around a code answer (```java … ```). */
  function stripCodeFences(text) {
    const value = String(text == null ? '' : text).trim();
    const whole = value.match(/^```[\w+#.-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/);
    if (whole) return whole[1].replace(/\s+$/, '');
    const any = value.match(/```[\w+#.-]*[ \t]*\r?\n?([\s\S]*?)```/);
    return any ? any[1].trim() : value;
  }

  function codeForInsert(answer) {
    const value = String(answer == null ? '' : answer).trim();
    return /```/.test(value) ? stripCodeFences(value) : value;
  }

  const state = {
    groups: [],
    highlightedEls: [],
    lastError: '',
    panel: null,
    panelSize: null
  };

  function normalize(value) {
    const Extract = extractApi();
    return Extract ? Extract.normalize(value) : String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function optionTextOf(el) {
    const Extract = extractApi();
    return Extract ? Extract.optionTextOf(el) : '';
  }

  function serialize(result) {
    if (!result) return { ok: false, reason: 'not_found' };
    if (!result.ok) {
      return { ok: false, reason: result.reason || 'not_found', hints: result.hints || null };
    }
    return {
      ok: true,
      groupCount: result.groupCount,
      choiceCount: result.choiceCount || 0,
      openCount: result.openCount || 0,
      groups: result.groups.map((group) => ({
        question: group.question,
        options: group.options,
        hash: group.hash,
        score: group.score,
        kind: group.kind,
        multiple: Boolean(group.multiple),
        input: Boolean(group.input)
      }))
    };
  }

  function remember(result) {
    state.groups = result.groups.map((group) => ({
      hash: group.hash,
      question: group.question,
      kind: group.kind,
      multiple: Boolean(group.multiple),
      optionTexts: group.options.map((option) => option.text),
      optionEls: group.refs.optionEls.slice(),
      inputEl: group.refs.inputEl || null,
      container: group.refs.container
    }));
  }

  /**
   * Extract immediately; if the page has not rendered the question yet, watch
   * for DOM changes for a short while (dynamically loaded quizzes).
   */
  function analyze(options = {}) {
    const Extract = extractApi();
    if (!Extract) return Promise.resolve({ ok: false, reason: 'not_ready' });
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

  // ---------------------------------------------------------------------------
  // Floating answer panel
  //
  // Choice questions are answered by highlighting an option. Everything else
  // (open-ended tasks, selected text) has no DOM target to paint, so the answer
  // is shown in a shadow-DOM panel: fixed position, never affects page layout,
  // and fully isolated from the page's CSS.
  // ---------------------------------------------------------------------------

  const PANEL_STYLE = `
    :host { all: initial; }
    .panel { position: relative; }
    .card {
      font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      width: min(380px, calc(100vw - 32px));
      max-width: calc(100vw - 32px);
      max-height: min(70vh, 560px);
      overflow: auto;
      background: rgba(255, 255, 255, 0.4);
      -webkit-backdrop-filter: blur(10px) saturate(1.12);
      backdrop-filter: blur(10px) saturate(1.12);
      color: #1f2430;
      border: 1px solid rgba(255, 255, 255, 0.5);
      border-radius: 12px;
      box-shadow: 0 4px 16px rgba(15, 23, 42, 0.08);
      box-sizing: border-box;
      transition: background-color 0.2s ease, box-shadow 0.2s ease, opacity 0.2s ease;
    }
    .card:hover, .card:focus-within {
      background: rgba(255, 255, 255, 0.94);
      box-shadow: 0 10px 30px rgba(15, 23, 42, 0.16);
    }
    .card.wide { width: min(620px, calc(100vw - 32px)); }
    .head {
      display: flex; align-items: flex-start; gap: 8px;
      padding: 10px 12px 10px 28px;
      border-bottom: 1px solid rgba(15, 23, 42, 0.07);
      position: sticky; top: 0;
      background: rgba(255, 255, 255, 0.28);
      -webkit-backdrop-filter: blur(4px);
      backdrop-filter: blur(4px);
      transition: background-color 0.2s ease;
    }
    .card:hover .head, .card:focus-within .head { background: rgba(255, 255, 255, 0.94); }
    .resize {
      all: unset;
      position: absolute; left: 0; top: 0;
      width: 18px; height: 18px;
      cursor: nwse-resize;
      touch-action: none;
      z-index: 2;
      border-top-left-radius: 12px;
    }
    .resize::before {
      content: "";
      position: absolute; left: 6px; top: 6px;
      width: 7px; height: 7px;
      border-left: 1.5px solid rgba(15, 23, 42, 0.35);
      border-top: 1.5px solid rgba(15, 23, 42, 0.35);
      border-top-left-radius: 2px;
      opacity: 0.55;
      transition: opacity 0.15s ease, border-color 0.15s ease;
    }
    .resize:hover::before, .resize:focus-visible::before, .resize.active::before {
      opacity: 1; border-color: rgba(15, 23, 42, 0.65);
    }
    .titles { flex: 1; min-width: 0; }
    .title { font-weight: 600; font-size: 13px; }
    .subtitle { margin-top: 2px; color: #5c6473; font-size: 12px; overflow-wrap: anywhere; }
    .close {
      all: unset; cursor: pointer; color: #5c6473; font-size: 18px; line-height: 1;
      padding: 2px 6px; border-radius: 6px;
    }
    .close:hover { color: #1f2430; background: rgba(15, 23, 42, 0.07); }
    .body { padding: 10px 12px 12px; display: grid; gap: 10px; }
    .item {
      display: grid; gap: 5px; min-width: 0;
      padding: 9px 10px;
      background: rgba(255, 255, 255, 0.32);
      border: 1px solid rgba(15, 23, 42, 0.06);
      border-radius: 9px;
    }
    .question { color: #4b5362; font-size: 12px; overflow-wrap: anywhere; }
    .answer { font-size: 14px; font-weight: 600; color: #141821; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
    .answer.code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
      font-size: 12px; font-weight: 500; line-height: 1.45;
      white-space: pre; overflow-x: auto; max-width: 100%;
      padding: 8px 9px; background: rgba(255, 255, 255, 0.45);
      border: 1px solid rgba(15, 23, 42, 0.08); border-radius: 7px; tab-size: 2;
    }
    .explanation { color: #4d5665; font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
    .meta { color: #6b7280; font-size: 11px; }
    .actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 2px; }
    .btn {
      all: unset; cursor: pointer; font-size: 12px; padding: 4px 9px; border-radius: 6px;
      background: rgba(99, 102, 241, 0.14); color: #3730a3; border: 1px solid rgba(99, 102, 241, 0.35);
    }
    .btn:hover { background: rgba(99, 102, 241, 0.22); }
    .btn.secondary { background: rgba(15, 23, 42, 0.05); color: #374151; border-color: rgba(15, 23, 42, 0.14); }
    .btn.secondary:hover { background: rgba(15, 23, 42, 0.1); }
    .error { color: #b91c1c; font-size: 12px; overflow-wrap: anywhere; }
    .loading { display: flex; align-items: center; gap: 8px; color: #4b5563; font-size: 12px; }
    .spinner {
      width: 14px; height: 14px; border-radius: 50%;
      border: 2px solid rgba(15, 23, 42, 0.15); border-top-color: #6366f1;
      animation: spin 0.8s linear infinite; flex: none;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
  `;

  function panelBounds() {
    const maxWidth = Math.max(120, window.innerWidth - PANEL_VIEWPORT_GAP * 2);
    const maxHeight = Math.max(80, window.innerHeight - PANEL_VIEWPORT_GAP * 2);
    return {
      maxWidth,
      maxHeight,
      minWidth: Math.min(PANEL_MIN_WIDTH, maxWidth),
      minHeight: Math.min(PANEL_MIN_HEIGHT, maxHeight)
    };
  }

  function applyPanelSize(card) {
    const size = state.panelSize;
    if (!size) return;
    const bounds = panelBounds();
    const width = Math.min(Math.max(size.width, bounds.minWidth), bounds.maxWidth);
    const height = Math.min(Math.max(size.height, bounds.minHeight), bounds.maxHeight);
    card.style.width = `${width}px`;
    card.style.height = `${height}px`;
    card.style.maxHeight = 'calc(100vh - 32px)';
  }

  function resetPanelSize(card) {
    state.panelSize = null;
    card.style.width = '';
    card.style.height = '';
    card.style.maxHeight = '';
  }

  function startPanelResize(event, card, handle) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = card.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const startWidth = rect.width;
    const startHeight = rect.height;
    const bounds = panelBounds();
    const previousSize = state.panelSize;
    let moved = false;
    card.style.width = `${startWidth}px`;
    card.style.height = `${startHeight}px`;
    card.style.maxHeight = 'calc(100vh - 32px)';
    handle.classList.add('active');
    const pointerId = event.pointerId;
    try {
      handle.setPointerCapture(pointerId);
    } catch {
      /* synthetic events have no active pointer to capture */
    }
    const onMove = (moveEvent) => {
      moved = true;
      const width = Math.min(
        Math.max(startWidth + (startX - moveEvent.clientX), bounds.minWidth),
        bounds.maxWidth
      );
      const height = Math.min(
        Math.max(startHeight + (startY - moveEvent.clientY), bounds.minHeight),
        bounds.maxHeight
      );
      card.style.width = `${width}px`;
      card.style.height = `${height}px`;
      state.panelSize = { width: Math.round(width), height: Math.round(height) };
    };
    const finish = () => {
      handle.classList.remove('active');
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', finish);
      handle.removeEventListener('pointercancel', finish);
      try {
        handle.releasePointerCapture(pointerId);
      } catch {
        /* already released */
      }
      if (!moved && !previousSize) resetPanelSize(card);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
  }

  function hidePanel() {
    state.panel = null;
    document.getElementById(PANEL_ID)?.remove();
  }

  function panelHost() {
    let host = document.getElementById(PANEL_ID);
    if (host && host.shadowRoot) return host;
    host = document.createElement('div');
    host.id = PANEL_ID;
    host.style.cssText =
      'all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; pointer-events: auto;';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = PANEL_STYLE;
    const panel = document.createElement('div');
    panel.className = 'panel';
    const card = document.createElement('div');
    card.className = 'card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Mini AI');
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'resize';
    handle.title = 'Потяните, чтобы изменить размер окна';
    handle.setAttribute('aria-label', 'Изменить размер окна');
    handle.addEventListener('pointerdown', (event) => startPanelResize(event, card, handle));
    handle.addEventListener('dblclick', (event) => {
      event.preventDefault();
      resetPanelSize(card);
    });
    panel.append(card, handle);
    root.append(style, panel);
    applyPanelSize(card);
    document.documentElement.appendChild(host);
    return host;
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* fall through to the legacy path */
    }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position: fixed; left: -9999px; top: 0; opacity: 0;';
      document.documentElement.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function isEditableElement(el) {
    if (!el) return false;
    try {
      return Boolean(el.isContentEditable || el.matches?.('[contenteditable="true"], [contenteditable=""]'));
    } catch {
      return false;
    }
  }

  function fieldText(el) {
    if (!el) return '';
    return isEditableElement(el) ? el.textContent || '' : el.value || '';
  }

  function insertIntoField(el, value, options = {}) {
    if (!el || !el.isConnected) return false;
    try {
      if (isEditableElement(el)) {
        el.textContent = value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (options.focus !== false) el.focus();
        return true;
      }
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : el instanceof HTMLInputElement
            ? HTMLInputElement.prototype
            : null;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
      if (setter) setter.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (options.focus !== false) el.focus();
      return true;
    } catch {
      return false;
    }
  }

  function renderPanel() {
    const panel = state.panel;
    if (!panel) {
      document.getElementById(PANEL_ID)?.remove();
      return;
    }
    const host = panelHost();
    const card = host.shadowRoot.querySelector('.card');
    card.textContent = '';
    card.className = panel.items.some((item) => item.code) ? 'card wide' : 'card';

    const head = document.createElement('div');
    head.className = 'head';
    const titles = document.createElement('div');
    titles.className = 'titles';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = panel.title;
    titles.append(title);
    if (panel.subtitle) {
      const subtitle = document.createElement('div');
      subtitle.className = 'subtitle';
      subtitle.textContent = panel.subtitle;
      titles.append(subtitle);
    }
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'close';
    close.textContent = '×';
    close.title = 'Закрыть';
    close.addEventListener('click', hidePanel);
    head.append(titles, close);

    const body = document.createElement('div');
    body.className = 'body';

    if (panel.loading) {
      const loading = document.createElement('div');
      loading.className = 'loading';
      const spinner = document.createElement('span');
      spinner.className = 'spinner';
      const label = document.createElement('span');
      label.textContent = 'Спрашиваю модель…';
      loading.append(spinner, label);
      body.append(loading);
    }

    if (panel.error) {
      const error = document.createElement('div');
      error.className = 'error';
      error.textContent = panel.error;
      body.append(error);
    }

    for (const item of panel.items) {
      const cardItem = document.createElement('div');
      cardItem.className = 'item';

      if (item.question) {
        const question = document.createElement('div');
        question.className = 'question';
        question.textContent = item.question.length > 220 ? `${item.question.slice(0, 220)}…` : item.question;
        cardItem.append(question);
      }

      const answerText = item.code ? codeForInsert(item.answer) : item.answer;
      const answer = document.createElement('div');
      answer.className = item.code ? 'answer code' : 'answer';
      answer.textContent = answerText;
      cardItem.append(answer);

      if (item.explanation) {
        const explanation = document.createElement('div');
        explanation.className = 'explanation';
        explanation.textContent = item.explanation;
        cardItem.append(explanation);
      }

      if (Number.isFinite(item.confidence)) {
        const meta = document.createElement('div');
        meta.className = 'meta';
        meta.textContent = `Уверенность: ${Math.round(item.confidence * 100)}%`;
        cardItem.append(meta);
      }

      const actions = document.createElement('div');
      actions.className = 'actions';

      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'btn';
      const copyLabel = item.code ? 'Копировать код' : 'Копировать';
      copy.textContent = copyLabel;
      copy.addEventListener('click', async () => {
        const text = item.code
          ? answerText
          : [item.question, item.answer, item.explanation].filter(Boolean).join('\n\n');
        copy.textContent = (await copyText(text)) ? 'Скопировано' : 'Не удалось';
        setTimeout(() => {
          copy.textContent = copyLabel;
        }, 1400);
      });
      actions.append(copy);

      if (item.inputEl) {
        const insert = document.createElement('button');
        insert.type = 'button';
        insert.className = 'btn secondary';
        insert.textContent = 'Вставить в поле';
        insert.addEventListener('click', () => {
          const value = item.code ? codeForInsert(item.answer) : item.answer;
          insert.textContent = insertIntoField(item.inputEl, value) ? 'Вставлено' : 'Поле не найдено';
          setTimeout(() => {
            insert.textContent = 'Вставить в поле';
          }, 1400);
        });
        actions.append(insert);
      }

      cardItem.append(actions);
      body.append(cardItem);
    }

    card.append(head, body);
  }

  /**
   * Show (or update) the floating panel.
   * payload: {title, subtitle, loading, error, items:[{question, answer, explanation, confidence}]}
   */
  function showPanel(payload = {}) {
    const items = (Array.isArray(payload.items) ? payload.items : [])
      .map((item) => {
        const answer = String(item?.answer || '').slice(0, MAX_ANSWER_LENGTH);
        return {
          question: String(item?.question || '').slice(0, 600),
          answer,
          explanation: String(item?.explanation || '').slice(0, 1200),
          confidence: item?.confidence == null || item?.confidence === '' ? null : Number(item.confidence),
          code: Boolean(item?.code) || /```[\w+#.-]*[ \t]*\r?\n/.test(answer),
          inputEl: item?.inputEl && item.inputEl.isConnected ? item.inputEl : null
        };
      })
      .filter((item) => item.answer || item.question);

    state.panel = {
      title: String(payload.title || 'Mini AI').slice(0, 160),
      subtitle: String(payload.subtitle || '').slice(0, 240),
      loading: Boolean(payload.loading),
      error: String(payload.error || '').slice(0, 500),
      items
    };
    renderPanel();
    return { ok: true, items: items.length };
  }

  /**
   * Answers for open-ended tasks. `items` is [{hash, question, answer, explanation,
   * confidence}]; the input element (if any) is resolved from the remembered
   * groups, so the panel can offer "insert into the field".
   */
  function applyOpenAnswers(items = []) {
    const payloads = Array.isArray(items) ? items : [items];
    const resolved = [];
    const failed = [];
    for (const payload of payloads) {
      const group = state.groups.find((candidate) => candidate.hash === payload.hash);
      const answer = String(payload.answer || '').trim();
      if (!answer) {
        failed.push({ hash: payload.hash, reason: 'no_answer' });
        continue;
      }
      resolved.push({
        question: String(payload.question || group?.question || '').slice(0, 600),
        answer,
        explanation: payload.explanation || '',
        confidence: payload.confidence,
        code: Boolean(payload.code) || /```[\w+#.-]*[ \t]*\r?\n/.test(answer),
        inputEl: group?.inputEl || null
      });
    }
    // Auto-fill empty answer fields paired with the task (textarea, input,
    // contenteditable editors). A non-empty field is never overwritten; the
    // panel still offers the "Вставить в поле" button.
    for (const item of resolved) {
      if (!item.inputEl) continue;
      if (String(fieldText(item.inputEl)).trim()) continue;
      const value = item.code ? codeForInsert(item.answer) : item.answer;
      insertIntoField(item.inputEl, value, { focus: false });
    }
    if (resolved.length) {
      showPanel({
        title: resolved.length > 1 ? `Ответы на задания (${resolved.length})` : 'Ответ на задание',
        items: resolved
      });
    }
    return {
      ok: resolved.length > 0,
      applied: resolved.map((item) => ({ question: item.question, answer: item.answer })),
      failed
    };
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

  /** Normalize one applyResults payload into a list of index+text selections. */
  function optionSelections(payload) {
    if (Array.isArray(payload.options) && payload.options.length) {
      return payload.options.map((option) => ({
        optionIndex: option?.index,
        optionText: option?.text
      }));
    }
    if (Array.isArray(payload.optionIndexes) && payload.optionIndexes.length) {
      const texts = Array.isArray(payload.optionTexts) ? payload.optionTexts : [];
      return payload.optionIndexes.map((index, position) => ({
        optionIndex: index,
        optionText: texts[position]
      }));
    }
    return [{ optionIndex: payload.optionIndex, optionText: payload.optionText }];
  }

  /**
   * Apply answers for all groups at once. `items` is a list of
   * {hash, optionIndex, optionText} or, for multiple-answer tasks,
   * {hash, optionIndexes, optionTexts} / {hash, options:[{index,text}]}.
   * Every entry is verified independently, so a stale or mismatched answer can
   * never highlight the wrong option.
   */
  function applyResults(items = []) {
    const payloads = Array.isArray(items) ? items : [items];
    let groups = state.groups;

    if (!groups.length || payloads.some((item) => !groups.some((group) => group.hash === item.hash))) {
      const Extract = extractApi();
      if (!Extract) return { ok: false, applied: [], failed: payloads.map((item) => ({ hash: item.hash, reason: 'stale' })) };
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
      const selections = optionSelections(payload);
      const resolvedOptions = [];
      let failureReason = null;
      for (const selection of selections) {
        const resolved = resolveOption(group, selection);
        if (!resolved.target) {
          failureReason = resolved.reason || 'not_found';
          break;
        }
        resolvedOptions.push(resolved);
      }
      if (failureReason || !resolvedOptions.length) {
        failed.push({ hash: payload.hash, reason: failureReason || 'not_found' });
        continue;
      }

      const indexes = [];
      for (const resolved of resolvedOptions) {
        if (!claimed.includes(resolved.target)) claimed.push(resolved.target);
        if (!indexes.includes(resolved.index)) indexes.push(resolved.index);
      }
      indexes.sort((a, b) => a - b);
      applied.push({
        hash: payload.hash,
        optionIndex: indexes[0],
        optionIndexes: indexes,
        matchedText: optionTextOf(group.optionEls[indexes[0]]),
        matchedTexts: indexes.map((index) => optionTextOf(group.optionEls[index]))
      });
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
    hidePanel();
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
      hashes: state.groups.map((group) => group.hash),
      panel: Boolean(state.panel && document.getElementById(PANEL_ID))
    };
  }

  // Escape closes the panel, but only while it is open, so page shortcuts keep working.
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && state.panel) hidePanel();
    },
    true
  );

  globalThis.__miniAI = {
    analyze,
    applyResults,
    applyOpenAnswers,
    showPanel,
    hidePanel,
    clear,
    getState,
    notify,
    version: '2.10.0'
  };
})();
