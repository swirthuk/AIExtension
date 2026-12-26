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

const MULTI_ANSWER_RE = new RegExp(
  [
    '(?:выбер[а-яё]*|отмет[а-яё]*|укаж[а-яё]*|select|choose|pick|mark)[^.!?\\n]{0,60}?(?:все|несколько|нескольких|два|три|четыре|пять|all|multiple|several|two|three|more than one)(?![a-zа-яё])',
    '(?:несколько|нескольких)\\s+(?:правильн|верн|подходящ|вариант|ответ)',
    'множественн[а-яё]*\\s+(?:выбор|ответ)',
    '(?:several|multiple|more than one)\\s+(?:correct|right|answers?|options?|choices?)',
    '(?:выбер[а-яё]*|отмет[а-яё]*|укаж[а-яё]*)\\s+(?:правильн[а-яё]*|верн[а-яё]*|подходящ[а-яё]*)\\s+(?:ответы|варианты)(?![а-яё])',
    'какие\\s+из\\s+перечисленных',
    'which\\s+of\\s+the\\s+following'
  ].join('|'),
  'i'
);

/** True when the question wording asks to pick several/all correct options. */
export function isMultipleAnswerQuestion(text) {
  return MULTI_ANSWER_RE.test(String(text || '').replace(/\s+/g, ' ').trim());
}

const SYSTEM_PROMPT = [
  'Ты — эксперт по решению учебных тестовых заданий.',
  'Тебе передают список вопросов, у каждого — свои варианты ответа. Для каждого вопроса выбери правильный вариант. Если у вопроса указано "multiple": true или в тексте требуется выбрать несколько/все правильные варианты, выбери ВСЕ правильные варианты.',
  'Ответ верни СТРОГО одним JSON-объектом без markdown и без текста вокруг:',
  'Один ответ: {"answers":[{"n":1,"answer":"точный текст выбранного варианта","answerIndex":1,"confidence":0.0,"explanation":"краткое объяснение в 1–2 предложения"}]}',
  'Несколько ответов: {"answers":[{"n":1,"answers":["точный текст варианта 1","точный текст варианта 2"],"answerIndexes":[1,3],"confidence":0.0,"explanation":"краткое объяснение в 1–2 предложения"}]}',
  'Правила:',
  '- В массиве "answers" должен быть ровно один элемент на каждый вопрос входа, "n" — номер вопроса. Вопросов может быть много (до 15) — не пропускай ни один.',
  '- Для вопроса с одним ответом используй "answer" и "answerIndex".',
  '- Для вопроса с несколькими ответами (вход "multiple": true или просьба выбрать несколько/все) используй "answers" (массив текстов) и "answerIndexes" (массив номеров с 1); перечисли все правильные варианты, а не один.',
  '- "answer"/"answers" должны дословно совпадать с вариантами этого вопроса, без номера, без кавычек и без префикса; "answerIndex"/"answerIndexes" — номера этих вариантов с 1.',
  '- Если вопрос предполагает один ответ, а правильных вариантов несколько, выбери наиболее полный и точный.',
  '- Если вопрос неполный, непонятный или вариантов недостаточно, верни "answer": "" (или пустой "answers") и "confidence": 0.',
  '- "confidence" — число от 0 до 1, отражающее твою уверенность.',
  '- Объяснение пиши на языке вопроса.',
  '- Никаких пояснений вне JSON.'
].join('\n');

const ASK_PROMPT = [
  'Проанализируй каждый вопрос и его варианты. Верни JSON вида',
  '{"answers":[{"n":1,"answer":"...","confidence":0.0,"explanation":"..."}]} (для вопросов с несколькими ответами используй "answers" и "answerIndexes") и ничего больше.'
].join(' ');

export const MAX_OPEN_ANSWER_LENGTH = 12000;

const CODE_LANGUAGE_LABELS = Object.freeze({
  java: 'Java',
  python: 'Python',
  javascript: 'JavaScript',
  cpp: 'C++',
  csharp: 'C#',
  auto: ''
});

// Keywords that mark a task as programming / code writing. Language names and
// unambiguous programming words are enough on their own; generic words like
// "функция" only count together with a creation verb, so a math task
// "найдите область определения функции" is not mistaken for code.
const CODE_STRONG_RE =
  /(?:^|[^a-zа-яё])(?:сортировк[а-яё]*|пузырьк[а-яё]*|парсер[а-яё]*|рекурси[а-яё]*|базу данных|bubble|regex|parser|database)(?![a-zа-яё])/i;
