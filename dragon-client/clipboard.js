'use strict';

/**
 * DragonClient 系统剪贴板桥：
 * - 把 WebDAV 中的文件/文件夹下载到本机临时目录，再由主进程写入 CF_HDROP；
 * - 把系统剪贴板里的本机文件/文件夹通过 WebDAV 上传到当前目录。
 *
 * 所有 WebDAV 请求都由本模块用用户的 token 直接发往 8900，客户端不依赖
 * 服务端暴露本机路径，因此客户端装在别的电脑上也能正常工作。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const CLIPBOARD_ROOT = path.join(os.tmpdir(), 'DragonClientClipboard');
const CACHE_DIR = path.join(CLIPBOARD_ROOT, 'cache');
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const SCAN_CONCURRENCY = 4;
const DOWNLOAD_CONCURRENCY = 4;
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

function uniqueLocalPath(directory, name, reserved) {
  const available = (candidate) =>
    !fs.existsSync(candidate) && !(reserved && reserved.has(candidate.toLowerCase()));
  let candidate = path.join(directory, name);
  if (available(candidate)) {
    reserved?.add(candidate.toLowerCase());
    return candidate;
  }
  const extension = path.extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  for (let index = 1; index < 1000; index += 1) {
    candidate = path.join(directory, `${stem} (${index})${extension}`);
    if (available(candidate)) {
      reserved?.add(candidate.toLowerCase());
      return candidate;
    }
  }
  throw new Error('同名文件过多');
}

function createLimiter(limit) {
  let active = 0;
  const queue = [];
  const drain = () => {
    while (active < limit && queue.length) {
      const job = queue.shift();
      active += 1;
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .finally(() => {
          active -= 1;
          drain();
        });
    }
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      drain();
    });
}

async function mapLimit(items, limit, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let next = 0;
  let abortError = null;
  const worker = async () => {
    while (true) {
      if (abortError) return;
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index], index);
      } catch (error) {
        if (!abortError) abortError = error;
        return;
      }
    }
  };
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  if (abortError) throw abortError;
  return results;
}

function cachePathFor(node) {
  if (!node || !node.lastModified) return '';
  const key = crypto
    .createHash('sha256')
    .update(`${node.webdavPath}\0${Number(node.size) || 0}\0${node.lastModified}`)
    .digest('hex');
  return path.join(CACHE_DIR, key);
}

async function cachedFileValid(cacheFile, expectedSize) {
  try {
    const stat = await fsp.stat(cacheFile);
    if (!stat.isFile()) return false;
    const size = Number(expectedSize) || 0;
    return size <= 0 || stat.size === size;
  } catch {
    return false;
  }
}

async function linkOrCopy(source, target) {
  try {
    await fsp.link(source, target);
  } catch {
    await fsp.copyFile(source, target);
  }
}

async function storeCacheFile(localPath, cacheFile) {
  if (!cacheFile) return;
  try {
    await fsp.access(cacheFile);
    return;
  } catch {
    /* 尚无缓存 */
  }
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  const temp = `${cacheFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    try {
      await fsp.link(localPath, temp);
    } catch {
      await fsp.copyFile(localPath, temp);
    }
    try {
      await fsp.rename(temp, cacheFile);
    } catch (error) {
      // Windows 上目标已存在时 rename 可能失败，说明已有并发写入的缓存。
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error;
      await fsp.rm(temp, { force: true }).catch(() => {});
    }
  } catch {
    await fsp.rm(temp, { force: true }).catch(() => {});
  }
}

function mimeType(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function isDevicePath(value) {
  const normalized = String(value || '');
  return normalized.startsWith('\\\\?\\') || normalized.startsWith('\\\\.\\');
}

function cancelledError() {
  const error = new Error('已取消');
  error.code = 'ABORTED';
  return error;
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw cancelledError();
}

function isCancellation(error, signal) {
  return Boolean(
    signal?.aborted
    || error?.code === 'ABORTED'
    || error?.name === 'AbortError'
    || String(error?.message || '') === '已取消',
  );
}

async function rawRequest(urlString, options = {}) {
  const url = new URL(urlString);
  const lib = url.protocol === 'https:' ? https : http;
  const signal = options.signal;
  throwIfCancelled(signal);
  return new Promise((resolve, reject) => {
    const body = options.body;
    let request = null;
    let settled = false;
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (body && typeof body.removeListener === 'function') {
        body.removeListener('error', onBodyError);
      }
    };
    const onAbort = () => {
      const error = cancelledError();
      try {
        request?.destroy(error);
      } catch {
        /* 请求已结束 */
      }
      try {
        body?.destroy?.();
      } catch {
        /* 流已关闭 */
      }
    };
    const onBodyError = (error) => {
      try {
        request?.destroy(error);
      } catch {
        /* 请求已结束 */
      }
    };
    try {
      request = lib.request(
        url,
        {
          method: options.method || 'GET',
          headers: options.headers || {},
          // 只连当前配置的服务器；客户端按设置跳过证书校验（支持 IP/自签/域名不匹配）。
          rejectUnauthorized: false,
        },
        (response) => {
          response.once('close', cleanup);
          settled = true;
          resolve({ request, response });
        },
      );
    } catch (error) {
      cleanup();
      reject(error);
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    request.on('error', (error) => {
      cleanup();
      try {
        body?.destroy?.();
      } catch {
        /* 忽略流销毁错误 */
      }
      if (!settled) reject(error);
    });
    request.on('close', cleanup);
    request.setTimeout(30 * 60 * 1000, () => request.destroy(new Error('网络请求超时')));
    if (body == null) {
      request.end();
    } else if (typeof body.pipe === 'function') {
      body.on?.('error', onBodyError);
      body.pipe(request);
    } else {
      request.end(body);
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
  const signal = options.signal;
  const onAbort = () => {
    try {
      response.destroy(cancelledError());
    } catch {
      /* 响应已结束 */
    }
  };
  if (signal?.aborted) {
    response.destroy(cancelledError());
    throw cancelledError();
  }
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response) {
      if (signal?.aborted) throw cancelledError();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_RESPONSE_BYTES) {
        response.destroy();
        throw new Error('服务器响应过大');
      }
      chunks.push(buffer);
    }
  } catch (error) {
    if (isCancellation(error, signal)) throw cancelledError();
    throw error;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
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
    const modifiedMatch = block.match(
      /<(?:[A-Za-z0-9_-]+:)?getlastmodified\b[^>]*>([\s\S]*?)<\//i,
    );
    entries.push({
      path: hrefToPath(href, base),
      isDirectory,
      size: Number(sizeMatch ? sizeMatch[1] : 0) || 0,
      lastModified: modifiedMatch ? decodeHref(modifiedMatch[1].trim()) : '',
    });
  }
  return entries;
}

async function propfind(base, token, webdavPath, depth, signal) {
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
    signal,
  });
  if (result.status === 404) return null;
  if (result.status !== 207) {
    throw new Error(
      `读取目录失败（HTTP ${result.status}）${result.text ? `：${result.text.slice(0, 200)}` : ''}`,
    );
  }
  return parseMultiStatus(result.text, base);
}

async function getEntry(base, token, webdavPath, signal) {
  const normalized = safeWebdavPath(webdavPath);
  const entries = await propfind(base, token, normalized, 0, signal);
  if (!entries) return null;
  return (
    entries.find((item) => item.path === normalized) ||
    entries[0] ||
    null
  );
}

async function listFolder(base, token, webdavPath, signal) {
  const normalized = safeWebdavPath(webdavPath);
  const entries = await propfind(base, token, normalized, 1, signal);
  if (!entries) return null;
  const self = entries.find((item) => item.path === normalized) || entries[0] || null;
  if (!self) return null;
  const children = entries.filter(
    (item) =>
      item.path !== normalized &&
      (normalized === '/' ? item.path !== '/' : item.path.startsWith(`${normalized}/`)),
  );
  return { self, children };
}

async function listChildren(base, token, webdavPath, signal) {
  const folder = await listFolder(base, token, webdavPath, signal);
  return folder ? folder.children : [];
}

async function downloadFile(url, token, filePath, options = {}) {
  const { signal, onProgress } = options;
  throwIfCancelled(signal);
  const { response } = await rawRequest(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    const body = await readLimited(response, 4096);
    throw new Error(`下载失败（HTTP ${response.statusCode}）${body ? `：${body}` : ''}`);
  }
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const total = Number(response.headers['content-length'] || 0);
  let received = 0;
  let lastTick = 0;
  const progress = new Transform({
    transform(chunk, _encoding, callback) {
      if (signal?.aborted) {
        callback(cancelledError());
        return;
      }
      received += chunk.length;
      const now = Date.now();
      if (onProgress && (now - lastTick > 100 || (total > 0 && received >= total))) {
        lastTick = now;
        onProgress({ received, total });
      }
      callback(null, chunk);
    },
  });
  try {
    const streams = [response, progress, fs.createWriteStream(filePath)];
    if (signal) await pipeline(...streams, { signal });
    else await pipeline(...streams);
    onProgress?.({ received: total > 0 ? total : received, total: total > 0 ? total : received });
  } catch (error) {
    if (isCancellation(error, signal)) throw cancelledError();
    throw error;
  }
}

/**
 * 先扫描云盘目录树（每个目录一次 PROPFIND），得到文件数量与总字节数，
 * 用于下载进度百分比；下载阶段直接使用扫描结果，不再重复请求目录。
 */
async function planRemoteTree({
  base,
  token,
  webdavPath,
  signal,
  depth = 0,
  visited = new Set(),
  counter = { entries: 0, files: 0, bytes: 0 },
  propfindLimit,
}) {
  throwIfCancelled(signal);
  if (depth > MAX_DEPTH) throw new Error('目录层级过深');
  const normalized = safeWebdavPath(webdavPath);
  const runList = () => listFolder(base, token, normalized, signal);
  const folder = await (propfindLimit ? propfindLimit(runList) : runList());
  if (!folder) throw new Error('路径不存在');
  const self = folder.self;
  if (!self.isDirectory) {
    const size = Number(self.size) || 0;
    counter.files += 1;
    counter.bytes += size;
    return {
      webdavPath: normalized,
      name: entryName(normalized),
      isDirectory: false,
      size,
      lastModified: self.lastModified || '',
      children: [],
    };
  }
  if (visited.has(normalized)) return null;
  visited.add(normalized);
  const nodes = await mapLimit(folder.children, SCAN_CONCURRENCY, async (child) => {
    throwIfCancelled(signal);
    counter.entries += 1;
    if (counter.entries > MAX_TREE_ENTRIES) throw new Error('文件数量过多');
    if (child.isDirectory) {
      return planRemoteTree({
        base,
        token,
        webdavPath: child.path,
        signal,
        depth: depth + 1,
        visited,
        counter,
        propfindLimit,
      });
    }
    const size = Number(child.size) || 0;
    counter.files += 1;
    counter.bytes += size;
    return {
      webdavPath: child.path,
      name: entryName(child.path),
      isDirectory: false,
      size,
      lastModified: child.lastModified || '',
      children: [],
    };
  });
  return {
    webdavPath: normalized,
    name: entryName(normalized),
    isDirectory: true,
    size: 0,
    children: nodes.filter(Boolean),
  };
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

async function uniqueName(base, token, directory, name, isDirectory, signal) {
  let candidate = joinPath(directory, name);
  for (let index = 0; index < 1000; index += 1) {
    throwIfCancelled(signal);
    if (!(await getEntry(base, token, candidate, signal))) return candidate.split('/').pop();
    const extension = isDirectory ? '' : path.extname(name);
    const stem = extension ? name.slice(0, -extension.length) : name;
    candidate = joinPath(directory, `${stem} (${index + 1})${extension}`);
  }
  throw new Error('同名文件过多，无法自动重命名');
}

async function uploadFile(base, token, webdavPath, localPath, options = {}) {
  const { signal, onProgress } = options;
  throwIfCancelled(signal);
  const stat = await fsp.stat(localPath);
  const total = stat.size;
  let sent = 0;
  let lastTick = 0;
  const stream = fs.createReadStream(localPath);
  if (onProgress) {
    stream.on('data', (chunk) => {
      sent += chunk.length;
      const now = Date.now();
      if (now - lastTick > 100 || sent >= total) {
        lastTick = now;
        onProgress(sent, total);
      }
    });
  }
  try {
    const { response } = await rawRequest(webdavUrl(base, webdavPath), {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': mimeType(localPath),
        'Content-Length': total,
      },
      body: stream,
      signal,
    });
    const body = await readLimited(response, 4096);
    if (signal?.aborted) throw cancelledError();
    if (![200, 201, 204].includes(response.statusCode)) {
      throw new Error(
        `上传失败（HTTP ${response.statusCode}）${body ? `：${body}` : ''}`,
      );
    }
  } catch (error) {
    if (!stream.destroyed) stream.destroy();
    if (isCancellation(error, signal)) throw cancelledError();
    throw error;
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
  signal,
  onFileStart,
  onFileProgress,
  onFileDone,
}) {
  throwIfCancelled(signal);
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
    throwIfCancelled(signal);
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
        signal,
        onFileStart,
        onFileProgress,
        onFileDone,
      });
    } else {
      onFileStart?.(item.name, childStat.size);
      await uploadFile(base, token, childTarget, childSource, {
        signal,
        onProgress: (sent) => onFileProgress?.(item.name, sent, childStat.size),
      });
      onFileDone?.(item.name, childStat.size);
    }
  }
}

async function uploadTree({
  base,
  token,
  targetDir,
  sourcePath,
  signal,
  onFileStart,
  onFileProgress,
  onFileDone,
}) {
  throwIfCancelled(signal);
  const stat = await fsp.lstat(sourcePath);
  if (stat.isSymbolicLink()) throw new Error('不支持符号链接/junction');
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('不支持的文件类型');

  const name = path.basename(sourcePath);
  if (!name || name === '.' || name === '..') throw new Error('非法名称');
  const targetName = await uniqueName(base, token, targetDir, name, stat.isDirectory(), signal);
  const targetPath = joinPath(targetDir, targetName);

  if (stat.isFile()) {
    onFileStart?.(name, stat.size);
    try {
      await uploadFile(base, token, targetPath, sourcePath, {
        signal,
        onProgress: (sent) => onFileProgress?.(name, sent, stat.size),
      });
    } catch (error) {
      await deletePath(base, token, targetPath);
      throw error;
    }
    onFileDone?.(name, stat.size);
    return targetName;
  }

  await mkcol(base, token, targetPath);
  try {
    await uploadDirectoryContents({
      base,
      token,
      sourcePath,
      targetPath,
      signal,
      onFileStart,
      onFileProgress,
      onFileDone,
    });
  } catch (error) {
    await deletePath(base, token, targetPath);
    throw error;
  }
  return targetName;
}

async function scanLocalPath(sourcePath, signal, depth = 0, counter = { entries: 0, files: 0, bytes: 0 }) {
  throwIfCancelled(signal);
  if (depth > MAX_DEPTH) throw new Error('目录层级过深');
  if (isDevicePath(sourcePath)) throw new Error('不支持设备路径');
  const stat = await fsp.lstat(sourcePath);
  if (stat.isSymbolicLink()) throw new Error('不支持符号链接/junction');
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('不支持的文件类型');
  if (stat.isFile()) {
    counter.files += 1;
    counter.bytes += stat.size;
    return counter;
  }
  const items = await fsp.readdir(sourcePath, { withFileTypes: true });
  for (const item of items) {
    throwIfCancelled(signal);
    counter.entries += 1;
    if (counter.entries > MAX_TREE_ENTRIES) throw new Error('文件数量过多');
    const child = path.join(sourcePath, item.name);
    const childStat = await fsp.lstat(child).catch(() => null);
    if (!childStat || childStat.isSymbolicLink()) continue;
    if (!childStat.isDirectory() && !childStat.isFile()) continue;
    if (childStat.isDirectory()) {
      await scanLocalPath(child, signal, depth + 1, counter);
    } else {
      counter.files += 1;
      counter.bytes += childStat.size;
    }
  }
  return counter;
}

async function pastePaths({ base, token, target, sources, onProgress, signal }) {
  throwIfCancelled(signal);
  const targetPath = safeWebdavPath(target);
  const targetEntry = await getEntry(base, token, targetPath, signal);
  if (!targetEntry || !targetEntry.isDirectory) throw new Error('目标不是文件夹');

  const imported = [];
  const failed = [];
  let canceled = false;
  const prepared = [];
  let totalBytes = 0;
  let totalFiles = 0;

  // 先扫描本地源文件大小，得到上传进度的总量；不存在的源直接计入失败。
  for (let index = 0; index < sources.length; index += 1) {
    throwIfCancelled(signal);
    const source = sources[index];
    const name = path.basename(String(source || '')) || '未知';
    onProgress?.({
      percent: Math.max(
        1,
        Math.floor(((index + 0.2) / Math.max(1, sources.length)) * 5),
      ),
      name,
      phase: 'scan',
    });
    try {
      const counter = { entries: 0, files: 0, bytes: 0 };
      await scanLocalPath(source, signal, 0, counter);
      prepared.push({ source, name, bytes: counter.bytes });
      totalBytes += counter.bytes;
      totalFiles += counter.files;
    } catch (error) {
      if (isCancellation(error, signal)) throw cancelledError();
      failed.push({ name, error: error instanceof Error ? error.message : String(error) });
    }
  }

  let doneBytes = 0;
  let doneFiles = 0;
  let inflightBytes = 0;
  let lastTick = 0;
  let currentName = '';
  const emit = (force = false) => {
    const now = Date.now();
    if (!force && now - lastTick < 100) return;
    lastTick = now;
    let percent = 100;
    if (totalBytes > 0) {
      percent = 5 + Math.min(94, Math.floor(((doneBytes + inflightBytes) / totalBytes) * 95));
    } else if (totalFiles > 0) {
      percent = 5 + Math.min(94, Math.floor((doneFiles / totalFiles) * 95));
    }
    onProgress?.({
      percent: Math.min(99, percent),
      name: currentName,
      phase: 'transfer',
      loaded: Math.max(0, Math.min(totalBytes, doneBytes + inflightBytes)),
      total: totalBytes,
    });
  };

  for (let index = 0; index < prepared.length; index += 1) {
    if (signal?.aborted) {
      canceled = true;
      break;
    }
    const item = prepared[index];
    currentName = item.name;
    inflightBytes = 0;
    try {
      const targetName = await uploadTree({
        base,
        token,
        targetDir: targetPath,
        sourcePath: item.source,
        signal,
        onFileStart: (name) => {
          currentName = name;
          inflightBytes = 0;
          emit(true);
        },
        onFileProgress: (name, sent) => {
          currentName = name;
          const firstReport = inflightBytes === 0;
          inflightBytes = sent;
          emit(firstReport);
        },
        onFileDone: (name, size) => {
          currentName = name;
          doneBytes += Number(size) || 0;
          doneFiles += 1;
          inflightBytes = 0;
          emit(true);
        },
      });
      imported.push(targetName);
    } catch (error) {
      if (isCancellation(error, signal)) {
        canceled = true;
        break;
      }
      failed.push({ name: item.name, error: error instanceof Error ? error.message : String(error) });
    }
  }

  if (!canceled) onProgress?.({ percent: 100, name: '', phase: 'done' });
  return { imported, failed, canceled };
}

async function collectPlanFiles(node, localPath, plan, tasks, signal, reserved) {
  throwIfCancelled(signal);
  if (!node.isDirectory) {
    tasks.push({ plan, node, localPath });
    return;
  }
  await fsp.mkdir(localPath, { recursive: true });
  for (const child of node.children) {
    throwIfCancelled(signal);
    const childLocal = uniqueLocalPath(localPath, sanitizeLocalName(child.name), reserved);
    await collectPlanFiles(child, childLocal, plan, tasks, signal, reserved);
  }
}

async function copyEntriesToTemp({
  base,
  token,
  entries,
  tempRoot,
  onProgress,
  signal,
}) {
  throwIfCancelled(signal);
  await fsp.mkdir(tempRoot, { recursive: true });
  const failed = [];
  const plans = [];
  let totalBytes = 0;
  let totalFiles = 0;
  const propfindLimit = createLimiter(SCAN_CONCURRENCY);

  // 扫描阶段：并发读取云盘目录树，统计总字节数，为下载进度提供准确分母。
  await mapLimit(entries, SCAN_CONCURRENCY, async (entry, index) => {
    throwIfCancelled(signal);
    const name = entryName(entry.path);
    onProgress?.({
      percent: Math.max(
        1,
        Math.floor(((index + 0.2) / Math.max(1, entries.length)) * 5),
      ),
      name,
      phase: 'scan',
    });
    try {
      const counter = { entries: 0, files: 0, bytes: 0 };
      const node = await planRemoteTree({
        base,
        token,
        webdavPath: entry.path,
        signal,
        counter,
        propfindLimit,
      });
      if (node) {
        plans[index] = { entry, name, node };
        totalBytes += counter.bytes;
        totalFiles += counter.files;
      }
    } catch (error) {
      if (isCancellation(error, signal)) throw cancelledError();
      plans[index] = { entry, name, node: null };
      failed.push({ name, error: error instanceof Error ? error.message : String(error) });
    }
  });
  throwIfCancelled(signal);

  const reserved = new Set();
  const tasks = [];
  const activePlans = [];
  for (const plan of plans.filter(Boolean)) {
    if (!plan.node) continue;
    let localPath = '';
    try {
      localPath = uniqueLocalPath(tempRoot, sanitizeLocalName(plan.name), reserved);
      await collectPlanFiles(plan.node, localPath, plan, tasks, signal, reserved);
      plan.localPath = localPath;
      activePlans.push(plan);
    } catch (error) {
      if (isCancellation(error, signal)) throw cancelledError();
      if (localPath) {
        await fsp.rm(localPath, { recursive: true, force: true }).catch(() => {});
      }
      failed.push({ name: plan.name, error: error instanceof Error ? error.message : String(error) });
    }
  }

  let progressBytes = 0;
  let doneFiles = 0;
  let lastTick = 0;
  let lastPercent = 0;
  const emit = (name, force = false) => {
    const now = Date.now();
    if (!force && now - lastTick < 100) return;
    lastTick = now;
    let percent = 100;
    if (totalBytes > 0) {
      percent = 5 + Math.floor((Math.min(progressBytes, totalBytes) / totalBytes) * 94);
    } else if (totalFiles > 0) {
      percent = 5 + Math.floor((Math.min(doneFiles, totalFiles) / totalFiles) * 94);
    }
    lastPercent = Math.max(lastPercent, Math.min(99, percent));
    onProgress?.({
      percent: lastPercent,
      name,
      phase: 'transfer',
      loaded: Math.max(0, Math.min(progressBytes, totalBytes)),
      total: totalBytes,
    });
  };

  const receivedByTask = new Map();
  const planErrors = new Map();

  const runTask = async (task) => {
    throwIfCancelled(signal);
    const { node, localPath, plan } = task;
    const label = node.name || plan.name;
    const cacheFile = cachePathFor(node);
    if (cacheFile && (await cachedFileValid(cacheFile, node.size))) {
      await linkOrCopy(cacheFile, localPath);
      const size = Number(node.size) || 0;
      receivedByTask.set(task, size);
      progressBytes += size;
      doneFiles += 1;
      emit(label, true);
      const now = new Date();
      fsp.utimes(cacheFile, now, now).catch(() => {});
      return;
    }
    await downloadFile(webdavUrl(base, node.webdavPath), token, localPath, {
      signal,
      onProgress: (info) => {
        const received = Number(info.received) || 0;
        const previous = receivedByTask.get(task) || 0;
        if (received > previous) {
          receivedByTask.set(task, received);
          progressBytes += received - previous;
          emit(label);
        }
      },
    });
    const stat = await fsp.stat(localPath).catch(() => null);
    const finalBytes = stat ? stat.size : receivedByTask.get(task) || 0;
    const previous = receivedByTask.get(task) || 0;
    if (finalBytes > previous) {
      progressBytes += finalBytes - previous;
      receivedByTask.set(task, finalBytes);
    }
    doneFiles += 1;
    emit(label, true);
    if (cacheFile) await storeCacheFile(localPath, cacheFile);
  };

  // 下载阶段：有限并发下载/复用缓存；单文件失败只影响它所属的顶层项。
  let nextTask = 0;
  const worker = async () => {
    while (true) {
      if (signal?.aborted) return;
      const index = nextTask;
      nextTask += 1;
      if (index >= tasks.length) return;
      const task = tasks[index];
      try {
        await runTask(task);
      } catch (error) {
        if (isCancellation(error, signal)) {
          if (!planErrors.has(task.plan)) planErrors.set(task.plan, cancelledError());
          return;
        }
        if (!planErrors.has(task.plan)) planErrors.set(task.plan, error);
      }
    }
  };
  const workerCount = Math.min(DOWNLOAD_CONCURRENCY, Math.max(1, tasks.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (signal?.aborted) throw cancelledError();

  const paths = [];
  for (const plan of activePlans) {
    if (planErrors.has(plan)) {
      await fsp.rm(plan.localPath, { recursive: true, force: true }).catch(() => {});
      const error = planErrors.get(plan);
      if (isCancellation(error, signal)) throw cancelledError();
      failed.push({
        name: plan.name,
        error: error instanceof Error ? error.message : String(error),
      });
    } else {
      paths.push(plan.localPath);
    }
  }

  onProgress?.({ percent: 100, name: '', phase: 'done' });
  return { paths, failed };
}

async function cleanupClipboardCache(
  maxAgeMs = CACHE_MAX_AGE_MS,
  maxBytes = CACHE_MAX_BYTES,
) {
  let items;
  try {
    items = await fsp.readdir(CACHE_DIR, { withFileTypes: true });
  } catch {
    return;
  }
  const now = Date.now();
  const files = [];
  let total = 0;
  for (const item of items) {
    if (!item.isFile()) continue;
    const fullPath = path.join(CACHE_DIR, item.name);
    const stat = await fsp.stat(fullPath).catch(() => null);
    if (!stat) continue;
    if (item.name.includes('.tmp-') || now - stat.mtimeMs > maxAgeMs) {
      await fsp.rm(fullPath, { force: true }).catch(() => {});
      continue;
    }
    files.push({ fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
    total += stat.size;
  }
  if (total <= maxBytes) return;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const file of files) {
    if (total <= maxBytes) break;
    await fsp.rm(file.fullPath, { force: true }).catch(() => {});
    total -= file.size;
  }
}

async function cleanupOldClipboardRoots(maxAgeMs = 24 * 60 * 60 * 1000) {
  try {
    const items = await fsp.readdir(CLIPBOARD_ROOT, { withFileTypes: true });
    const now = Date.now();
    for (const item of items) {
      if (!item.isDirectory() || item.name === 'cache') continue;
      const fullPath = path.join(CLIPBOARD_ROOT, item.name);
      const stat = await fsp.stat(fullPath).catch(() => null);
      if (stat && now - stat.mtimeMs > maxAgeMs) {
        await fsp.rm(fullPath, { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch {
    /* 首次运行没有目录 */
  }
  await cleanupClipboardCache().catch(() => {});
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
