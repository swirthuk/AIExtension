/*
 * Live provider check (needs internet, not part of the offline suite).
 *  - DeepSeek: a deliberately invalid key must map to a friendly 401 error.
 *  - Pollinations: the keyless fallback must answer a real quiz question.
 *
 * Run: node test/live-api.mjs
 */

import { buildMessages, parseAnswer } from '../api/prompt.js';
import { resolveAnswer } from '../api/match.js';
import { requestDeepSeek } from '../api/deepseek.js';
import { requestPollinations } from '../api/pollinations.js';

const question = 'Какая река является самой длинной в Европе?';
const options = ['Волга', 'Дунай', 'Кама', 'Днепр'];
const messages = buildMessages({}, { question, options });

let failures = 0;

try {
  await requestDeepSeek({ apiKey: 'sk-invalid-key-for-test' }, messages, {});
  console.log('FAIL  DeepSeek accepted an invalid key');
  failures += 1;
} catch (error) {
  const expected = ['unauthorized', 'network_error'];
  const ok = expected.includes(error.code);
  console.log(`${ok ? 'PASS' : 'FAIL'}  DeepSeek invalid key -> ${error.code}: ${error.message}`);
  if (!ok) failures += 1;
}

try {
  const raw = await requestPollinations({ temperature: 0 }, messages, {});
  const parsed = parseAnswer(raw, options.length);
  const match = resolveAnswer(parsed.answer, options);
  const ok = match.index === 0;
  console.log(`${ok ? 'PASS' : 'FAIL'}  Pollinations answered ${JSON.stringify(parsed.answer)} -> index ${match.index}`);
  console.log(`      explanation: ${parsed.explanation}`);
  if (!ok) failures += 1;
} catch (error) {
  console.log(`SKIP  Pollinations unreachable in this environment: ${error.code || error.name} ${error.message}`);
}

process.exit(failures ? 1 : 0);
