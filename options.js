/* Mini AI — settings page logic (no popup, no analysis here). */

import { MODEL_CHOICES, getSettings, saveSettings } from './lib/settings.js';
import { testConnection } from './api/index.js';

const form = document.getElementById('settingsForm');
const providerSelect = document.getElementById('provider');
const apiKeyInput = document.getElementById('apiKey');
const modelInput = document.getElementById('model');
const modelChoices = document.getElementById('modelChoices');
const baseUrlInput = document.getElementById('baseUrl');
const thinkingInput = document.getElementById('thinking');
const geminiApiKeyInput = document.getElementById('geminiApiKey');
const geminiModelInput = document.getElementById('geminiModel');
const toggleGeminiKeyBtn = document.getElementById('toggleGeminiKey');
const groqApiKeyInput = document.getElementById('groqApiKey');
const groqModelInput = document.getElementById('groqModel');
const toggleGroqKeyBtn = document.getElementById('toggleGroqKey');
const visionFallbackInput = document.getElementById('visionFallback');
const openTasksInput = document.getElementById('openTasks');
const contextMenuInput = document.getElementById('contextMenu');
const codeLanguageSelect = document.getElementById('codeLanguage');
const temperatureInput = document.getElementById('temperature');
const temperatureValue = document.getElementById('temperatureValue');
const maxTokensInput = document.getElementById('maxTokens');
const timeoutInput = document.getElementById('timeoutMs');
const extraInstructionInput = document.getElementById('extraInstruction');
const themeSelect = document.getElementById('theme');
const statusEl = document.getElementById('status');
const saveBtn = document.getElementById('saveBtn');
const testBtn = document.getElementById('testBtn');
const toggleKeyBtn = document.getElementById('toggleKey');
const versionEl = document.getElementById('buildVersion');

for (const choice of MODEL_CHOICES) {
  const option = document.createElement('option');
  option.value = choice.id;
  option.label = choice.label;
  modelChoices.appendChild(option);
}

versionEl.textContent = `v${chrome.runtime.getManifest().version}`;

function setStatus(message, kind = '') {
  statusEl.textContent = message;
  statusEl.dataset.kind = kind;
}

function syncProviderFields() {
  const provider = providerSelect.value;
  for (const field of document.querySelectorAll('[data-when]')) {
    field.hidden = field.dataset.when !== provider;
  }
}

function readForm() {
  return {
    provider: providerSelect.value,
    apiKey: apiKeyInput.value.trim(),
    model: modelInput.value.trim(),
    baseUrl: baseUrlInput.value.trim(),
    geminiApiKey: geminiApiKeyInput.value.trim(),
    geminiModel: geminiModelInput.value.trim(),
    groqApiKey: groqApiKeyInput.value.trim(),
    groqModel: groqModelInput.value.trim(),
    thinking: thinkingInput.checked,
    visionFallback: visionFallbackInput.checked,
    openTasks: openTasksInput.checked,
    contextMenu: contextMenuInput.checked,
    codeLanguage: codeLanguageSelect.value,
    temperature: Number(temperatureInput.value),
    maxTokens: Number(maxTokensInput.value),
    timeoutMs: Math.round(Number(timeoutInput.value) * 1000),
    extraInstruction: extraInstructionInput.value.trim(),
    theme: themeSelect.value
  };
}

function fillForm(settings) {
  providerSelect.value = settings.provider;
  apiKeyInput.value = settings.apiKey;
  modelInput.value = settings.model;
  baseUrlInput.value = settings.baseUrl;
  geminiApiKeyInput.value = settings.geminiApiKey;
  geminiModelInput.value = settings.geminiModel;
  groqApiKeyInput.value = settings.groqApiKey;
  groqModelInput.value = settings.groqModel;
  thinkingInput.checked = settings.thinking;
  visionFallbackInput.checked = settings.visionFallback;
  openTasksInput.checked = settings.openTasks !== false;
  contextMenuInput.checked = settings.contextMenu !== false;
  codeLanguageSelect.value = settings.codeLanguage || 'java';
  temperatureInput.value = String(settings.temperature);
  temperatureValue.textContent = String(settings.temperature);
  maxTokensInput.value = String(settings.maxTokens);
  timeoutInput.value = String(Math.round(settings.timeoutMs / 1000));
  extraInstructionInput.value = settings.extraInstruction;
  themeSelect.value = settings.theme;
  document.body.dataset.theme = settings.theme;
  syncProviderFields();
}

providerSelect.addEventListener('change', () => {
  syncProviderFields();
  setStatus('');
});

temperatureInput.addEventListener('input', () => {
  temperatureValue.textContent = temperatureInput.value;
});

themeSelect.addEventListener('change', () => {
  document.body.dataset.theme = themeSelect.value;
});

function bindKeyToggle(button, input) {
  button.addEventListener('click', () => {
    const hidden = input.type === 'password';
    input.type = hidden ? 'text' : 'password';
    button.textContent = hidden ? 'Скрыть' : 'Показать';
  });
}

bindKeyToggle(toggleKeyBtn, apiKeyInput);
bindKeyToggle(toggleGeminiKeyBtn, geminiApiKeyInput);
bindKeyToggle(toggleGroqKeyBtn, groqApiKeyInput);

function missingProviderKey(values) {
  if (values.provider === 'deepseek' && !values.apiKey) {
    return { input: apiKeyInput, message: 'Укажите API-ключ DeepSeek или выберите публичный сервис.' };
  }
  if (values.provider === 'gemini' && !values.geminiApiKey) {
    return { input: geminiApiKeyInput, message: 'Укажите API-ключ Gemini или выберите публичный сервис.' };
  }
  if (values.provider === 'groq' && !values.groqApiKey) {
    return { input: groqApiKeyInput, message: 'Укажите API-ключ Groq или выберите публичный сервис.' };
  }
  return null;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const values = readForm();
  const missing = missingProviderKey(values);
  if (missing) {
    setStatus(missing.message, 'error');
    missing.input.focus();
    return;
  }
  saveBtn.disabled = true;
  try {
    fillForm(await saveSettings(values));
    setStatus('Сохранено.', 'ok');
  } catch (error) {
    setStatus(`Не удалось сохранить: ${error?.message || error}`, 'error');
  } finally {
    saveBtn.disabled = false;
  }
});

testBtn.addEventListener('click', async () => {
  const values = readForm();
  const missing = missingProviderKey(values);
  if (missing) {
    setStatus(missing.message, 'error');
    missing.input.focus();
    return;
  }
  testBtn.disabled = true;
  try {
    // Save first: otherwise a successful test uses the form values while page
    // clicks and the context menu still read the old provider from storage.
    fillForm(await saveSettings(values));
    setStatus('Настройки сохранены. Проверяю подключение…');
    const result = await testConnection({ ...values, timeoutMs: Math.min(values.timeoutMs, 30000) });
    const note = result.resolvedIndex === null ? ' (ответ не сопоставлен с вариантом)' : '';
    setStatus(`Подключение работает. Ответ модели: ${result.answer || '—'}${note}`, 'ok');
  } catch (error) {
    setStatus(error?.message || 'Подключение не удалось.', 'error');
  } finally {
    testBtn.disabled = false;
  }
});

(async () => {
  try {
    fillForm(await getSettings());
  } catch (error) {
    setStatus(`Не удалось прочитать настройки: ${error?.message || error}`, 'error');
  }
})();
