/* Unit tests for pure modules: prompt building, JSON parsing, answer matching. */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MiniAiError,
  buildMessages,
  buildOpenMessages,
  buildSelectionMessages,
  codeLanguageMismatch,
  detectCodeLanguage,
  extractJsonObject,
  isCodingTask,
  parseAnswer,
  parseAnswers,
  parseOpenAnswers,
  parseSelectionAnswer,
  isMultipleAnswerQuestion
} from '../api/prompt.js';
import { normalizeText, resolveAnswer } from '../api/match.js';
import { GOOGLE_AI_MAX_QUERY_LENGTH, googleAiUrl } from '../lib/google-ai.js';
import { abortableDelay, cancelledError, createAbortContext, isCancelled } from '../api/abort.js';
import { requestAnswers } from '../api/index.js';

test('googleAiUrl builds an AI Mode search URL and encodes the selection', () => {
  const url = googleAiUrl('  Напиши сортировку\nпузырьком  ');
  assert.match(url, /^https:\/\/www\.google\.com\/search\?q=/);
  assert.match(url, /&udm=50$/);
  assert.equal(decodeURIComponent(url.split('q=')[1].split('&')[0]), 'Напиши сортировку пузырьком');
  assert.equal(googleAiUrl('   '), '');
  assert.equal(googleAiUrl(null), '');

  const long = googleAiUrl('я'.repeat(GOOGLE_AI_MAX_QUERY_LENGTH + 100));
  const query = decodeURIComponent(long.split('q=')[1].split('&')[0]);
  assert.equal(query.length, GOOGLE_AI_MAX_QUERY_LENGTH);
});

test('normalizeText strips markers, quotes, punctuation and case', () => {
  assert.equal(normalizeText('  «Париж».  '), 'париж');
  assert.equal(normalizeText('б) Л. Н. Толстой'), 'л. н. толстой');
  assert.equal(normalizeText('1) 0,5 кг'), '0.5 кг');
  assert.equal(normalizeText('Ёлка — дерево'), 'елка - дерево');
});

test('resolveAnswer handles exact, marker-prefixed and fuzzy matches', () => {
  const options = ['Париж', 'Лондон', 'Берлин'];
  assert.deepEqual(resolveAnswer('Париж', options), { index: 0, method: 'exact' });
  assert.deepEqual(resolveAnswer('б) Лондон', options), { index: 1, method: 'exact' });
  assert.deepEqual(resolveAnswer('столица Франции — Париж', options), { index: 0, method: 'substring' });
  assert.equal(resolveAnswer('Мадрид', options).index, null);
});

test('resolveAnswer never guesses between ambiguous options', () => {
  const options = ['Москва — столица России', 'Москва — город в России', 'Казань'];
  const result = resolveAnswer('Москва', options);
  assert.equal(result.ambiguous, true);
  assert.deepEqual(result.candidates, [0, 1]);
});

test('resolveAnswer detects duplicate options as ambiguous', () => {
  const result = resolveAnswer('42', ['42', '42', '7']);
  assert.equal(result.ambiguous, true);
});

test('parseAnswer reads fenced JSON and clamps confidence', () => {
  const raw = '```json\n{"answer":"Париж","confidence":1.7,"explanation":"Столица Франции"}\n```';
  assert.deepEqual(parseAnswer(raw, 3), {
    answer: 'Париж',
    confidence: 1,
    explanation: 'Столица Франции',
    answerIndex: null
  });
});

test('parseAnswer accepts a 1-based answerIndex', () => {
  const parsed = parseAnswer('{"answer":"","confidence":0.8,"answerIndex":2}', 4);
  assert.equal(parsed.answerIndex, 1);
});

test('parseAnswer rejects non-JSON and empty payloads', () => {
  assert.throws(() => parseAnswer('Мне кажется, это Париж.', 3), (error) => error instanceof MiniAiError && error.code === 'invalid_json');
  assert.throws(() => parseAnswer('', 3), (error) => error.code === 'empty_response');
  assert.throws(() => parseAnswer('   ', 3), (error) => error.code === 'empty_response');
});

test('parseAnswer keeps an explicit refusal as a valid low-confidence result', () => {
  const parsed = parseAnswer('{"answer":"","confidence":0,"explanation":"Вопрос неполный"}', 3);
  assert.equal(parsed.answer, '');
  assert.equal(parsed.answerIndex, null);
  assert.equal(parsed.confidence, 0);
});