const CODE_ACTION_RE =
  /(?:^|[^a-zа-яё])(?:напиши(?:те)?|создай(?:те)?|реализуй(?:те)?|разработай(?:те)?|запрограммируй(?:те)?|сверстай(?:те)?|отсортируй(?:те)?|отсортировать|выведи(?:те)?|исправь(?:те)?|перепиши(?:те)?|write|create|implement|develop|build|fix|refactor|code)(?![a-zа-яё])/i;
const CODE_OBJECT_RE =
  /(?:^|[^a-zа-яё])(?:код[а-яё]*|программ[а-яё]*|скрипт[а-яё]*|функци[а-яё]*|метод[а-яё]*|алгоритм[а-яё]*|сортировк[а-яё]*|массив[а-яё]*|рекурси[а-яё]*|парсер[а-яё]*|базу данных|пузырьк[а-яё]*|java|python|javascript|typescript|c\+\+|c#|kotlin|rust|php|sql|html|css|function|method|class|algorithm|sort(?:ing)?|array|parser|database|bubble|code|program(?:ming)?|script|regex)(?![a-zа-яё])/i;
const DEFINITION_RE =
  /^(?:что\s+такое|объясни(?:те)?|опиши(?:те)?|расскажи(?:те)?|дай(?:те)?\s+определение|what\s+is|explain|describe|define)(?![a-zа-яё])/i;

export function isCodingTask(text) {
  const value = String(text || '').trim();
  if (!value || DEFINITION_RE.test(value)) return false;
  return CODE_STRONG_RE.test(value) || (CODE_ACTION_RE.test(value) && CODE_OBJECT_RE.test(value));
}

const LANGUAGE_SIGNATURES = Object.freeze({
  csharp: [/\busing\s+System\s*;/, /\bConsole\.WriteLine\b/, /\bnamespace\s+\w+\s*\{/],
  cpp: [/#include\s*[<"]/, /\busing\s+namespace\s+std\b/, /\bstd::/, /\bcout\s*<</, /\bcin\s*>>/, /\bvector\s*</],
  python: [
    /(?:^|\n)\s*def\s+\w+\s*\(/m,
    /(?:^|\n)\s*class\s+\w+(?:\([^)]*\))?\s*:/m,
    /(?:^|\n)\s*(?:from\s+[\w.]+\s+import|import\s+[\w.]+)\s*$/m,
    /(?:^|\n)\s*(?:print|elif)\b/m
  ],
  java: [
    /\b(?:public|private|protected)\s+(?:static\s+)?(?:final\s+)?(?:class|interface|enum|record|void|int|long|double|boolean|char|String)\b/,
    /\bSystem\.out\b/,
    /\bimport\s+java\./,
    /\bpublic\s+static\s+void\s+main\b/
  ],
  javascript: [/\bconsole\.log\s*\(/, /(?:^|\n)\s*(?:const|let)\s+\w+\s*=/m, /(?:^|\n)\s*function\s+\w+\s*\(/m]
});

/** Best-effort detection of the language of a code answer (null if unknown). */
export function detectCodeLanguage(text) {
  const value = String(text || '');
  if (!value.trim()) return null;
  for (const [language, patterns] of Object.entries(LANGUAGE_SIGNATURES)) {
    if (patterns.some((pattern) => pattern.test(value))) return language;
  }
  return null;
}

/** True when a code answer clearly uses a language other than the selected one. */
export function codeLanguageMismatch(answer, settings) {
  const expected = settings?.codeLanguage;
  if (!['java', 'python', 'javascript', 'cpp', 'csharp'].includes(expected)) return false;
  const detected = detectCodeLanguage(answer);
  return Boolean(detected && detected !== expected);
}

/** Default language label for programming tasks; '' means "as in the task". */
export function preferredCodeLanguage(settings) {
  const key = settings?.codeLanguage;
  if (key === 'auto') return '';
  return CODE_LANGUAGE_LABELS[key] || CODE_LANGUAGE_LABELS.java;
}

function codeRules(settings) {
  const language = preferredCodeLanguage(settings);
  const languageRule = language
    ? `весь код пиши ТОЛЬКО на языке ${language}; это выбор пользователя, не меняй язык, даже если в задании упомянут другой`
    : 'используй язык, указанный в задании, или наиболее подходящий';
  return [
    '- Если задание требует написать код, программу, функцию, класс или алгоритм:',
    `  - ${languageRule};`,
    '  - в поле "answer" помести полный работоспособный код с корректными переносами строк и отступами, без markdown-ограждений ``` и без пояснений внутри кода;',
    '  - код должен быть самодостаточным: нужные импорты, класс и метод main (если уместно), пример использования;',
    '  - в "explanation" кратко опиши алгоритм и сложность.'
  ].join('\n');
}

function buildOpenSystemPrompt(settings, hasCoding) {
  const lines = [
    'Ты — эксперт по решению учебных заданий.',
    'Тебе передают список заданий без вариантов ответа. Для каждого задания дай правильный ответ.',
    'Ответ верни СТРОГО одним JSON-объектом без markdown и без текста вокруг:',
    '{"answers":[{"n":1,"answer":"ответ","confidence":0.0,"explanation":"объяснение в 1–2 предложения"}]}',
    'Правила:',
    '- В массиве "answers" должен быть ровно один элемент на каждое задание, "n" — номер задания.',
    '- "answer" — сам ответ: число, формула, слово или короткое решение. Без пересказа задания и без вводных слов.',
    '- Для развёрнутого ответа дай полный ответ по существу (до 8000 символов).'
  ];
  if (hasCoding) lines.push(codeRules(settings));
  lines.push(
    '- Если задание неполное или непонятное, верни "answer": "" и "confidence": 0.',
    '- "confidence" — число от 0 до 1, отражающее твою уверенность.',
    '- Объяснение пиши на языке задания.',
    '- Никаких пояснений вне JSON.'
  );
  return lines.join('\n');
}

const OPEN_ASK_PROMPT = [
  'Реши каждое задание. Верни JSON вида',
  '{"answers":[{"n":1,"answer":"...","confidence":0.0,"explanation":"..."}]} и ничего больше.'
].join(' ');

function buildSelectionSystemPrompt(settings, coding) {
  const lines = [
    'Ты — помощник, который решает задания и объясняет текст со страницы.',
    'Пользователь присылает выделенный фрагмент: это может быть вопрос, задание, утверждение или фрагмент текста.',
    'Если это вопрос или задание — дай правильный ответ. Если это утверждение или фрагмент — кратко объясни его смысл.',
    'Ответ верни СТРОГО одним JSON-объектом без markdown и без текста вокруг:',
    '{"answer":"ответ по существу","confidence":0.0,"explanation":"1–3 предложения объяснения"}',
    'Правила:',
    '- "answer" — прямой ответ, без повторения выделенного текста и без вводных слов.',
    '- Если фрагмент не содержит вопроса, "answer" — краткое объяснение или вывод.',
    '- Для развёрнутого ответа или кода дай полный ответ по существу (до 8000 символов).'
  ];
  if (coding) lines.push(codeRules(settings));
  lines.push(
    '- Если понять фрагмент невозможно, верни "answer": "" и "confidence": 0.',
    '- "confidence" — число от 0 до 1.',
    coding
      ? '- Объяснение пиши на языке выделенного текста, но код — только на выбранном языке.'
      : '- Пиши на языке выделенного текста.',
    '- Никаких пояснений вне JSON.'
  );
  return lines.join('\n');
}

/** Build the chat messages for one or more quiz questions. */
export function buildMessages(settings, questions) {
  const list = (Array.isArray(questions) ? questions : [questions]).slice(0, MAX_PROMPT_QUESTIONS).map((item, index) => {
    const question = String(item?.question || '').slice(0, 1600);
    const entry = {
      n: index + 1,
      question,
      options: (Array.isArray(item?.options) ? item.options : [])
        .slice(0, MAX_PROMPT_OPTIONS)
        .map((text, optionIndex) => ({ n: optionIndex + 1, text: String(text || '').slice(0, 400) }))
    };
    if (Boolean(item?.multiple) || isMultipleAnswerQuestion(question)) entry.multiple = true;
    return entry;
  });

  const userPayload = {
    questions: list,
    task: 'Для каждого вопроса выбери правильный вариант (для вопросов с "multiple": true — все правильные варианты) и верни JSON.'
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

function appendExtra(system, settings) {
  const extra = String(settings?.extraInstruction || '').trim();
  return extra ? `${system}\n\nДополнительные требования пользователя:\n${extra.slice(0, 1200)}` : system;
}

/** Build the chat messages for one or more open-ended tasks (no options). */
export function buildOpenMessages(settings, tasks) {
  const list = (Array.isArray(tasks) ? tasks : [tasks]).slice(0, MAX_PROMPT_QUESTIONS).map((item, index) => ({
    n: index + 1,
    task: String(typeof item === 'string' ? item : item?.question || item?.task || '').slice(0, 4000)
  }));

  const hasCoding = list.some((item) => isCodingTask(item.task));
  const language = preferredCodeLanguage(settings);
  const userPayload = {
    tasks: list,
    task: hasCoding && language
      ? `Реши каждое задание и верни JSON. Весь код — строго на языке ${language}.`
      : 'Реши каждое задание и верни JSON.'
  };
  if (hasCoding) userPayload.codeLanguage = language || 'auto';

  return [
    { role: 'system', content: appendExtra(buildOpenSystemPrompt(settings, hasCoding), settings) },
    { role: 'user', content: `${OPEN_ASK_PROMPT}\n\n${JSON.stringify(userPayload)}` }
  ];
}

/** Build the chat messages for a text selection ("find the answer" context menu). */
export function buildSelectionMessages(settings, text) {
  const value = String(text || '');
  const coding = isCodingTask(value);
  const language = preferredCodeLanguage(settings);
  const payload = {
    text: value.slice(0, 4000),
    task: coding && language
      ? `Ответь на выделенный фрагмент и верни JSON. Весь код — строго на языке ${language}.`
      : 'Ответь на выделенный фрагмент и верни JSON.'
  };
  if (coding) payload.codeLanguage = language || 'auto';
  return [
    { role: 'system', content: appendExtra(buildSelectionSystemPrompt(settings, coding), settings) },
    { role: 'user', content: JSON.stringify(payload) }
  ];
}

/** Strip markdown fences and isolate the first balanced JSON object. */
export function extractJsonObject(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;

  const fromStart = (source) => {
    const start = source.indexOf('{');
    if (start === -1) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < source.length; i += 1) {
      const char = source[i];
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
            return JSON.parse(source.slice(start, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  };

  // Try the raw text first: a code answer inside a JSON string may itself
  // contain triple backticks (```java ... ```), which must not be mistaken
  // for a markdown fence around the whole reply.
  const direct = fromStart(text);
  if (direct !== null) return direct;

  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)```\s*$/i);
  if (fence) return fromStart(fence[1].trim());
  return null;
}

function clampConfidence(value) {
  const num = typeof value === 'number' ? value : Number.parseFloat(String(value).replace(',', '.'));
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(1, num));
}

function asList(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function normalizeStringList(value) {
  const out = [];
  for (const entry of asList(value)) {
    if (typeof entry !== 'string') continue;
    const text = entry.trim();
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

function normalizeIndexList(value) {
  const out = [];
  for (const entry of asList(value)) {
    if (entry === null || entry === undefined || String(entry).trim() === '') continue;
    const parsed = Number.parseInt(String(entry), 10);
    if (Number.isInteger(parsed) && parsed >= 1 && !out.includes(parsed)) out.push(parsed);
  }
  return out;
}

function normalizeItem(item) {
  const answer = typeof item.answer === 'string' ? item.answer.trim() : '';
  const fromAnswerArray = Array.isArray(item.answer) ? item.answer : [];
  const fromAnswers = Array.isArray(item.answers) ? item.answers : item.answers != null ? [item.answers] : [];
  const answers = normalizeStringList([
    ...fromAnswers,
    ...fromAnswerArray,
    ...asList(item.correctAnswers),
    ...(answer ? [answer] : [])
  ]);
  const confidence = clampConfidence(item.confidence);
  const explanation = typeof item.explanation === 'string' ? item.explanation.trim().slice(0, 800) : '';

  const pluralIndexes = item.answerIndexes !== undefined
    ? item.answerIndexes
    : item.optionIndexes !== undefined
      ? item.optionIndexes
      : item.indexes;
  const singularIndex = item.answerIndex !== undefined
    ? item.answerIndex
    : item.optionIndex !== undefined
      ? item.optionIndex
      : item.index !== undefined
        ? item.index
        : item.option;
  const rawIndexes = normalizeIndexList(pluralIndexes).length
    ? pluralIndexes
    : singularIndex;
  const answerNumbers = normalizeIndexList(rawIndexes);
  const hasPluralShape =
    item.answers != null ||
    Array.isArray(item.answer) ||
    item.answerIndexes != null ||
    item.optionIndexes != null ||
    Array.isArray(item.indexes);
  const multipleShape =
    hasPluralShape ||
    answers.length > 1 ||
    answerNumbers.length > 1;

  return {
    answer,
    answers,
    confidence: confidence ?? (answer || answers.length ? 0.5 : 0),
    explanation,
    answerNumbers,
    multipleShape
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
 * @returns {Array<{answer:string, confidence:number, explanation:string, answerIndex:number|null,
 *   answers?:string[], answerIndexes?:number[]}|null>}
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
    const optionCount = Array.isArray(optionCounts) ? optionCounts[number - 1] : null;
    const answerIndexes = [];
    for (const answerNumber of item.answerNumbers) {
      const zeroBased = answerNumber - 1;
      if (!optionCount || (zeroBased >= 0 && zeroBased < optionCount)) {
        if (!answerIndexes.includes(zeroBased)) answerIndexes.push(zeroBased);
      }
    }
    const entry = {
      answer: item.answer,
      confidence: item.confidence,
      explanation: item.explanation,
      answerIndex: answerIndexes.length ? answerIndexes[0] : null
    };
    if (item.multipleShape) {
      entry.answers = item.answers;
      entry.answerIndexes = answerIndexes;
    }
    result.push(entry);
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

function normalizeOpenItem(item) {
  const answer = typeof item?.answer === 'string' ? item.answer.trim().slice(0, MAX_OPEN_ANSWER_LENGTH) : '';
  let explanation = typeof item?.explanation === 'string' ? item.explanation.trim().slice(0, 1200) : '';
  if (!explanation && typeof item?.solution === 'string') explanation = item.solution.trim().slice(0, 1200);
  const confidence = clampConfidence(item?.confidence) ?? (answer ? 0.5 : 0);
  return { answer, explanation, confidence };
}

/**
 * Parse answers for open-ended tasks.
 * @returns {Array<{answer:string, explanation:string, confidence:number}|null>}
 */
export function parseOpenAnswers(raw, expectedCount = 1) {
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
    let number = Number.parseInt(String(item.n ?? item.taskNumber ?? item.questionNumber ?? ''), 10);
    if (!Number.isInteger(number) || number < 1 || number > expectedCount) number = index + 1;
    if (number < 1 || number > expectedCount || byNumber.has(number)) return;
    byNumber.set(number, normalizeOpenItem(item));
  });

  const result = [];
  for (let number = 1; number <= expectedCount; number += 1) {
    const item = byNumber.get(number);
    result.push(item && item.answer ? item : null);
  }
  return result;
}

/**
 * Parse the reply to a selected text. Unlike multiple-choice answers, the
 * selection is free-form, so a plain-text reply is accepted as a fallback.
 */
export function parseSelectionAnswer(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new MiniAiError('empty_response', 'Модель вернула пустой ответ');
  }

  const data = extractJsonObject(raw);
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const answer = typeof data.answer === 'string' ? data.answer.trim().slice(0, MAX_OPEN_ANSWER_LENGTH) : '';
    const explanation = typeof data.explanation === 'string' ? data.explanation.trim().slice(0, 1200) : '';
    if (answer) {
      return { answer, explanation, confidence: clampConfidence(data.confidence) ?? 0.5 };
    }
  }

  // Tolerant fallback: the model answered in prose instead of JSON.
  const text = raw.trim().replace(/^```(?:\w+)?\s*|\s*```$/g, '').trim();
  if (!text || /^\s*\{/.test(text)) {
    throw new MiniAiError('no_answer', 'Модель не смогла ответить на выделенный текст.');
  }
  return { answer: text.slice(0, MAX_OPEN_ANSWER_LENGTH), explanation: '', confidence: 0.5 };
}
