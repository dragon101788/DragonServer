'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_URL = 'https://dragon101788.top:8900/';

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

function load(userData) {
  let serverUrl = DEFAULT_URL;
  try {
    const data = JSON.parse(fs.readFileSync(settingsPath(userData), 'utf8'));
    if (data && typeof data.serverUrl === 'string') {
      serverUrl = normalizeUrl(data.serverUrl);
    }
  } catch {
    /* 文件不存在或损坏时使用默认地址 */
  }
  return { serverUrl };
}

function save(userData, serverUrl) {
  const normalized = normalizeUrl(serverUrl);
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(
    settingsPath(userData),
    `${JSON.stringify({ serverUrl: normalized }, null, 2)}\n`,
    'utf8',
  );
  return normalized;
}

module.exports = {
  DEFAULT_URL,
  normalizeUrl,
  load,
  save,
};
