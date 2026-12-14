'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const AdmZip = require('adm-zip');

const MANIFEST_PATH = '/client_release/latest.json';
const UPDATE_DIR_NAME = 'updates';
const PENDING_FILE = 'pending.json';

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

function readJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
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

function downloadFile(url, target, onProgress, redirects = 0) {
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
      { rejectUnauthorized: false, timeout: 30_000 },
      (response) => {
        if (
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          response.headers.location &&
          redirects < 3
        ) {
          response.resume();
          downloadFile(
            new URL(response.headers.location, parsed).href,
            target,
            onProgress,
            redirects + 1,
          ).then(resolve, reject);
          return;
        }
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`HTTP ${response.statusCode}`));
          return;
        }
        const total = Number(response.headers['content-length']) || 0;
        let received = 0;
        let lastPercent = -1;
        const output = fs.createWriteStream(target);
        output.on('error', (error) => {
          request.destroy();
          reject(error);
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
          reject(error);
        });
        response.pipe(output);
        output.on('finish', () => {
          output.close(() => {
            if (total > 0 && received !== total) {
              reject(new Error(`下载不完整（${received}/${total}）`));
              return;
            }
            resolve({ received, total });
          });
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('下载超时')));
    request.on('error', reject);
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
  if (!names.has('DragonClient.exe') || !names.has('resources/app.asar')) {
    throw new Error('更新包内容不完整（缺少 DragonClient.exe 或 resources/app.asar）');
  }
}

function ensureWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.dragon-write-test-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function freeSpaceBytes(dir) {
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const stats = fs.statfsSync(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

function upgradeScriptSource() {
  return `param(
  [Parameter(Mandatory=$true)][int]$OldPid,
  [Parameter(Mandatory=$true)][string]$ZipPath,
  [Parameter(Mandatory=$true)][string]$InstallDir,
  [Parameter(Mandatory=$true)][string]$ExePath,
  [Parameter(Mandatory=$true)][string]$PendingPath,
  [Parameter(Mandatory=$true)][string]$LogPath,
  [switch]$Restart
)
$ErrorActionPreference = 'Stop'
function Write-UpdateLog([string]$Message) {
  try {
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
  } catch { }
}
$staging = $null
$backup = $null
$swapped = $false
try {
  Write-UpdateLog "waiting for old process to exit: $OldPid"
  $deadline = (Get-Date).AddSeconds(45)
  while (Get-Process -Id $OldPid -ErrorAction SilentlyContinue) {
    if ((Get-Date) -gt $deadline) { throw "timeout waiting for old process exit" }
    Start-Sleep -Milliseconds 300
  }
  if (-not (Test-Path -LiteralPath $ZipPath)) { throw "update archive not found: $ZipPath" }
  $installFull = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\\')
  $parent = Split-Path -Parent $installFull
  $leaf = Split-Path -Leaf $installFull
  $stamp = Get-Date -Format 'yyyyMMddHHmmss'
  $staging = Join-Path $parent ("{0}.update-{1}" -f $leaf, $stamp)
  $backup = Join-Path $parent ("{0}.old-{1}" -f $leaf, $stamp)
  if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
  New-Item -ItemType Directory -Path $staging -Force | Out-Null
  Write-UpdateLog "extracting update to $staging"
  Expand-Archive -LiteralPath $ZipPath -DestinationPath $staging -Force
  if (-not (Test-Path -LiteralPath (Join-Path $staging 'DragonClient.exe')) -or
      -not (Test-Path -LiteralPath (Join-Path $staging 'resources\\app.asar'))) {
    throw "update archive is incomplete"
  }
  if (Test-Path -LiteralPath $installFull) {
    Write-UpdateLog "backing up current directory to $backup"
    Rename-Item -LiteralPath $installFull -NewName (Split-Path -Leaf $backup)
    $swapped = $true
  }
  try {
    Rename-Item -LiteralPath $staging -NewName $leaf
  } catch {
    if ($swapped -and $backup -and (Test-Path -LiteralPath $backup)) {
      if (Test-Path -LiteralPath $installFull) {
        Remove-Item -LiteralPath $installFull -Recurse -Force -ErrorAction SilentlyContinue
      }
      Rename-Item -LiteralPath $backup -NewName $leaf -ErrorAction SilentlyContinue
      $swapped = $false
    }
    throw
  }
  Write-UpdateLog "installation directory replaced"
  try { Remove-Item -LiteralPath $PendingPath -Force } catch { }
  if ($Restart -and (Test-Path -LiteralPath $ExePath)) {
    Write-UpdateLog "restarting client: $ExePath"
    Start-Process -FilePath $ExePath -WorkingDirectory $installFull | Out-Null
  }
  exit 0
} catch {
  Write-UpdateLog ("update failed: " + $_.Exception.Message)
  if ($staging -and (Test-Path -LiteralPath $staging)) {
    Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  }
  exit 1
}
`;
}

class ClientUpdater {
  constructor({ userData, installDir, exePath, getServerOrigin, getAppVersion }) {
    this.userData = userData;
    this.installDir = installDir ? path.resolve(installDir) : '';
    this.exePath = path.resolve(exePath || process.execPath);
    this.getServerOrigin = getServerOrigin || (() => '');
    this.getAppVersion = getAppVersion || (() => '0.0.0');
    this.updatesRoot = path.join(userData, UPDATE_DIR_NAME);
    this.helperDir = path.join(userData, 'updater');
    this.pendingPath = path.join(this.updatesRoot, PENDING_FILE);
    this.logPath = path.join(this.helperDir, 'update.log');
    this.appliedForPid = null;
  }

  readPending() {
    const data = readJson(this.pendingPath);
    if (!data || typeof data.zipPath !== 'string' || typeof data.version !== 'string') {
      return null;
    }
    return data;
  }

  clearPending(zipPath) {
    try {
      fs.rmSync(this.pendingPath, { force: true });
    } catch {
      /* 忽略 */
    }
    const target = zipPath || this.readPending()?.zipPath;
    if (target) {
      try {
        fs.rmSync(target, { force: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  cleanupOldDownloadFiles(keepPath) {
    let names = [];
    try {
      names = fs.readdirSync(this.updatesRoot);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === PENDING_FILE) continue;
      if (!/^DragonClient-.*\.zip(\.part)?$/i.test(name)) continue;
      const full = path.join(this.updatesRoot, name);
      if (keepPath && path.resolve(full) === path.resolve(keepPath)) continue;
      try {
        fs.rmSync(full, { force: true });
      } catch {
        /* 忽略 */
      }
    }
  }

  /** 启动时清理上次残留的临时/备份目录；已安装成功则清除待安装记录。 */
  prepare() {
    if (!this.installDir) return;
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
    const pending = this.readPending();
    if (!pending) {
      this.clearPending();
      return;
    }
    try {
      fs.mkdirSync(this.updatesRoot, { recursive: true });
    } catch {
      /* 忽略 */
    }
    if (compareVersions(this.getAppVersion(), pending.version) >= 0) {
      this.clearPending();
    }
  }

  pendingInfo() {
    const pending = this.readPending();
    if (!pending || !fs.existsSync(pending.zipPath)) return null;
    if (compareVersions(this.getAppVersion(), pending.version) >= 0) return null;
    return pending;
  }

  async check({ onProgress } = {}) {
    const origin = this.getServerOrigin();
    if (!origin) return { status: 'error', error: '未配置服务器地址' };

    let manifest;
    try {
      const buffer = await requestBuffer(`${origin}${MANIFEST_PATH}`);
      manifest = JSON.parse(buffer.toString('utf8'));
    } catch (error) {
      return {
        status: 'error',
        error: `检查客户端版本失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const release = manifest && manifest.desktop;
    if (!release || typeof release.version !== 'string' || typeof release.file !== 'string') {
      return { status: 'latest', version: this.getAppVersion() };
    }

    const current = this.getAppVersion();
    if (compareVersions(release.version, current) <= 0) {
      this.clearPending();
      return { status: 'latest', version: current };
    }
    if (!this.installDir || !fs.existsSync(this.installDir)) {
      return { status: 'error', error: '当前运行方式不支持客户端自动更新' };
    }

    const existing = this.pendingInfo();
    if (existing && existing.version === release.version && existing.sha256 === release.sha256) {
      this.cleanupOldDownloadFiles(existing.zipPath);
      return { status: 'downloaded', version: release.version, alreadyDownloaded: true };
    }

    if (!ensureWritableDir(this.installDir)) {
      return {
        status: 'error',
        error: `安装目录不可写，无法自动更新：${this.installDir}`,
      };
    }
    if (!ensureWritableDir(this.updatesRoot)) {
      return { status: 'error', error: '无法创建更新下载目录' };
    }
    const requiredBytes = Number(release.size) > 0 ? Number(release.size) * 2.5 : 0;
    if (requiredBytes > 0) {
      for (const dir of [this.updatesRoot, path.dirname(this.installDir)]) {
        const free = freeSpaceBytes(dir);
        if (free !== null && free < requiredBytes) {
          return { status: 'error', error: '磁盘空间不足，无法下载并解压更新包' };
        }
      }
    }

    const downloadUrl = new URL(release.url || `/client_release/${release.file}`, origin).href;
    const target = path.join(this.updatesRoot, release.file);
    const part = `${target}.part`;
    try {
      fs.rmSync(part, { force: true });
      onProgress?.({ stage: 'download', percent: 0 });
      await downloadFile(downloadUrl, part, (info) => {
        onProgress?.({
          stage: 'download',
          percent: info.percent,
          received: info.received,
          total: info.total,
        });
      });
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
      const pending = {
        version: release.version,
        file: release.file,
        zipPath: target,
        sha256: release.sha256 || '',
        size: stat.size,
        downloadedAt: Date.now(),
      };
      fs.writeFileSync(this.pendingPath, `${JSON.stringify(pending, null, 2)}\n`, 'utf8');
      this.cleanupOldDownloadFiles(target);
      return { status: 'downloaded', version: release.version };
    } catch (error) {
      try {
        fs.rmSync(part, { force: true });
      } catch {
        /* 忽略 */
      }
      return {
        status: 'error',
        error: `下载客户端更新失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * 在进程退出后由独立助手脚本替换安装目录。
   * @param {{restart?: boolean}} options
   */
  applyPending({ restart = false } = {}) {
    if (!this.installDir) return false;
    const pending = this.pendingInfo();
    if (!pending) return false;
    if (this.appliedForPid === process.pid) return true;
    if (!fs.existsSync(pending.zipPath)) {
      this.clearPending(pending.zipPath);
      return false;
    }
    try {
      fs.mkdirSync(this.helperDir, { recursive: true });
      const scriptPath = path.join(this.helperDir, 'apply-update.ps1');
      fs.writeFileSync(scriptPath, upgradeScriptSource(), 'utf8');
      const args = [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-OldPid',
        String(process.pid),
        '-ZipPath',
        pending.zipPath,
        '-InstallDir',
        this.installDir,
        '-ExePath',
        this.exePath,
        '-PendingPath',
        this.pendingPath,
        '-LogPath',
        this.logPath,
      ];
      if (restart) args.push('-Restart');
      const child = spawn('powershell.exe', args, {
        cwd: this.helperDir,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      this.appliedForPid = process.pid;
      return true;
    } catch (error) {
      console.error('[client-update]', error);
      return false;
    }
  }
}

module.exports = {
  ClientUpdater,
  compareVersions,
  parseVersionParts,
  upgradeScriptSource,
};
