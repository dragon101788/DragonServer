'use strict';

/**
 * Windows「打开方式」桥：
 * - 枚举当前扩展名在注册表里已注册的 Win32 应用；
 * - 按扩展名记住选择（userData/open-with.json）；
 * - 媒体走本地流式代理，其它文件下载到 open-cache 再交给系统应用。
 *
 * 所有对外入口只接受主进程校验过的 WebDAV 路径与 token；渲染进程不能传任意
 * 可执行文件路径，appId 必须出现在枚举结果里。
 */

const { execFile, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const clipboard = require('./clipboard');
const { createMediaProxy } = require('./media-proxy');

const DEFAULT_PREF = '__default__';
const APP_CACHE_TTL = 5 * 60 * 1000;
const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT = 30 * 60 * 1000;

const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.flv', '.wmv',
  '.ts', '.m2ts', '.mpg', '.mpeg', '.3gp', '.ogv',
]);
const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma', '.ape',
]);

const VIRTUAL_PROGID_PREFIXES = ['appx', 'microsoft.', '{'];

function normalizeExtension(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  const ext = raw.startsWith('.') ? raw : `.${raw}`;
  return /^\.[a-z0-9]{1,16}$/.test(ext) ? ext : '';
}

function extensionOf(value) {
  const name = String(value || '');
  const ext = path.extname(name).toLowerCase();
  return normalizeExtension(ext);
}

function isMediaExtension(value) {
  const ext = normalizeExtension(value);
  return VIDEO_EXTENSIONS.has(ext) || AUDIO_EXTENSIONS.has(ext);
}

