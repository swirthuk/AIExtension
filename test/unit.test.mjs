/* Unit tests for pure modules: prompt building, JSON parsing, answer matching. */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MiniAiError, buildMessages, extractJsonObject, parseAnswer, parseAnswers } from '../api/prompt.js';
import { normalizeText, resolveAnswer } from '../api/match.js';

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
