'use strict';

/**
 * DragonClient 系统剪贴板桥：
 * - 把 WebDAV 中的文件/文件夹下载到本机临时目录，再由主进程写入 CF_HDROP；
 * - 把系统剪贴板里的本机文件/文件夹通过 WebDAV 上传到当前目录。
 *
 * 所有 WebDAV 请求都由本模块用用户的 token 直接发往 8900，客户端不依赖
 * 服务端暴露本机路径，因此客户端装在别的电脑上也能正常工作。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const CLIPBOARD_ROOT = path.join(os.tmpdir(), 'DragonClientClipboard');
const MAX_ENTRIES = 500;
const MAX_PATH_LENGTH = 4096;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_TREE_ENTRIES = 200000;
const MAX_DEPTH = 64;

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:">
  <D:prop>
    <D:displayname/>
    <D:resourcetype/>
    <D:getcontentlength/>
    <D:getlastmodified/>
  </D:prop>
</D:propfind>`;

const MIME = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.zip': 'application/zip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
};

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function normalizePath(value) {
  const parts = String(value || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.');
  return parts.length ? `/${parts.join('/')}` : '/';
}

function safeWebdavPath(value) {
  const normalized = normalizePath(value);
  for (const part of normalized.split('/').filter(Boolean)) {
    if (part === '..' || part.includes(':')) throw new Error('非法路径');
  }
  return normalized;
}

function encodeWebdavPath(value) {
  return safeWebdavPath(value)
    .split('/')
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join('/');
}

function webdavUrl(base, value) {
  const encoded = encodeWebdavPath(value);
  return `${String(base).replace(/\/+$/, '')}/WEBDAV${encoded ? `/${encoded}` : '/'}`;
}

function joinPath(directory, name) {
  const base = safeWebdavPath(directory);
  const clean = String(name || '').replace(/[\\/]/g, '');
  if (!clean || clean === '.' || clean === '..') throw new Error('非法名称');
  return base === '/' ? `/${clean}` : `${base}/${clean}`;
}

function entryName(webdavPath) {
  const normalized = normalizePath(webdavPath);
  return normalized === '/' ? '/' : normalized.split('/').pop() || normalized;
}

function isSameOrInside(candidate, parent) {
  const child = normalizePath(candidate);
  const base = normalizePath(parent);
  if (base === '/') return child !== '/';
  return child === base || child.startsWith(`${base}/`);
}

function sanitizeLocalName(name) {
  let value = String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!value || value === '.' || value === '..') value = '未命名';
  if (WINDOWS_RESERVED.test(value)) value = `_${value}`;
  return value.slice(0, 180);
}

function uniqueLocalPath(directory, name) {
  let candidate = path.join(directory, name);
  if (!fs.existsSync(candidate)) return candidate;
  const extension = path.extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  for (let index = 1; index < 1000; index += 1) {
    candidate = path.join(directory, `${stem} (${index})${extension}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error('同名文件过多');
}

function mimeType(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function isDevicePath(value) {
  const normalized = String(value || '');
  return normalized.startsWith('\\\\?\\') || normalized.startsWith('\\\\.\\');
}

async function rawRequest(urlString, options = {}) {
  const url = new URL(urlString);
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = lib.request(
      url,
      {
        method: options.method || 'GET',
        headers: options.headers || {},
        // 只连当前配置的服务器；客户端按设置跳过证书校验（支持 IP/自签/域名不匹配）。
        rejectUnauthorized: false,
      },
      (response) => resolve({ request, response }),
    );
    request.on('error', reject);
    request.setTimeout(30 * 60 * 1000, () => request.destroy(new Error('网络请求超时')));
    if (options.body == null) {
      request.end();
    } else if (typeof options.body.pipe === 'function') {
      options.body.pipe(request);
    } else {
      request.end(options.body);
    }
  });
}

async function readLimited(stream, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    if (size < maxBytes) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buffer.subarray(0, Math.max(0, maxBytes - size)));
      size += buffer.length;
    }
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function requestText(urlString, options = {}) {
  const { response } = await rawRequest(urlString, options);
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_RESPONSE_BYTES) {
      response.destroy();
      throw new Error('服务器响应过大');
    }
    chunks.push(buffer);
  }
  return {
    status: response.statusCode,
    headers: response.headers,
    text: Buffer.concat(chunks).toString('utf8'),
  };
}

function decodeHref(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function hrefToPath(href, base) {
  let url;
  try {
    url = new URL(href, base);
  } catch {
    return '/';
  }
  const parts = url.pathname
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  if (parts[0] && parts[0].toUpperCase() === 'WEBDAV') parts.shift();
  return parts.length ? `/${parts.join('/')}` : '/';
}

function parseMultiStatus(xml, base) {
  const entries = [];
  const responseRe =
    /<(?:[A-Za-z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?response>/gi;
  let match;
  while ((match = responseRe.exec(xml))) {
    const block = match[1];
    const hrefMatch = block.match(
      /<(?:[A-Za-z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?href>/i,
    );
    if (!hrefMatch) continue;
    const href = decodeHref(hrefMatch[1].trim());
    const isDirectory = /<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(block);
    const sizeMatch = block.match(
      /<(?:[A-Za-z0-9_-]+:)?getcontentlength\b[^>]*>([\s\S]*?)<\//i,
    );
    entries.push({
      path: hrefToPath(href, base),
      isDirectory,
      size: Number(sizeMatch ? sizeMatch[1] : 0) || 0,
    });
  }
  return entries;
}

async function propfind(base, token, webdavPath, depth) {
  const body = PROPFIND_BODY;
  const result = await requestText(webdavUrl(base, webdavPath), {
    method: 'PROPFIND',
    headers: {
      Authorization: `Bearer ${token}`,
      Depth: String(depth),
      'Content-Type': 'application/xml; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    },
    body,
  });
  if (result.status === 404) return null;
  if (result.status !== 207) {
    throw new Error(
      `读取目录失败（HTTP ${result.status}）${result.text ? `：${result.text.slice(0, 200)}` : ''}`,
    );
  }
  return parseMultiStatus(result.text, base);
}

async function getEntry(base, token, webdavPath) {
  const normalized = safeWebdavPath(webdavPath);
  const entries = await propfind(base, token, normalized, 0);
  if (!entries) return null;
  return (
    entries.find((item) => item.path === normalized) ||
    entries[0] ||
    null
  );
}

async function listChildren(base, token, webdavPath) {
  const normalized = safeWebdavPath(webdavPath);
  const entries = await propfind(base, token, normalized, 1);
  if (!entries) return [];
  return entries.filter(
    (item) =>
      item.path !== normalized &&
      (normalized === '/' ? item.path !== '/' : item.path.startsWith(`${normalized}/`)),
  );
}

async function downloadFile(url, token, filePath) {
  const { response } = await rawRequest(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    const body = await readLimited(response, 4096);
    throw new Error(`下载失败（HTTP ${response.statusCode}）${body ? `：${body}` : ''}`);
  }
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await pipeline(response, fs.createWriteStream(filePath));
}

async function downloadTree({
  base,
  token,
  webdavPath,
  localPath,
  depth = 0,
  visited = new Set(),
  counter = { entries: 0 },
}) {
  if (depth > MAX_DEPTH) throw new Error('目录层级过深');
  if (counter.entries > MAX_TREE_ENTRIES) throw new Error('文件数量过多');
  const normalized = safeWebdavPath(webdavPath);
  if (visited.has(normalized)) return;
  visited.add(normalized);

  const self = await getEntry(base, token, normalized);
  if (!self) throw new Error('路径不存在');

  if (!self.isDirectory) {
    await downloadFile(webdavUrl(base, normalized), token, localPath);
    return;
  }

  await fsp.mkdir(localPath, { recursive: true });
  const children = await listChildren(base, token, normalized);
  for (const child of children) {
    counter.entries += 1;
    if (counter.entries > MAX_TREE_ENTRIES) throw new Error('文件数量过多');
    const childLocal = uniqueLocalPath(localPath, sanitizeLocalName(entryName(child.path)));
    if (child.isDirectory) {
      await downloadTree({
        base,
        token,
        webdavPath: child.path,
        localPath: childLocal,
        depth: depth + 1,
        visited,
        counter,
      });
    } else {
      await downloadFile(webdavUrl(base, child.path), token, childLocal);
    }
  }
}

async function mkcol(base, token, webdavPath) {
  const { response } = await rawRequest(webdavUrl(base, webdavPath), {
    method: 'MKCOL',
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await readLimited(response, 2048);
  if (![200, 201, 405].includes(response.statusCode)) {
    throw new Error(
      `创建文件夹失败（HTTP ${response.statusCode}）${body ? `：${body}` : ''}`,
    );
  }
}

async function deletePath(base, token, webdavPath) {
  try {
    const { response } = await rawRequest(webdavUrl(base, webdavPath), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    await readLimited(response, 1024);
  } catch {
    /* 清理失败不影响主流程 */
  }
}