function isUwpLike(value) {
  const name = String(value || '').toLowerCase();
  if (!name) return true;
  if (name.includes('!')) return true;
  if (name.includes('\\windowsapps\\')) return true;
  return VIRTUAL_PROGID_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function expandEnv(value) {
  return String(value || '').replace(/%([^%]+)%/g, (match, name) => {
    const key = Object.keys(process.env).find(
      (item) => item.toLowerCase() === String(name).toLowerCase(),
    );
    return key ? process.env[key] : match;
  });
}

function splitCommand(command) {
  const text = String(command || '').trim();
  if (!text) return [];
  const tokens = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

function appNameFromExe(exe) {
  const base = path.basename(String(exe || ''));
  return base.replace(/\.exe$/i, '') || base;
}

// reg.exe 的输出会按控制台代码页转码，中文应用名会变成乱码；这里一次性用
// PowerShell 读取并输出 UTF-8 JSON，每个扩展名只启动一次（结果缓存 5 分钟）。
const REGISTRY_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ext = '__EXT__'
$cu = 'Registry::HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\' + $ext
$cr = 'Registry::HKEY_CLASSES_ROOT\\'
$apps = @{}
$order = New-Object System.Collections.ArrayList

function Resolve-Command([string]$command) {
  if (-not $command) { return $null }
  $text = $command.Trim()
  $exe = $null
  $rest = ''
  if ($text.StartsWith('"')) {
    $end = $text.IndexOf('"', 1)
    if ($end -gt 0) { $exe = $text.Substring(1, $end - 1); $rest = $text.Substring($end + 1).Trim() }
  } else {
    $m = [regex]::Match($text, '^(\\S+)\\s*(.*)$')
    if ($m.Success) { $exe = $m.Groups[1].Value; $rest = $m.Groups[2].Value }
  }
  if (-not $exe) { return $null }
  return @{ exe = $exe; argsText = $rest }
}

function ExeName([string]$exePath) {
  if (-not $exePath) { return '' }
  return [System.IO.Path]::GetFileName($exePath)
}

function Friendly([string]$exePath, [string]$progId) {
  $n = ExeName $exePath
  $friendly = (Get-Item -LiteralPath ($cr + 'Applications\\' + $n)).GetValue('FriendlyAppName')
  if ($friendly -and -not $friendly.StartsWith('@')) { return [string]$friendly }
  if ($progId) {
    $desc = (Get-Item -LiteralPath ($cr + $progId)).GetValue('')
    if ($desc -and -not $desc.StartsWith('@') -and -not $desc.Contains('.')) { return [string]$desc }
  }
  try {
    $version = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($exePath)
    if ($version -and $version.FileDescription) { return [string]$version.FileDescription }
  } catch {}
  return $n
}

function Add-App([string]$exePath, [string]$argsText, [string]$progId, [bool]$isDefault) {
  if (-not $exePath) { return $null }
  $key = $exePath.ToLower()
  if (-not $apps.ContainsKey($key)) {
    $entry = [ordered]@{ exe = $exePath; argsText = $argsText; name = (Friendly $exePath $progId); isDefault = $false }
    $apps[$key] = $entry
    [void]$order.Add($key)
  }
  if ($isDefault) { $apps[$key].isDefault = $true }
  return $apps[$key]
}

function Add-Command([string]$command, [string]$progId, [bool]$isDefault) {
  $parsed = Resolve-Command $command
  if (-not $parsed) { return $null }
  if (-not (Test-Path -LiteralPath $parsed.exe)) { return $null }
  return Add-App $parsed.exe $parsed.argsText $progId $isDefault
}

$exeNames = @()
$listKey = Get-Item -LiteralPath ($cu + '\\OpenWithList')
if ($listKey) {
  foreach ($n in $listKey.GetValueNames()) {
    if ($n -ne 'MRUList') {
      $v = [string]$listKey.GetValue($n)
      if ($v) { $exeNames += $v }
    }
  }
}
foreach ($exeName in $exeNames) {
  if ($exeName -match '!|^AppX|\\\\WindowsApps\\\\') { continue }
  $cmd = (Get-Item -LiteralPath ($cr + 'Applications\\' + $exeName + '\\shell\\open\\command')).GetValue('')
  if ($cmd) { Add-Command ([string]$cmd) '' $false | Out-Null }
  else {
    $appPath = (Get-Item -LiteralPath ('Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\' + $exeName)).GetValue('')
    if ($appPath) { Add-App ([string]$appPath).Trim('"') '' $false | Out-Null }
  }
}

$userChoice = [string](Get-Item -LiteralPath ($cu + '\\UserChoice')).GetValue('ProgId')
$extDefault = [string](Get-Item -LiteralPath ($cr + $ext)).GetValue('')
$progIds = @()
$pl = Get-Item -LiteralPath ($cr + $ext + '\\OpenWithProgids')
if ($pl) { $progIds += @($pl.GetValueNames()) }
$all = @()
if ($userChoice) { $all += $userChoice }
if ($extDefault) { $all += $extDefault }
$all += $progIds
$defaultSet = $false
foreach ($prog in $all) {
  if (-not $prog -or $prog -match '!|^AppX|^Microsoft\\.|^\\{') { continue }
  $isDefault = (-not $defaultSet) -and (($prog -eq $userChoice) -or ((-not $userChoice) -and ($prog -eq $extDefault)))
  $cmd = (Get-Item -LiteralPath ($cr + $prog + '\\shell\\open\\command')).GetValue('')
  if ($cmd) {
    $app = Add-Command ([string]$cmd) $prog $isDefault
    if ($app -and $isDefault) { $defaultSet = $true }
  }
}
if (-not $defaultSet -and $userChoice -match '\\.exe$') {
  $cmd = (Get-Item -LiteralPath ($cr + 'Applications\\' + $userChoice + '\\shell\\open\\command')).GetValue('')
  $app = Add-Command ([string]$cmd) '' $true
  if ($app) { $defaultSet = $true }
}

$resultList = @()
foreach ($k in $order) { $resultList += $apps[$k] }
$result = [ordered]@{ apps = $resultList; defaultApp = $null }
foreach ($a in $resultList) { if ($a.isDefault) { $result.defaultApp = $a; break } }
$result | ConvertTo-Json -Depth 5 -Compress
`;

function queryRegistry(ext) {
  const script = REGISTRY_SCRIPT.replace('__EXT__', ext);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        try {
          const text = String(stdout || '').replace(/^﻿/, '').trim();
          const start = text.indexOf('{');
          const end = text.lastIndexOf('}');
          if (start < 0 || end <= start) {
            resolve(null);
            return;
          }
          resolve(JSON.parse(text.slice(start, end + 1)));
        } catch {
          resolve(null);
        }
      },
    );
  });
}

function existsExe(exe) {
  try {
    return Boolean(exe) && fs.existsSync(exe) && fs.statSync(exe).isFile();
  } catch {
    return false;
  }
}

function mapRegistryResult(data) {
  const raw = Array.isArray(data?.apps) ? data.apps : data?.apps ? [data.apps] : [];
  const apps = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item.exe !== 'string' || !item.exe) continue;
    if (isUwpLike(item.exe)) continue;
    const id = expandEnv(item.exe);
    const key = id.toLowerCase();
    if (seen.has(key) || !existsExe(id)) continue;
    seen.add(key);
    const argsText = typeof item.argsText === 'string' ? item.argsText : '';
    apps.push({
      id,
      name: String(item.name || appNameFromExe(id)),
      args: splitCommand(argsText).map(expandEnv),
      isDefault: Boolean(item.isDefault),
    });
  }

  let defaultApp = apps.find((app) => app.isDefault) || null;
  if (!defaultApp && data?.defaultApp?.exe) {
    const key = expandEnv(data.defaultApp.exe).toLowerCase();
    defaultApp = apps.find((app) => app.id.toLowerCase() === key) || null;
  }
  for (const app of apps) app.isDefault = Boolean(defaultApp) && app === defaultApp;
  apps.sort((a, b) => (Number(b.isDefault) - Number(a.isDefault)) || a.name.localeCompare(b.name, 'zh-CN'));
  return { apps, defaultApp };
}

function substituteArgs(template, target) {
  let replaced = false;
  const args = (template || []).map((arg) => {
    if (/%[1lLuUdD]/.test(arg)) {
      replaced = true;
      return arg.replace(/%[1lLuUdD]/g, target);
    }
    return arg;
  });
  if (!replaced) args.push(target);
  return args;
}

function spawnDetached(exe, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
    child.once('error', reject);
  });
}

function createOpenWith({ userData, getServerOrigin, shell }) {
  const prefsPath = path.join(userData, 'open-with.json');
  const cacheDir = path.join(userData, 'open-cache');
  const appCache = new Map();
  let prefs = {};
  // 正在准备（下载）的文件；渲染进程点「取消」时中止请求并清理临时文件。
  let activeTask = null;

  const proxy = createMediaProxy({ getServerOrigin });

  try {
    const data = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    if (data && typeof data.preferences === 'object' && data.preferences) {
      prefs = { ...data.preferences };
    }
  } catch {
    /* 首次运行或文件损坏 */
  }

  function savePrefs() {
    try {
      fs.mkdirSync(userData, { recursive: true });
      const temp = `${prefsPath}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify({ version: 1, preferences: prefs }, null, 2)}\n`, 'utf8');
      fs.renameSync(temp, prefsPath);
    } catch {
      /* 偏好保存失败不影响本次打开 */
    }
  }

  function getPrefs() {
    return { ...prefs };
  }

  function setPref(ext, value) {
    if (!ext) return;
    if (value) prefs[ext] = value;
    else delete prefs[ext];
    savePrefs();
  }

  function clearPref(ext) {
    setPref(ext, '');
  }

  async function enumerate(ext) {
    const now = Date.now();
    const cached = appCache.get(ext);
    if (cached && now - cached.at < APP_CACHE_TTL) return cached;

    const data = await queryRegistry(ext);
    const mapped = mapRegistryResult(data);
    const result = { at: now, apps: mapped.apps, defaultApp: mapped.defaultApp };
    appCache.set(ext, result);
    return result;
  }

  async function list(extension) {
    const ext = normalizeExtension(extension);
    if (!ext) return { apps: [], preferred: null };
    const info = await enumerate(ext);
    return {
      apps: info.apps.map((app) => ({ id: app.id, name: app.name, isDefault: app.isDefault })),
      preferred: prefs[ext] || null,
    };
  }

  async function download({ token, webdavPath, name, onProgress, signal }) {
    const origin = getServerOrigin();
    if (!origin) throw new Error('服务器地址未配置');
    const url = `${String(origin).replace(/\/+$/, '')}/WEBDAV/${clipboard.encodeWebdavPath(webdavPath)}`;
    const lib = url.startsWith('https:') ? https : http;
    const safeName = clipboard.sanitizeLocalName(name || path.posix.basename(webdavPath));
    const hash = crypto.createHash('sha1').update(webdavPath).digest('hex').slice(0, 8);
    await fsp.mkdir(cacheDir, { recursive: true });
    const target = path.join(cacheDir, `${hash}-${safeName}`);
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
          const percent = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : -1;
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

  async function cleanupCache() {
    try {
      const names = await fsp.readdir(cacheDir);
      const now = Date.now();
      await Promise.all(
        names.map(async (name) => {
          const file = path.join(cacheDir, name);
          try {
            const info = await fsp.stat(file);
            if (!info.isFile() || now - info.mtimeMs > CACHE_TTL) {
              await fsp.rm(file, { force: true });
            }
          } catch {
            /* 单个文件失败忽略 */
          }
        }),
      );
    } catch {
      /* 目录不存在 */
    }
  }

  async function open({ token, webdavPath, mode, appId, onProgress }) {
    if (activeTask) activeTask.abort();
    const controller = new AbortController();
    activeTask = controller;
    const { signal } = controller;
    try {
      const ext = extensionOf(webdavPath);
      const name = path.posix.basename(clipboard.normalizePath(webdavPath));
      if (!token) return { ok: false, error: '登录状态异常' };
      if (!ext) return { ok: false, error: '无法识别文件类型' };

      const info = await enumerate(ext);
      const media = isMediaExtension(ext);
      let chosen = null;
      let preference = null;

      if (mode === 'app') {
        const wanted = path.normalize(String(appId || '')).toLowerCase();
        chosen = info.apps.find((app) => path.normalize(app.id).toLowerCase() === wanted) || null;
        if (!chosen) return { ok: false, error: '应用不可用，请重新选择' };
        preference = chosen.id;
      } else if (mode === 'default') {
        chosen = info.defaultApp;
        preference = DEFAULT_PREF;
      } else if (mode === 'choose') {
        // 交给 Windows 原生对话框，不记忆。
      } else {
        return { ok: false, error: '不支持的打开方式' };
      }

      if (mode === 'choose') {
        const localPath = await download({ token, webdavPath, name, onProgress, signal });
        await spawnDetached('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', localPath]);
        return { ok: true, preferred: prefs[ext] || null };
      }

      if (mode === 'default' && !chosen) {
        const localPath = await download({ token, webdavPath, name, onProgress, signal });
        const error = await shell.openPath(localPath);
        if (error) return { ok: false, error };
        setPref(ext, DEFAULT_PREF);
        return { ok: true, preferred: DEFAULT_PREF };
      }

      if (!chosen) return { ok: false, error: '没有可用的应用' };
      if (!existsExe(chosen.id)) {
        if (prefs[ext] === chosen.id) clearPref(ext);
        return { ok: false, error: '应用已不存在，请重新选择' };
      }

      let target;
      if (media) {
        target = await proxy.register({ token, webdavPath, name });
      } else {
        target = await download({ token, webdavPath, name, onProgress, signal });
      }

      await spawnDetached(chosen.id, substituteArgs(chosen.args, target));
      if (preference) setPref(ext, preference);
      return { ok: true, preferred: preference };
    } catch (error) {
      if (signal.aborted) return { ok: false, canceled: true, error: '已取消' };
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (activeTask === controller) activeTask = null;
    }
  }

  /** 取消正在准备（下载）的文件；返回是否确实中止了任务。 */
  function cancel() {
    if (!activeTask) return false;
    activeTask.abort();
    return true;
  }

  void cleanupCache();

  return {
    list,
    open,
    cancel,
    getPrefs,
    clearPref: (extension) => clearPref(normalizeExtension(extension)),
    close: () => proxy.close(),
  };
}

module.exports = {
  createOpenWith,
  extensionOf,
  isMediaExtension,
  normalizeExtension,
};
