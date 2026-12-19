'use strict';

// 桌面端本机文件访问：真实读写只发生在 Electron 主进程。
// 查询/修改走 IPC，文件内容走 dragon-local:// 协议（支持 Range），不监听本地端口。

const { app, dialog, ipcMain, protocol, shell, nativeImage } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { Readable } = require('node:stream');

const SCHEME = 'dragon-local';

const MIME = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function mimeOf(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function friendlyError(error) {
  const code = error && error.code;
  const win = error && error.winerror;
  if (code === 'ENOENT') return '文件或文件夹不存在';
  if (code === 'EACCES' || code === 'EPERM' || win === 5) return '没有访问权限';
  if (code === 'EBUSY' || win === 32 || win === 33) return '文件正被其他程序占用';
  if (code === 'ENOTEMPTY') return '文件夹不是空的';
  if (code === 'EEXIST') return '同名文件已存在';
  if (code === 'ENOSPC') return '磁盘空间不足';
  if (code === 'EROFS') return '目标位置是只读的';
  if (code === 'ENAMETOOLONG') return '文件名或路径过长';
  if (code === 'EINVAL') return '文件名包含不允许的字符';
  return (error && error.message) || '操作失败';
}

function codedError(code, message) {
  const error = new Error(message);
  error.localCode = code;
  return error;
}

function serializeError(error) {
  const code = error && error.localCode ? error.localCode : (error && error.code) || '';
  return `${code ? `[${code}] ` : ''}${friendlyError(error)}`;
}

function normalizeNative(input) {
  if (typeof input !== 'string' || !input.trim()) throw codedError('EINVAL', '路径为空');
  if (input.includes('\0')) throw codedError('EINVAL', '路径无效');
  // 拒绝设备命名空间，避免绕过盘符/网络位置校验。
  if (/^\\\\[?.]\\/.test(input)) throw codedError('EACCES', '不支持的路径');
  if (!/^[A-Za-z]:[\\/]/.test(input) && !/^\\\\[^\\]+\\[^\\]+/.test(input)) {
    throw codedError('EINVAL', '不是绝对路径');
  }
  const resolved = path.resolve(input);
  if (!/^[A-Za-z]:\\/.test(resolved) && !/^\\\\[^\\]+\\[^\\]+/.test(resolved)) {
    throw codedError('EINVAL', '不是绝对路径');
  }
  return resolved;
}

function normalizeName(input) {
  const name = String(input || '').trim();
  if (!name) throw codedError('EINVAL', '名称不能为空');
  if (/[\\/:*?"<>|]/.test(name) || name === '.' || name === '..') {
    throw codedError('EINVAL', '名称包含不允许的字符');
  }
  return name;
}


/* ---------------------------------------------------------- 文件夹缩略图拼接 */
// 与后端 src/webdav/FolderThumb.py 的缩略图策略保持一致：
// 优先用当前目录的图片/视频拼图（图片优先、均匀抽样、最多 4 张），
// 没有媒体时再有限递归子目录取叶子内容拼图；不跟随符号链接/目录联接。
// 拼图布局与后端 _tile_rects 相同：1 张铺满、2 张左右、3 张上大下二、4 张 2x2。

const FOLDER_LIMITS = {
  MAX_TILES: 4,
  MAX_LEAF_SCAN_DEPTH: 2,
  MAX_SCAN_ENTRIES: 300,
  MAX_CHILD_DIRS: 6,
  MAX_IMAGE_ATTEMPTS: 8,
  MAX_VIDEO_ATTEMPTS: 4,
};
const FOLDER_IMAGE_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.avif', '.heic', '.heif',
]);
const FOLDER_VIDEO_EXTS = new Set([
  '.mp4', '.m4v', '.mov', '.mkv', '.avi', '.flv', '.wmv', '.webm', '.3gp',
]);
const FOLDER_IGNORED_DIRS = new Set([
  '.git', '.svn', '.hg', 'node_modules', '__pycache__', '.venv', 'venv',
  '.cache', 'cache', 'caches', '.thumbnails', 'thumbnails', '@eadir',
  '$recycle.bin', 'system volume information', 'lost+found',
]);
const FOLDER_SYSTEM_FILES = new Set([
  'thumbs.db', 'desktop.ini', '.ds_store', '.localized', 'ehthumbs.db',
]);
const FOLDER_IMAGE_BG = 240;
const folderMediaCache = new Map();
const folderNegativeCache = new Set();

function isFolderJunk(name) {
  const lower = name.toLowerCase();
  return name.startsWith('.') || name.startsWith('~$') || FOLDER_SYSTEM_FILES.has(lower);
}

function spreadItems(items, limit) {
  if (limit <= 0) return [];
  if (items.length <= limit) return [...items];
  if (limit === 1) return [items[0]];
  const last = items.length - 1;
  const out = [];
  for (let index = 0; index < limit; index += 1) {
    out.push(items[Math.round((index * last) / (limit - 1))]);
  }
  return out;
}

