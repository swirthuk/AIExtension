/*
 * End-to-end test harness: loads the real extension (Manifest V3) into Chrome,
 * drives the production analysis flow over the DevTools Protocol and checks the
 * resulting highlight on a set of page structures.
 *
 * CDP cannot click the browser toolbar, so the harness calls the same background
 * entry point the toolbar click calls (`__miniAiRunForTab`). To stand in for the
 * user gesture that grants `activeTab`, the temporary copy of the manifest gets a
 * host permission for the local fixture server only.
 *
 * Run: node test/e2e.mjs
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

import { EXT_DIR, buildTempExtension } from './build-ext.mjs';

const CHROME = process.env.MINI_AI_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const ROOT = path.resolve('.');
const PROFILE_DIR = path.join(ROOT, 'test', '.chrome-profile');
const FIXTURES = path.join(ROOT, 'test', 'fixtures');

const results = [];
let failures = 0;
let chrome = null;
let server = null;
let cdp = null;
let swSession = null;
let baseUrl = '';

function check(name, fn) {
  return (async () => {
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`PASS  ${name}`);
    } catch (error) {
      failures += 1;
      results.push({ name, ok: false, error });
      console.log(`FAIL  ${name}\n      ${error?.message || error}`);
    }
  })();
}

// ---------------------------------------------------------------------------
// Minimal CDP client
// ---------------------------------------------------------------------------

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
        else resolve(message.result);
        return;
      }
      if (message.method) {
        for (const listener of this.listeners) listener(message);
      }
    });
  }

  send(method, params = {}, sessionId) {
    this.id += 1;
    const id = this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  onEvent(listener) {
    this.listeners.push(listener);
  }

  close() {
    this.ws.close();
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function evaluate(sessionId, expression) {
  const result = await cdp.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true, userGesture: true },
    sessionId
  );
  if (result.exceptionDetails) {
    throw new Error(`page exception: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
  }
  return result.result?.value;
}

async function swEval(expression) {
  return evaluate(swSession, expression);
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        const file = path.join(FIXTURES, path.basename(url.pathname));
        if (!file.startsWith(FIXTURES)) {
          res.writeHead(403).end();
          return;
        }
        const data = await fs.readFile(file);
        const type = file.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8';
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
        res.end(data);
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}

async function launchChrome() {
  await fs.rm(PROFILE_DIR, { recursive: true, force: true });
  await fs.mkdir(PROFILE_DIR, { recursive: true });

  chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${PROFILE_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--disable-sync',
      '--mute-audio',
      '--enable-unsafe-extension-debugging',
      '--window-size=1280,900',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  let portFile = '';
  for (let i = 0; i < 150; i += 1) {
    try {
      portFile = await fs.readFile(path.join(PROFILE_DIR, 'DevToolsActivePort'), 'utf8');
      break;
    } catch {
      await sleep(200);
    }
  }
  if (!portFile) throw new Error('Chrome did not expose a debugging port');
  const [port, wsPath] = portFile.trim().split('\n');

  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', () => reject(new Error('CDP websocket failed')));
  });
  cdp = new Cdp(ws);

  // Branded Chrome refuses --load-extension; the CDP Extensions domain is the
  // supported route for unpacked extensions in headless Chrome.
  const loaded = await cdp.send('Extensions.loadUnpacked', { path: EXT_DIR });
  if (!loaded?.id) throw new Error('Extensions.loadUnpacked did not return an extension id');
  console.log(`loaded unpacked extension ${loaded.id}`);

  // Find the extension service worker by the id returned from loadUnpacked.
  // Matching by manifest name would break whenever the visible extension name
  // is changed (for example while testing a different design).
  let swTargetId = null;
  for (let attempt = 0; attempt < 60 && !swTargetId; attempt += 1) {
    const { targetInfos } = await cdp.send('Target.getTargets');
    for (const target of targetInfos.filter((info) => info.type === 'service_worker')) {
      let sessionId = null;
      try {
        if (new URL(target.url).host !== loaded.id) continue;
        ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
        // A freshly registered worker can exist for a moment before its
        // extension APIs are injected, so retry until runtime is reachable.
        const ready = await evaluate(sessionId, 'Boolean(globalThis.chrome?.runtime?.id)');
        if (!ready) throw new Error('service worker is not ready yet');
        swTargetId = target.targetId;
        swSession = sessionId;
        break;
      } catch {
        if (sessionId) await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
        /* target went away */
      }
    }
    if (!swTargetId) await sleep(250);
  }
  if (!swTargetId) throw new Error('Mini AI service worker not found — extension failed to load');
  return loaded.id;
}

async function installStub() {
  await swEval(`
    (async () => {
      self.__stub = { answer: '', answers: null, confidence: 0.9, raw: null, rawSequence: null, fail: false, failFromCall: 0, delay: 0, calls: 0, visionCalls: 0, lastImage: '', lastUrl: '', lastSystem: '', lastHeaders: null, lastBody: null, lastSignal: null, vision: null };
      self.fetch = async function (url, init) {
        const urlText = String(url);
        const isGemini = urlText.includes('generativelanguage.googleapis.com');
        self.__stub.calls += 1;
        self.__stub.lastUrl = urlText;
        self.__stub.lastHeaders = init.headers || {};
        self.__stub.lastSignal = init.signal || null;
        let body = {};
        try {
          body = JSON.parse(init.body);
        } catch {}
        self.__stub.lastBody = body;
        self.__stub.lastSystem = isGemini
          ? body.systemInstruction?.parts?.[0]?.text || ''
          : body.messages?.[0]?.content || '';
        if (self.__stub.delay) await new Promise((r) => setTimeout(r, self.__stub.delay));
        const envelope = (content) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200, headers: { 'content-type': 'application/json' }
        });
        const reply = (content) => isGemini
          ? new Response(JSON.stringify({
              candidates: [{ content: { parts: [{ text: content }] }, finishReason: 'STOP' }]
            }), { status: 200, headers: { 'content-type': 'application/json' } })
          : envelope(content);
        if (self.__stub.fail || (self.__stub.failFromCall && self.__stub.calls >= self.__stub.failFromCall)) {
          return new Response(JSON.stringify({ error: { message: 'upstream failure' } }), {
            status: 500, headers: { 'content-type': 'application/json' }
          });
        }
        if (Array.isArray(self.__stub.rawSequence) && self.__stub.rawSequence.length) {
          return reply(self.__stub.rawSequence.shift());
        }
        if (self.__stub.raw !== null) return reply(self.__stub.raw);

        let payload = {};
        try {
          let content;
          if (isGemini) {
            content = body.contents?.[0]?.parts?.[0]?.text || '';
          } else {
            content = body.messages[1].content;
            if (Array.isArray(content)) {
              self.__stub.visionCalls += 1;
              const image = content.find((part) => part.type === 'image_url');
              self.__stub.lastImage = image?.image_url?.url || '';
              const vision = self.__stub.vision || [
                { n: 1, question: 'Столица Японии?', answer: 'Токио', confidence: 0.9, explanation: 'vision stub' }
              ];
              return reply(JSON.stringify({ answers: vision }));
            }
          }
          try {
            payload = JSON.parse(content);
          } catch {
            payload = JSON.parse(content.slice(content.lastIndexOf('\\n\\n') + 2));
          }
        } catch {}

        if (payload.text !== undefined) {
          return reply(JSON.stringify({
            answer: self.__stub.answer || 'Ответ на выделение',
            explanation: self.__stub.selectionExplanation || 'проверка',
            confidence: self.__stub.confidence
          }));
        }

        if (Array.isArray(payload.tasks)) {
          const openAnswers = payload.tasks.map((task) => {
            let answer = self.__stub.answer || ('Ответ ' + task.n);
            if (self.__stub.answers) {
              const key = Object.keys(self.__stub.answers).find((token) => task.task.includes(token));
              if (key) answer = self.__stub.answers[key];
            }
            return { n: task.n, answer, confidence: self.__stub.confidence, explanation: 'проверка' };
          });
          return reply(JSON.stringify({ answers: openAnswers }));
        }

        const answers = (payload.questions || []).map((question) => {
          let answer = self.__stub.answer;
          const extra = {};
          if (self.__stub.answers) {
            const key = Object.keys(self.__stub.answers).find((token) => question.question.includes(token));
            if (key) {
              const value = self.__stub.answers[key];
              if (Array.isArray(value)) {
                answer = '';
                extra.answers = value;
              } else if (value && typeof value === 'object') {
                Object.assign(extra, value);
              } else {
                answer = value;
              }
            }
          }
          return { n: question.n, answer, ...extra, confidence: self.__stub.confidence, explanation: 'проверка' };
        });
        return reply(JSON.stringify({ answers }));
      };
      await chrome.storage.local.set({
        mini_ai_settings_v2: {
          provider: 'deepseek', apiKey: 'test-key', model: 'deepseek-flash',
          baseUrl: 'https://api.deepseek.com', geminiApiKey: '', geminiModel: 'gemini-2.5-flash',
          groqApiKey: '', groqModel: 'llama-3.3-70b-versatile',
          temperature: 0.2, maxTokens: 512,
          thinking: false, visionFallback: false, timeoutMs: 15000, theme: 'graphite', extraInstruction: ''
        }
      });
      return 'ok';
    })()
  `);
}

