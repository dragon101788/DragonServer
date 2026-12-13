'use strict';

/**
 * 本地流式代理：把云盘里的媒体以 127.0.0.1 上的临时 URL 提供给外部播放器。
 *
 * - 只监听回环地址，URL 里带随机 secret 和一次性 id，播放器拿不到服务器 token。
 * - 透传 Range / If-Range，支持播放器拖动进度。
 * - 记录 6 小时过期，进程退出时关闭。
 */

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');

const { encodeWebdavPath } = require('./clipboard');

const ENTRY_TTL = 6 * 60 * 60 * 1000;
const CLEANUP_INTERVAL = 10 * 60 * 1000;
const REQUEST_TIMEOUT = 30 * 60 * 1000;

const FORWARD_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'last-modified',
  'etag',
];

function createMediaProxy({ getServerOrigin, getFallbackToken } = {}) {
  const secret = crypto.randomBytes(16).toString('hex');
  const entries = new Map();
  let server = null;
  let listening = null;
  let cleanupTimer = null;

  function ensureServer() {
    if (listening) return listening;
    server = http.createServer(handleRequest);
    server.on('clientError', (error, socket) => {
      try {
        socket.destroy();
      } catch {
        /* 忽略断开的连接 */
      }
    });
    server.on('error', () => {
      /* listen 失败由 listening 的 reject 处理 */
    });
    listening = new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        const address = server.address();
        resolve(`http://127.0.0.1:${address.port}`);
      });
    });
    cleanupTimer = setInterval(cleanup, CLEANUP_INTERVAL);
    cleanupTimer.unref?.();
    return listening;
  }

  function cleanup() {
    const now = Date.now();
    for (const [id, entry] of entries) {
      if (now - entry.createdAt > ENTRY_TTL) entries.delete(id);
    }
  }

  async function register({ token, webdavPath, name }) {
    const base = await ensureServer();
    const id = crypto.randomBytes(12).toString('hex');
    entries.set(id, { token, webdavPath, createdAt: Date.now() });
    const fileName = encodeURIComponent(String(name || 'media')).replace(/%2F/gi, '_');
    return `${base}/s/${secret}/${id}/${fileName}`;
  }

  function deny(res, status, message) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(message);
  }

  function handleRequest(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      deny(res, 405, 'method not allowed');
      return;
    }

    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      deny(res, 400, 'bad request');
      return;
    }
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 's' || parts[1] !== secret) {
      deny(res, 403, 'forbidden');
      return;
    }
    const entry = entries.get(parts[2]);
    if (!entry) {
      deny(res, 404, 'not found');
      return;
    }
    if (Date.now() - entry.createdAt > ENTRY_TTL) {
      entries.delete(parts[2]);
      deny(res, 410, 'expired');
      return;
    }

    const origin = getServerOrigin ? getServerOrigin() : '';
    if (!origin) {
      deny(res, 503, 'server not configured');
      return;
    }

    const token = entry.token || (getFallbackToken ? getFallbackToken() : '');
    if (!token) {
      deny(res, 401, 'unauthorized');
      return;
    }

    const upstreamUrl = `${String(origin).replace(/\/+$/, '')}/WEBDAV/${encodeWebdavPath(entry.webdavPath)}`;
    const lib = upstreamUrl.startsWith('https:') ? https : http;
    const headers = {
      Authorization: `Bearer ${token}`,
      'Accept-Encoding': 'identity',
    };
    if (req.headers.range) headers.Range = req.headers.range;
    if (req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];

    let upstream;
    try {
      upstream = lib.request(
        upstreamUrl,
        {
          method: req.method,
          headers,
          rejectUnauthorized: false,
        },
        (upstreamRes) => {
          const responseHeaders = {};
          for (const key of FORWARD_RESPONSE_HEADERS) {
            if (upstreamRes.headers[key] !== undefined) {
              responseHeaders[key] = upstreamRes.headers[key];
            }
          }
          res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
          if (req.method === 'HEAD') {
            res.end();
            upstreamRes.resume();
            return;
          }
          upstreamRes.pipe(res);
          upstreamRes.on('error', () => {
            try {
              res.destroy();
            } catch {
              /* 忽略 */
            }
          });
        },
      );
    } catch {
      deny(res, 502, 'upstream failed');
      return;
    }

    upstream.setTimeout(REQUEST_TIMEOUT, () => upstream.destroy(new Error('上游超时')));
    upstream.on('error', () => {
      if (!res.headersSent) deny(res, 502, 'upstream failed');
      else {
        try {
          res.destroy();
        } catch {
          /* 忽略 */
        }
      }
    });
    res.on('close', () => {
      if (!res.writableEnded) upstream.destroy();
    });
    upstream.end();
  }

  function close() {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
    entries.clear();
    if (server) {
      try {
        server.close();
      } catch {
        /* 忽略 */
      }
      server = null;
    }
    listening = null;
  }

  return { register, close };
}

module.exports = { createMediaProxy };
