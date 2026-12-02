/*
 * Response handling: prompt construction and tolerant JSON parsing.
 * Pure functions — no Chrome APIs, so they can be unit-tested in Node.
 *
 * One request may carry several questions (a page can show many of them); the
 * model answers with a JSON object containing an `answers` array.
 */

export class MiniAiError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'MiniAiError';
    this.code = code;
    if (details) this.details = details;
  }
}

const MAX_PROMPT_OPTIONS = 10;
const MAX_PROMPT_QUESTIONS = 15;

const SYSTEM_PROMPT = [
  'Ты — эксперт по решению учебных тестовых заданий.',
  'Тебе передают список вопросов, у каждого — свои варианты ответа. Для каждого вопроса выбери ровно один наиболее правильный вариант.',
  'Ответ верни СТРОГО одним JSON-объектом без markdown и без текста вокруг:',
  '{"answers":[{"n":1,"answer":"точный текст выбранного варианта","confidence":0.0,"explanation":"краткое объяснение в 1–2 предложения"}]}',
  'Правила:',
  '- В массиве "answers" должен быть ровно один элемент на каждый вопрос входа, "n" — номер вопроса. Вопросов может быть много (до 15) — не пропускай ни один.',
  '- "answer" должен дословно совпадать с одним из вариантов этого вопроса, без номера, без кавычек и без префикса.',
  '- Если правильных вариантов несколько, выбери наиболее полный и точный.',
  '- Если вопрос неполный, непонятный или вариантов недостаточно, верни "answer": "" и "confidence": 0.',
  '- "confidence" — число от 0 до 1, отражающее твою уверенность.',
  '- Объяснение пиши на языке вопроса.',
  '- Никаких пояснений вне JSON.'
].join('\n');

const ASK_PROMPT = [
  'Проанализируй каждый вопрос и его варианты. Верни JSON вида',
  '{"answers":[{"n":1,"answer":"...","confidence":0.0,"explanation":"..."}]} и ничего больше.'
].join(' ');

/** Build the chat messages for one or more quiz questions. */
export function buildMessages(settings, questions) {
  const list = (Array.isArray(questions) ? questions : [questions]).slice(0, MAX_PROMPT_QUESTIONS).map((item, index) => ({
    n: index + 1,
    question: String(item?.question || '').slice(0, 1600),
    options: (Array.isArray(item?.options) ? item.options : [])
      .slice(0, MAX_PROMPT_OPTIONS)
      .map((text, optionIndex) => ({ n: optionIndex + 1, text: String(text || '').slice(0, 400) }))
  }));

  const userPayload = {
    questions: list,
    task: 'Для каждого вопроса выбери один верный вариант и верни JSON.'
  };

  const extra = String(settings?.extraInstruction || '').trim();
  const system = extra
    ? `${SYSTEM_PROMPT}\n\nДополнительные требования пользователя:\n${extra.slice(0, 1200)}`
    : SYSTEM_PROMPT;

  return [
    { role: 'system', content: system },
    { role: 'user', content: `${ASK_PROMPT}\n\n${JSON.stringify(userPayload)}` }
  ];
}

/** Strip markdown fences and isolate the first balanced JSON object. */
export function extractJsonObject(raw) {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text) return null;

  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();

  const start = text.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function clampConfidence(value) {
  const num = typeof value === 'number' ? value : Number.parseFloat(String(value).replace(',', '.'));
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(1, num));
}

function normalizeItem(item) {
  const answer = typeof item.answer === 'string' ? item.answer.trim() : '';
  const confidence = clampConfidence(item.confidence);
  const explanation = typeof item.explanation === 'string' ? item.explanation.trim().slice(0, 800) : '';

  let answerNumber = null;
  const rawIndex = item.answerIndex ?? item.index ?? item.option;
  if (rawIndex !== undefined && rawIndex !== null && String(rawIndex).trim() !== '') {
    const parsed = Number.parseInt(String(rawIndex), 10);
    if (Number.isInteger(parsed) && parsed >= 1) answerNumber = parsed;
  }

  return {
    answer,
    confidence: confidence ?? (answer ? 0.5 : 0),
    explanation,
    answerNumber
  };
}

/**
 * Prompt for the vision fallback: the page is a screenshot (canvas, image, or
 * otherwise unreadable markup) and the model must transcribe and solve it.
 */