async function uniqueName(base, token, directory, name, isDirectory) {
  let candidate = joinPath(directory, name);
  for (let index = 0; index < 1000; index += 1) {
    if (!(await getEntry(base, token, candidate))) return candidate.split('/').pop();
    const extension = isDirectory ? '' : path.extname(name);
    const stem = extension ? name.slice(0, -extension.length) : name;
    candidate = joinPath(directory, `${stem} (${index + 1})${extension}`);
  }
  throw new Error('同名文件过多，无法自动重命名');
}

async function uploadFile(base, token, webdavPath, localPath) {
  const stat = await fsp.stat(localPath);
  const { response } = await rawRequest(webdavUrl(base, webdavPath), {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': mimeType(localPath),
      'Content-Length': stat.size,
    },
    body: fs.createReadStream(localPath),
  });
  const body = await readLimited(response, 4096);
  if (![200, 201, 204].includes(response.statusCode)) {
    throw new Error(
      `上传失败（HTTP ${response.statusCode}）${body ? `：${body}` : ''}`,
    );
  }
}

async function uploadDirectoryContents({
  base,
  token,
  sourcePath,
  targetPath,
  depth = 0,
  visited = new Set(),
  counter = { entries: 0 },
}) {
  if (depth > MAX_DEPTH) throw new Error('目录层级过深');
  if (counter.entries > MAX_TREE_ENTRIES) throw new Error('文件数量过多');
  let realPath;
  try {
    realPath = await fsp.realpath(sourcePath);
  } catch {
    realPath = sourcePath;
  }
  if (visited.has(realPath)) return;
  visited.add(realPath);

  const items = await fsp.readdir(sourcePath, { withFileTypes: true });
  for (const item of items) {
    counter.entries += 1;
    if (counter.entries > MAX_TREE_ENTRIES) throw new Error('文件数量过多');
    const childSource = path.join(sourcePath, item.name);
    const childStat = await fsp.lstat(childSource).catch(() => null);
    if (!childStat || childStat.isSymbolicLink()) continue;
    if (!childStat.isDirectory() && !childStat.isFile()) continue;
    const childTarget = joinPath(targetPath, item.name);
    if (childStat.isDirectory()) {
      await mkcol(base, token, childTarget);
      await uploadDirectoryContents({
        base,
        token,
        sourcePath: childSource,
        targetPath: childTarget,
        depth: depth + 1,
        visited,
        counter,
      });
    } else {
      await uploadFile(base, token, childTarget, childSource);
    }
  }
}

