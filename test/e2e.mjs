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

  // Find the extension service worker by manifest name, then attach.
  let extensionId = null;
  for (let attempt = 0; attempt < 60 && !extensionId; attempt += 1) {
    const { targetInfos } = await cdp.send('Target.getTargets');
    for (const target of targetInfos.filter((info) => info.type === 'service_worker')) {
      try {
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
        const info = await evaluate(sessionId, 'JSON.stringify(chrome.runtime.getManifest())');
        const manifest = JSON.parse(info);
        if (/Mini AI/i.test(manifest.name)) {
          extensionId = new URL(target.url).host;
          swSession = sessionId;
          break;
        }
        await cdp.send('Target.detachFromTarget', { sessionId });
      } catch {
        /* target went away */
      }
    }
    if (!extensionId) await sleep(250);
  }
  if (!extensionId) throw new Error('Mini AI service worker not found — extension failed to load');
  return extensionId;
}

async function installStub() {
  await swEval(`
    (async () => {
      self.__stub = { answer: '', answers: null, confidence: 0.9, raw: null, fail: false, failFromCall: 0, delay: 0, calls: 0, visionCalls: 0, lastImage: '', vision: null };
      self.fetch = async function (url, init) {
        self.__stub.calls += 1;
        if (self.__stub.delay) await new Promise((r) => setTimeout(r, self.__stub.delay));
        const envelope = (content) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200, headers: { 'content-type': 'application/json' }
        });
        if (self.__stub.fail || (self.__stub.failFromCall && self.__stub.calls >= self.__stub.failFromCall)) {
          return new Response(JSON.stringify({ error: { message: 'upstream failure' } }), {
            status: 500, headers: { 'content-type': 'application/json' }
          });
        }
        if (self.__stub.raw !== null) return envelope(self.__stub.raw);

        let payload = { questions: [] };
        try {
          const body = JSON.parse(init.body);
          const content = body.messages[1].content;
          if (Array.isArray(content)) {
            self.__stub.visionCalls += 1;
            const image = content.find((part) => part.type === 'image_url');
            self.__stub.lastImage = image?.image_url?.url || '';
            const vision = self.__stub.vision || [
              { n: 1, question: 'Столица Японии?', answer: 'Токио', confidence: 0.9, explanation: 'vision stub' }
            ];
            return envelope(JSON.stringify({ answers: vision }));
          }
          payload = JSON.parse(content.slice(content.lastIndexOf('\\n\\n') + 2));
        } catch {}

        const answers = (payload.questions || []).map((question) => {
          let answer = self.__stub.answer;
          if (self.__stub.answers) {
            const key = Object.keys(self.__stub.answers).find((token) => question.question.includes(token));
            if (key) answer = self.__stub.answers[key];
          }
          return { n: question.n, answer, confidence: self.__stub.confidence, explanation: 'проверка' };
        });
        return envelope(JSON.stringify({ answers }));
      };
      await chrome.storage.local.set({
        mini_ai_settings_v2: {
          provider: 'deepseek', apiKey: 'test-key', model: 'deepseek-flash',
          baseUrl: 'https://api.deepseek.com', temperature: 0.2, maxTokens: 512,
          thinking: false, visionFallback: false, timeoutMs: 15000, theme: 'graphite', extraInstruction: ''
        }
      });
      return 'ok';
    })()
  `);
}

async function setStub(patch) {
  await swEval(`(async () => {
    self.__stub = { answer: '', answers: null, confidence: 0.9, raw: null, fail: false, failFromCall: 0, delay: 0, calls: 0, visionCalls: 0, lastImage: '', vision: null };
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
  const tabId = await swEval(`chrome.tabs.query({}).then(ts => {
    const tab = ts.find(t => t.url && t.url === ${JSON.stringify(url)});
    return tab ? tab.id : null;
  })`);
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
      assert.equal(snapshot.notice, true);
      assert.match(snapshot.noticeText, /Токио/);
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

  await check('no options on page -> graceful error, no highlight', async () => {
    const page = await openPage(`${baseUrl}/no-options.html`);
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

  await check('options page renders without script errors', async () => {
    const page = await openPage(`chrome-extension://${extensionId}/options.html`);
    try {
      await sleep(800);
      const info = await evaluate(
        page.sessionId,
        `({ title: document.querySelector('h1')?.textContent || '', model: document.getElementById('model')?.value,
            provider: document.getElementById('provider')?.value,
            key: document.getElementById('apiKey')?.value,
            version: document.getElementById('buildVersion')?.textContent || '' })`
      );
      assert.equal(info.title, 'Mini AI');
      assert.equal(info.provider, 'deepseek');
      assert.equal(info.key, 'test-key');
      assert.match(info.version, /^v2\./);
      assert.deepEqual(page.consoleErrors, []);
    } finally {
      await closePage(page);
    }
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