async function setStub(patch) {
  await swEval(`(async () => {
    self.__stub = { answer: '', answers: null, confidence: 0.9, raw: null, rawSequence: null, fail: false, failFromCall: 0, delay: 0, calls: 0, visionCalls: 0, lastImage: '', lastUrl: '', lastSystem: '', lastHeaders: null, lastBody: null, lastSignal: null, vision: null };
    Object.assign(self.__stub, ${JSON.stringify(patch)});
    await chrome.storage.session.clear();
    return 'ok';
  })()`);
}

// ---------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------

async function openPage(url) {
  const { targetId } = await cdp.send('Target.createTarget', { url });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId);
  const consoleErrors = [];
  cdp.onEvent((message) => {
    if (message.sessionId === sessionId) {
      if (message.method === 'Runtime.exceptionThrown') {
        consoleErrors.push(message.params.exceptionDetails?.exception?.description || 'exception');
      }
      if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
        consoleErrors.push(message.params.entry.text);
      }
    }
  });
  for (let i = 0; i < 100; i += 1) {
    const ready = await evaluate(sessionId, 'document.readyState').catch(() => 'loading');
    if (ready === 'complete') break;
    await sleep(100);
  }
  let tabId = null;
  for (let attempt = 0; attempt < 30 && tabId == null; attempt += 1) {
    tabId = await swEval(`chrome.tabs.query({}).then(ts => {
      const tab = ts.find(t => t.url && t.url === ${JSON.stringify(url)});
      return tab ? tab.id : null;
    })`);
    if (tabId == null) await sleep(100);
  }
  if (tabId == null) throw new Error(`tab not found for ${url}`);
  return { sessionId, targetId, tabId, consoleErrors };
}

async function closePage(page) {
  await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
}

function runAnalysis(tabId, options = {}) {
  return swEval(`self.__miniAiRunForTab({ id: ${tabId} }, ${JSON.stringify(options)})`);
}

async function pageSnapshot(page) {
  return evaluate(
    page.sessionId,
    `(() => {
      const bodyText = document.body ? document.body.innerText : '';
      const deepHighlights = () => {
        const out = [];
        const walk = (root) => {
          for (const el of root.querySelectorAll('*')) {
            if (el.hasAttribute('data-mini-ai-highlight')) out.push(el);
            if (el.shadowRoot) walk(el.shadowRoot);
          }
        };
        walk(document);
        return out;
      };
      const elements = deepHighlights();
      return {
        bodyText,
        scrollHeight: document.documentElement.scrollHeight,
        highlightCount: elements.length,
        highlighted: elements.map((el) => ({
          text: (el.innerText || '').trim().replace(/\\s+/g, ' '),
          correct: el.getAttribute('data-correct') === '1',
          className: el.className,
          background: getComputedStyle(el).backgroundColor,
          shadow: getComputedStyle(el).boxShadow,
          tag: el.tagName
        })),
        notice: Boolean(document.getElementById('mini-ai-notice-host')),
        noticeText: (() => {
          const host = document.getElementById('mini-ai-notice-host');
          return host && host.shadowRoot ? host.shadowRoot.textContent : '';
        })(),
        panel: Boolean(document.getElementById('mini-ai-panel-host')),
        panelText: (() => {
          const host = document.getElementById('mini-ai-panel-host');
          return host && host.shadowRoot ? host.shadowRoot.textContent : '';
        })(),
        panelCode: (() => {
          const host = document.getElementById('mini-ai-panel-host');
          return Boolean(host && host.shadowRoot && host.shadowRoot.querySelector('.answer.code'));
        })(),
        injectedNodes: document.querySelectorAll('[class*="mini-ai"]').length
      };
    })()`
  );
}

