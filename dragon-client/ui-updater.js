'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const AdmZip = require('adm-zip');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

function readJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data.version !== 'string' || !Number.isFinite(data.builtAt)) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function requestBuffer(url) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      reject(error);
      return;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    const request = transport.get(
      parsed,
      {
        // 自用客户端：服务器可能使用自签名证书。
        rejectUnauthorized: false,
        timeout: 15_000,
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`HTTP ${response.statusCode}`));
          return;
        }
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => resolve(Buffer.concat(chunks)));
        response.on('error', reject);
      },
    );
    request.on('timeout', () => request.destroy(new Error('请求超时')));
    request.on('error', reject);
  });
}

/**
 * 桌面客户端界面热更新。
 *
 * - APK/桌面安装包内带一份基线 UI（ui/）
 * - 服务器 /client_ui/version.json + zip 更新
 * - 下载到 userData/ui/<version>，通过 dragon://ui 协议提供，登录态保持不变
 */
class UiUpdater {
  constructor({ appDir, userData, getServerOrigin }) {
    this.bundledDir = path.join(appDir, 'ui');
    this.root = path.join(userData, 'ui');
    this.statePath = path.join(userData, 'ui-state.json');
    this.getServerOrigin = getServerOrigin || (() => '');
    this.state = this.readState();
  }

  readState() {
    const data = readJson(this.statePath);
    return data || { version: '', builtAt: 0 };
  }

  writeState(state) {
    this.state = state;
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    fs.writeFileSync(this.statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  }

  baseline() {
    return readJson(path.join(this.bundledDir, 'version.json'));
  }

  activeDir() {
    const version = this.state.version;
    if (version) {
      const dir = path.join(this.root, version);
      if (fs.existsSync(path.join(dir, 'index.html'))) return dir;
    }
    return this.bundledDir;
  }

  prepare() {
    const baseline = this.baseline();
    const dir = this.state.version ? path.join(this.root, this.state.version) : '';
    const missing = !dir || !fs.existsSync(path.join(dir, 'index.html'));
    const olderThanApp = baseline && this.state.builtAt > 0 && this.state.builtAt < baseline.builtAt;
    if (missing || olderThanApp) {
      this.writeState({ version: '', builtAt: 0 });
    }
  }

  info() {
    const baseline = this.baseline();
    return {
      activeVersion: this.state.version,
      activeBuiltAt: this.state.builtAt,
      baselineVersion: baseline ? baseline.version : '',
      baselineBuiltAt: baseline ? baseline.builtAt : 0,
    };
  }

  infoJson() {
    return JSON.stringify(this.info());
  }

  async check() {
    const origin = this.getServerOrigin();
    if (!origin) return 'error';
    let server;
    try {
      const buffer = await requestBuffer(`${origin}/client_ui/version.json`);
      server = readJsonBuffer(buffer);
    } catch {
      return 'error';
    }
    if (!server) return 'error';

    const baseline = this.baseline();
    const current = Math.max(this.state.builtAt || 0, baseline ? baseline.builtAt : 0);
    if (server.builtAt <= current) return 'latest';

    try {
      await this.install(origin, server);
      return 'updated';
    } catch (error) {
      console.error('[ui-update]', error);
      return 'error';
    }
  }

  async install(origin, server) {
    fs.mkdirSync(this.root, { recursive: true });
    const zipPath = path.join(this.root, `${server.version}.zip`);
    const buffer = await requestBuffer(`${origin}/client_ui/${server.version}.zip`);
    await fsp.writeFile(zipPath, buffer);

    const tempDir = path.join(this.root, `${server.version}.tmp`);
    const targetDir = path.join(this.root, server.version);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
      fs.mkdirSync(tempDir, { recursive: true });
      const zip = new AdmZip(zipPath);
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const name = entry.entryName.replace(/\\/g, '/');
        if (!name || name.startsWith('/') || name.includes('..')) continue;
        const output = path.join(tempDir, name);
        if (!output.startsWith(tempDir + path.sep)) continue;
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output, entry.getData());
      }
      if (
        !fs.existsSync(path.join(tempDir, 'index.html')) ||
        !fs.existsSync(path.join(tempDir, 'assets'))
      ) {
        throw new Error('更新包内容不完整');
      }
      fs.rmSync(targetDir, { recursive: true, force: true });
      fs.renameSync(tempDir, targetDir);
      this.writeState({ version: server.version, builtAt: server.builtAt });
      this.cleanup(server.version);
    } finally {
      try {
        fs.rmSync(zipPath, { force: true });
      } catch {
        /* 忽略清理失败 */
      }
    }
  }

  cleanup(keepVersion) {
    let entries = [];
    try {
      entries = fs.readdirSync(this.root);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === keepVersion) continue;
      if (!/^\d+-[a-z0-9]+(\.tmp)?$/i.test(name)) continue;
      fs.rmSync(path.join(this.root, name), { recursive: true, force: true });
    }
  }

  async serve(pathname) {
    const dir = this.activeDir();
    let relative;
    try {
      relative = decodeURIComponent(pathname || '/');
    } catch {
      relative = '/';
    }
    if (relative === '/' || relative === '') relative = '/index.html';
    if (relative.includes('..')) {
      return new Response('forbidden', { status: 403 });
    }
    const clean = relative.replace(/^\/+/, '');
    let file = path.join(dir, clean);
    if (!file.startsWith(dir + path.sep) && file !== path.join(dir, 'index.html')) {
      return new Response('forbidden', { status: 403 });
    }
    if (!fs.existsSync(file) && dir !== this.bundledDir) {
      file = path.join(this.bundledDir, clean);
    }
    // 与服务器端 StaticFiles(html=True) 对齐：/list/、/file/、/albums/、/chat/
    // 这类无扩展名的视图路由回退到 index.html，避免刷新/热更新 reload 后
    // 请求 dragon://ui/chat/ 等路径得到 404 "not found" 白屏。
    if (!fs.existsSync(file) && !path.extname(clean)) {
      file = path.join(dir, 'index.html');
    }
    try {
      const data = await fsp.readFile(file);
      const ext = path.extname(file).toLowerCase();
      const isIndex = file === path.join(dir, 'index.html');
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Cache-Control': isIndex ? 'no-cache' : 'public, max-age=3600',
        },
      });
    } catch {
      return new Response('not found', { status: 404 });
    }
  }
}

function readJsonBuffer(buffer) {
  try {
    const data = JSON.parse(buffer.toString('utf8'));
    if (!data || typeof data.version !== 'string' || !Number.isFinite(data.builtAt)) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

module.exports = { UiUpdater };
