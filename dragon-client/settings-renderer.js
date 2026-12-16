'use strict';

const api = window.dragonClientSettings;
const input = document.getElementById('server-url');
const defaultHint = document.getElementById('default-url');
const errorBox = document.getElementById('error');
const launchInput = document.getElementById('launch-at-startup');
const startupHint = document.getElementById('startup-hint');
const shortcutEnabledInput = document.getElementById('shortcut-enabled');
const shortcutInput = document.getElementById('global-shortcut');
const resetShortcutButton = document.getElementById('reset-shortcut');
const shortcutStatus = document.getElementById('shortcut-status');

let defaultUrl = '';
let defaultShortcut = 'Ctrl+Alt+E';
let clientState = null;
let recording = false;

const NAMED_KEYS = {
  Space: 'Space',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Escape: 'Escape',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
};

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'MetaLeft',
  'MetaRight',
]);

function showError(message) {
  errorBox.textContent = message || '';
}

function setShortcutStatus(message, isError) {
  shortcutStatus.textContent = message || '';
  shortcutStatus.classList.toggle('error', Boolean(isError));
}

function keyFromEvent(event) {
  const code = event.code || '';
  let match = /^Key([A-Z])$/.exec(code);
  if (match) return match[1];
  match = /^Digit([0-9])$/.exec(code);
  if (match) return match[1];
  match = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code);
  if (match) return `F${match[1]}`;
  if (NAMED_KEYS[code]) return NAMED_KEYS[code];
  return '';
}

function isModifierOnly(event) {
  if (MODIFIER_CODES.has(event.code)) return true;
  return ['Control', 'Alt', 'Shift', 'Meta', 'OS'].includes(event.key);
}

function updateShortcutControls() {
  const enabled = Boolean(clientState?.globalShortcutEnabled);
  shortcutEnabledInput.checked = enabled;
  shortcutInput.disabled = !enabled;
  resetShortcutButton.disabled = !enabled;
  if (!recording) {
    shortcutInput.value = clientState?.globalShortcut || '';
  }
  if (!clientState) return;
  if (!enabled) {
    setShortcutStatus('全局快捷键已关闭。', false);
  } else if (clientState.shortcutError) {
    setShortcutStatus(clientState.shortcutError, true);
  } else if (clientState.shortcutRegistered) {
    setShortcutStatus(`快捷键 ${clientState.globalShortcut} 已生效。`, false);
  } else {
    setShortcutStatus('快捷键尚未生效，请更换后重试。', true);
  }
}

function applyClientState(state) {
  clientState = state;
  defaultShortcut = state.defaultGlobalShortcut || 'Ctrl+Alt+E';
  const supported = state.startupSupported !== false;
  launchInput.checked = Boolean(state.launchAtStartup);
  launchInput.disabled = !supported;
  startupHint.textContent = supported
    ? '登录 Windows 后自动启动 DragonClient。'
    : '当前运行方式不支持写入开机启动项（仅打包后的客户端可用）。';
  updateShortcutControls();
}

function stopRecording(restore) {
  recording = false;
  shortcutInput.classList.remove('recording');
  if (restore) shortcutInput.value = clientState?.globalShortcut || '';
}

function startRecording() {
  if (recording || !clientState?.globalShortcutEnabled) return;
  recording = true;
  shortcutInput.classList.add('recording');
  shortcutInput.value = '按下组合键…';
  setShortcutStatus('', false);
}

async function savePatch(patch, failureStatus) {
  try {
    const result = await api.saveClientSettings(patch);
    if (!result || !result.ok) {
      const message = result?.error || '保存失败';
      showError(message);
      if (failureStatus) setShortcutStatus(message, true);
      return false;
    }
    showError('');
    applyClientState(result);
    return true;
  } catch (error) {
    const message = String(error);
    showError(message);
    if (failureStatus) setShortcutStatus(message, true);
    return false;
  }
}

async function load() {
  const [data, client] = await Promise.all([api.load(), api.getClientSettings()]);
  if (!data || !data.ok) throw new Error(data?.error || '读取设置失败');
  input.value = data.serverUrl;
  defaultUrl = data.defaultUrl;
  defaultHint.textContent = `默认地址：${data.defaultUrl}`;
  if (!client || !client.ok) throw new Error(client?.error || '读取客户端设置失败');
  applyClientState(client);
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

launchInput.addEventListener('change', async () => {
  const desired = launchInput.checked;
  launchInput.disabled = true;
  const ok = await savePatch({ launchAtStartup: desired });
  if (!ok) launchInput.checked = Boolean(clientState?.launchAtStartup);
  launchInput.disabled = clientState?.startupSupported === false;
});

shortcutEnabledInput.addEventListener('change', async () => {
  const desired = shortcutEnabledInput.checked;
  shortcutEnabledInput.disabled = true;
  const ok = await savePatch({ globalShortcutEnabled: desired }, true);
  shortcutEnabledInput.disabled = false;
  if (!ok) {
    shortcutEnabledInput.checked = Boolean(clientState?.globalShortcutEnabled);
    updateShortcutControls();
  }
});

resetShortcutButton.addEventListener('click', async () => {
  if (recording) stopRecording(true);
  await savePatch(
    { globalShortcut: defaultShortcut, globalShortcutEnabled: true },
    true,
  );
});

shortcutInput.addEventListener('focus', startRecording);
shortcutInput.addEventListener('click', startRecording);
shortcutInput.addEventListener('blur', () => {
  if (recording) stopRecording(true);
});

shortcutInput.addEventListener('keydown', async (event) => {
  if (!recording) return;
  event.preventDefault();
  event.stopPropagation();
  if (isModifierOnly(event)) return;
  if (
    event.code === 'Escape' &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    !event.metaKey
  ) {
    stopRecording(true);
    updateShortcutControls();
    return;
  }
  const key = keyFromEvent(event);
  if (!key) {
    setShortcutStatus('不支持该按键，请使用字母、数字、F1-F24 或方向键。', true);
    return;
  }
  const modifiers = [];
  if (event.ctrlKey) modifiers.push('Ctrl');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  if (event.metaKey) modifiers.push('Super');
  if (!modifiers.length) {
    setShortcutStatus('快捷键需要至少一个修饰键（Ctrl/Alt/Shift）。', true);
    return;
  }
  const shortcut = [...modifiers, key].join('+');
  stopRecording(false);
  shortcutInput.value = shortcut;
  const ok = await savePatch({ globalShortcut: shortcut }, true);
  if (!ok) {
    shortcutInput.value = clientState?.globalShortcut || '';
  }
});

load().catch((error) => showError(String(error)));