async function scanFolderForPreview(directory, budget) {
  const snapshot = { files: [], subdirs: [] };
  let entries;
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true });
  } catch {
    return snapshot;
  }
  entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  for (const entry of entries) {
    if (budget.entries >= FOLDER_LIMITS.MAX_SCAN_ENTRIES) break;
    budget.entries += 1;
    const name = entry.name;
    if (isFolderJunk(name) || entry.isSymbolicLink()) continue;
    const full = path.join(directory, name);
    try {
      const lstat = await fsp.lstat(full);
      if (lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) {
        if (FOLDER_IGNORED_DIRS.has(name.toLowerCase())) continue;
        snapshot.subdirs.push(full);
      } else if (lstat.isFile()) {
        snapshot.files.push({
          name,
          path: full,
          ext: path.extname(name).toLowerCase(),
          size: lstat.size,
          mtimeMs: lstat.mtimeMs,
        });
      }
    } catch {
      continue;
    }
  }
  return snapshot;
}

function shrinkToFit(image, size) {
  const dims = image.getSize();
  const longest = Math.max(dims.width, dims.height);
  if (!longest || longest <= size) return image;
  return dims.width >= dims.height
    ? image.resize({ width: size, quality: 'best' })
    : image.resize({ height: size, quality: 'best' });
}

async function loadFolderMediaThumb(item, size) {
  const key = `${item.path.toLowerCase()}|${item.mtimeMs}|${item.size}|${size}`;
  if (folderMediaCache.has(key)) return folderMediaCache.get(key);
  let image = null;
  try {
    image = await nativeImage.createThumbnailFromPath(item.path, { width: size, height: size });
    if (image && image.isEmpty()) image = null;
  } catch {
    image = null;
  }
  // Shell 生成失败时，图片格式直接读原图缩放兜底。
  if (!image && FOLDER_IMAGE_EXTS.has(item.ext)) {
    try {
      const direct = nativeImage.createFromPath(item.path);
      if (!direct.isEmpty()) image = shrinkToFit(direct, size);
    } catch {
      image = null;
    }
  }
  if (folderMediaCache.size > 600) folderMediaCache.clear();
  folderMediaCache.set(key, image);
  return image;
}

function folderTileRects(count, size) {
  const half = Math.floor(size / 2);
  const rest = size - half;
  if (count <= 1) return [[0, 0, size, size]];
  if (count === 2) return [[0, 0, half, size], [half, 0, rest, size]];
  if (count === 3) {
    return [
      [0, 0, size, half],
      [0, half, half, rest],
      [half, half, rest, rest],
    ];
  }
  return [
    [0, 0, half, half],
    [half, 0, rest, half],
    [0, half, half, rest],
    [half, half, rest, rest],
  ];
}

function coverCropImage(image, targetWidth, targetHeight) {
  const tw = Math.max(1, targetWidth);
  const th = Math.max(1, targetHeight);
  const dims = image.getSize();
  if (!dims.width || !dims.height) return null;
  const scale = Math.max(tw / dims.width, th / dims.height);
  const nw = Math.max(tw, Math.round(dims.width * scale));
  const nh = Math.max(th, Math.round(dims.height * scale));
  let resized = image;
  if (nw !== dims.width || nh !== dims.height) {
    resized = image.resize({ width: nw, height: nh, quality: 'best' });
  }
  if (nw === tw && nh === th) return resized;
  return resized.crop({
    x: Math.max(0, Math.floor((nw - tw) / 2)),
    y: Math.max(0, Math.floor((nh - th) / 2)),
    width: tw,
    height: th,
  });
}

function composeFolderTiles(images, size) {
  const tiles = images.filter(Boolean).slice(0, FOLDER_LIMITS.MAX_TILES);
  if (!tiles.length) return null;
  const canvas = Buffer.alloc(size * size * 4);
  // nativeImage 在 Windows 上的 toBitmap/createFromBitmap 是预乘 Alpha 的 BGRA。
  for (let index = 0; index < canvas.length; index += 4) {
    canvas[index] = FOLDER_IMAGE_BG;
    canvas[index + 1] = FOLDER_IMAGE_BG;
    canvas[index + 2] = FOLDER_IMAGE_BG;
    canvas[index + 3] = 255;
  }
  const rects = folderTileRects(tiles.length, size);
  for (let index = 0; index < tiles.length; index += 1) {
    const [dx, dy, width, height] = rects[index];
    const tile = coverCropImage(tiles[index], width, height);
    if (!tile) continue;
    const dims = tile.getSize();
    if (dims.width !== width || dims.height !== height) continue;
    const bitmap = tile.toBitmap();
    if (bitmap.length < width * height * 4) continue;
    for (let y = 0; y < height; y += 1) {
      const cy = dy + y;
      if (cy < 0 || cy >= size) continue;
      for (let x = 0; x < width; x += 1) {
        const cx = dx + x;
        if (cx < 0 || cx >= size) continue;
        const si = (y * width + x) * 4;
        const di = (cy * size + cx) * 4;
        const alpha = bitmap[si + 3];
        if (alpha === 0) continue;
        if (alpha === 255) {
          canvas[di] = bitmap[si];
          canvas[di + 1] = bitmap[si + 1];
          canvas[di + 2] = bitmap[si + 2];
          canvas[di + 3] = 255;
        } else {
          const remain = 1 - alpha / 255;
          canvas[di] = Math.min(255, Math.round(bitmap[si] + canvas[di] * remain));
          canvas[di + 1] = Math.min(255, Math.round(bitmap[si + 1] + canvas[di + 1] * remain));
          canvas[di + 2] = Math.min(255, Math.round(bitmap[si + 2] + canvas[di + 2] * remain));
          canvas[di + 3] = 255;
        }
      }
    }
  }
  return nativeImage.createFromBitmap(canvas, { width: size, height: size });
}

