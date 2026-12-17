/* Mini AI — stored settings (shared by the service worker and options page). */

export const STORAGE_KEY = 'mini_ai_settings_v2';
export const LEGACY_STORAGE_KEY = 'mini_ai_chrome_settings_v1';

export const DEFAULT_SETTINGS = Object.freeze({
  // Keyless free provider by default; DeepSeek API (paid, key) stays opt-in.
  provider: 'pollinations',
  apiKey: '',
  model: 'deepseek-flash',
  baseUrl: 'https://api.deepseek.com',
  geminiApiKey: '',
  geminiModel: 'gemini-2.5-flash',
  groqApiKey: '',
  groqModel: 'llama-3.3-70b-versatile',
  temperature: 0.2,
  maxTokens: 512,
  thinking: false,
  visionFallback: true,
  openTasks: true,
  contextMenu: true,
  // Default language for programming tasks when the task does not name one.
  codeLanguage: 'java',
  timeoutMs: 30000,
  theme: 'graphite',
  extraInstruction: ''
});

export const MODEL_CHOICES = Object.freeze([
  { id: 'deepseek-flash', label: 'deepseek-flash — быстрая, по умолчанию' },
  { id: 'deepseek-v4-pro', label: 'deepseek-v4-pro — точнее, дороже' },
  { id: 'deepseek-chat', label: 'deepseek-chat — прежнее имя модели' },
  { id: 'deepseek-reasoner', label: 'deepseek-reasoner — режим рассуждений' }
]);

function coerce(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  merged.provider = ['pollinations', 'deepseek', 'gemini', 'groq'].includes(merged.provider)
    ? merged.provider
    : 'deepseek';
  merged.theme = ['graphite', 'onyx', 'light'].includes(merged.theme) ? merged.theme : 'graphite';
  merged.apiKey = String(merged.apiKey || '');
  merged.model = String(merged.model || DEFAULT_SETTINGS.model).trim() || DEFAULT_SETTINGS.model;
  merged.baseUrl = String(merged.baseUrl || DEFAULT_SETTINGS.baseUrl).trim() || DEFAULT_SETTINGS.baseUrl;
  merged.geminiApiKey = String(merged.geminiApiKey || '');
  merged.geminiModel =
    String(merged.geminiModel || DEFAULT_SETTINGS.geminiModel).trim() || DEFAULT_SETTINGS.geminiModel;
  merged.groqApiKey = String(merged.groqApiKey || '');
  merged.groqModel = String(merged.groqModel || DEFAULT_SETTINGS.groqModel).trim() || DEFAULT_SETTINGS.groqModel;
  merged.extraInstruction = String(merged.extraInstruction || '');
  merged.temperature = Math.max(0, Math.min(2, Number(merged.temperature)));
  if (!Number.isFinite(merged.temperature)) merged.temperature = DEFAULT_SETTINGS.temperature;
  merged.maxTokens = Math.max(64, Math.min(4096, Number(merged.maxTokens) || DEFAULT_SETTINGS.maxTokens));
  merged.timeoutMs = Math.max(5000, Math.min(120000, Number(merged.timeoutMs) || DEFAULT_SETTINGS.timeoutMs));
  merged.thinking = Boolean(merged.thinking);
  merged.visionFallback = merged.visionFallback !== false;
  merged.openTasks = merged.openTasks !== false;
  merged.contextMenu = merged.contextMenu !== false;
  merged.codeLanguage = ['java', 'python', 'javascript', 'cpp', 'csharp', 'auto'].includes(merged.codeLanguage)
    ? merged.codeLanguage
    : DEFAULT_SETTINGS.codeLanguage;
  return merged;
}

export function normalizeSettings(raw) {
  return coerce(raw);
}

/** Read settings, migrating the pre-2.0 popup settings on first run. */
export async function getSettings() {
  const data = await chrome.storage.local.get([STORAGE_KEY, LEGACY_STORAGE_KEY]);
  if (data[STORAGE_KEY]) return coerce(data[STORAGE_KEY]);

  const legacy = data[LEGACY_STORAGE_KEY];
  if (legacy && typeof legacy === 'object') {
    const migrated = coerce({
      provider: 'pollinations',
      theme: legacy.theme,
      temperature: legacy.temperature,
      extraInstruction: legacy.systemInstruction,
      model: legacy.model === 'deepseek-chat' ? 'deepseek-chat' : DEFAULT_SETTINGS.model
    });
    await chrome.storage.local.set({ [STORAGE_KEY]: migrated });
    return migrated;
  }
  return { ...DEFAULT_SETTINGS };
}

export async function saveSettings(next) {
  const settings = coerce({ ...(await getSettings()), ...next });
  await chrome.storage.local.set({ [STORAGE_KEY]: settings });
  return settings;
}
