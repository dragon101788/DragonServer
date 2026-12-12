'use strict';

const api = window.dragonClientSettings;
const input = document.getElementById('server-url');
const defaultHint = document.getElementById('default-url');
const errorBox = document.getElementById('error');
let defaultUrl = '';

function showError(message) {
  errorBox.textContent = message || '';
}

async function load() {
  const data = await api.load();
  input.value = data.serverUrl;
  defaultUrl = data.defaultUrl;
  defaultHint.textContent = `默认地址：${data.defaultUrl}`;
  input.focus();
  input.select();
}

document.getElementById('save').addEventListener('click', async () => {
  showError('');
  const result = await api.save(input.value);
  if (!result || !result.ok) {
    showError(result?.error || '保存失败');
    return;
  }
  api.close();
});

document.getElementById('reset').addEventListener('click', () => {
  input.value = defaultUrl;
  showError('');
  input.focus();
});

document.getElementById('cancel').addEventListener('click', () => api.close());

input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    document.getElementById('save').click();
  }
});

load().catch((error) => showError(String(error)));