async function buildDirectMediaPreview(files, size) {
  const images = [];
  const videos = [];
  for (const item of files) {
    if (item.size <= 0) continue;
    if (FOLDER_IMAGE_EXTS.has(item.ext)) images.push(item);
    else if (FOLDER_VIDEO_EXTS.has(item.ext)) videos.push(item);
  }
  if (!images.length && !videos.length) return null;

  const results = [];
  const seen = new Set();
  const tryCandidates = async (candidates, limit) => {
    if (!candidates.length) return;
    for (const item of spreadItems(candidates, limit)) {
      if (results.length >= FOLDER_LIMITS.MAX_TILES) return;
      if (seen.has(item.path)) continue;
      seen.add(item.path);
      const image = await loadFolderMediaThumb(item, size);
      if (image) results.push(image);
    }
  };
  await tryCandidates(images, FOLDER_LIMITS.MAX_IMAGE_ATTEMPTS);
  await tryCandidates(videos, FOLDER_LIMITS.MAX_VIDEO_ATTEMPTS);
  if (!results.length) return null;
  return composeFolderTiles(results, size);
}

async function collectLeafPreviews(subdirs, size, budget) {
  const results = [];
  const visit = async (directory, depth) => {
    if (results.length >= FOLDER_LIMITS.MAX_TILES) return;
    if (budget.dirs >= FOLDER_LIMITS.MAX_CHILD_DIRS) return;
    budget.dirs += 1;
    const snapshot = await scanFolderForPreview(directory, budget);
    const preview = await buildDirectMediaPreview(snapshot.files, size);
    if (preview) {
      results.push(preview);
      return;
    }
    if (depth >= FOLDER_LIMITS.MAX_LEAF_SCAN_DEPTH || !snapshot.subdirs.length) return;
    for (const child of snapshot.subdirs) {
      if (results.length >= FOLDER_LIMITS.MAX_TILES) return;
      if (budget.dirs >= FOLDER_LIMITS.MAX_CHILD_DIRS) return;
      await visit(child, depth + 1);
    }
  };
  for (const child of spreadItems(subdirs, FOLDER_LIMITS.MAX_CHILD_DIRS)) {
    if (results.length >= FOLDER_LIMITS.MAX_TILES) break;
    if (budget.dirs >= FOLDER_LIMITS.MAX_CHILD_DIRS) break;
    await visit(child, 1);
  }
  return results;
}

async function buildFolderThumbnail(directory, size) {
  // 一次请求内所有目录共享同一份扫描预算（与后端 ScanBudget 一致）。
  const budget = { entries: 0, dirs: 0 };
  const snap = await scanFolderForPreview(directory, budget);
  const direct = await buildDirectMediaPreview(snap.files, size);
  if (direct) return direct;

  if (!snap.subdirs.length) return null;
  const childSize = Math.max(64, Math.floor(size / 2));
  const leafImages = await collectLeafPreviews(snap.subdirs, childSize, budget);
  if (leafImages.length) return composeFolderTiles(leafImages, size);
  return null;
}

