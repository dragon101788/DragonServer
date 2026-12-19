'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const AdmZip = require('adm-zip');

const MANIFEST_PATH = '/client_release/latest.json';

function normalizeNotes(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item == null ? '' : item).trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/\r?\n/)
      .map((item) => item.replace(/^\s*(?:[-*+]|\d+[.)])\s*/, '').trim())
      .filter(Boolean);
  }
  return [];
}
const LEGACY_UPDATE_DIR_NAME = 'updates';
const LEGACY_HELPER_DIR_NAME = 'updater';

function parseVersionParts(value) {
  return String(value || '')
    .split('.')
    .map((part) => {
      const match = /^\d+/.exec(part.trim());
      return match ? Number(match[0]) : 0;
    });
}

/** 数字分段比较版本号，返回 1 / 0 / -1。 */
function compareVersions(left, right) {
  const a = parseVersionParts(left);
  const b = parseVersionParts(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const av = a[index] || 0;
    const bv = b[index] || 0;
    if (av > bv) return 1;
    if (av < bv) return -1;
  }
  return 0;
}

function requestBuffer(url, redirects = 0) {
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
        if (
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          response.headers.location &&
          redirects < 3
        ) {
          response.resume();
          requestBuffer(new URL(response.headers.location, parsed).href, redirects + 1)
            .then(resolve, reject);
          return;
        }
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

function abortError() {
  const error = new Error('已取消下载');
  error.code = 'ABORTED';
  return error;
}

function downloadFile(url, target, onProgress, redirects = 0, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError());
      return;
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      reject(error);
      return;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    let request = null;
    let outputStream = null;
    let settled = false;

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => {
      const error = abortError();
      try {
        request?.destroy(error);
      } catch {
        /* 忽略 */
      }
      try {
        outputStream?.destroy(error);
      } catch {
        /* 忽略 */
      }
      finish(error);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    request = transport.get(
      parsed,
      { rejectUnauthorized: false, timeout: 30_000 },
      (response) => {
        if (signal && signal.aborted) {
          response.resume();
          finish(abortError());
          return;
        }
        if (
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          response.headers.location &&
          redirects < 3
        ) {
          response.resume();
          cleanup();
          downloadFile(
            new URL(response.headers.location, parsed).href,
            target,
            onProgress,
            redirects + 1,
            signal,
          ).then(
            (value) => finish(null, value),
            (error) => finish(error),
          );
          return;
        }
        if (response.statusCode !== 200) {
          response.resume();
          finish(new Error(`HTTP ${response.statusCode}`));
          return;
        }
        const total = Number(response.headers['content-length']) || 0;
        let received = 0;
        let lastPercent = -1;
        const output = fs.createWriteStream(target);
        outputStream = output;
        output.on('error', (error) => {
          request.destroy();
          finish(error);
        });
        response.on('data', (chunk) => {
          received += chunk.length;
          if (total > 0) {
            const percent = Math.min(100, Math.floor((received * 100) / total));
            if (percent !== lastPercent) {
              lastPercent = percent;
              onProgress?.({ received, total, percent });
            }
          }
        });
        response.on('error', (error) => {
          output.destroy();
          finish(error);
        });
        response.pipe(output);
        output.on('finish', () => {
          output.close(() => {
            if (total > 0 && received !== total) {
              finish(new Error(`下载不完整（${received}/${total}）`));
              return;
            }
            finish(null, { received, total });
          });
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('下载超时')));
    request.on('error', (error) => finish(error));
  });
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function validateZip(file) {
  let zip;
  try {
    zip = new AdmZip(file);
  } catch (error) {
    throw new Error(`更新包无法解压：${error instanceof Error ? error.message : String(error)}`);
  }
  const entries = zip.getEntries();
  const names = new Set();
  for (const entry of entries) {
    const name = entry.entryName.replace(/\\/g, '/');
    if (!name || name.startsWith('/') || name.includes('..') || /^[a-z]:/i.test(name)) {
      throw new Error('更新包包含不安全的文件路径');
    }
    if (!entry.isDirectory) names.add(name);
  }
  const hasFlatLayout =
    names.has('DragonClient.exe') && names.has('resources/app.asar');
  const hasFolderLayout =
    names.has('DragonClient/DragonClient.exe') &&
    names.has('DragonClient/resources/app.asar');
  if (!hasFlatLayout && !hasFolderLayout) {
    throw new Error('更新包内容不完整（缺少 DragonClient.exe 或 resources/app.asar）');
  }
}

/**
 * 桌面客户端完整包（便携版）检查与下载。
 * 只负责发现新版本并把 zip 下载到系统“下载”目录，不负责替换安装目录或重启。
 */
class ClientUpdater {
  constructor({ userData, installDir, getServerOrigin, getAppVersion, getDownloadsDir }) {
    this.userData = userData;
    this.installDir = installDir ? path.resolve(installDir) : '';
    this.getServerOrigin = getServerOrigin || (() => '');
    this.getAppVersion = getAppVersion || (() => '0.0.0');
    this.getDownloadsDir = getDownloadsDir || (() => '');
  }

  /** 清理历史自动更新遗留的临时目录、助手文件与已下载安装包。 */
  prepare() {
    if (this.installDir) {
      const parent = path.dirname(this.installDir);
      const leaf = path.basename(this.installDir);
      try {
        for (const name of fs.readdirSync(parent)) {
          if (name === leaf) continue;
          if (!name.startsWith(`${leaf}.old-`) && !name.startsWith(`${leaf}.update-`)) continue;
          try {
            fs.rmSync(path.join(parent, name), { recursive: true, force: true });
          } catch {
            /* 可能仍有句柄占用，下次再清理 */
          }
        }
      } catch {
        /* 目录不可读时忽略 */
      }
    }
    for (const dirName of [LEGACY_UPDATE_DIR_NAME, LEGACY_HELPER_DIR_NAME]) {
      try {
        fs.rmSync(path.join(this.userData, dirName), { recursive: true, force: true });
      } catch {
        /* 忽略清理失败 */
      }
    }
  }

  async fetchRelease() {
    const origin = this.getServerOrigin();
    if (!origin) return { error: '未配置服务器地址' };
    let manifest;
    try {
      const buffer = await requestBuffer(`${origin}${MANIFEST_PATH}`);
      manifest = JSON.parse(buffer.toString('utf8'));
    } catch (error) {
      return {
        error: `检查客户端版本失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const release = manifest && manifest.desktop;
    if (!release || typeof release.version !== 'string' || typeof release.file !== 'string') {
      return { release: null, origin };
    }
    return { release, origin };
  }

  /** 仅检查是否存在更新的桌面端完整包，不下载、不替换。 */
  async check() {
    const { release, origin, error } = await this.fetchRelease();
    if (error) return { status: 'error', error };
    if (!release) return { status: 'latest', version: this.getAppVersion() };
    const current = this.getAppVersion();
    if (compareVersions(release.version, current) <= 0) {
      return { status: 'latest', version: current };
    }
    return {
      status: 'available',
      version: release.version,
      file: release.file,
      size: Number(release.size) > 0 ? Number(release.size) : undefined,
      notes: normalizeNotes(release.notes),
    };
  }

  /**
   * 将完整包下载到系统“下载”目录，由用户手动解压替换。
   * 不写入 pending、不调用更新助手、不重启客户端。
   */
  async download({ onProgress, signal } = {}) {
    const { release, origin, error } = await this.fetchRelease();
    if (error) return { status: 'error', error };
    if (!release) return { status: 'latest', version: this.getAppVersion() };
    const current = this.getAppVersion();
    if (compareVersions(release.version, current) <= 0) {
      return { status: 'latest', version: current };
    }
    const downloadsDir = this.getDownloadsDir ? this.getDownloadsDir() : '';
    if (!downloadsDir) return { status: 'error', error: '无法定位系统下载目录' };
    try {
      fs.mkdirSync(downloadsDir, { recursive: true });
    } catch (err) {
      return {
        status: 'error',
        error: `无法创建下载目录：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const downloadUrl = new URL(release.url || `/client_release/${release.file}`, origin).href;
    const target = path.join(downloadsDir, release.file);
    const part = `${target}.part`;
    try {
      fs.rmSync(part, { force: true });
      onProgress?.({ stage: 'download', percent: 0 });
      await downloadFile(
        downloadUrl,
        part,
        (info) => {
          onProgress?.({
            stage: 'download',
            percent: info.percent,
            received: info.received,
            total: info.total,
          });
        },
        0,
        signal,
      );
      const stat = fs.statSync(part);
      if (Number(release.size) > 0 && stat.size !== Number(release.size)) {
        throw new Error(`安装包大小不一致（${stat.size}/${release.size}）`);
      }
      onProgress?.({ stage: 'verify', percent: 100 });
      if (release.sha256) {
        const digest = await sha256File(part);
        if (digest.toLowerCase() !== String(release.sha256).toLowerCase()) {
          throw new Error('安装包校验失败（SHA256 不一致）');
        }
      }
      validateZip(part);
      fs.rmSync(target, { force: true });
      fs.renameSync(part, target);
      return {
        status: 'downloaded',
        version: release.version,
        file: release.file,
        path: target,
      };
    } catch (err) {
      try {
        fs.rmSync(part, { force: true });
      } catch {
        /* 忽略 */
      }
      if ((err && err.code === 'ABORTED') || (signal && signal.aborted)) {
        return { status: 'canceled' };
      }
      return {
        status: 'error',
        error: `下载客户端更新失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

module.exports = {
  ClientUpdater,
  compareVersions,
  parseVersionParts,
};