test('extractJsonObject ignores prose and trailing text', () => {
  const data = extractJsonObject('Вот ответ: {"answer":"A","confidence":0.5} — надеюсь, помог.');
  assert.equal(data.answer, 'A');
  assert.equal(extractJsonObject('нет json'), null);
});

test('buildMessages asks for JSON and includes only question + options', () => {
  const messages = buildMessages({}, { question: 'Вопрос?', options: ['A', 'B'] });
  assert.equal(messages.length, 2);
  assert.match(messages[0].content, /JSON/);
  assert.match(messages[0].content, /"answers"/);
  const payload = messages[1].content;
  assert.match(payload, /Вопрос\?/);
  assert.match(payload, /"questions"/);
  assert.match(payload, /"n":1/);
  assert.doesNotMatch(payload, /cookie|token|url/i);
});

test('buildMessages batches several questions into one request', () => {
  const messages = buildMessages({}, [
    { question: 'Первый?', options: ['A', 'B'] },
    { question: 'Второй?', options: ['C', 'D', 'E'] }
  ]);
  const payload = JSON.parse(messages[1].content.slice(messages[1].content.lastIndexOf('\n\n') + 2));
  assert.equal(payload.questions.length, 2);
  assert.equal(payload.questions[1].n, 2);
  assert.equal(payload.questions[1].options.length, 3);
});

test('buildMessages keeps all 15 questions', () => {
  const questions = Array.from({ length: 15 }, (_, index) => ({ question: `Q${index + 1}?`, options: ['A', 'B'] }));
  const messages = buildMessages({}, questions);
  const payload = JSON.parse(messages[1].content.slice(messages[1].content.lastIndexOf('\n\n') + 2));
  assert.equal(payload.questions.length, 15);
  assert.equal(payload.questions[14].n, 15);
});

test('parseAnswers maps a batch by question number and fills gaps', () => {
  const raw = JSON.stringify({
    answers: [
      { n: 2, answer: 'B', confidence: 0.8, explanation: 'second' },
      { n: 1, answer: 'A', confidence: 0.9, explanation: 'first' }
    ]
  });
  const parsed = parseAnswers(raw, 2, [3, 3]);
  assert.equal(parsed[0].answer, 'A');
  assert.equal(parsed[1].answer, 'B');

  const partial = parseAnswers('{"answers":[{"n":1,"answer":"A"}]}', 2);
  assert.equal(partial[0].answer, 'A');
  assert.equal(partial[1], null);
});

test('isMultipleAnswerQuestion recognizes multi-select wording', () => {
  assert.equal(isMultipleAnswerQuestion('Выберите все правильные ответы'), true);
  assert.equal(isMultipleAnswerQuestion('Отметьте несколько верных утверждений'), true);
  assert.equal(isMultipleAnswerQuestion('Какие из перечисленных городов находятся в России?'), true);
  assert.equal(isMultipleAnswerQuestion('Select all that apply'), true);
  assert.equal(isMultipleAnswerQuestion('Выберите один правильный ответ'), false);
  assert.equal(isMultipleAnswerQuestion('Столица Франции?'), false);
});

test('buildMessages marks multiple-answer questions and keeps single ones', () => {
  const messages = buildMessages({}, [
    { question: 'Выберите все верные утверждения', options: ['A', 'B', 'C'] },
    { question: 'Столица Франции?', options: ['Париж', 'Лондон'], multiple: true },
    { question: '2 + 2?', options: ['3', '4'] }
  ]);
  const payload = JSON.parse(messages[1].content.slice(messages[1].content.lastIndexOf('\n\n') + 2));
  assert.equal(payload.questions[0].multiple, true);
  assert.equal(payload.questions[1].multiple, true);
  assert.equal('multiple' in payload.questions[2], false);
  assert.match(messages[0].content, /answerIndexes/);
});

test('parseAnswers reads several answer texts and 1-based indexes', () => {
  const raw = JSON.stringify({
    answers: [{
      n: 1,
      answers: ['Москва', 'Казань'],
      answerIndexes: [1, 3],
      confidence: 0.9,
      explanation: 'оба города в России'
    }]
  });
  const parsed = parseAnswers(raw, 1, [4]);
  assert.equal(parsed[0].answer, '');
  assert.deepEqual(parsed[0].answers, ['Москва', 'Казань']);
  assert.deepEqual(parsed[0].answerIndexes, [0, 2]);
  assert.equal(parsed[0].answerIndex, 0);
  assert.equal(parsed[0].confidence, 0.9);
});