function createLocalFs({ getWindow, getWindows, isAllowedSender, userData }) {
  const networkFile = path.join(userData, 'local-network-locations.json');
  let networkLocations = [];
  try {
    const raw = JSON.parse(fs.readFileSync(networkFile, 'utf8'));
    if (Array.isArray(raw)) {
      networkLocations = raw
        .filter((item) => item && typeof item.path === 'string' && /^\\\\[^\\]+\\[^\\]+/.test(item.path))
        .map((item) => ({ path: path.resolve(item.path), label: String(item.label || '') }));
    }
  } catch {
    /* 首次运行或文件损坏时从空列表开始 */
  }

  function saveNetworkLocations() {
    try {
      fs.writeFileSync(networkFile, JSON.stringify(networkLocations, null, 2));
    } catch {
      /* 保存失败不影响本次会话 */
    }
  }

  let volumeCache = { at: 0, value: null, pending: null };
  const iconCache = new Map();
  const thumbnailCache = new Map();
  const remotePending = new Map();
  let remoteSeq = 0;

  ipcMain.on('dragon-client:remote-stream:response', (_event, message) => {
    if (!message || !message.id) return;
    const pending = remotePending.get(message.id);
    if (!pending) return;
    if (message.ok) {
      clearTimeout(pending.timer);
      remotePending.delete(message.id);
      pending.resolve(message);
      return;
    }
    // 多窗口广播时，某个窗口报错不代表全部失败；等所有目标窗口都失败后再拒绝。
    pending.remaining -= 1;
    pending.lastError = message.error || '远程读取失败';
    if (pending.remaining <= 0) {
      clearTimeout(pending.timer);
      remotePending.delete(message.id);
      pending.reject(new Error(pending.lastError));
    }
  });

  function requestRenderer(payload) {
    // 多窗口：同一个远程文件可能由主窗口或任意子窗口发起预览请求，向所有应用窗口广播，
    // 谁先成功响应就用谁的结果（其余响应因 pending 已被移除而忽略）。
    let wins = [];
    try {
      wins = typeof getWindows === 'function' ? getWindows() : [getWindow()];
    } catch {
      wins = [];
    }
    const targets = (Array.isArray(wins) ? wins : []).filter(
      (win) => win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed(),
    );
    if (!targets.length) return Promise.reject(new Error('窗口不可用'));
    const id = `rs-${Date.now()}-${++remoteSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        remotePending.delete(id);
        reject(new Error('远程读取超时'));
      }, 120000);
      remotePending.set(id, {
        resolve,
        reject,
        timer,
        remaining: targets.length,
        lastError: '',
      });
      let sent = 0;
      for (const win of targets) {
        try {
          win.webContents.send('dragon-client:remote-stream:request', { id, ...payload });
          sent += 1;
        } catch {
          /* 窗口正在关闭，继续尝试下一个 */
        }
      }
      if (!sent) {
        clearTimeout(timer);
        remotePending.delete(id);
        reject(new Error('窗口不可用'));
        return;
      }
      const pending = remotePending.get(id);
      if (pending) pending.remaining = sent;
    });
  }

  function parseAbsoluteRange(header, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
    if (!match) return null;
    if (match[1] === '' && match[2] === '') return null;
    let start;
    let end;
    if (match[1] === '') {
      const suffix = Number(match[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) return null;
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === '' ? size - 1 : Math.min(size - 1, Number(match[2]));
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || start > end) {
      return { invalid: true };
    }
    return { start, end };
  }

  async function remoteStreamResponse(request) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('bad request', { status: 400 });
    }
    const virtualPath = url.searchParams.get('path') || '';
    if (!virtualPath) return new Response('missing path', { status: 400 });
    let meta;
    try {
      meta = await requestRenderer({ action: 'meta', path: virtualPath });
    } catch (error) {
      return new Response(String((error && error.message) || error), {
        status: 502,
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    }
    const size = Math.max(0, Number(meta.size) || 0);
    const mime = meta.mime || 'application/octet-stream';
    const headers = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    };
    const rangeHeader = request.headers.get('range');
    let status = 200;
    let start = 0;
    let end = size > 0 ? size - 1 : -1;
    if (rangeHeader) {
      if (size === 0) {
        return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */0' } });
      }
      const range = parseAbsoluteRange(rangeHeader, size);
      if (!range || range.invalid) {
        return new Response(null, {
          status: 416,
          headers: { ...headers, 'Content-Range': `bytes */${size}` },
        });
      }
      start = range.start;
      end = range.end;
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      headers['Content-Length'] = String(end - start + 1);
    } else if (size > 0) {
      headers['Content-Length'] = String(size);
    }
    if (request.method === 'HEAD') return new Response(null, { status, headers });
    if (size === 0) return new Response(new Uint8Array(0), { status, headers });
    const CHUNK = 1024 * 1024;
    let offset = start;
    const stream = new ReadableStream({
      async pull(controller) {
        if (offset > end) {
          controller.close();
          return;
        }
        try {
          const length = Math.min(CHUNK, end - offset + 1);
          const result = await requestRenderer({ action: 'read', path: virtualPath, offset, length });
          const bytes = result.data ? Buffer.from(result.data, 'base64') : null;
          if (!bytes || !bytes.length) {
            offset = end + 1;
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
          offset += bytes.length;
          if (offset > end) controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
      cancel() {
        offset = end + 1;
      },
    });
    return new Response(stream, { status, headers });
  }

  async function remoteThumbResponse(request) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('bad request', { status: 400 });
    }
    const virtualPath = url.searchParams.get('path') || '';
    const size = Math.round(Number(url.searchParams.get('size')) || 256);
    if (!virtualPath) return new Response('missing path', { status: 400 });
    try {
      const result = await requestRenderer({ action: 'thumb', path: virtualPath, size });
      const bytes = result.data ? Buffer.from(result.data, 'base64') : null;
      if (!bytes || !bytes.length) {
        return new Response('empty', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
      }
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': result.mime || 'image/jpeg',
          'Cache-Control': 'private, max-age=300',
          'Access-Control-Allow-Origin': '*',
        },
      });
    } catch (error) {
      return new Response(String((error && error.message) || error), {
        status: 502,
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    }
  }

  function isAllowed(nativePath) {
    if (/^[A-Za-z]:\\/.test(nativePath)) return true;
    const lower = nativePath.toLowerCase();
    return networkLocations.some(
      (item) => lower === item.path.toLowerCase() || lower.startsWith(`${item.path.toLowerCase()}\\`),
    );
  }

  function checked(input) {
    const native = normalizeNative(input);
    if (!isAllowed(native)) throw codedError('EACCES', '该位置未授权访问');
    return native;
  }

  function listVolumesFromShell() {
    if (process.platform !== 'win32') return Promise.resolve([]);
    // Windows PowerShell 重定向 stdout 默认用 OEM 代码页（中文系统为 GBK），
    // 不强制 UTF-8 的话磁盘卷标里的中文会变成乱码。
    const script =
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
      'Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,VolumeName,DriveType,Size,FreeSpace | ConvertTo-Json -Compress';
    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { windowsHide: true, timeout: 6000, maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          if (error) return resolve([]);
          try {
            const parsed = JSON.parse(String(stdout || '[]'));
            const list = Array.isArray(parsed) ? parsed : [parsed];
            resolve(
              list
                .filter((item) => item && /^[A-Za-z]:$/.test(item.DeviceID || ''))
                .filter((item) => [2, 3, 4].includes(Number(item.DriveType)))
                .map((item) => ({
                  id: item.DeviceID.toUpperCase(),
                  label: item.VolumeName || '',
                  kind: Number(item.DriveType) === 2 ? 'removable' : Number(item.DriveType) === 4 ? 'network' : 'fixed',
                  size: Number(item.Size) || 0,
                  free: Number(item.FreeSpace) || 0,
                })),
            );
          } catch {
            resolve([]);
          }
        },
      );
    });
  }

  async function listVolumes() {
    if (volumeCache.value && Date.now() - volumeCache.at < 20_000) return volumeCache.value;
    if (volumeCache.pending) return volumeCache.pending;
    volumeCache.pending = (async () => {
      let volumes = await listVolumesFromShell();
      if (!volumes.length && process.platform === 'win32') {
        // 拿不到 CIM 时退回到逐个盘符试访问。
        volumes = [];
        for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
          try {
            const stats = await fsp.statfs(`${letter}:\\`);
            volumes.push({
              id: `${letter}:`,
              label: '',
              kind: 'fixed',
              size: Number(stats.blocks) * Number(stats.bsize) || 0,
              free: Number(stats.bavail) * Number(stats.bsize) || 0,
            });
          } catch {
            /* 盘符不存在 */
          }
        }
      }
      // 补充实时容量；断开的网络盘保持 0。
      volumes = await Promise.all(
        volumes.map(async (volume) => {
          try {
            const stats = await fsp.statfs(`${volume.id}\\`);
            return {
              ...volume,
              size: Number(stats.blocks) * Number(stats.bsize) || volume.size,
              free: Number(stats.bavail) * Number(stats.bsize) || volume.free,
            };
          } catch {
            return volume;
          }
        }),
      );
      volumeCache = { at: Date.now(), value: volumes, pending: null };
      return volumes;
    })();
    try {
      return await volumeCache.pending;
    } catch {
      volumeCache.pending = null;
      return [];
    }
  }

  function quickFolders() {
    const result = [];
    const map = [
      ['desktop', 'desktop'],
      ['documents', 'documents'],
      ['downloads', 'downloads'],
      ['pictures', 'pictures'],
      ['music', 'music'],
      ['videos', 'videos'],
    ];
    for (const [key, name] of map) {
      try {
        const dir = app.getPath(name);
        if (dir && fs.existsSync(dir)) result.push({ key, path: dir });
      } catch {
        /* 某些系统目录可能不存在 */
      }
    }
    return result;
  }

  async function roots() {
    return {
      quick: quickFolders(),
      drives: await listVolumes(),
      network: networkLocations,
    };
  }

  function entryFromDirent(dir, dirent) {
    const native = path.join(dir, dirent.name);
    return statEntry(native, dirent).catch(() => ({
      name: dirent.name,
      path: native,
      dir: dirent.isDirectory(),
      size: 0,
      mtime: 0,
      mime: dirent.isDirectory() ? 'httpd/unix-directory' : mimeOf(native),
      restricted: true,
    }));
  }

  async function statEntry(native, dirent) {
    const lstat = await fsp.lstat(native);
    let isDir = lstat.isDirectory();
    let restricted = false;
    if (lstat.isSymbolicLink()) {
      // 链接不当作可展开目录，搜索/复制默认也不跟随。
      restricted = true;
      try {
        isDir = (await fsp.stat(native)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    const name = dirent ? dirent.name : path.basename(native);
    return {
      name,
      path: native,
      dir: isDir,
      size: isDir ? 0 : lstat.size,
      mtime: lstat.mtimeMs,
      mime: isDir ? 'httpd/unix-directory' : mimeOf(native),
      restricted,
    };
  }

  async function list(input) {
    const native = checked(input);
    const dirents = await fsp.readdir(native, { withFileTypes: true });
    const out = [];
    // 限制并发，网络盘上避免一次发出成百上千个请求。
    for (let index = 0; index < dirents.length; index += 64) {
      const chunk = dirents.slice(index, index + 64);
      const settled = await Promise.all(chunk.map((item) => entryFromDirent(native, item)));
      out.push(...settled);
    }
    return { entries: out };
  }

  async function stat(input) {
    return statEntry(checked(input));
  }

  async function search(input, query) {
    const rootNative = checked(input);
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) return { entries: [] };
    const started = Date.now();
    const queue = [{ dir: rootNative, depth: 0 }];
    const found = [];
    while (queue.length && Date.now() - started < 8000 && found.length < 500) {
      const current = queue.shift();
      let dirents;
      try {
        dirents = await fsp.readdir(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const dirent of dirents) {
        const native = path.join(current.dir, dirent.name);
        if (dirent.name.toLowerCase().includes(needle)) {
          try {
            found.push(await statEntry(native, dirent));
          } catch {
            /* 文件在搜索期间消失 */
          }
          if (found.length >= 500) break;
        }
        if (dirent.isDirectory() && !dirent.isSymbolicLink() && current.depth < 8) {
          queue.push({ dir: native, depth: current.depth + 1 });
        }
      }
    }
    return { entries: found };
  }

  async function mkdir(input) {
    const native = checked(input);
    await fsp.mkdir(native);
  }

  async function rename(input, newName) {
    const native = checked(input);
    const name = normalizeName(newName);
    const target = path.join(path.dirname(native), name);
    if (isAllowed(target) === false) throw codedError('EACCES', '该位置未授权访问');
    if (fs.existsSync(target) && target.toLowerCase() !== native.toLowerCase()) {
      throw codedError('EEXIST', '同名文件已存在');
    }
    await fsp.rename(native, target);
    return { path: target };
  }

  async function isNetworkPath(native) {
    if (/^\\\\/.test(native)) return true;
    const volumes = volumeCache.value || (await listVolumes());
    const drive = native.slice(0, 2).toUpperCase();
    return volumes.some((volume) => volume.id === drive && volume.kind === 'network');
  }

  async function remove(input, permanent = false) {
    const native = checked(input);
    if (/^[A-Za-z]:\\?$/.test(native)) throw codedError('EACCES', '不能删除磁盘根目录');
    if (native === normalizeNative(path.dirname(native))) throw codedError('EACCES', '不能删除该目录');
    if (await isNetworkPath(native)) {
      if (!permanent) throw codedError('TRASH_UNAVAILABLE', '网络位置不支持回收站，删除后无法恢复');
      await fsp.rm(native, { recursive: true, force: false });
      return { permanent: true };
    }
    if (permanent) {
      await fsp.rm(native, { recursive: true, force: false });
      return { permanent: true };
    }
    await shell.trashItem(native);
    return { permanent: false };
  }

  async function copyRecursive(source, target) {
    const lstat = await fsp.lstat(source);
    if (lstat.isSymbolicLink()) throw codedError('EINVAL', '不支持复制符号链接');
    if (lstat.isDirectory()) {
      await fsp.mkdir(target);
      const names = await fsp.readdir(source);
      for (const name of names) {
        await copyRecursive(path.join(source, name), path.join(target, name));
      }
      const stats = await fsp.stat(source);
      await fsp.utimes(target, stats.atime, stats.mtime).catch(() => {});
    } else {
      await fsp.copyFile(source, target, fs.constants.COPYFILE_EXCL);
      const stats = await fsp.stat(source);
      await fsp.utimes(target, stats.atime, stats.mtime).catch(() => {});
    }
  }

  async function copy(input, targetInput, overwrite = false) {
    const source = checked(input);
    const target = checked(targetInput);
    if (source.toLowerCase() === target.toLowerCase()) return;
    if (target.toLowerCase().startsWith(`${source.toLowerCase()}\\`)) {
      throw codedError('EINVAL', '不能复制到自身的子目录');
    }
    if (fs.existsSync(target)) {
      if (!overwrite) throw codedError('EEXIST', '目标已存在');
      await fsp.rm(target, { recursive: true, force: true });
    }
    try {
      await copyRecursive(source, target);
    } catch (error) {
      // 失败时清理已经复制的一半内容，避免留下半成品。
      await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async function move(input, targetInput) {
    const source = checked(input);
    const target = checked(targetInput);
    if (source.toLowerCase() === target.toLowerCase()) {
      if (source !== target) await fsp.rename(source, target);
      return;
    }
    if (target.toLowerCase().startsWith(`${source.toLowerCase()}\\`)) {
      throw codedError('EINVAL', '不能移动到自身的子目录');
    }
    if (fs.existsSync(target)) throw codedError('EEXIST', '目标已存在');
    try {
      await fsp.rename(source, target);
    } catch (error) {
      if (error && error.code === 'EXDEV') {
        await copyRecursive(source, target);
        await fsp.rm(source, { recursive: true, force: false });
        return;
      }
      throw error;
    }
  }

  async function replace(sourceInput, targetInput) {
    const source = checked(sourceInput);
    const target = checked(targetInput);
    if (source.toLowerCase() === target.toLowerCase()) return;
    const stats = await fsp.lstat(source);
    if (!stats.isFile()) throw codedError('EINVAL', '仅支持替换文件');
    const targetStats = await fsp.stat(target).catch(() => null);
    if (targetStats && targetStats.isDirectory()) throw codedError('EISDIR', '目标位置是文件夹');
    try {
      // 同目录 rename 在 Windows/NTFS 上原子替换目标文件。
      await fsp.rename(source, target);
    } catch (error) {
      if (error && error.code === 'EXDEV') {
        await copyRecursive(source, target);
        await fsp.rm(source, { force: true });
        return;
      }
      throw error;
    }
  }

  async function readChunk(input, offset, length) {
    const native = checked(input);
    const position = Number(offset);
    const size = Math.max(0, Math.min(Number(length), 32 * 1024 * 1024));
    if (!Number.isFinite(position) || position < 0 || !Number.isFinite(size)) {
      throw codedError('EINVAL', '读取范围无效');
    }
    const handle = await fsp.open(native, 'r');
    try {
      const buffer = Buffer.alloc(size);
      const result = await handle.read(buffer, 0, size, position);
      return buffer.subarray(0, result.bytesRead);
    } finally {
      await handle.close();
    }
  }

  async function writeChunk(input, offset, data) {
    const native = checked(input);
    const position = Number(offset);
    if (!Number.isFinite(position) || position < 0) throw codedError('EINVAL', '写入位置无效');
    const buffer = Buffer.from(data);
    const handle = await fsp.open(native, position === 0 ? 'w' : 'r+');
    try {
      if (position > 0) {
        const stat = await handle.stat();
        if (position > stat.size) throw codedError('EINVAL', '写入位置超出文件范围');
      }
      let written = 0;
      while (written < buffer.length) {
        const result = await handle.write(buffer, written, buffer.length - written, position + written);
        written += result.bytesWritten;
        if (result.bytesWritten === 0) throw codedError('ENOSPC', '写入失败');
      }
    } finally {
      await handle.close();
    }
  }

  async function open(input) {
    const native = checked(input);
    const error = await shell.openPath(native);
    if (error) throw codedError('EINVAL', error);
  }

  function reveal(input) {
    const native = checked(input);
    shell.showItemInFolder(native);
  }

  async function icon(requestUrl) {
    const url = new URL(requestUrl);
    const target = url.searchParams.get('path') || '';
    let native;
    try {
      native = checked(target);
    } catch {
      return new Response('forbidden', { status: 403 });
    }
    let stat;
    try {
      stat = await fsp.stat(native);
    } catch {
      return new Response('not found', { status: 404 });
    }
    const ext = stat.isDirectory() ? '<dir>' : path.extname(native).toLowerCase();
    const key = `${ext}|${stat.isDirectory() ? 'dir' : 'file'}`;
    let png = iconCache.get(key);
    if (!png) {
      try {
        const image = await app.getFileIcon(native, { size: 'normal' });
        png = image.isEmpty() ? null : image.toPNG();
      } catch {
        png = null;
      }
      if (png) iconCache.set(key, png);
    }
    if (!png) return new Response('no icon', { status: 404 });
    return new Response(png, {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=3600',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  function pngResponse(png) {
    return new Response(png, {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=3600',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  const IMAGE_EXT = /^\.(png|jpe?g|webp|bmp|gif|avif|tiff?)$/i;

  async function thumbnail(requestUrl) {
    const url = new URL(requestUrl);
    try {
      const native = checked(url.searchParams.get('path') || '');
      const stat = await fsp.stat(native);
      const requested = Math.round(Number(url.searchParams.get('size')) || 256);
      const size = Math.min(1024, Math.max(64, requested));
      const key = `${native.toLowerCase()}|${stat.mtimeMs}|${stat.size}|${size}|${stat.isDirectory() ? 'd' : 'f'}`;
      const cached = thumbnailCache.get(key);
      if (cached) return pngResponse(cached);

      let image = null;
      if (stat.isDirectory()) {
        // 文件夹不使用 Windows Shell 文件夹缩略图，按后端 FolderThumb.py 的逻辑
        // 用目录内图片/视频（以及有界子目录预览）拼接本地马赛克。
        const negativeKey = `folder|${native.toLowerCase()}|${stat.mtimeMs}|${size}`;
        if (folderNegativeCache.has(negativeKey)) {
          return new Response('no folder thumb', { status: 404 });
        }
        image = await buildFolderThumbnail(native, size);
        if (!image || image.isEmpty()) {
          if (folderNegativeCache.size > 400) folderNegativeCache.clear();
          folderNegativeCache.add(negativeKey);
          return new Response('no folder thumb', { status: 404 });
        }
      } else {
        // 文件交给 Windows Shell 生成缩略图，按请求尺寸输出。
        try {
          image = await nativeImage.createThumbnailFromPath(native, { width: size, height: size });
        } catch {
          image = null;
        }
      }
      // Shell 无法生成时，常见图片格式直接读原图并按尺寸缩小。
      if ((!image || image.isEmpty()) && stat.isFile() && IMAGE_EXT.test(path.extname(native))) {
        try {
          const direct = nativeImage.createFromPath(native);
          if (!direct.isEmpty()) {
            const dims = direct.getSize();
            const longest = Math.max(dims.width, dims.height);
            if (longest > size) {
              image = dims.width >= dims.height
                ? direct.resize({ width: size, quality: 'best' })
                : direct.resize({ height: size, quality: 'best' });
            } else {
              image = direct;
            }
          }
        } catch {
          image = null;
        }
      }
      if (!image || image.isEmpty()) {
        // 其余类型退回系统类型图标（列表里尺寸足够，网格里由前端按图标样式显示）。
        return icon(requestUrl);
      }
      const png = image.toPNG();
      if (thumbnailCache.size > 400) thumbnailCache.clear();
      thumbnailCache.set(key, png);
      return pngResponse(png);
    } catch {
      return new Response('not found', { status: 404 });
    }
  }

  async function thumbData(input, requestedSize) {
    const native = checked(input);
    const size = Math.min(1024, Math.max(64, Math.round(Number(requestedSize) || 256)));
    const url = `dragon-local://thumb/?path=${encodeURIComponent(native)}&size=${size}`;
    const response = await thumbnail(url);
    if (!response.ok) throw codedError('ENOENT', '无法生成缩略图');
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      data: buffer.toString('base64'),
      mime: response.headers.get('content-type') || 'image/png',
    };
  }

  async function serveFile(request) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('bad request', { status: 400 });
    }
    let native;
    try {
      const requested = url.searchParams.get('path') || decodeURIComponent(url.pathname.replace(/^\//, ''));
      native = checked(requested);
    } catch {
      return new Response('forbidden', { status: 403 });
    }
    let stat;
    try {
      stat = await fsp.stat(native);
    } catch {
      return new Response('not found', { status: 404 });
    }
    if (!stat.isFile()) return new Response('not a file', { status: 404 });

    const headers = {
      'Content-Type': mimeOf(native),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-cache',
      'Last-Modified': stat.mtime.toUTCString(),
      // 界面可能由云盘域名托管，fetch 读取本机内容需要跨源许可；协议本身只在应用内可访问。
      'Access-Control-Allow-Origin': '*',
    };
    const range = request.headers.get('range');
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (match) {
        let start = match[1] === '' ? NaN : Number(match[1]);
        let end = match[2] === '' ? NaN : Number(match[2]);
        if (Number.isNaN(start) && Number.isNaN(end)) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${stat.size}` } });
        }
        if (Number.isNaN(start)) {
          // 后缀区间 bytes=-N：最后 N 个字节。
          start = Math.max(0, stat.size - end);
          end = stat.size - 1;
        } else if (Number.isNaN(end)) {
          end = stat.size - 1;
        }
        end = Math.min(end, stat.size - 1);
        if (start > end || start >= stat.size) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${stat.size}` } });
        }
        const stream = fs.createReadStream(native, { start, end });
        return new Response(Readable.toWeb(stream), {
          status: 206,
          headers: {
            ...headers,
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Content-Length': String(end - start + 1),
          },
        });
      }
    }
    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers: { ...headers, 'Content-Length': String(stat.size) } });
    }
    const stream = fs.createReadStream(native);
    return new Response(Readable.toWeb(stream), {
      status: 200,
      headers: { ...headers, 'Content-Length': String(stat.size) },
    });
  }

  protocol.handle(SCHEME, (request) => {
    let host = '';
    try {
      host = new URL(request.url).host;
    } catch {
      return new Response('bad request', { status: 400 });
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Range',
          'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
        },
      });
    }
    if (host === 'icon') return icon(request.url);
    if (host === 'thumb') return thumbnail(request.url);
    if (host === 'remote-stream') return remoteStreamResponse(request);
    if (host === 'remote-thumb') return remoteThumbResponse(request);
    if (host === 'file') return serveFile(request);
    return new Response('not found', { status: 404 });
  });

  async function dragPaths(list) {
    if (!Array.isArray(list) || !list.length || list.length > 100) {
      throw codedError('EINVAL', '拖拽参数错误');
    }
    const files = [];
    for (const item of list) {
      const native = checked(item);
      const stat = await fsp.stat(native);
      if (!stat.isFile()) throw codedError('EINVAL', '只能拖出文件');
      files.push(native);
    }
    return files;
  }

  async function chooseDirectory() {
    const win = getWindow();
    const result = await dialog.showOpenDialog(win, {
      title: '选择保存位置',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return '';
    const selected = normalizeNative(result.filePaths[0]);
    if (/^\\\\/.test(selected) && !isAllowed(selected)) {
      // 用户在系统对话框里选中的网络共享，自动加入允许列表。
      networkLocations.push({ path: selected, label: path.basename(selected) });
      saveNetworkLocations();
    }
    return selected;
  }

  function handle(channel, fn) {
    ipcMain.handle(channel, async (event, ...args) => {
      let allowed = false;
      if (typeof isAllowedSender === 'function') {
        try {
          allowed = isAllowedSender(event) === true;
        } catch {
          allowed = false;
        }
      } else {
        const win = getWindow();
        allowed = Boolean(win && !win.isDestroyed() && event.sender === win.webContents);
      }
      if (!allowed) {
        throw new Error('未授权的调用');
      }
      try {
        return await fn(...args);
      } catch (error) {
        throw new Error(serializeError(error));
      }
    });
  }

  if (process.platform === 'win32') {
    handle('dragon-client:local:roots', () => roots());
    handle('dragon-client:local:list', (native) => list(native));
    handle('dragon-client:local:stat', (native) => stat(native));
    handle('dragon-client:local:thumb', (native, size) => thumbData(native, size));
    handle('dragon-client:local:search', (native, query) => search(native, query));
    handle('dragon-client:local:mkdir', (native) => mkdir(native));
    handle('dragon-client:local:read', (native, offset, length) => readChunk(native, offset, length));
    handle('dragon-client:local:write', (native, offset, data) => writeChunk(native, offset, data));
    handle('dragon-client:local:rename', (native, name) => rename(native, name));
    handle('dragon-client:local:delete', (native, permanent) => remove(native, Boolean(permanent)));
    handle('dragon-client:local:move', (native, target) => move(native, target));
    handle('dragon-client:local:replace', (native, target) => replace(native, target));
    handle('dragon-client:local:copy', (native, target, overwrite) => copy(native, target, Boolean(overwrite)));
    handle('dragon-client:local:open', (native) => open(native));
    handle('dragon-client:local:choose-directory', () => chooseDirectory());
    handle('dragon-client:local:reveal', (native) => reveal(native));
    handle('dragon-client:local:network:list', () => networkLocations);
    handle('dragon-client:local:network:add', (rawPath, label) => {
      const target = normalizeNative(rawPath);
      if (!/^\\\\[^\\]+\\[^\\]+/.test(target)) throw codedError('EINVAL', '请输入网络共享路径，例如 \\\\nas\\share');
      if (!networkLocations.some((item) => item.path.toLowerCase() === target.toLowerCase())) {
        networkLocations.push({ path: target, label: String(label || '').trim() });
        saveNetworkLocations();
      }
      return networkLocations;
    });
    handle('dragon-client:local:network:remove', (rawPath) => {
      networkLocations = networkLocations.filter(
        (item) => item.path.toLowerCase() !== String(rawPath || '').toLowerCase(),
      );
      saveNetworkLocations();
      return networkLocations;
    });
  }

  return {
    available: process.platform === 'win32',
    scheme: SCHEME,
    dragPaths,
  };
}

module.exports = { createLocalFs, SCHEME };

// 允许在普通 Node 测试里加载本模块而不触发 protocol 注册。
module.exports._test = { normalizeNative, normalizeName, friendlyError, serializeError, mimeOf, buildFolderThumbnail, composeFolderTiles };
