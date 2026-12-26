/*
 * Mini AI — generic extraction of a question and its answer options from a page.
 *
 * Runs as a classic content script (no imports). Exposes `globalThis.MiniAiExtract`
 * with a single `extract()` call that returns a plain, serializable description of
 * the best question/option group found on the page, plus DOM references kept aside
 * for highlighting (the caller must strip the `refs` field before messaging).
 *
 * Design notes:
 *  - Read-only: never mutates the page, never reloads it, never attaches handlers.
 *  - Structure-driven: works with radio/checkbox inputs, ARIA radio groups,
 *    <ul>/<ol> lists, button groups and common "question container" markup.
 *  - Scoring: several candidate groups may exist; a small heuristic score picks
 *    the group closest to the viewport centre with sane options.
 */
(() => {
  'use strict';

  if (globalThis.MiniAiExtract) return;

  const MAX_QUESTION_LENGTH = 1200;
  const MAX_OPTION_LENGTH = 400;
  const MIN_OPTIONS = 2;
  const MAX_OPTIONS = 10;
  const MAX_GROUPS = 15;
  const MAX_OPEN_TASKS = 10;
  const OPEN_TASK_MIN_LENGTH = 12;
  const OPEN_TASK_MAX_LENGTH = 900;
  const MAX_TEXT_NODES = 6000;
  const SKIP_CONTEXT =
    'nav, aside, header, footer, [role="navigation"], [role="banner"], [role="contentinfo"], [aria-hidden="true"]';
  const INSTRUCTION_RE =
    /^(выберите|выберите один|выберите все|выберите правильный|отметьте|укажите|select|choose|pick|answer|question\s*\d*)\b[^.!?]{0,140}$/i;
  // Wording of multiple-answer tasks ("выберите все верные", "отметьте
  // несколько", "select all that apply"); checkbox groups are detected too.
  const MULTI_ANSWER_RE =
    /(?:выбер[а-яё]*|отмет[а-яё]*|укаж[а-яё]*|select|choose|pick|mark)[^.!?\n]{0,60}?(?:все|несколько|нескольких|два|три|четыре|пять|all|multiple|several|two|three|more than one)(?![a-zа-яё])|(?:несколько|нескольких)\s+(?:правильн|верн|подходящ|вариант|ответ)|множественн[а-яё]*\s+(?:выбор|ответ)|(?:several|multiple|more than one)\s+(?:correct|right|answers?|options?|choices?)|(?:выбер[а-яё]*|отмет[а-яё]*|укаж[а-яё]*)\s+(?:правильн[а-яё]*|верн[а-яё]*|подходящ[а-яё]*)\s+(?:ответы|варианты)(?![а-яё])|какие\s+из\s+перечисленных|which\s+of\s+the\s+following/i;

  function isMultipleAnswerQuestion(text) {
    return MULTI_ANSWER_RE.test(nrm(text).replace(/\n/g, ' '));
  }

  // A task without answer options: a numbered task, an imperative instruction
  // ("Решите…", "Найдите…") or any block that ends with a question mark.
  const TASK_MARKER_RE =
    /^(?:задани[ея]|задач[аи]|вопрос|упражнени[ея]|тест|task|question|exercise|problem)\s*[№#]?\s*\d+/i;
  // Note: \b is ASCII-only in JS regexes, so Cyrillic word ends use a lookahead.
  const TASK_VERB_RE =
    /^(?:реши(?:те)?|найди(?:те)?|вычисли(?:те)?|определи(?:те)?|объясни(?:те)?|опиши(?:те)?|сравни(?:те)?|докажи(?:те)?|назови(?:те)?|перечисли(?:те)?|составь(?:те)?|установи(?:те)?|вставь(?:те)?|заполни(?:те)?|переведи(?:те)?|раскрой(?:те)?|охарактеризуй(?:те)?|построй(?:те)?|изобрази(?:те)?|запиши(?:те)?|напиши(?:те)?|создай(?:те)?|реализуй(?:те)?|разработай(?:те)?|запрограммируй(?:те)?|оформи(?:те)?|выведи(?:те)?|покажи(?:те)?|приведи(?:те)?|исправь(?:те)?|дополни(?:те)?|перепиши(?:те)?|посчитай(?:те)?|замени(?:те)?|упрости(?:те)?|проверь(?:те)?|сделай(?:те)?|выбери(?:те)?|отметь(?:те)?|укажи(?:те)?|дай(?:те)?|сформулируй(?:те)?|прочитай(?:те)?|проанализируй(?:те)?|solve|find|calculate|explain|describe|compare|prove|list|write|choose|select|define|compute|determine|answer|implement|create|develop|build|code|output|print|fix|refactor)(?![a-zа-яё])/i;
  const INSTRUCTION_ONLY_RE =
    /^(?:выберите|выберите один|выберите все|выберите правильный|отметьте|укажите|select|choose|pick)(?![a-zа-яё])[^.!?]{0,140}$/i;
  const BLOCK_TAGS = 'p, li, dd, dt, blockquote, td, th, h1, h2, h3, h4, h5, h6, div, section, article, label, span';
  const TEXT_INPUT_TYPES = new Set(['text', 'number', 'search', 'email', 'url', 'tel']);
  // Search boxes, login forms and comment fields are never homework tasks.
  const INPUT_META_SKIP_RE =
    /search|поиск|email|e-mail|почт|password|парол|login|логин|phone|телефон|подпис|subscribe|newsletter|коммент|comment|отзыв|review|промокод|promo|никнейм|nickname|username|имя пользователя/i;
  const GENERIC_INPUT_LABEL_RE =
    /^(?:ваш ответ|ответ|введите ответ|напишите ответ|комментарий|сообщение|пространство для эссе|эссе|введите текст|ответьте здесь|reply|your answer|answer|essay|type your answer)$/i;
  const EDITABLE_SELECTOR = '[contenteditable="true"], [contenteditable=""]';

  /** Collapse whitespace and non-breaking spaces. */
  function nrm(value) {
    return String(value == null ? '' : value)
      .replace(/[\u00a0\u2007\u202f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // ---------------------------------------------------------------------------
  // Reading "uncopyable" markup
  //
  // Copy protection on quiz sites is usually CSS (`user-select: none`), blocked
  // contextmenu/copy handlers, or Web Components. None of that affects reading
  // the DOM, and open shadow roots / generated content are traversed below.
  // ---------------------------------------------------------------------------

  let activeRoots = [document];

  /** Document plus every reachable open shadow root. */
  function collectRoots() {
    const roots = [document];
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (!el.shadowRoot) continue;
        roots.push(el.shadowRoot);
        walk(el.shadowRoot);
      }
    };
    try {
      walk(document);
    } catch {
      /* a broken custom element must not break extraction */
    }
    return roots;
  }

  function queryAll(selector) {
    const out = [];
    for (const root of activeRoots) {
      out.push(...root.querySelectorAll(selector));
    }
    return out;
  }

  function findById(id) {
    if (!id) return null;
    for (const root of activeRoots) {
      const el = root.getElementById?.(id) || root.querySelector(`#${CSS.escape(id)}`);
      if (el) return el;
    }
    return null;
  }

  /** parentElement, but also crosses an open shadow boundary via its host. */
  function parentOf(el) {
    if (!el) return null;
    return el.parentElement || (el.parentNode && el.parentNode.host) || null;
  }

  /** Text rendered by CSS ::before / ::after (used by some copy-protected UIs). */
  function generatedText(el) {
    if (!el || !el.isConnected) return '';
    const parts = [];
    for (const pseudo of ['::before', '::after']) {
      let content = '';
      try {
        content = getComputedStyle(el, pseudo).content || '';
      } catch {
        content = '';
      }
      if (!content || content === 'none' || content === 'normal' || content.startsWith('url(')) continue;
      const text = nrm(content.replace(/^["']|["']$/g, ''));
      if (!text || /^[\s.,;:!?'"«»()\-–—]+$/.test(text)) continue;
      parts.push(text);
    }
    return nrm(parts.join(' '));
  }

  function textOf(el) {
    if (!el) return '';
    const own = nrm(el.innerText || el.textContent || '');
    const generated = generatedText(el);
    if (!generated) return own;
    if (own.includes(generated)) return own;
    return nrm(`${own} ${generated}`);
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return false;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
      return false;
    }
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    if (Number.parseFloat(style.opacity) < 0.05) return false;
    return true;
  }

  function inSkippedContext(el) {
    if (!el || typeof el.closest !== 'function') return true;
    return Boolean(el.closest(SKIP_CONTEXT));
  }

  function viewportScore(el) {
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const overlapX = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
    const overlapY = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
    const overlap = overlapX * overlapY;
    const area = Math.max(rect.width * rect.height, 1);
    const ratio = Math.min(1, overlap / area);
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const distance = Math.hypot(cx - vw / 2, cy - vh / 2) / Math.hypot(vw / 2, vh / 2);
    return ratio * 40 + (1 - Math.min(1, distance)) * 12;
  }

  function labelForInput(input) {
    if (input.labels && input.labels.length) return input.labels[0];
    const wrapping = input.closest('label');
    if (wrapping) return wrapping;
    if (input.id) {
      try {
        const explicit = activeRoots
          .map((root) => (root.querySelector ? root.querySelector(`label[for="${CSS.escape(input.id)}"]`) : null))
          .find(Boolean);
        if (explicit) return explicit;
      } catch {
        /* invalid id selector — ignore */
      }
    }
    return input.parentElement;
  }

  function optionText(el) {
    if (!el) return '';
    if (el.matches('input, select, textarea')) {
      const label = labelForInput(el);
      return (
        textOf(label) ||
        nrm(el.getAttribute('aria-label')) ||
        nrm(el.getAttribute('title')) ||
        nrm(el.value)
      );
    }
    const own = textOf(el);
    if (own) return own;

    // Copy-protected UIs sometimes render option text with CSS on a child node.
    const generated = Array.from(el.querySelectorAll('*'))
      .map((child) => generatedText(child))
      .filter(Boolean)
      .join(' ');
    return (
      nrm(generated) ||
      nrm(el.getAttribute('aria-label')) ||
      nrm(el.getAttribute('title')) ||
      nrm(el.querySelector('img[alt]')?.getAttribute('alt'))
    );
  }

  /** Remove list bullets / "а)" / "1." prefixes so the model sees clean text. */
  function commonAncestor(elements) {
    if (!elements.length) return null;
    let node = elements[0];
    for (const el of elements) {
      while (node && !node.contains(el)) node = parentOf(node);
      if (!node) return null;
    }
    return node;
  }

  function closestGroupContainer(elements) {
    const ancestor = commonAncestor(elements);
    if (!ancestor) return null;
    return (
      ancestor.closest('fieldset, [role="radiogroup"], [role="group"], [role="listbox"], form, [data-question], [class*="question"], [class*="quiz"], li, section, article') ||
      ancestor
    );
  }

  function cleanQuestionLines(lines) {
    const kept = [];
    for (const raw of lines) {
      const line = nrm(raw);
      if (line.length < 3) continue;
      if (INSTRUCTION_RE.test(line)) continue;
      kept.push(line);
    }
    return nrm(kept.join(' ')).slice(0, MAX_QUESTION_LENGTH);
  }

  function explicitQuestion(container) {
    if (!container) return '';
    const direct = container.querySelector(':scope > legend, :scope > [class*="question"], :scope > [class*="prompt"], :scope > [class*="title"]');
    if (direct && isVisible(direct)) {
      const value = textOf(direct);
      if (value.length >= 5) return value.slice(0, MAX_QUESTION_LENGTH);
    }
    const labelIds = (container.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    for (const id of labelIds) {
      const el = findById(id);
      if (el && isVisible(el)) {
        const value = textOf(el);
        if (value.length >= 5) return value.slice(0, MAX_QUESTION_LENGTH);
      }
    }
    const ariaLabel = nrm(container.getAttribute('aria-label'));
    if (ariaLabel.length >= 5) return ariaLabel.slice(0, MAX_QUESTION_LENGTH);
    const legend = container.querySelector('legend');
    if (legend && isVisible(legend)) {
      const value = textOf(legend);
      if (value.length >= 5) return value.slice(0, MAX_QUESTION_LENGTH);
    }
    return '';
  }

  /** Everything above the first option inside the container. */
  function textBeforeOptions(container, optionEls) {
    if (!container || !optionEls.length) return '';
    const lines = String(container.innerText || '')
      .split(/\n+/)
      .map(nrm)
      .filter(Boolean);
    if (!lines.length) return '';

    // Inline options can share a line with the question, so search inside the
    // line instead of requiring an exact match.
    const firstOption = nrm(optionText(optionEls[0])).toLowerCase();
    if (!firstOption) return '';

    let cut = -1;
    let prefix = '';
    for (let i = 0; i < lines.length; i += 1) {
      const index = lines[i].toLowerCase().indexOf(firstOption);
      if (index === -1) continue;
      cut = i;
      prefix = cleanQuestionLines([lines[i].slice(0, index)]);
      break;
    }

    if (cut < 0) return '';
    const head = cleanQuestionLines(lines.slice(0, cut));
    const combined = nrm(`${head} ${prefix}`).slice(0, MAX_QUESTION_LENGTH);
    return combined.length >= 8 ? combined : '';
  }

  /** Nearest preceding visible text that is not part of the options. */
  function precedingText(startEl, optionEls) {
    const optionLookup = optionEls.map((option) => optionText(option).toLowerCase()).filter((text) => text.length > 2);
    let el = startEl;
    for (let depth = 0; el && depth < 4; depth += 1) {
      let sibling = el.previousElementSibling;
      for (let hop = 0; sibling && hop < 5; hop += 1) {
        if (isVisible(sibling)) {
          const value = textOf(sibling);
          const containsOption = optionLookup.some((text) => value.toLowerCase().includes(text));
          if (value.length >= 8 && value.length <= 800 && !containsOption) {
            return value.slice(0, MAX_QUESTION_LENGTH);
          }
        }
        sibling = sibling.previousElementSibling;
      }
      el = parentOf(el);
    }
    return '';
  }

  function leftoverQuestion(container, optionTexts) {
    if (!container) return '';
    const optionSet = new Set(optionTexts.map((text) => text.toLowerCase()));
    const lines = String(container.innerText || '')
      .split(/\n+/)
      .map(nrm)
      .filter(Boolean);
    const kept = [];
    for (const line of lines) {
      const lower = line.toLowerCase();
      if (optionSet.has(lower)) continue;
      if (optionTexts.some((text) => text.length > 12 && lower.includes(text.toLowerCase()))) continue;
      kept.push(line);
    }
    return cleanQuestionLines(kept);
  }

  function deriveQuestion(container, optionEls, optionTexts) {
    const explicit = explicitQuestion(container);
    if (explicit) return explicit;

    const before = textBeforeOptions(container, optionEls);
    if (before.length >= 8) return before;

    const fromPreceding = precedingText(container, optionEls);
    if (fromPreceding.length >= 8) return fromPreceding;

    const leftover = leftoverQuestion(container, optionTexts);
    if (leftover.length >= 5) return leftover;

    return '';
  }

  /**
   * Normalize a raw option list into the public shape.
   *
   * Option text is kept verbatim (only whitespace collapsed): marker prefixes
   * such as "а)" are removed later by the matcher, never by the extractor. This
   * keeps the text the model sees, the text the matcher compares and the text of
   * the DOM node identical, and avoids mangling options like "Л. Н. Толстой".
   */
  function buildOptions(rawOptions) {
    const cleaned = [];
    const used = new Set();
    for (const item of rawOptions) {
      const text = nrm(item.text).slice(0, MAX_OPTION_LENGTH);
      if (!text) continue;
      const key = text.toLowerCase();
      if (used.has(key)) continue;
      used.add(key);
      cleaned.push({ text, element: item.element });
      if (cleaned.length >= MAX_OPTIONS) break;
    }
    return cleaned;
  }

  function hashString(input) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i += 1) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
  }

  function makeCandidate({ kind, container, questionEl, optionEls, semanticBonus, multiple = false }) {
    const rawOptions = optionEls
      .filter((el) => el && el.isConnected && isVisible(el))
      .map((el) => ({ element: el, text: optionText(el) }))
      .filter((item) => item.text.length > 0 && item.text.length <= MAX_OPTION_LENGTH);

    if (rawOptions.length < MIN_OPTIONS || rawOptions.length > MAX_OPTIONS) return null;

    const options = buildOptions(rawOptions);
    if (options.length < MIN_OPTIONS) return null;
    if (!container || !container.isConnected) return null;

    const optionTexts = options.map((option) => option.text);
    const question = deriveQuestion(questionEl || container, options.map((o) => o.element), optionTexts);
    if (!question || question.length < 5) return null;

    // A group that merely repeats an option text or an instruction is not a question.
    if (question.length > MAX_QUESTION_LENGTH) return null;

    const containerText = textOf(container);
    let score = 0;
    const count = options.length;
    score += count === 2 ? 40 : count === 3 ? 45 : count === 4 ? 50 : count === 5 ? 48 : count === 6 ? 44 : count === 7 ? 38 : count === 8 ? 32 : 24;
    score += question.length >= 20 && question.length <= 600 ? 20 : 8;
    score += Math.min(20, Math.floor(question.length / 10));
    score += semanticBonus;
    score += viewportScore(container);
    if (containerText.length > 2500) score -= 25;
    if (containerText.length > 6000) score -= 35;
    const longOptions = options.filter((option) => option.text.length > 200).length;
    score -= longOptions * 8;

    const signature = hashString(`${nrm(question)}|${optionTexts.map((t) => t.toLowerCase()).join('|')}`);

    return {
      ok: true,
      kind,
      multiple: Boolean(multiple) || isMultipleAnswerQuestion(question),
      question,
      options: {
        texts: optionTexts,
        elements: options.map((option) => option.element),
      },
      refs: { container, questionEl, optionEls: options.map((option) => option.element) },
      score,
      hash: signature
    };
  }

  // ---------------------------------------------------------------------------
  // Candidate builders
  // ---------------------------------------------------------------------------

  function fromChoiceInputs() {
    const inputs = Array.from(queryAll('input[type="radio"], input[type="checkbox"]')).filter(
      (input) => isVisible(input) && !inSkippedContext(input)
    );
    const groups = new Map();
    for (const input of inputs) {
      const name = input.name || '';
      const key = name ? `name:${name}` : `auto:${inputs.indexOf(input)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(input);
    }
    const candidates = [];
    const covered = new Set();
    const addCandidate = (group, container) => {
      const optionEls = group.map((input) => labelForInput(input)).filter(Boolean);
      if (optionEls.length < MIN_OPTIONS || !container) return;
      const candidate = makeCandidate({
        kind: 'inputs',
        container,
        questionEl: container,
        optionEls,
        semanticBonus: 12 + (container.matches('fieldset') ? 6 : 0),
        multiple: group.some((input) => input.type === 'checkbox')
      });
      if (!candidate) return;
      candidates.push(candidate);
      for (const input of group) covered.add(input);
    };

    for (const group of groups.values()) {
      if (group.length < MIN_OPTIONS) continue;
      addCandidate(group, closestGroupContainer(group));
    }

    // Sites often give every checkbox its own name (or omit names entirely).
    // Group the remaining inputs by their question container so such a set is
    // still offered to the model as one multiple-answer question.
    const orphanGroups = new Map();
    for (const input of inputs) {
      if (covered.has(input)) continue;
      const anchor = labelForInput(input) || input;
      const container =
        anchor.closest(
          'fieldset, [role="radiogroup"], [role="group"], [role="listbox"], form, [data-question], [class*="question"], [class*="quiz"], li, section, article'
        ) || anchor.parentElement;
      if (!container) continue;
      if (!orphanGroups.has(container)) orphanGroups.set(container, []);
      orphanGroups.get(container).push(input);
    }
    for (const group of orphanGroups.values()) {
      if (group.length < MIN_OPTIONS) continue;
      addCandidate(group, closestGroupContainer(group) || group[0].parentElement);
    }
    return candidates;
  }

  function fromRoleGroups() {
    const groups = queryAll('[role="radiogroup"], [role="listbox"], [role="group"]');
    const candidates = [];
    for (const group of groups) {
      if (!isVisible(group) || inSkippedContext(group)) continue;
      const options = Array.from(group.querySelectorAll('[role="radio"], [role="checkbox"], [role="option"], [role="menuitemradio"]')).filter(isVisible);
      if (options.length < MIN_OPTIONS) continue;
      const candidate = makeCandidate({
        kind: 'role',
        container: group,
        questionEl: group,
        optionEls: options,
        semanticBonus: 14,
        multiple:
          group.getAttribute('aria-multiselectable') === 'true' ||
          options.some((option) => option.getAttribute('role') === 'checkbox')
      });
      if (candidate) candidates.push(candidate);
    }
    return candidates;
  }

  function fromLists() {
    const candidates = [];
    const lists = queryAll('ul, ol');
    for (const list of lists) {
      if (!isVisible(list) || inSkippedContext(list)) continue;
      const items = Array.from(list.children).filter((child) => /^(LI)$/.test(child.tagName) && isVisible(child));
      if (items.length < MIN_OPTIONS || items.length > 6) continue;
      const texts = items.map((item) => optionText(item));
      if (texts.some((text) => !text || text.length > 160)) continue;
      if (items.some((item) => item.querySelector('ul, ol'))) continue;
      const container = list.parentElement;
      if (!container) continue;
      const candidate = makeCandidate({
        kind: 'list',
        container,
        questionEl: container,
        optionEls: items,
        semanticBonus: 2
      });
      if (candidate) candidates.push(candidate);
    }
    return candidates;
  }

  function fromButtonGroups() {
    const candidates = [];
    const containers = queryAll('div, section, article, form');
    for (const container of containers) {
      if (!isVisible(container) || inSkippedContext(container)) continue;
      const buttons = Array.from(container.querySelectorAll('button, [role="button"], a.btn, a[class*="answer"], a[class*="option"]')).filter(
        (button) => isVisible(button) && !button.closest(SKIP_CONTEXT)
      );
      if (buttons.length < MIN_OPTIONS || buttons.length > 6) continue;
      // Buttons must be direct-ish children of the same container, not deep inside each option.
      const parents = new Set(buttons.map((button) => button.parentElement));
      if (parents.size > 2) continue;
      const texts = buttons.map((button) => optionText(button));
      if (texts.some((text) => !text || text.length > 160)) continue;
      if (texts.some((text) => /^(далее|дальше|next|назад|back|отправить|submit)$/i.test(text))) continue;
      const candidate = makeCandidate({
        kind: 'buttons',
        container,
        questionEl: container,
        optionEls: buttons,
        semanticBonus: 0
      });
      if (candidate) candidates.push(candidate);
    }
    return candidates;
  }

  function fromHintedContainers() {
    const candidates = [];
    const hinted = queryAll(
      '[data-question], [itemprop="question"], [class*="question"], [class*="quiz"], [class*="test-question"], [class*="exam"]'
    );
    for (const container of hinted) {
      if (!isVisible(container) || inSkippedContext(container)) continue;
      const optionEls = Array.from(
        container.querySelectorAll('label, li, button, [role="radio"], [role="option"], [class*="answer"], [class*="option"]')
      ).filter((el) => {
        if (!isVisible(el)) return false;
        if (el.querySelector('label, li, button, [role="radio"], [role="option"]')) return false;
        const text = optionText(el);
        return text.length > 0 && text.length <= MAX_OPTION_LENGTH;
      });
      if (optionEls.length < MIN_OPTIONS) continue;
      const candidate = makeCandidate({
        kind: 'hint',
        container,
        questionEl: container,
        optionEls,
        semanticBonus: 6
      });
      if (candidate) candidates.push(candidate);
    }
    return candidates;
  }

  // ---------------------------------------------------------------------------
  // Tasks without answer options (open-ended questions, input fields)
  // ---------------------------------------------------------------------------

  function looksLikeTask(text) {
    const value = nrm(text);
    if (value.length < OPEN_TASK_MIN_LENGTH || value.length > OPEN_TASK_MAX_LENGTH) return false;
    if (TASK_MARKER_RE.test(value) || TASK_VERB_RE.test(value)) return true;
    return /\?$/.test(value) && value.length <= 600;
  }

  function openTaskScore(text, el) {
    let score = 10 + viewportScore(el);
    if (TASK_MARKER_RE.test(text)) score += 22;
    if (TASK_VERB_RE.test(text)) score += 14;
    if (/\?$/.test(text)) score += 10;
    if (text.length >= 20 && text.length <= 400) score += 8;
    if (text.length > 600) score -= 12;
    if (el.matches('h1, h2, h3, h4, h5, h6')) score -= 8;
    return score;
  }

  /**
   * Text blocks that may hold a task. Each text node is mapped to its nearest
   * block-level ancestor, so a wrapper with many paragraphs is never mistaken
   * for one giant task.
   */
  function collectTaskBlocks() {
    const blocks = new Set();
    let visited = 0;
    for (const root of activeRoots) {
      let walker;
      try {
        walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
          acceptNode(node) {
            const parent = node.parentElement;
            if (!parent) return NodeFilter.FILTER_REJECT;
            if (
              parent.closest(
                'script, style, noscript, template, svg, canvas, textarea, select, option, [contenteditable="true"], [contenteditable=""]'
              )
            ) {
              return NodeFilter.FILTER_REJECT;
            }
            return nrm(node.nodeValue).length >= 6 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
          }
        });
      } catch {
        continue;
      }
      while (walker.nextNode()) {
        visited += 1;
        if (visited > MAX_TEXT_NODES) break;
        let el = walker.currentNode.parentElement;
        while (el && el !== root && !el.matches(BLOCK_TAGS)) el = parentOf(el);
        if (el && el !== root) blocks.add(el);
      }
      if (visited > MAX_TEXT_NODES) break;
    }
    return Array.from(blocks);
  }

  function choiceExclusions(choiceGroups) {
    return {
      questions: choiceGroups.map((group) => nrm(group.question).toLowerCase()).filter(Boolean),
      containers: choiceGroups.map((group) => group.refs.container).filter(Boolean),
      optionEls: choiceGroups.flatMap((group) => group.refs.optionEls || [])
    };
  }

  function belongsToChoiceGroup(text, el, exclusions) {
    const key = nrm(text).toLowerCase();
    if (exclusions.questions.some((question) => key === question || key.includes(question) || question.includes(key))) {
      return true;
    }
    if (exclusions.containers.some((container) => container === el || container.contains(el) || el.contains(container))) {
      return true;
    }
    return exclusions.optionEls.some((option) => option === el || el.contains(option));
  }

  function fromOpenTasks(choiceGroups) {
    const exclusions = choiceExclusions(choiceGroups);
    const candidates = [];
    const seen = new Set();
    for (const block of collectTaskBlocks()) {
      if (!isVisible(block) || inSkippedContext(block)) continue;
      if (block.closest('a, button')) continue;
      // Labels tied to a form control are handled by fromTextInputs().
      if (block.matches('label') && (block.control || block.hasAttribute('for'))) continue;
      // Blocks with form controls are handled by fromTextInputs().
      if (block.querySelector('input:not([type="hidden"]), textarea, select, [contenteditable="true"], [contenteditable=""]')) continue;
      const text = textOf(block);
      if (!looksLikeTask(text)) continue;
      if (INSTRUCTION_ONLY_RE.test(text) && !text.includes('?')) continue;
      if (belongsToChoiceGroup(text, block, exclusions)) continue;
      const key = nrm(text).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        ok: true,
        kind: 'open',
        question: text.slice(0, MAX_QUESTION_LENGTH),
        options: { texts: [], elements: [] },
        refs: { container: block, questionEl: block, optionEls: [] },
        score: openTaskScore(text, block),
        hash: hashString(`open|${key}`)
      });
    }
    return candidates;
  }

  function questionForInput(input, container) {
    const wrapping = (input.labels && input.labels[0]) || input.closest('label');
    if (wrapping && wrapping !== container) {
      const value = textOf(wrapping);
      if (value.length >= OPEN_TASK_MIN_LENGTH && !GENERIC_INPUT_LABEL_RE.test(value) && looksLikeTask(value)) {
        return value;
      }
    }

    const before = precedingText(input, []);
    if (before && looksLikeTask(before)) return before;

    const explicit = explicitQuestion(container);
    if (explicit && looksLikeTask(explicit)) return explicit;

    let text = textOf(container);
    const placeholder = nrm(input.getAttribute('placeholder') || input.getAttribute('data-placeholder'));
    if (placeholder) text = text.replace(placeholder, ' ');
    const own = nrm(input.value != null ? input.value : input.textContent);
    if (own.length >= 3) text = text.replace(own, ' ');
    const cleaned = nrm(text);
    if (cleaned.length > OPEN_TASK_MAX_LENGTH) return '';
    return looksLikeTask(cleaned) ? cleaned : '';
  }

  function fromTextInputs(choiceGroups) {
    const exclusions = choiceExclusions(choiceGroups);
    const inputs = queryAll(`textarea, input, ${EDITABLE_SELECTOR}`).filter((input) => {
      if (!input.isConnected || !isVisible(input) || inSkippedContext(input)) return false;
      if (input.disabled || input.readOnly) return false;
      if (input.matches(EDITABLE_SELECTOR)) {
        // Only the outermost editable region is a single answer field.
        const editable = input.closest(EDITABLE_SELECTOR);
        return editable === input && !input.closest('textarea, select');
      }
      if (input.tagName === 'TEXTAREA') return true;
      const type = String(input.getAttribute('type') || 'text').toLowerCase();
      return TEXT_INPUT_TYPES.has(type);
    });

    const candidates = [];
    const usedContainers = new Set();
    for (const input of inputs) {
      if (String(input.getAttribute('type') || '').toLowerCase() === 'search') continue;
      const meta = [
        input.name || '',
        input.id || '',
        input.getAttribute('placeholder') || '',
        input.getAttribute('data-placeholder') || '',
        input.getAttribute('aria-label') || ''
      ].join(' ');
      if (INPUT_META_SKIP_RE.test(meta)) continue;

      const container =
        input.closest('form, [data-question], [class*="question"], [class*="task"], [class*="exercise"], fieldset, li, section, article') ||
        input.parentElement;
      if (!container || usedContainers.has(container)) continue;

      const question = questionForInput(input, container);
      if (!question) continue;
      if (belongsToChoiceGroup(question, container, exclusions)) continue;

      usedContainers.add(container);
      const key = nrm(question).toLowerCase();
      candidates.push({
        ok: true,
        kind: 'input',
        question: question.slice(0, MAX_QUESTION_LENGTH),
        options: { texts: [], elements: [] },
        refs: { container, questionEl: null, optionEls: [], inputEl: input },
        score: openTaskScore(question, container) + 4,
        hash: hashString(`input|${key}`)
      });
    }
    return candidates;
  }

  function runBuilders() {
    const builders = [fromChoiceInputs, fromRoleGroups, fromLists, fromButtonGroups, fromHintedContainers];
    const candidates = [];
    for (const builder of builders) {
      try {
        const result = builder();
        for (const candidate of result) candidates.push(candidate);
      } catch {
        /* a broken builder must never break extraction */
      }
    }
    return candidates;
  }

  function dedupe(candidates) {
    const bySignature = new Map();
    for (const candidate of candidates) {
      const existing = bySignature.get(candidate.hash);
      if (!existing || existing.score < candidate.score) bySignature.set(candidate.hash, candidate);
    }
    return Array.from(bySignature.values());
  }

  /** Diagnostics for the "nothing found" case. */
  function readPageHints() {
    const optionLike = queryAll(
      'input[type="radio"], input[type="checkbox"], [role="radio"], [role="option"]'
    ).length;
    const headings = queryAll('h1, h2, h3, h4, legend, [class*="question"]');
    let headingText = '';
    for (const heading of headings) {
      if (!isVisible(heading) || inSkippedContext(heading)) continue;
      const text = textOf(heading);
      if (text.length >= 5) {
        headingText = text.slice(0, 200);
        break;
      }
    }
    return { optionLike, headingText };
  }

  /**
   * Pick every independent question group on the page.
   *
   * Overlap is measured by option element identity, not by text: a page full of
   * "Да/Нет" questions keeps every group, while a wrapper containing the same
   * elements as several inner groups is rejected.
   */
  function selectGroups(candidates) {
    const sorted = candidates.slice().sort((a, b) => b.score - a.score);
    const selected = [];
    const claimedEls = new Set();
    const questions = [];

    for (const candidate of sorted) {
      if (selected.length >= MAX_GROUPS) break;
      const elements = candidate.refs.optionEls;
      if (!elements.length) continue;

      let overlap = 0;
      for (const el of elements) if (claimedEls.has(el)) overlap += 1;
      if (overlap > 0 && overlap / elements.length >= 0.5) continue;

      const question = nrm(candidate.question).toLowerCase();
      if (questions.some((seen) => seen.includes(question) || question.includes(seen))) continue;

      selected.push(candidate);
      questions.push(question);
      for (const el of elements) claimedEls.add(el);
    }

    return selected;
  }

  function extract() {
    activeRoots = collectRoots();
    const candidates = dedupe(runBuilders()).sort((a, b) => b.score - a.score);
    const choiceGroups = selectGroups(candidates);

    // Open-ended tasks never replace choice groups: they only fill the
    // remaining slots (and are skipped when they duplicate a choice question).
    let openGroups = [];
    try {
      const openCandidates = [...fromOpenTasks(choiceGroups), ...fromTextInputs(choiceGroups)].sort((a, b) => {
        // A field paired with the same task text is more useful than the bare
        // text block: the answer can be inserted directly into it.
        const inputDelta = Number(Boolean(b.refs.inputEl)) - Number(Boolean(a.refs.inputEl));
        return inputDelta || b.score - a.score;
      });
      const room = Math.min(MAX_OPEN_TASKS, MAX_GROUPS - choiceGroups.length);
      const choiceKeys = new Set(choiceGroups.map((group) => nrm(group.question).toLowerCase()));
      const indexByKey = new Map();
      for (const candidate of openCandidates) {
        const key = nrm(candidate.question).toLowerCase();
        if (choiceKeys.has(key)) continue;
        if (indexByKey.has(key)) {
          const index = indexByKey.get(key);
          if (candidate.refs.inputEl && !openGroups[index].refs.inputEl) openGroups[index] = candidate;
          continue;
        }
        if (openGroups.length >= room) break;
        indexByKey.set(key, openGroups.length);
        openGroups.push(candidate);
      }
    } catch {
      openGroups = [];
    }

    const groups = [...choiceGroups, ...openGroups];
    if (groups.length) {
      return {
        ok: true,
        groups: groups.map((group) => ({
          question: group.question,
          options: group.options.texts.map((text, index) => ({ index, text })),
          refs: group.refs,
          score: Math.round(group.score),
          kind: group.kind,
          multiple: Boolean(group.multiple),
          input: Boolean(group.refs.inputEl),
          hash: group.hash
        })),
        groupCount: groups.length,
        choiceCount: choiceGroups.length,
        openCount: openGroups.length,
        candidateCount: candidates.length
      };
    }

    const hints = readPageHints();
    return {
      ok: false,
      reason: 'not_found',
      hints,
      score: 0
    };
  }

  globalThis.MiniAiExtract = {
    extract,
    normalize: nrm,
    hashString,
    optionTextOf: optionText,
    version: '2.10.1'
  };
})();