test('requestAnswers matches multiple answers and accepts index-only replies', async () => {
  const originalFetch = globalThis.fetch;
  let call = 0;
  const replies = [
    { answers: [{ n: 1, answers: ['Москва', 'Казань'], confidence: 0.9, explanation: 'оба' }] },
    { answers: [{ n: 1, answerIndexes: [1, 3], confidence: 0.8, explanation: 'индексы' }] }
  ];
  globalThis.fetch = async () => new Response(
    JSON.stringify({ choices: [{ message: { content: JSON.stringify(replies[call++]) } }] }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
  try {
    const settings = { provider: 'deepseek', apiKey: 'test-key', model: 'deepseek-flash' };
    const question = {
      question: 'Какие из перечисленных городов находятся в России?',
      options: ['Москва', 'Париж', 'Казань'],
      multiple: true
    };
    const byText = await requestAnswers(settings, [question]);
    assert.equal(byText[0].ok, true, JSON.stringify(byText[0]));
    assert.deepEqual(byText[0].optionIndexes, [0, 2]);
    assert.equal(byText[0].optionIndex, 0);

    const byIndex = await requestAnswers(settings, [question]);
    assert.equal(byIndex[0].ok, true, JSON.stringify(byIndex[0]));
    assert.deepEqual(byIndex[0].optionIndexes, [0, 2]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('requestAnswers refuses a multi-answer reply with an unmatched or contradictory option', async () => {
  const originalFetch = globalThis.fetch;
  const bodies = [
    JSON.stringify({ answers: [{ n: 1, answers: ['Москва', 'Неизвестный город'], confidence: 0.9 }] }),
    JSON.stringify({ answers: [{ n: 1, answers: ['Москва', 'Казань'], answerIndexes: [1, 2], confidence: 0.9 }] })
  ];
  let call = 0;
  globalThis.fetch = async () => new Response(
    JSON.stringify({ choices: [{ message: { content: bodies[call++] } }] }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
  try {
    const settings = { provider: 'deepseek', apiKey: 'test-key', model: 'deepseek-flash' };
    const question = {
      question: 'Какие из перечисленных городов находятся в России?',
      options: ['Москва', 'Париж', 'Казань'],
      multiple: true
    };
    const unmatched = await requestAnswers(settings, [question]);
    assert.equal(unmatched[0].ok, false);
    assert.equal(unmatched[0].code, 'answer_not_matched');

    const contradictory = await requestAnswers(settings, [question]);
    assert.equal(contradictory[0].ok, false);
    assert.equal(contradictory[0].code, 'ambiguous_answer');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('buildOpenMessages sends tasks without options and asks for JSON', () => {
  const messages = buildOpenMessages({}, [{ question: 'Решите уравнение x + 2 = 5' }]);
  assert.equal(messages.length, 2);
  assert.match(messages[0].content, /JSON/);
  assert.match(messages[0].content, /"answers"/);
  const payload = JSON.parse(messages[1].content.slice(messages[1].content.lastIndexOf('\n\n') + 2));
  assert.equal(payload.tasks.length, 1);
  assert.equal(payload.tasks[0].n, 1);
  assert.match(payload.tasks[0].task, /x \+ 2 = 5/);
  assert.equal('options' in payload.tasks[0], false, 'open tasks must not carry options');
});

test('parseOpenAnswers maps answers by number and drops empty ones', () => {
  const raw = JSON.stringify({
    answers: [
      { n: 2, answer: 'Б', explanation: 'second', confidence: 0.7 },
      { n: 1, answer: 'А', explanation: 'first', confidence: 0.9 },
      { n: 3, answer: '', confidence: 0 }
    ]
  });
  const parsed = parseOpenAnswers(raw, 3);
  assert.equal(parsed[0].answer, 'А');
  assert.equal(parsed[1].explanation, 'second');
  assert.equal(parsed[2], null);
});

test('parseOpenAnswers throws on non-JSON and empty payloads', () => {
  assert.throws(() => parseOpenAnswers('Ответ: 3', 1), (error) => error instanceof MiniAiError && error.code === 'invalid_json');
  assert.throws(() => parseOpenAnswers('', 1), (error) => error.code === 'empty_response');
});

test('buildSelectionMessages includes the selected fragment only', () => {
  const messages = buildSelectionMessages({}, 'Столица Австралии?');
  assert.match(messages[0].content, /JSON/);
  assert.match(messages[1].content, /Столица Австралии\?/);
  assert.doesNotMatch(messages[1].content, /https?:\/\//);
});

test('isCodingTask recognizes programming tasks and ignores ordinary questions', () => {
  assert.equal(isCodingTask('Напиши сортировку пузырьком'), true);
  assert.equal(isCodingTask('Напишите программу на Java'), true);
  assert.equal(isCodingTask('Write a function that sorts an array'), true);
  assert.equal(isCodingTask('Реализуй алгоритм бинарного поиска'), true);
  assert.equal(isCodingTask('Опишите своими словами, чем отличается TCP от UDP.'), false);
  assert.equal(isCodingTask('Сколько планет в Солнечной системе?'), false);
  assert.equal(isCodingTask('Найдите область определения функции y = 1/x.'), false);
  assert.equal(isCodingTask('Напиши сочинение про класс.'), false);
  assert.equal(isCodingTask('Что такое Python?'), false);
  assert.equal(isCodingTask('Что такое рекурсия?'), false);
  assert.equal(isCodingTask('Сортировка пузырьком'), true);
  assert.equal(isCodingTask('Отсортируйте массив по возрастанию'), true);
  assert.equal(isCodingTask('Напиши код на Python'), true);
  assert.equal(isCodingTask(''), false);
});

test('buildOpenMessages adds Java code rules and default language for code tasks', () => {
  const messages = buildOpenMessages({}, [{ question: 'Напиши сортировку пузырьком' }]);
  assert.match(messages[0].content, /ТОЛЬКО на языке Java/);
  assert.match(messages[0].content, /не меняй язык/);
  assert.match(messages[0].content, /без markdown-ограждений/);
  assert.match(messages[0].content, /полный работоспособный код/);
  assert.match(messages[1].content, /строго на языке Java/);

  const python = buildOpenMessages({ codeLanguage: 'python' }, [{ question: 'Напиши сортировку пузырьком' }]);
  assert.match(python[0].content, /ТОЛЬКО на языке Python/);

  const auto = buildOpenMessages({ codeLanguage: 'auto' }, [{ question: 'Напиши код' }]);
  assert.doesNotMatch(auto[0].content, /на языке Java/);

  const plain = buildOpenMessages({}, [{ question: 'Объясните, почему идёт дождь.' }]);
  assert.doesNotMatch(plain[0].content, /на языке Java/);
});

test('code language detection catches answers written in another language', () => {
  assert.equal(detectCodeLanguage('public class A { public static void main(String[] a) {} }'), 'java');
  assert.equal(detectCodeLanguage('def bubble_sort(arr):\n    return sorted(arr)'), 'python');
  assert.equal(detectCodeLanguage('#include <iostream>\nint main() { std::cout << 1; }'), 'cpp');
  assert.equal(detectCodeLanguage('using System;\nConsole.WriteLine(1);'), 'csharp');
  assert.equal(detectCodeLanguage('console.log("hi");'), 'javascript');
  assert.equal(detectCodeLanguage('Обычный текстовый ответ.'), null);

  assert.equal(codeLanguageMismatch('def bubble_sort(arr):\n    pass', { codeLanguage: 'java' }), true);
  assert.equal(codeLanguageMismatch('public class A {}', { codeLanguage: 'java' }), false);
  assert.equal(codeLanguageMismatch('def bubble_sort(arr):\n    pass', { codeLanguage: 'python' }), false);
  assert.equal(codeLanguageMismatch('def bubble_sort(arr):\n    pass', { codeLanguage: 'auto' }), false);
});

test('extractJsonObject keeps fenced code inside the JSON answer string', () => {
  const raw = JSON.stringify({ answers: [{ n: 1, answer: '```java\nclass A {}\n```', confidence: 0.9 }] });
  const parsed = extractJsonObject(raw);
  assert.match(parsed.answers[0].answer, /```java/);
  assert.match(parsed.answers[0].answer, /class A/);
});

test('parseOpenAnswers keeps long code answers intact', () => {
  const code = 'public class BubbleSort {\n' + '    // '.padEnd(30, 'x') + '\n'.repeat(1) + '}';
  const long = `${code}\n${'// строка\n'.repeat(500)}`;
  assert.ok(long.length > 4000);
  const raw = JSON.stringify({ answers: [{ n: 1, answer: long, explanation: 'bubble', confidence: 0.95 }] });
  const parsed = parseOpenAnswers(raw, 1);
  assert.equal(parsed[0].answer, long.trim());
  assert.ok(parsed[0].answer.length > 4000);
  assert.match(parsed[0].answer, /public class BubbleSort/);
});

test('buildSelectionMessages adds Java code rules for selected coding tasks', () => {
  const messages = buildSelectionMessages({}, 'Напиши сортировку пузырьком');
  assert.match(messages[0].content, /на языке Java/);
  const plain = buildSelectionMessages({}, 'Столица Австралии?');
  assert.doesNotMatch(plain[0].content, /на языке Java/);
});

test('parseSelectionAnswer keeps long code answers intact', () => {
  const long = `public class A {}\n${'// x\n'.repeat(2000)}`;
  const parsed = parseSelectionAnswer(JSON.stringify({ answer: long, confidence: 0.9 }));
  assert.equal(parsed.answer, long.trim());
  assert.ok(parsed.answer.length > 4000);
});

test('parseSelectionAnswer accepts JSON and falls back to plain text', () => {
  const json = parseSelectionAnswer('{"answer":"Канберра","explanation":"Столица Австралии","confidence":1.2}');
  assert.deepEqual(json, { answer: 'Канберра', explanation: 'Столица Австралии', confidence: 1 });

  const plain = parseSelectionAnswer('Канберра — столица Австралии.');
  assert.equal(plain.answer, 'Канберра — столица Австралии.');
  assert.equal(plain.explanation, '');

  assert.throws(() => parseSelectionAnswer('{"answer":""}'), (error) => error.code === 'no_answer');
});

test('abortableDelay rejects immediately when its signal is aborted', async () => {
  const controller = new AbortController();
  const pending = abortableDelay(5000, controller.signal);
  const startedAt = Date.now();
  controller.abort();
  await assert.rejects(pending, (error) => error.code === 'cancelled');
  assert.ok(Date.now() - startedAt < 500, 'abortableDelay did not wake immediately');
  assert.equal(isCancelled(cancelledError()), true);
});

test('createAbortContext forwards an external abort to the fetch signal', () => {
  const external = new AbortController();
  const context = createAbortContext(5000, external.signal);
  assert.equal(context.signal.aborted, false);
  external.abort();
  assert.equal(context.signal.aborted, true);
  assert.equal(context.timedOut(), false);
  context.cleanup();
});

test('requestAnswers aborts an in-flight fetch and reports cancellation', async () => {
  const originalFetch = globalThis.fetch;
  let fetchSignal = null;
  globalThis.fetch = (url, init) =>
    new Promise((_, reject) => {
      fetchSignal = init.signal;
      init.signal.addEventListener(
        'abort',
        () => reject(init.signal.reason || new DOMException('Aborted', 'AbortError')),
        { once: true }
      );
    });
  try {
    const controller = new AbortController();
    const pending = requestAnswers(
      { provider: 'deepseek', apiKey: 'test-key', model: 'deepseek-flash' },
      [{ question: '2 + 2?', options: ['3', '4'] }],
      { signal: controller.signal }
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(fetchSignal, 'the provider request did not start');
    assert.equal(fetchSignal.aborted, false);
    controller.abort();
    await assert.rejects(pending, (error) => error.code === 'cancelled');
    assert.equal(fetchSignal.aborted, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('cancellation interrupts the retry delay without sending a second request', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new TypeError('network down');
  };
  try {
    const controller = new AbortController();
    const pending = requestAnswers(
      { provider: 'deepseek', apiKey: 'test-key', model: 'deepseek-flash' },
      [{ question: '2 + 2?', options: ['3', '4'] }],
      { signal: controller.signal }
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(calls, 1, 'first attempt should have finished');
    const startedAt = Date.now();
    controller.abort();
    await assert.rejects(pending, (error) => error.code === 'cancelled');
    assert.ok(Date.now() - startedAt < 500, 'retry delay was not interrupted');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(calls, 1, 'a cancelled job must not retry');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