async function iframeSnapshot(page) {
  return evaluate(
    page.sessionId,
    `(() => {
      const frame = document.querySelector('iframe');
      const doc = frame && frame.contentDocument;
      if (!doc) return { ok: false };
      const els = [...doc.querySelectorAll('[data-mini-ai-highlight]')];
      return { ok: true, count: els.length, correct: els.map((el) => el.getAttribute('data-correct') === '1'),
               text: els.map((el) => (el.innerText || '').trim()) };
    })()`
  );
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

const STRUCTURES = [
  { file: 'radio-labels.html', answer: 'Волга', label: 'radio + label' },
  { file: 'fieldset-legend.html', answer: 'HyperText Transfer Protocol', label: 'fieldset + legend' },
  { file: 'aria-radiogroup.html', answer: 'Л. Н. Толстой', label: 'ARIA radiogroup' },
  { file: 'list-options.html', answer: '29', label: 'ul/li options' },
  { file: 'button-options.html', answer: 'Канберра', label: 'button options' },
  { file: 'custom-markup.html', answer: 'Азот', label: 'custom class markup' },
  { file: 'dynamic.html', answer: '8', label: 'dynamically loaded question', waitFor: '#root [data-correct]' },
  { file: 'multiple-questions.html', answer: 'Вода', label: 'multiple questions (one hidden)' }
];

async function runStructureScenario(scenario) {
  const url = `${baseUrl}/${scenario.file}`;
  const page = await openPage(url);
  try {
    if (scenario.waitFor) {
      for (let i = 0; i < 50; i += 1) {
        if (await evaluate(page.sessionId, `Boolean(document.querySelector(${JSON.stringify(scenario.waitFor)}))`)) break;
        await sleep(100);
      }
    }
    await setStub({ answer: scenario.answer, confidence: 0.92, raw: null, fail: false, delay: 0, calls: 0 });
    const before = await pageSnapshot(page);
    const result = await runAnalysis(page.tabId, { force: true });
    const after = await pageSnapshot(page);

    assert.equal(result.status, 'highlighted', `unexpected status: ${JSON.stringify(result)}`);
    assert.equal(after.highlightCount, 1, `expected exactly one highlight, got ${after.highlightCount}`);
    assert.equal(after.highlighted[0].correct, true, `wrong option highlighted: "${after.highlighted[0].text}"`);
    assert.match(after.highlighted[0].background, /rgba?\(99, 102, 241/, 'highlight background missing');
    assert.notEqual(after.highlighted[0].shadow, 'none', 'highlight border missing');
    assert.equal(after.bodyText, before.bodyText, 'page text changed by the extension');
    assert.equal(after.scrollHeight, before.scrollHeight, 'page layout shifted');
    assert.equal(after.notice, false, 'unexpected error notice on success');
  } finally {
    await closePage(page);
  }
}

async function main() {
  await buildTempExtension();
  await startServer();
  const extensionId = await launchChrome();
  await installStub();
  console.log(`extension ${extensionId} loaded, fixtures at ${baseUrl}\n`);

  for (const scenario of STRUCTURES) {
    await check(`structure: ${scenario.label}`, () => runStructureScenario(scenario));
  }

  await check('multiple-answer checkbox question -> every correct option is highlighted', async () => {
    const page = await openPage(`${baseUrl}/multi-answer.html`);
    try {
      await setStub({
        confidence: 0.92,
        answers: { 'Какие из перечисленных': ['Москва', 'Казань'] }
      });
      const before = await pageSnapshot(page);
      const result = await runAnalysis(page.tabId, { force: true });
      const after = await pageSnapshot(page);

      assert.equal(result.status, 'highlighted', JSON.stringify(result));
      assert.equal(result.highlighted, 1, JSON.stringify(result));
      assert.equal(after.highlightCount, 2, `expected two highlights, got ${after.highlightCount}`);
      assert.equal(after.highlighted.filter((entry) => entry.correct).length, 2, 'a wrong option was highlighted');
      assert.deepEqual(
        after.highlighted.map((entry) => entry.text).sort(),
        ['Казань', 'Москва']
      );
      for (const entry of after.highlighted) {
        assert.match(entry.background, /rgba?\(99, 102, 241/, 'highlight background missing');
        assert.notEqual(entry.shadow, 'none', 'highlight border missing');
      }
      assert.equal(after.bodyText, before.bodyText, 'page text changed by the extension');
      assert.equal(after.scrollHeight, before.scrollHeight, 'page layout shifted');
      assert.equal(after.notice, false, 'unexpected error notice on success');
      assert.equal(await swEval('self.__stub.calls'), 1);

      const payloadInfo = await swEval(`(() => {
        const content = self.__stub.lastBody.messages[1].content;
        return JSON.parse(content.slice(content.lastIndexOf('\\n\\n') + 2));
      })()`);
      assert.equal(payloadInfo.questions[0].multiple, true, 'request did not mark the question as multiple-answer');

      const cached = await runAnalysis(page.tabId, { force: true });
      const cachedAfter = await pageSnapshot(page);
      assert.equal(cached.status, 'highlighted', JSON.stringify(cached));
      assert.equal(cached.cached, true, 'multi-answer result was not served from cache');
      assert.equal(cachedAfter.highlightCount, 2, 'cached multi-answer did not highlight both options');
      assert.equal(cachedAfter.highlighted.filter((entry) => entry.correct).length, 2);
      assert.equal(await swEval('self.__stub.calls'), 1, 'cached multi-answer triggered a new request');
    } finally {
      await closePage(page);
    }
  });

  await check('multiple visible questions -> every answer is highlighted in one request', async () => {
    const page = await openPage(`${baseUrl}/multi-visible.html`);
    try {
      await setStub({
        confidence: 0.9,
        answers: {
          'Сколько планет': '8',
          'Столица Франции': 'Париж',
          'Кто написал роман': 'Л. Н. Толстой'
        }
      });
      const before = await pageSnapshot(page);
      const result = await runAnalysis(page.tabId, { force: true });
      const after = await pageSnapshot(page);

      assert.equal(result.status, 'highlighted', JSON.stringify(result));
      assert.equal(result.highlighted, 3, JSON.stringify(result));
      assert.equal(after.highlightCount, 3, `expected three highlights, got ${after.highlightCount}`);
      assert.equal(after.highlighted.filter((entry) => entry.correct).length, 3, 'a wrong option was highlighted');
      assert.equal(after.bodyText, before.bodyText, 'page text changed by the extension');
      assert.equal(after.scrollHeight, before.scrollHeight, 'page layout shifted');
      assert.equal(await swEval('self.__stub.calls'), 1, 'questions were not batched into a single request');
    } finally {
      await closePage(page);
    }
  });

  await check('fifteen questions -> every answer is highlighted in two batched requests', async () => {
    const page = await openPage(`${baseUrl}/multi-15.html`);
    try {
      const texts = ['Да', 'Нет', 'Затрудняюсь ответить'];
      const answers = {};
      for (let n = 1; n <= 15; n += 1) answers[`Вопрос ${n}.`] = texts[(n - 1) % 3];
      await setStub({ confidence: 0.9, answers });

      const before = await pageSnapshot(page);
      const result = await runAnalysis(page.tabId, { force: true });
      const after = await pageSnapshot(page);

      assert.equal(result.status, 'highlighted', JSON.stringify(result));
      assert.equal(result.total, 15, JSON.stringify(result));
      assert.equal(result.highlighted, 15, JSON.stringify(result));
      assert.equal(after.highlightCount, 15, `expected 15 highlights, got ${after.highlightCount}`);
      assert.equal(after.highlighted.filter((entry) => entry.correct).length, 15, 'a wrong option was highlighted');
      assert.equal(after.bodyText, before.bodyText, 'page text changed by the extension');
      assert.equal(after.scrollHeight, before.scrollHeight, 'page layout shifted');
      assert.equal(await swEval('self.__stub.calls'), 2, '15 questions should be sent in two chunks');
    } finally {
      await closePage(page);
    }
  });

  await check('a failed chunk still highlights the answers that arrived', async () => {
    const page = await openPage(`${baseUrl}/multi-15.html`);
    try {
      const texts = ['Да', 'Нет', 'Затрудняюсь ответить'];
      const answers = {};
      for (let n = 1; n <= 15; n += 1) answers[`Вопрос ${n}.`] = texts[(n - 1) % 3];
      await setStub({ confidence: 0.9, answers, failFromCall: 2 });

      const result = await runAnalysis(page.tabId, { force: true });
      const after = await pageSnapshot(page);

      assert.equal(result.status, 'highlighted', JSON.stringify(result));
      assert.ok(result.highlighted > 0 && result.highlighted < 15, JSON.stringify(result));
      assert.equal(after.highlightCount, result.highlighted);
      assert.equal(after.highlighted.filter((entry) => entry.correct).length, result.highlighted);
      assert.ok(result.failed.length >= 1, 'failed chunk was not reported');
    } finally {
      await closePage(page);
    }
  });

  await check('copy-protected text: shadow DOM, CSS content and blocked copy', async () => {
    const page = await openPage(`${baseUrl}/protected-text.html`);
    try {
      await setStub({
        confidence: 0.9,
        answers: {
          'Столица Японии': 'Токио',
          'Сколько будет 2 + 2': '4',
          'Выберите месяц': 'Январь'
        }
      });
      const before = await pageSnapshot(page);
      const result = await runAnalysis(page.tabId, { force: true });
      const after = await pageSnapshot(page);


      assert.equal(result.status, 'highlighted', JSON.stringify(result));
      assert.equal(result.highlighted, 3, JSON.stringify(result));
      assert.equal(after.highlightCount, 3, `expected three highlights, got ${after.highlightCount}`);
      assert.equal(after.highlighted.filter((entry) => entry.correct).length, 3, 'a wrong option was highlighted');
      assert.equal(after.bodyText, before.bodyText, 'page text changed by the extension');
      assert.equal(after.scrollHeight, before.scrollHeight, 'page layout shifted');
      assert.equal(await swEval('self.__stub.calls'), 1, 'questions should be batched');
    } finally {
      await closePage(page);
    }
  });

  await check('canvas-only text is read through the vision fallback', async () => {
    const page = await openPage(`${baseUrl}/canvas-question.html`);
    const setVision = (enabled) =>
      swEval(`(async () => {
        const key = 'mini_ai_settings_v2';
        const data = await chrome.storage.local.get(key);
        const settings = data[key];
        settings.visionFallback = ${enabled ? 'true' : 'false'};
        await chrome.storage.local.set({ [key]: settings });
        return 'ok';
      })()`);
    try {
      await setStub({});
      await setVision(true);

      const result = await runAnalysis(page.tabId, { force: true });
      const snapshot = await pageSnapshot(page);

      assert.equal(result.status, 'vision', JSON.stringify(result));
      assert.equal(result.total, 1);
      assert.equal(result.answers[0].answer, 'Токио');
      assert.equal(await swEval('self.__stub.visionCalls'), 1, 'screenshot was not sent to the vision model');
      assert.match(await swEval('self.__stub.lastImage'), /^data:image\/jpeg;base64,/);
      assert.equal(snapshot.highlightCount, 0, 'nothing to highlight on a canvas page');
      assert.equal(snapshot.panel, true, 'vision answers were not shown in the panel');
      assert.match(snapshot.panelText, /Токио/);
    } finally {
      await closePage(page);
      await setVision(false);
    }
  });

  await check('vision fallback stays off when disabled', async () => {
    const page = await openPage(`${baseUrl}/canvas-question.html`);
    try {
      await setStub({});
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'not_found', JSON.stringify(result));
      assert.equal(await swEval('self.__stub.visionCalls'), 0, 'vision must not run when disabled');
    } finally {
      await closePage(page);
    }
  });

  await check('structure: question inside same-origin iframe', async () => {
    const page = await openPage(`${baseUrl}/iframe-host.html`);
    try {
      await setStub({ answer: 'Ньютон', confidence: 0.9, raw: null, fail: false, delay: 0, calls: 0 });
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'highlighted', JSON.stringify(result));
      const snapshot = await iframeSnapshot(page);
      assert.equal(snapshot.count, 1);
      assert.deepEqual(snapshot.correct, [true]);
      const top = await pageSnapshot(page);
      assert.equal(top.highlightCount, 0, 'highlight leaked into the top document');
    } finally {
      await closePage(page);
    }
  });

  await check('page without tasks -> graceful error, no highlight', async () => {
    const page = await openPage(`${baseUrl}/plain.html`);
    try {
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'not_found', JSON.stringify(result));
      const snapshot = await pageSnapshot(page);
      assert.equal(snapshot.highlightCount, 0);
      assert.equal(snapshot.notice, true, 'user was not told about the failure');
    } finally {
      await closePage(page);
    }
  });

  await check('open question with a textarea -> answer in panel with insert button', async () => {
    const page = await openPage(`${baseUrl}/no-options.html`);
    try {
      await setStub({ answer: 'TCP надёжный, UDP быстрый', confidence: 0.85 });
      const before = await pageSnapshot(page);
      const result = await runAnalysis(page.tabId, { force: true });
      const after = await pageSnapshot(page);

      assert.equal(result.status, 'answered', JSON.stringify(result));
      assert.equal(result.answered, 1, JSON.stringify(result));
      assert.equal(result.highlighted, 0);
      assert.equal(after.highlightCount, 0);
      assert.equal(after.panel, true, 'answer panel was not shown');
      assert.match(after.panelText, /TCP надёжный, UDP быстрый/);
      assert.match(after.panelText, /Вставить в поле/);
      assert.equal(after.bodyText, before.bodyText, 'page text changed by the extension');
      assert.equal(after.scrollHeight, before.scrollHeight, 'page layout shifted');

      // An empty answer field is filled automatically when the answer arrives.
      assert.equal(
        await evaluate(page.sessionId, `document.querySelector('textarea').value`),
        'TCP надёжный, UDP быстрый',
        'answer was not auto-inserted into the textarea'
      );

      // The insert button writes the answer into the page's textarea.
      await evaluate(
        page.sessionId,
        `(() => {
          const host = document.getElementById('mini-ai-panel-host');
          const buttons = [...host.shadowRoot.querySelectorAll('button')];
          const insert = buttons.find((button) => button.textContent === 'Вставить в поле');
          insert.click();
          return true;
        })()`
      );
      assert.equal(await evaluate(page.sessionId, `document.querySelector('textarea').value`), 'TCP надёжный, UDP быстрый');
    } finally {
      await closePage(page);
    }
  });

  await check('page with only open tasks -> every answer is shown in one panel', async () => {
    const page = await openPage(`${baseUrl}/open-tasks.html`);
    try {
      await setStub({
        confidence: 0.88,
        answers: {
          'x + 2 = 5': 'x = 3',
          'почему небо синее': 'Из-за рассеяния света',
          'Сколько планет': '8',
          'TCP от UDP': 'TCP надёжный, UDP нет'
        }
      });
      const before = await pageSnapshot(page);
      const result = await runAnalysis(page.tabId, { force: true });
      const after = await pageSnapshot(page);

      assert.equal(result.status, 'answered', JSON.stringify(result));
      assert.equal(result.answered, 4, JSON.stringify(result));
      assert.equal(result.total, 4, JSON.stringify(result));
      assert.equal(after.highlightCount, 0);
      assert.equal(after.panel, true, 'answer panel was not shown');
      assert.match(after.panelText, /x = 3/);
      assert.match(after.panelText, /Из-за рассеяния света/);
      assert.match(after.panelText, /8/);
      assert.match(after.panelText, /TCP надёжный, UDP нет/);
      assert.equal(after.bodyText, before.bodyText, 'page text changed by the extension');
      assert.equal(after.scrollHeight, before.scrollHeight, 'page layout shifted');
      assert.equal(await swEval('self.__stub.calls'), 1, 'open tasks were not batched into one request');
    } finally {
      await closePage(page);
    }
  });

  await check('code task: full Java answer is auto-inserted into the essay field', async () => {
    const page = await openPage(`${baseUrl}/code-task.html`);
    try {
      const padding = Array.from(
        { length: 40 },
        (_, index) => `    // строка ${index + 1}: проверка сохранения длинного ответа`
      ).join('\n');
      const javaCode = [
        'public class BubbleSort {',
        '    public static void main(String[] args) {',
        '        int[] arr = {5, 2, 9, 1, 5, 6};',
        '        bubbleSort(arr);',
        '        System.out.println(java.util.Arrays.toString(arr));',
        '    }',
        '',
        '    public static void bubbleSort(int[] arr) {',
        '        int n = arr.length;',
        '        for (int i = 0; i < n - 1; i++) {',
        '            boolean swapped = false;',
        '            for (int j = 0; j < n - 1 - i; j++) {',
        '                if (arr[j] > arr[j + 1]) {',
        '                    int tmp = arr[j];',
        '                    arr[j] = arr[j + 1];',
        '                    arr[j + 1] = tmp;',
        '                    swapped = true;',
        '                }',
        '            }',
        '            if (!swapped) break;',
        '        }',
        '    }',
        '}',
        padding
      ].join('\n');
      assert.ok(javaCode.length > 1200, 'fixture code must exceed the old 1200-char limit');
      await setStub({
        confidence: 0.95,
        answers: { 'сортировку': '```java\n' + javaCode + '\n```' }
      });

      const before = await pageSnapshot(page);
      const result = await runAnalysis(page.tabId, { force: true });
      const after = await pageSnapshot(page);

      assert.equal(result.status, 'answered', JSON.stringify(result));
      assert.equal(result.answered, 1, JSON.stringify(result));
      assert.equal(result.total, 1, JSON.stringify(result));
      assert.match(result.openResults[0].question, /Напиши сортировку пузырьком/);
      assert.equal(after.panel, true, 'code answer panel was not shown');
      assert.equal(after.panelCode, true, 'code is not rendered in monospace block');
      assert.match(after.panelText, /public class BubbleSort/);
      assert.match(after.panelText, /Копировать код/);
      assert.equal(await swEval('self.__stub.calls'), 1, 'code tasks should be sent in one request');

      const systemPrompt = await swEval('self.__stub.lastSystem');
      assert.match(systemPrompt, /на языке Java/, 'Java default was not requested from the model');
      assert.match(systemPrompt, /без markdown-ограждений/);

      const fieldValue = await evaluate(page.sessionId, `document.querySelector('textarea').value`);
      assert.equal(fieldValue, javaCode, 'Java code was not auto-inserted cleanly into the field');
      assert.ok(fieldValue.length > 1200, 'long code answer was truncated');
      assert.equal(fieldValue.includes('```'), false, 'markdown fences leaked into the answer field');
      assert.equal(
        await evaluate(page.sessionId, `document.querySelector('textarea').placeholder`),
        'Пространство для эссе'
      );
      assert.equal(after.bodyText, before.bodyText, 'page text changed by the extension');
    } finally {
      await closePage(page);
    }
  });

  await check('code task: a wrong-language answer is corrected to Java', async () => {
    const page = await openPage(`${baseUrl}/code-task.html`);
    try {
      const javaCode = 'public class BubbleSort {\n    public static void main(String[] args) {}\n}';
      const pythonFirst = JSON.stringify({
        answers: [
          {
            n: 1,
            answer: 'def bubble_sort(arr):\n    return sorted(arr)',
            explanation: 'python stub',
            confidence: 0.9
          }
        ]
      });
      const javaSecond = JSON.stringify({
        answers: [{ n: 1, answer: javaCode, explanation: 'java stub', confidence: 0.95 }]
      });
      await setStub({ rawSequence: [pythonFirst, javaSecond] });

      const result = await runAnalysis(page.tabId, { force: true });
      const calls = await swEval('self.__stub.calls');
      const systemPrompt = await swEval('self.__stub.lastSystem');

      assert.equal(result.status, 'answered', JSON.stringify(result));
      assert.equal(calls, 2, 'wrong-language answer should trigger exactly one correction request');
      assert.match(systemPrompt, /предыдущий ответ был не на языке Java/);
      assert.match(systemPrompt, /строго на языке Java/);
      const fieldValue = await evaluate(page.sessionId, `document.querySelector('textarea').value`);
      assert.equal(fieldValue, javaCode, 'final Java answer was not auto-inserted');
    } finally {
      await closePage(page);
    }
  });

  await check('code task: contenteditable essay field is filled automatically', async () => {
    const page = await openPage(`${baseUrl}/code-task-editor.html`);
    try {
      const javaCode = 'public class BubbleSort {\n    static void sort(int[] a) {}\n}';
      await setStub({ confidence: 0.9, answers: { 'сортировку': javaCode } });
      const result = await runAnalysis(page.tabId, { force: true });
      const snapshot = await pageSnapshot(page);

      assert.equal(result.status, 'answered', JSON.stringify(result));
      assert.equal(snapshot.panel, true, 'code answer panel was not shown');
      assert.equal(snapshot.panelCode, true);
      const editorText = await evaluate(page.sessionId, `document.querySelector('.editor').textContent`);
      assert.equal(editorText, javaCode, 'code was not inserted into the contenteditable field');
    } finally {
      await closePage(page);
    }
  });

  await check('choice question + open task on one page -> highlight and panel together', async () => {
    const page = await openPage(`${baseUrl}/mixed-tasks.html`);
    try {
      await setStub({
        confidence: 0.9,
        answers: {
          'Столица Франции': 'Париж',
          'почему идёт дождь': 'Вода испаряется и конденсируется'
        }
      });
      const before = await pageSnapshot(page);
      const result = await runAnalysis(page.tabId, { force: true });
      const after = await pageSnapshot(page);

      assert.equal(result.status, 'highlighted', JSON.stringify(result));
      assert.equal(result.highlighted, 1, JSON.stringify(result));
      assert.equal(result.answered, 1, JSON.stringify(result));
      assert.equal(result.total, 2, JSON.stringify(result));
      assert.equal(after.highlightCount, 1);
      assert.equal(after.highlighted[0].correct, true, 'wrong option highlighted');
      assert.equal(after.panel, true, 'panel with the open answer was not shown');
      assert.match(after.panelText, /Вода испаряется и конденсируется/);
      assert.equal(after.bodyText, before.bodyText, 'page text changed by the extension');
      assert.equal(after.scrollHeight, before.scrollHeight, 'page layout shifted');
      assert.equal(await swEval('self.__stub.calls'), 2, 'choice and open tasks should be two requests');
    } finally {
      await closePage(page);
    }
  });

  await check('context menu: answer for selected text is shown in the panel', async () => {
    const page = await openPage(`${baseUrl}/plain.html`);
    try {
      await setStub({ answer: 'Канберра', selectionExplanation: 'Столица Австралии', confidence: 0.95 });
      const result = await swEval(
        `self.__miniAiRunSelection(${page.tabId}, 'Столица Австралии?')`
      );
      const snapshot = await pageSnapshot(page);
      assert.equal(result.status, 'answered', JSON.stringify(result));
      assert.equal(result.answer, 'Канберра');
      assert.equal(snapshot.panel, true, 'selection panel was not shown');
      assert.match(snapshot.panelText, /Канберра/);
      assert.match(snapshot.panelText, /Столица Австралии/);
      assert.match(snapshot.panelText, /Ответ на выделенный текст/);
      assert.equal(snapshot.highlightCount, 0);
    } finally {
      await closePage(page);
    }
  });

  await check('answer panel can be resized and reset', async () => {
    const page = await openPage(`${baseUrl}/plain.html`);
    try {
      await setStub({ answer: 'Канберра', selectionExplanation: 'Столица Австралии', confidence: 0.95 });
      const result = await swEval(`self.__miniAiRunSelection(${page.tabId}, 'Столица Австралии?')`);
      assert.equal(result.status, 'answered', JSON.stringify(result));

      const resized = await evaluate(
        page.sessionId,
        `(() => {
          const host = document.getElementById('mini-ai-panel-host');
          const root = host && host.shadowRoot;
          const card = root && root.querySelector('.card');
          const handle = root && root.querySelector('.resize');
          if (!card || !handle) return { ok: false };
          const rect = handle.getBoundingClientRect();
          const x = rect.left + rect.width / 2;
          const y = rect.top + rect.height / 2;
          const before = card.getBoundingClientRect();
          const fire = (type, dx = 0, dy = 0) =>
            handle.dispatchEvent(new PointerEvent(type, {
              bubbles: true, pointerId: 1, button: 0, clientX: x + dx, clientY: y + dy
            }));
          fire('pointerdown');
          fire('pointermove', -90, -50);
          fire('pointerup', -90, -50);
          const after = card.getBoundingClientRect();
          handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          const reset = card.getBoundingClientRect();
          return {
            ok: true,
            beforeWidth: before.width, beforeHeight: before.height,
            afterWidth: after.width, afterHeight: after.height,
            resetWidth: reset.width
          };
        })()`
      );
      assert.equal(resized.ok, true, 'resize handle is missing');
      assert.ok(resized.afterWidth >= resized.beforeWidth + 88, JSON.stringify(resized));
      assert.ok(resized.afterHeight >= resized.beforeHeight + 48, JSON.stringify(resized));
      assert.ok(resized.resetWidth < resized.afterWidth - 50, JSON.stringify(resized));
    } finally {
      await closePage(page);
    }
  });

  await check('panel-only injection does not break the later page analysis', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    try {
      await setStub({ answer: 'Волга', confidence: 0.9 });
      const selection = await swEval(`self.__miniAiRunSelection(${page.tabId}, 'Какая река длиннее?')`);
      assert.equal(selection.status, 'answered', JSON.stringify(selection));
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'highlighted', JSON.stringify(result));
      assert.equal((await pageSnapshot(page)).highlightCount, 1);
    } finally {
      await closePage(page);
    }
  });

  await check('context menu entries are registered', async () => {
    const ids = await swEval(`(async () => { await self.__miniAiSyncMenus(); return self.__miniAiGetMenuIds(); })()`);
    assert.ok(ids.includes('mini-ai-selection'), `selection menu missing: ${JSON.stringify(ids)}`);
    assert.ok(ids.includes('mini-ai-google-ai'), `Google AI menu missing: ${JSON.stringify(ids)}`);
    assert.ok(ids.includes('mini-ai-page'), `page menu missing: ${JSON.stringify(ids)}`);
    assert.ok(!ids.includes('mini-ai-settings'), `action menu item must not exist: ${JSON.stringify(ids)}`);

    const url = await swEval(`self.__miniAiGoogleAiUrl('Напиши сортировку пузырьком')`);
    assert.match(url, /^https:\/\/www\.google\.com\/search\?q=/);
    assert.match(url, /&udm=50$/);
    assert.match(decodeURIComponent(url), /Напиши сортировку пузырьком/);
  });

  await check('open tasks can be disabled in settings', async () => {
    const page = await openPage(`${baseUrl}/open-tasks.html`);
    const setOpenTasks = (enabled) =>
      swEval(`(async () => {
        const key = 'mini_ai_settings_v2';
        const data = await chrome.storage.local.get(key);
        const settings = data[key];
        settings.openTasks = ${enabled ? 'true' : 'false'};
        await chrome.storage.local.set({ [key]: settings });
        return 'ok';
      })()`);
    try {
      await setStub({});
      await setOpenTasks(false);
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'not_found', JSON.stringify(result));
      const snapshot = await pageSnapshot(page);
      assert.equal(snapshot.panel, false);
      assert.equal(await swEval('self.__stub.calls'), 0, 'no request expected when open tasks are disabled');
    } finally {
      await setOpenTasks(true);
      await closePage(page);
    }
  });

  await check('ambiguous match -> refuses to highlight', async () => {
    const page = await openPage(`${baseUrl}/ambiguous.html`);
    try {
      await setStub({ answer: 'Москва', confidence: 0.9, raw: null, fail: false, delay: 0, calls: 0 });
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'error');
      assert.equal(result.code, 'ambiguous_answer', JSON.stringify(result));
      const snapshot = await pageSnapshot(page);
      assert.equal(snapshot.highlightCount, 0);
      assert.equal(snapshot.notice, true);
    } finally {
      await closePage(page);
    }
  });

  await check('invalid JSON from the model -> graceful error', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    try {
      await setStub({ raw: 'Думаю, что правильный ответ — Волга.', confidence: 0.9, fail: false, delay: 0, calls: 0 });
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'error');
      assert.equal(result.code, 'invalid_json', JSON.stringify(result));
      const snapshot = await pageSnapshot(page);
      assert.equal(snapshot.highlightCount, 0);
    } finally {
      await closePage(page);
    }
  });

  await check('upstream HTTP 500 -> error, retried once', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    try {
      await setStub({ fail: true, raw: null, answer: 'Волга', delay: 0, calls: 0 });
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'error');
      assert.equal(result.code, 'server_error', JSON.stringify(result));
      const calls = await swEval('self.__stub.calls');
      assert.equal(calls, 2, `expected one retry, got ${calls} calls`);
      const snapshot = await pageSnapshot(page);
      assert.equal(snapshot.highlightCount, 0);
    } finally {
      await closePage(page);
    }
  });

  await check('low confidence -> no highlight', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    try {
      await setStub({ answer: 'Волга', confidence: 0.05, raw: null, fail: false, delay: 0, calls: 0 });
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'low_confidence', JSON.stringify(result));
      const snapshot = await pageSnapshot(page);
      assert.equal(snapshot.highlightCount, 0);
    } finally {
      await closePage(page);
    }
  });

  await check('click again removes the highlight', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    try {
      await setStub({ answer: 'Волга', confidence: 0.9, raw: null, fail: false, delay: 0, calls: 0 });
      const first = await runAnalysis(page.tabId);
      assert.equal(first.status, 'highlighted');
      assert.equal((await pageSnapshot(page)).highlightCount, 1);
      const second = await runAnalysis(page.tabId);
      assert.equal(second.status, 'cleared', JSON.stringify(second));
      const snapshot = await pageSnapshot(page);
      assert.equal(snapshot.highlightCount, 0);
      assert.equal(snapshot.notice, false);
    } finally {
      await closePage(page);
    }
  });

  await check('click again removes the answer panel', async () => {
    const page = await openPage(`${baseUrl}/open-tasks.html`);
    try {
      await setStub({ confidence: 0.9 });
      const first = await runAnalysis(page.tabId);
      assert.equal(first.status, 'answered', JSON.stringify(first));
      assert.equal((await pageSnapshot(page)).panel, true);
      const second = await runAnalysis(page.tabId);
      assert.equal(second.status, 'cleared', JSON.stringify(second));
      const snapshot = await pageSnapshot(page);
      assert.equal(snapshot.panel, false, 'answer panel was not removed');
    } finally {
      await closePage(page);
    }
  });

  await check('free provider works without an API key', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    const setProvider = (provider, apiKey) =>
      swEval(`(async () => {
        const key = 'mini_ai_settings_v2';
        const data = await chrome.storage.local.get(key);
        const settings = data[key];
        settings.provider = ${JSON.stringify(provider)};
        settings.apiKey = ${JSON.stringify(apiKey)};
        await chrome.storage.local.set({ [key]: settings });
        return 'ok';
      })()`);
    try {
      await setStub({ answer: 'Волга', confidence: 0.9 });
      await setProvider('pollinations', '');
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'highlighted', JSON.stringify(result));
      const lastUrl = await swEval('self.__stub.lastUrl');
      assert.match(lastUrl, /text\.pollinations\.ai/, `unexpected provider URL: ${lastUrl}`);
      assert.equal((await pageSnapshot(page)).highlightCount, 1);
    } finally {
      await setProvider('deepseek', 'test-key');
      await closePage(page);
    }
  });

  await check('Gemini provider works with its own API key', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    const setGemini = (enabled) =>
      swEval(`(async () => {
        const key = 'mini_ai_settings_v2';
        const data = await chrome.storage.local.get(key);
        const settings = data[key];
        settings.provider = ${enabled ? "'gemini'" : "'deepseek'"};
        settings.apiKey = 'test-key';
        settings.geminiApiKey = ${enabled ? "'gemini-test-key'" : "''"};
        settings.geminiModel = 'gemini-2.5-flash';
        await chrome.storage.local.set({ [key]: settings });
        return 'ok';
      })()`);
    try {
      await setStub({ answer: 'Волга', confidence: 0.9 });
      await setGemini(true);
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'highlighted', JSON.stringify(result));
      assert.equal((await pageSnapshot(page)).highlightCount, 1);

      const info = await swEval(`({
        url: self.__stub.lastUrl,
        headers: self.__stub.lastHeaders,
        body: self.__stub.lastBody
      })`);
      assert.match(info.url, /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.5-flash:generateContent/);
      assert.equal(info.headers['x-goog-api-key'], 'gemini-test-key');
      assert.equal(info.headers.Authorization, undefined);
      assert.equal(info.body.generationConfig.responseMimeType, 'application/json');
      assert.equal(info.body.generationConfig.maxOutputTokens, 512);
      assert.ok(Array.isArray(info.body.contents) && info.body.contents.length === 1);
      assert.match(info.body.systemInstruction.parts[0].text, /JSON-объектом/);
    } finally {
      await setGemini(false);
      await closePage(page);
    }
  });

  await check('Groq provider works with its own API key', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    const setGroq = (enabled) =>
      swEval(`(async () => {
        const key = 'mini_ai_settings_v2';
        const data = await chrome.storage.local.get(key);
        const settings = data[key];
        settings.provider = ${enabled ? "'groq'" : "'deepseek'"};
        settings.apiKey = 'test-key';
        settings.groqApiKey = ${enabled ? "'groq-test-key'" : "''"};
        settings.groqModel = 'llama-3.3-70b-versatile';
        await chrome.storage.local.set({ [key]: settings });
        return 'ok';
      })()`);
    try {
      await setStub({ answer: 'Волга', confidence: 0.9 });
      await setGroq(true);
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'highlighted', JSON.stringify(result));
      assert.equal((await pageSnapshot(page)).highlightCount, 1);

      const info = await swEval(`({
        url: self.__stub.lastUrl,
        headers: self.__stub.lastHeaders,
        body: self.__stub.lastBody
      })`);
      assert.equal(info.url, 'https://api.groq.com/openai/v1/chat/completions');
      assert.equal(info.headers.Authorization, 'Bearer groq-test-key');
      assert.equal(info.headers['x-goog-api-key'], undefined);
      assert.equal(info.body.model, 'llama-3.3-70b-versatile');
      assert.deepEqual(info.body.response_format, { type: 'json_object' });
      assert.equal(info.body.max_tokens, 512);
      assert.ok(Array.isArray(info.body.messages) && info.body.messages.length === 2);
      assert.match(info.body.messages[0].content, /JSON/i);
    } finally {
      await setGroq(false);
      await closePage(page);
    }
  });

  await check('Groq is used for context-menu selection and errors name Groq', async () => {
    const page = await openPage(`${baseUrl}/plain.html`);
    const setGroqSettings = (key) =>
      swEval(`(async () => {
        const key = 'mini_ai_settings_v2';
        const data = await chrome.storage.local.get(key);
        const settings = data[key];
        settings.provider = 'groq';
        settings.apiKey = 'test-key';
        settings.groqApiKey = ${JSON.stringify(key)};
        settings.groqModel = 'llama-3.3-70b-versatile';
        await chrome.storage.local.set({ [key]: settings });
        return 'ok';
      })()`);
    try {
      await setStub({ answer: 'Канберра', selectionExplanation: 'Столица Австралии', confidence: 0.95 });
      await setGroqSettings('groq-selection-key');
      const result = await swEval(`self.__miniAiRunSelection(${page.tabId}, 'Столица Австралии?')`);
      assert.equal(result.status, 'answered', JSON.stringify(result));
      const info = await swEval(`({ url: self.__stub.lastUrl, headers: self.__stub.lastHeaders })`);
      assert.equal(info.url, 'https://api.groq.com/openai/v1/chat/completions');
      assert.equal(info.headers.Authorization, 'Bearer groq-selection-key');

      // A missing Groq key must not look like a DeepSeek key problem and must
      // not send a request.
      await setStub({});
      await setGroqSettings('');
      const missing = await swEval(`self.__miniAiRunSelection(${page.tabId}, 'Столица Австралии?')`);
      assert.equal(missing.status, 'no_api_key', JSON.stringify(missing));
      assert.match(missing.message || '', /Groq/);
      assert.doesNotMatch(missing.message || '', /DeepSeek/);
      assert.equal(await swEval('self.__stub.calls'), 0, 'no request expected without a Groq key');
      assert.match((await pageSnapshot(page)).panelText, /API-ключ Groq/);

      // Provider errors from Groq must keep the Groq wording, not DeepSeek's.
      await setStub({ fail: true });
      await setGroqSettings('groq-selection-key');
      const failed = await swEval(`self.__miniAiRunSelection(${page.tabId}, 'Столица Австралии?')`);
      assert.equal(failed.status, 'error', JSON.stringify(failed));
      assert.match(failed.message || '', /Groq/);
      assert.doesNotMatch(failed.message || '', /DeepSeek/);
    } finally {
      await swEval(`(async () => {
        const key = 'mini_ai_settings_v2';
        const data = await chrome.storage.local.get(key);
        const settings = data[key];
        settings.provider = 'deepseek';
        settings.groqApiKey = '';
        await chrome.storage.local.set({ [key]: settings });
        return 'ok';
      })()`);
      await closePage(page);
    }
  });

  await check('identical question is answered from cache (no duplicate request)', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    try {
      await setStub({ answer: 'Волга', confidence: 0.9, raw: null, fail: false, delay: 0, calls: 0 });
      const first = await runAnalysis(page.tabId, { force: true });
      assert.equal(first.status, 'highlighted');
      const second = await runAnalysis(page.tabId, { force: true });
      assert.equal(second.status, 'highlighted');
      assert.equal(second.cached, true, 'second run was not served from cache');
      assert.equal(await swEval('self.__stub.calls'), 1);
    } finally {
      await closePage(page);
    }
  });

  await check('concurrent clicks do not start duplicate requests', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    try {
      await setStub({ answer: 'Волга', confidence: 0.9, raw: null, fail: false, delay: 400, calls: 0 });
      const [a, b] = await Promise.all([
        runAnalysis(page.tabId, { force: true }),
        runAnalysis(page.tabId, { force: true })
      ]);
      const statuses = [a.status, b.status].sort();
      assert.deepEqual(statuses, ['busy', 'highlighted'], JSON.stringify([a, b]));
      assert.equal(await swEval('self.__stub.calls'), 1);
    } finally {
      await closePage(page);
    }
  });

  await check('double-click while the model is thinking cancels the request', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    try {
      await setStub({ answer: 'Волга', confidence: 0.9, raw: null, fail: false, delay: 900, calls: 0 });
      const running = runAnalysis(page.tabId, { force: true });
      let calls = 0;
      for (let attempt = 0; attempt < 100 && !calls; attempt += 1) {
        calls = await swEval('self.__stub.calls');
        if (!calls) await sleep(25);
      }
      assert.ok(calls >= 1, 'provider request did not start');

      const startedAt = Date.now();
      const first = await swEval(`self.__miniAiHandleActionClick({ id: ${page.tabId} })`);
      assert.equal(first.status, 'busy', JSON.stringify(first));
      const second = await swEval(`self.__miniAiHandleActionClick({ id: ${page.tabId} })`);
      assert.equal(second.status, 'cancelled', JSON.stringify(second));
      assert.equal(second.cancelled, true);

      const result = await running;
      assert.equal(result.status, 'cancelled', JSON.stringify(result));
      assert.ok(Date.now() - startedAt < 700, 'cancellation waited for the provider delay');
      const snapshot = await pageSnapshot(page);
      assert.equal(snapshot.highlightCount, 0, 'a cancelled request must not highlight an answer');
      assert.equal(snapshot.notice, false, 'cancellation should not look like an error');
      assert.equal(await swEval('self.__stub.lastSignal.aborted'), true, 'the fetch signal was not aborted');
      const cacheKeys = await swEval(
        `chrome.storage.session.get(null).then((data) => Object.keys(data).filter((key) => key.startsWith('cache:')))`
      );
      assert.deepEqual(cacheKeys, [], 'a cancelled answer was written to the cache');
    } finally {
      await closePage(page);
    }
  });

  await check('double-click from idle stops before any result is produced', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    try {
      await setStub({ answer: 'Волга', confidence: 0.9, raw: null, fail: false, delay: 600, calls: 0 });
      const firstClick = swEval(`self.__miniAiHandleActionClick({ id: ${page.tabId} })`);
      await sleep(80);
      const secondClick = swEval(`self.__miniAiHandleActionClick({ id: ${page.tabId} })`);
      const [first, second] = await Promise.all([firstClick, secondClick]);
      assert.equal(second.status, 'cancelled', JSON.stringify(second));
      assert.equal(second.cancelled, true);
      assert.equal(first.status, 'cancelled', JSON.stringify(first));
      const snapshot = await pageSnapshot(page);
      assert.equal(snapshot.highlightCount, 0);
      assert.equal(snapshot.notice, false);
    } finally {
      await closePage(page);
    }
  });

  await check('double-click on a finished result clears it without restarting analysis', async () => {
    const page = await openPage(`${baseUrl}/radio-labels.html`);
    try {
      await setStub({ answer: 'Волга', confidence: 0.9, raw: null, fail: false, delay: 0, calls: 0 });
      const first = await swEval(`self.__miniAiHandleActionClick({ id: ${page.tabId} })`);
      assert.equal(first.status, 'highlighted', JSON.stringify(first));
      assert.equal((await pageSnapshot(page)).highlightCount, 1);
      assert.equal(await swEval('self.__stub.calls'), 1);

      await sleep(420);
      const firstOfDouble = swEval(`self.__miniAiHandleActionClick({ id: ${page.tabId} })`);
      await sleep(60);
      const secondOfDouble = swEval(`self.__miniAiHandleActionClick({ id: ${page.tabId} })`);
      const [a, b] = await Promise.all([firstOfDouble, secondOfDouble]);
      assert.equal(b.status, 'cancelled', JSON.stringify(b));
      assert.ok(['cleared', 'cancelled'].includes(a.status), JSON.stringify(a));
      assert.equal((await pageSnapshot(page)).highlightCount, 0, 'double-click did not remove the highlight');

      await sleep(500);
      assert.equal((await pageSnapshot(page)).highlightCount, 0, 'the highlight reappeared after double-click');
      assert.equal(await swEval('self.__stub.calls'), 1, 'double-click started a new request');
    } finally {
      await closePage(page);
    }
  });

  await check('double-click also cancels an in-flight selection answer', async () => {
    const page = await openPage(`${baseUrl}/plain.html`);
    try {
      await setStub({ answer: 'Канберра', confidence: 0.9, delay: 900, calls: 0 });
      const running = swEval(`self.__miniAiRunSelection(${page.tabId}, 'Столица Австралии?')`);
      let calls = 0;
      for (let attempt = 0; attempt < 100 && !calls; attempt += 1) {
        calls = await swEval('self.__stub.calls');
        if (!calls) await sleep(25);
      }
      assert.ok(calls >= 1, 'selection request did not start');

      const first = await swEval(`self.__miniAiHandleActionClick({ id: ${page.tabId} })`);
      assert.equal(first.status, 'busy', JSON.stringify(first));
      const second = await swEval(`self.__miniAiHandleActionClick({ id: ${page.tabId} })`);
      assert.equal(second.status, 'cancelled', JSON.stringify(second));
      assert.equal(second.cancelled, true);

      const result = await running;
      assert.equal(result.status, 'cancelled', JSON.stringify(result));
      assert.equal((await pageSnapshot(page)).panel, false, 'the loading panel was not closed');
      assert.equal(await swEval('self.__stub.lastSignal.aborted'), true);
    } finally {
      await closePage(page);
    }
  });

  await check('options page renders without script errors', async () => {
    const page = await openPage(`chrome-extension://${extensionId}/options.html`);
    try {
      await sleep(800);
      const info = await evaluate(
        page.sessionId,
        `({ title: document.querySelector('h1')?.textContent || '', model: document.getElementById('model')?.value,
            provider: document.getElementById('provider')?.value,
            key: document.getElementById('apiKey')?.value,
            geminiOption: Boolean(document.querySelector('#provider option[value="gemini"]')),
            geminiModel: document.getElementById('geminiModel')?.value,
            groqOption: Boolean(document.querySelector('#provider option[value="groq"]')),
            groqModel: document.getElementById('groqModel')?.value,
            openTasks: document.getElementById('openTasks')?.checked,
            contextMenu: document.getElementById('contextMenu')?.checked,
            codeLanguage: document.getElementById('codeLanguage')?.value,
            version: document.getElementById('buildVersion')?.textContent || '' })`
      );
      assert.equal(info.title, 'Mini AI');
      assert.equal(info.provider, 'deepseek');
      assert.equal(info.key, 'test-key');
      assert.equal(info.geminiOption, true);
      assert.equal(info.geminiModel, 'gemini-2.5-flash');
      assert.equal(info.groqOption, true);
      assert.equal(info.groqModel, 'llama-3.3-70b-versatile');
      assert.equal(info.openTasks, true);
      assert.equal(info.contextMenu, true);
      assert.equal(info.codeLanguage, 'java');
      assert.match(info.version, /^v2\.10\./);
      assert.deepEqual(page.consoleErrors, []);
    } finally {
      await closePage(page);
    }
  });

  await check('keyboard shortcut is registered', async () => {
    const commands = await swEval('chrome.commands.getAll()');
    const run = commands.find((command) => command.name === '_execute_action');
    assert.ok(run, 'action command is missing');
    assert.ok(run.shortcut, 'shortcut is not assigned');
    assert.match(run.shortcut, /K$/);
  });

  await check('service worker survives a second run (MV3 module worker)', async () => {
    const page = await openPage(`${baseUrl}/fieldset-legend.html`);
    try {
      await setStub({ answer: 'HyperText Transfer Protocol', confidence: 0.9, raw: null, fail: false, delay: 0, calls: 0 });
      const result = await runAnalysis(page.tabId, { force: true });
      assert.equal(result.status, 'highlighted');
    } finally {
      await closePage(page);
    }
  });
}

// ---------------------------------------------------------------------------

try {
  await main();
} catch (error) {
  failures += 1;
  console.error('HARNESS ERROR:', error?.stack || error);
} finally {
  try {
    await cdp?.send('Browser.close');
  } catch {
    /* ignore */
  }
  cdp?.close();
  await sleep(500);
  chrome?.kill();
  server?.close();
  await fs.rm(PROFILE_DIR, { recursive: true, force: true }).catch(() => {});
  await fs.rm(EXT_DIR, { recursive: true, force: true }).catch(() => {});

  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed`);
  process.exit(failures ? 1 : 0);
}