export function buildVisionMessages(imageDataUrl) {
  const system = [
    'Ты читаешь скриншот страницы с учебным тестом. Текст может быть нарисован на canvas или быть картинкой.',
    'Найди все вопросы и варианты ответа и выбери правильный вариант для каждого вопроса.',
    'Ответ верни СТРОГО одним JSON-объектом без markdown:',
    '{"answers":[{"n":1,"question":"текст вопроса","answer":"текст выбранного варианта","confidence":0.0,"explanation":"кратко"}]}',
    'Правила:',
    '- "answer" — дословный текст выбранного варианта со скриншота.',
    '- Если вопрос не читается, верни "answer": "" и "confidence": 0.',
    '- Если вариантов нет, сформулируй ответ сам.',
    '- Никакого текста вне JSON.'
  ].join('\n');

  return [
    { role: 'system', content: system },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Прочитай тест на скриншоте и реши его. Верни JSON с ответами.' },
        { type: 'image_url', image_url: { url: imageDataUrl, detail: 'high' } }
      ]
    }
  ];
}

/** Parse the vision reply into [{question, answer, confidence, explanation}]. */
export function parseVisionAnswers(raw, maxItems = 8) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new MiniAiError('empty_response', 'Модель вернула пустой ответ');
  }
  const data = extractJsonObject(raw);
  if (!data || typeof data !== 'object') {
    throw new MiniAiError('invalid_json', 'Модель вернула ответ не в формате JSON', { raw: raw.slice(0, 300) });
  }

  const items = Array.isArray(data.answers) ? data.answers : Array.isArray(data) ? data : [data];
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const answer = typeof item.answer === 'string' ? item.answer.trim().slice(0, 400) : '';
    if (!answer) continue;
    out.push({
      question: typeof item.question === 'string' ? item.question.trim().slice(0, 400) : '',
      answer,
      confidence: clampConfidence(item.confidence) ?? 0.5,
      explanation: typeof item.explanation === 'string' ? item.explanation.trim().slice(0, 500) : ''
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Parse a batch answer.
 * @param {string} raw assistant message
 * @param {number} expectedCount number of questions sent
 * @param {number[]|null} optionCounts option count per question, enables index validation
 * @returns {Array<{answer:string, confidence:number, explanation:string, answerIndex:number|null}|null>}
 */
export function parseAnswers(raw, expectedCount = 1, optionCounts = null) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new MiniAiError('empty_response', 'Модель вернула пустой ответ');
  }

  const data = extractJsonObject(raw);
  if (!data || typeof data !== 'object') {
    throw new MiniAiError('invalid_json', 'Модель вернула ответ не в формате JSON', { raw: raw.slice(0, 300) });
  }

  let items;
  if (Array.isArray(data.answers)) items = data.answers;
  else if (Array.isArray(data)) items = data;
  else items = [data];

  const byNumber = new Map();
  items.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    let number = Number.parseInt(String(item.n ?? item.questionNumber ?? item.questionIndex ?? ''), 10);
    if (!Number.isInteger(number) || number < 1 || number > expectedCount) number = index + 1;
    if (number < 1 || number > expectedCount || byNumber.has(number)) return;
    byNumber.set(number, normalizeItem(item));
  });

  const result = [];
  for (let number = 1; number <= expectedCount; number += 1) {
    const item = byNumber.get(number) || null;
    if (!item) {
      result.push(null);
      continue;
    }
    let answerIndex = null;
    if (item.answerNumber !== null) {
      const optionCount = Array.isArray(optionCounts) ? optionCounts[number - 1] : null;
      const zeroBased = item.answerNumber - 1;
      if (!optionCount || (zeroBased >= 0 && zeroBased < optionCount)) answerIndex = zeroBased;
    }
    result.push({ answer: item.answer, confidence: item.confidence, explanation: item.explanation, answerIndex });
  }
  return result;
}

/**
 * Parse a single answer (used by the connection test and kept for convenience).
 * Throws MiniAiError('invalid_json' | 'empty_response') when unusable.
 */
export function parseAnswer(raw, optionCount = 0) {
  const [first] = parseAnswers(raw, 1, optionCount ? [optionCount] : null);
  if (!first) throw new MiniAiError('empty_response', 'Модель вернула пустой ответ');
  return first;
}