async function uploadTree({ base, token, targetDir, sourcePath }) {
  const stat = await fsp.lstat(sourcePath);
  if (stat.isSymbolicLink()) throw new Error('不支持符号链接/junction');
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('不支持的文件类型');

  const name = path.basename(sourcePath);
  if (!name || name === '.' || name === '..') throw new Error('非法名称');
  const targetName = await uniqueName(base, token, targetDir, name, stat.isDirectory());
  const targetPath = joinPath(targetDir, targetName);

  if (stat.isFile()) {
    await uploadFile(base, token, targetPath, sourcePath);
    return targetName;
  }

  await mkcol(base, token, targetPath);
  try {
    await uploadDirectoryContents({
      base,
      token,
      sourcePath,
      targetPath,
    });
  } catch (error) {
    await deletePath(base, token, targetPath);
    throw error;
  }
  return targetName;
}

async function pastePaths({ base, token, target, sources }) {
  const targetPath = safeWebdavPath(target);
  const targetEntry = await getEntry(base, token, targetPath);
  if (!targetEntry || !targetEntry.isDirectory) throw new Error('目标不是文件夹');

  const imported = [];
  const failed = [];
  for (const source of sources) {
    const name = path.basename(String(source || '')) || '未知';
    try {
      if (isDevicePath(source)) throw new Error('不支持设备路径');
      const stat = await fsp.lstat(source);
      if (stat.isSymbolicLink()) throw new Error('不支持符号链接/junction');
      if (!stat.isFile() && !stat.isDirectory()) throw new Error('不支持的文件类型');
      const targetName = await uploadTree({
        base,
        token,
        targetDir: targetPath,
        sourcePath: source,
      });
      imported.push(targetName);
    } catch (error) {
      failed.push({ name, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { imported, failed };
}

async function copyEntriesToTemp({ base, token, entries, tempRoot }) {
  await fsp.mkdir(tempRoot, { recursive: true });
  const paths = [];
  const failed = [];
  for (const entry of entries) {
    const name = entryName(entry.path);
    let localPath = '';
    try {
      localPath = uniqueLocalPath(tempRoot, sanitizeLocalName(name));
      await downloadTree({
        base,
        token,
        webdavPath: entry.path,
        localPath,
      });
      paths.push(localPath);
    } catch (error) {
      if (localPath) await fsp.rm(localPath, { recursive: true, force: true }).catch(() => {});
      failed.push({ name, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { paths, failed };
}

async function cleanupOldClipboardRoots(maxAgeMs = 24 * 60 * 60 * 1000) {
  try {
    const items = await fsp.readdir(CLIPBOARD_ROOT, { withFileTypes: true });
    const now = Date.now();
    for (const item of items) {
      if (!item.isDirectory()) continue;
      const fullPath = path.join(CLIPBOARD_ROOT, item.name);
      const stat = await fsp.stat(fullPath).catch(() => null);
      if (stat && now - stat.mtimeMs > maxAgeMs) {
        await fsp.rm(fullPath, { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch {
    /* 首次运行没有目录 */
  }
}

function newTempRoot() {
  return path.join(
    CLIPBOARD_ROOT,
    `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
  );
}

function validateBase(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('无效的服务器地址');
  }
  return `${url.protocol}//${url.host}`;
}

function validateEntries(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_ENTRIES) {
    throw new Error('复制参数错误');
  }
  return value.map((item) => {
    if (!item || typeof item.path !== 'string' || !item.path) throw new Error('复制路径参数错误');
    if (item.path.length > MAX_PATH_LENGTH) throw new Error('复制路径过长');
    return { path: safeWebdavPath(item.path) };
  });
}

function validateToken(value) {
  if (typeof value !== 'string' || !value || value.length > 8192) {
    throw new Error('登录状态异常');
  }
  return value;
}

module.exports = {
  CLIPBOARD_ROOT,
  MAX_ENTRIES,
  MAX_PATH_LENGTH,
  copyEntriesToTemp,
  cleanupOldClipboardRoots,
  newTempRoot,
  pastePaths,
  validateBase,
  validateEntries,
  validateToken,
  safeWebdavPath,
  normalizePath,
  encodeWebdavPath,
  sanitizeLocalName,
  isSameOrInside,
};
