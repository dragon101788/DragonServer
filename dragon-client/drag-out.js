'use strict';

/**
 * 云盘文件拖出到系统：
 * - 先把 WebDAV 文件下载到 userData/drag-cache/<路径哈希>/<原文件名>；
 * - 主进程用 webContents.startDrag 发起原生拖拽，资源管理器会拿到真实文件；
 * - 拖回应用窗口时（Electron 支持接收自己的 startDrag），按缓存路径反查云盘
 *   entry，交给前端做站内移动/复制，而不是把临时文件再上传一份。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const clipboard = require('./clipboard');

const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT = 30 * 60 * 1000;
const MAX_FILES = 100;

function validateEntries(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_FILES) {
    throw new Error('拖拽参数错误');
  }
  return value.map((item) => {
    if (!item || item.type !== 'file') throw new Error('只能拖出文件');
    const webdavPath = clipboard.safeWebdavPath(item.path);
    const name = clipboard.sanitizeLocalName(
      item.name || path.posix.basename(webdavPath),
    );
    return {
      path: webdavPath,
      name,
      size: Number(item.size) || 0,
      modified: typeof item.modified === 'string' ? item.modified : '',
      type: 'file',
    };
  });
}

function cacheKey(entry) {
  // 修改时间与大小一起参与缓存键，云盘文件更新后自动重新下载。
  return crypto
    .createHash('sha1')
    .update(`${entry.path}|${entry.modified}|${entry.size}`)
    .digest('hex')
    .slice(0, 16);
}

function localKey(filePath) {
  return path.resolve(filePath).toLowerCase();
}

function createDragOut({ userData, getServerOrigin }) {
  const cacheDir = path.join(userData, 'drag-cache');
  /** @type {{ id: string, at: number, map: Map<string, object>, files: string[] } | null} */
  let lastSession = null;
  let activeTask = null;

  async function cleanupCache() {
    try {
      const names = await fsp.readdir(cacheDir);
      const now = Date.now();
      await Promise.all(
        names.map(async (name) => {
          const dir = path.join(cacheDir, name);
          try {
            const info = await fsp.stat(dir);
            if (now - info.mtimeMs > CACHE_TTL) {
              await fsp.rm(dir, { recursive: true, force: true });
            }
          } catch {
            /* 单个目录失败忽略 */
          }
        }),
      );
    } catch {
      /* 首次运行没有缓存目录 */
    }
  }

  async function download({ token, entry, onProgress, signal }) {
    const origin = getServerOrigin();
    if (!origin) throw new Error('服务器地址未配置');
    const url = `${String(origin).replace(/\/+$/, '')}/WEBDAV/${clipboard.encodeWebdavPath(entry.path)}`;
    const targetDir = path.join(cacheDir, cacheKey(entry));
    const target = path.join(targetDir, entry.name);

    try {
      const info = await fsp.stat(target);
      if (info.isFile() && (entry.size <= 0 || info.size === entry.size)) {
        onProgress?.(100);
        return target;
      }
    } catch {
      /* 未缓存 */
    }

    const lib = url.startsWith('https:') ? https : http;
    await fsp.mkdir(targetDir, { recursive: true });
    const temp = `${target}.part`;
    if (signal?.aborted) throw new Error('已取消');

    const { response } = await new Promise((resolve, reject) => {
      const request = lib.request(
        url,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'identity' },
          rejectUnauthorized: false,
        },
        (res) => resolve({ request, response: res }),
      );
      const abort = () => request.destroy(new Error('已取消'));
      if (signal) {
        signal.addEventListener('abort', abort, { once: true });
        request.once('close', () => signal.removeEventListener('abort', abort));
      }
      request.setTimeout(DOWNLOAD_TIMEOUT, () => request.destroy(new Error('下载超时')));
      request.on('error', reject);
      request.end();
    });

    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.resume();
      throw new Error(`下载失败（HTTP ${response.statusCode}）`);
    }

    const total = Number(response.headers['content-length'] || 0);
    let received = 0;
    let lastTick = 0;
    const progress = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        const now = Date.now();
        if (onProgress && (now - lastTick > 120 || received >= total)) {
          lastTick = now;
          const percent =
            total > 0 ? Math.min(99, Math.round((received / total) * 100)) : -1;
          onProgress(percent);
        }
        callback(null, chunk);
      },
    });

    try {
      await pipeline(response, progress, fs.createWriteStream(temp));
      await fsp.rename(temp, target);
      onProgress?.(100);
      return target;
    } catch (error) {
      await fsp.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function prepare({ token, entries, onProgress, signal }) {
    if (activeTask) activeTask.abort();
    const controller = new AbortController();
    activeTask = controller;
    const useSignal = signal || controller.signal;

    try {
      if (!token) throw new Error('登录状态异常');
      const items = validateEntries(entries);
      if (!getServerOrigin()) throw new Error('服务器地址未配置');

      const files = [];
      const map = new Map();
      for (let index = 0; index < items.length; index += 1) {
        const entry = items[index];
        if (useSignal.aborted) throw new Error('已取消');
        onProgress?.({
          percent: Math.round((index / items.length) * 100),
          name: entry.name,
        });
        const file = await download({
          token,
          entry,
          signal: useSignal,
          onProgress: (percent) => {
            const current = percent < 0 ? 0 : percent;
            onProgress?.({
              percent: Math.min(
                99,
                Math.round(((index + current / 100) / items.length) * 100),
              ),
              name: entry.name,
            });
          },
        });
        files.push(file);
        map.set(localKey(file), entry);
      }

      const session = {
        id: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        at: Date.now(),
        map,
        files,
      };
      lastSession = session;
      onProgress?.({ percent: 100, name: items[0]?.name || '', ready: true });
      return { files, entries: items, sessionId: session.id };
    } catch (error) {
      // 流被中断时底层可能只给出 "aborted"，统一成可读的取消文案。
      if (useSignal.aborted) throw new Error('已取消');
      throw error;
    } finally {
      if (activeTask === controller) activeTask = null;
    }
  }

  /**
   * 取刚准备好的拖出文件。渲染进程会在鼠标仍按住时再调用一次 startDrag，
   * 避免用户在下载途中松手后 startDrag 进入一个等不到 drop 的原生拖拽循环。
   */
  function preparedFiles(maxAge = 2 * 60 * 1000) {
    if (!lastSession || Date.now() - lastSession.at > maxAge) return null;
    return lastSession.files.slice();
  }

  /** 拖回应用窗口时按本地缓存路径反查原始云盘条目。 */
  function resolve(paths) {
    const list = Array.isArray(paths) ? paths : [];
    const entries = [];
    const recent = Boolean(lastSession && Date.now() - lastSession.at < 2 * 60 * 1000);
    if (!recent || !list.length) return { entries, active: recent };
    for (const filePath of list) {
      if (typeof filePath !== 'string' || !filePath) continue;
      const entry = lastSession.map.get(localKey(filePath));
      if (entry) entries.push(entry);
    }
    // 一次拖拽只会在窗口内 drop 一次；匹配到自己的文件后立即解除武装，
    // 避免之后从资源管理器拖同一个缓存文件进来时被误判为站内移动。
    if (entries.length) lastSession = null;
    return { entries, active: recent };
  }

  /**
   * startDrag 返回后解除拖出会话。留一点余量给窗口内 drop 的 resolve IPC
   * （drop 事件在原生拖拽循环里触发，消息可能稍后到达）。
   */
  function disarm() {
    lastSession = null;
  }

  function disarmSoon(delay = 1500) {
    const timer = setTimeout(() => {
      lastSession = null;
    }, delay);
    timer.unref?.();
  }

  function cancel() {
    if (!activeTask) return false;
    activeTask.abort();
    return true;
  }

  function close() {
    if (activeTask) activeTask.abort();
  }

  void cleanupCache();

  return { prepare, preparedFiles, resolve, disarm, disarmSoon, cancel, close };
}

module.exports = { createDragOut, validateEntries };
