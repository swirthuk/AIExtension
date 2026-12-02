/* Capture visual proof: highlighted answer on a fixture page and the options page. */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

import { buildTempExtension } from './build-ext.mjs';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const ROOT = path.resolve('.');
const EXT = await buildTempExtension();
const PROFILE = path.join(ROOT, 'test', '.chrome-shots');
const FIXTURES = path.join(ROOT, 'test', 'fixtures');
const OUT = path.join(ROOT, 'docs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await fs.mkdir(OUT, { recursive: true });
await fs.rm(PROFILE, { recursive: true, force: true });
await fs.mkdir(PROFILE, { recursive: true });

const server = http.createServer(async (req, res) => {
  try {
    const data = await fs.readFile(path.join(FIXTURES, path.basename(new URL(req.url, 'http://x').pathname)));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(data);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const child = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${PROFILE}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--force-device-scale-factor=1', '--window-size=1100,900',
  '--enable-unsafe-extension-debugging', 'about:blank'
], { stdio: 'ignore' });

let portFile = '';
for (let i = 0; i < 150; i += 1) {
  try { portFile = await fs.readFile(path.join(PROFILE, 'DevToolsActivePort'), 'utf8'); break; } catch { await sleep(200); }
}
const [port, wsPath] = portFile.trim().split('\n');
const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
let id = 0; const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id); pending.delete(m.id);
    m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
  }
});
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  id += 1; pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const evaluate = async (sessionId, expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result?.value;
};

const { id: extensionId } = await send('Extensions.loadUnpacked', { path: EXT });
let swSession = null;
for (let i = 0; i < 60 && !swSession; i += 1) {
  const { targetInfos } = await send('Target.getTargets');
  const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extensionId));
  if (sw) ({ sessionId: swSession } = await send('Target.attachToTarget', { targetId: sw.targetId, flatten: true }));
  else await sleep(200);
}

if (!swSession) {
  const { targetInfos } = await send('Target.getTargets');
  console.log('targets:', targetInfos.map((t) => `${t.type}:${t.url}`).join('\n'));
  throw new Error('service worker not found');
}

await evaluate(swSession, `(async () => {
  self.fetch = async (url, init) => {
    const envelope = (content) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
    let questions = [];
    try {
      const body = JSON.parse(init.body);
      const content = body.messages[1].content;
      if (Array.isArray(content)) {
        return envelope(JSON.stringify({
          answers: [{ n: 1, question: 'Столица Японии?', answer: 'Токио', confidence: 0.92, explanation: 'Прочитано со скриншота.' }]
        }));
      }
      questions = JSON.parse(content.slice(content.lastIndexOf('\\n\\n') + 2)).questions || [];
    } catch {}
    const known = {
      'Сколько планет': '8',
      'Столица Франции': 'Париж',
      'Кто написал роман': 'Л. Н. Толстой'
    };
    const answers = questions.map((question) => {
      const key = Object.keys(known).find((token) => question.question.includes(token));
      return { n: question.n, answer: key ? known[key] : '', confidence: key ? 0.93 : 0, explanation: 'Проверка.' };
    });
    return envelope(JSON.stringify({ answers }));
  };
  await chrome.storage.local.set({ mini_ai_settings_v2: {
    provider: 'deepseek', apiKey: 'demo', model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com', temperature: 0.2, maxTokens: 512,
    thinking: false, timeoutMs: 15000, theme: 'graphite', extraInstruction: '' } });
  return 'ok';
})()`);

async function openTab(url) {
  const { targetId } = await send('Target.createTarget', { url });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  for (let i = 0; i < 60; i += 1) {
    if ((await evaluate(sessionId, 'document.readyState').catch(() => 'loading')) === 'complete') break;
    await sleep(100);
  }
  return { targetId, sessionId };
}

const page = await openTab(`${base}/multi-visible.html`);
const tabId = await evaluate(swSession, `chrome.tabs.query({}).then(ts => ts.find(t => t.url === ${JSON.stringify(`${base}/multi-visible.html`)})?.id)`);
await evaluate(swSession, `(async () => { await self.__miniAiRunForTab({ id: ${tabId} }, { force: true }); return 'done'; })()`);
await sleep(600);
const shot = await send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
await fs.writeFile(path.join(OUT, 'highlight.png'), Buffer.from(shot.data, 'base64'));

const optionsPage = await openTab(`chrome-extension://${extensionId}/options.html`);
await sleep(700);
const optionsShot = await send('Page.captureScreenshot', { format: 'png' }, optionsPage.sessionId);
await fs.writeFile(path.join(OUT, 'options.png'), Buffer.from(optionsShot.data, 'base64'));

// Vision fallback: canvas-rendered question, answer shown in the notice.
await evaluate(swSession, `(async () => {
  const key = 'mini_ai_settings_v2';
  const data = await chrome.storage.local.get(key);
  data[key].visionFallback = true;
  await chrome.storage.local.set({ [key]: data[key] });
  return 'ok';
})()`);
const canvasPage = await openTab(`${base}/canvas-question.html`);
const canvasTabId = await evaluate(swSession, `chrome.tabs.query({}).then(ts => ts.find(t => t.url === ${JSON.stringify(`${base}/canvas-question.html`)})?.id)`);
await evaluate(swSession, `(async () => { await self.__miniAiRunForTab({ id: ${canvasTabId} }, { force: true }); return 'done'; })()`);
await sleep(400);
const canvasShot = await send('Page.captureScreenshot', { format: 'png' }, canvasPage.sessionId);
await fs.writeFile(path.join(OUT, 'vision.png'), Buffer.from(canvasShot.data, 'base64'));

await send('Browser.close').catch(() => {});
child.kill();
server.close();
await sleep(400);
await fs.rm(PROFILE, { recursive: true, force: true }).catch(() => {});
await fs.rm(EXT, { recursive: true, force: true }).catch(() => {});
console.log('screenshots written to docs/');
