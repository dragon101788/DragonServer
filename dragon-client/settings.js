'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_URL = 'https://dragon101788.top:8900/';
const DEFAULT_GLOBAL_SHORTCUT = 'Ctrl+Alt+E';

const MODIFIER_ALIASES = new Map([
  ['ctrl', 'Ctrl'],
  ['control', 'Ctrl'],
  ['cmdorctrl', 'Ctrl'],
  ['commandorcontrol', 'Ctrl'],
  ['alt', 'Alt'],
  ['option', 'Alt'],
  ['shift', 'Shift'],
  ['super', 'Super'],
  ['meta', 'Super'],
  ['win', 'Super'],
  ['windows', 'Super'],
]);

const KEY_ALIASES = new Map([
  ['space', 'Space'],
  ['enter', 'Enter'],
  ['return', 'Enter'],
  ['esc', 'Escape'],
  ['escape', 'Escape'],
  ['tab', 'Tab'],
  ['backspace', 'Backspace'],
  ['delete', 'Delete'],
  ['del', 'Delete'],
  ['insert', 'Insert'],
  ['ins', 'Insert'],
  ['home', 'Home'],
  ['end', 'End'],
  ['pageup', 'PageUp'],
  ['pgup', 'PageUp'],
  ['pagedown', 'PageDown'],
  ['pgdn', 'PageDown'],
  ['up', 'Up'],
  ['arrowup', 'Up'],
  ['down', 'Down'],
  ['arrowdown', 'Down'],
  ['left', 'Left'],
  ['arrowleft', 'Left'],
  ['right', 'Right'],
  ['arrowright', 'Right'],
  ['plus', 'Plus'],
]);

const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Super'];

function normalizeKey(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  const lower = value.toLowerCase();
  if (/^[a-z]$/.test(lower)) return lower.toUpperCase();
  if (/^[0-9]$/.test(lower)) return lower;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) return lower.toUpperCase();
  if (KEY_ALIASES.has(lower)) return KEY_ALIASES.get(lower);
  return '';
}

/** 规范化全局快捷键（例如 Ctrl+Alt+E），只允许「至少一个修饰键 + 一个主按键」。 */
function normalizeShortcut(raw) {
  if (typeof raw !== 'string') throw new Error('快捷键格式不正确');
  const parts = raw
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) throw new Error('请输入快捷键');
  const modifiers = new Set();
  let key = '';
  for (const part of parts) {
    const modifier = MODIFIER_ALIASES.get(part.toLowerCase());
    if (modifier) {
      if (modifiers.has(modifier)) throw new Error('快捷键包含重复的修饰键');
      modifiers.add(modifier);
      continue;
    }
    const normalizedKey = normalizeKey(part);
    if (!normalizedKey) throw new Error(`不支持的按键：${part}`);
    if (key) throw new Error('快捷键只能包含一个主按键');
    key = normalizedKey;
  }
  if (!key) throw new Error('快捷键缺少主按键');
  if (!modifiers.size) throw new Error('快捷键需要至少一个修饰键（Ctrl/Alt/Shift）');
  const ordered = MODIFIER_ORDER.filter((item) => modifiers.has(item));
  return [...ordered, key].join('+');
}

function normalizeUrl(raw) {
  let value = String(raw || '').trim();
  if (!value) throw new Error('请输入服务器地址');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    value = `http://${value}`;
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('服务器地址格式不正确');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('只支持 http:// 或 https://');
  }
  if (!url.hostname) throw new Error('服务器地址缺少主机名');
  if (url.username || url.password) throw new Error('服务器地址不能包含用户名/密码');

  url.hash = '';
  url.search = '';
  let pathname = url.pathname || '/';
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  pathname = pathname.replace(/\/+$/, '');
  url.pathname = `${pathname}/`;
  return url.href;
}

function settingsPath(userData) {
  return path.join(userData, 'settings.json');
}

function normalizeShortcutOr(value, fallback = DEFAULT_GLOBAL_SHORTCUT) {
  try {
    return normalizeShortcut(value);
  } catch {
    return fallback;
  }
}

function load(userData) {
  let serverUrl = DEFAULT_URL;
  let launchAtStartup = true;
  let globalShortcutEnabled = true;
  let globalShortcut = DEFAULT_GLOBAL_SHORTCUT;
  let lastDownloadDir = '';
  try {
    const data = JSON.parse(fs.readFileSync(settingsPath(userData), 'utf8'));
    if (data && typeof data.serverUrl === 'string') {
      serverUrl = normalizeUrl(data.serverUrl);
    }
    if (data && typeof data.launchAtStartup === 'boolean') {
      launchAtStartup = data.launchAtStartup;
    }
    if (data && typeof data.globalShortcutEnabled === 'boolean') {
      globalShortcutEnabled = data.globalShortcutEnabled;
    }
    if (data && typeof data.globalShortcut === 'string') {
      globalShortcut = normalizeShortcutOr(data.globalShortcut);
    }
    if (data && typeof data.lastDownloadDir === 'string') {
      lastDownloadDir = data.lastDownloadDir;
    }
  } catch {
    /* 文件不存在或损坏时使用默认值 */
  }
  return {
    serverUrl,
    launchAtStartup,
    globalShortcutEnabled,
    globalShortcut,
    lastDownloadDir,
  };
}

function writeSettings(userData, data) {
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(
    settingsPath(userData),
    `${JSON.stringify(
      {
        serverUrl: data.serverUrl,
        launchAtStartup: data.launchAtStartup !== false,
        globalShortcutEnabled: data.globalShortcutEnabled !== false,
        globalShortcut: normalizeShortcutOr(data.globalShortcut),
        lastDownloadDir:
          typeof data.lastDownloadDir === 'string' ? data.lastDownloadDir : '',
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
}

function save(userData, serverUrl) {
  const normalized = normalizeUrl(serverUrl);
  const current = load(userData);
  writeSettings(userData, { ...current, serverUrl: normalized });
  return normalized;
}

/** 保存客户端本机偏好（开机启动 / 全局快捷键），保留服务器地址。 */
function savePreferences(userData, patch) {
  const current = load(userData);
  const next = { ...current };
  if (typeof patch?.launchAtStartup === 'boolean') {
    next.launchAtStartup = patch.launchAtStartup;
  }
  if (typeof patch?.globalShortcutEnabled === 'boolean') {
    next.globalShortcutEnabled = patch.globalShortcutEnabled;
  }
  if (patch?.globalShortcut !== undefined) {
    next.globalShortcut = normalizeShortcut(patch.globalShortcut);
  }
  writeSettings(userData, next);
  return next;
}

/** 记住上次下载目录，下次保存时作为默认位置。 */
function saveLastDownloadDir(userData, dir) {
  const current = load(userData);
  const next = { ...current, lastDownloadDir: typeof dir === 'string' ? dir : '' };
  writeSettings(userData, next);
  return next.lastDownloadDir;
}

module.exports = {
  DEFAULT_URL,
  DEFAULT_GLOBAL_SHORTCUT,
  normalizeUrl,
  normalizeShortcut,
  load,
  save,
  savePreferences,
  saveLastDownloadDir,
};
