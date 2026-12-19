'use strict';

// 客户端 AI 本机工具：只读诊断 + 文件操作 + 命令/脚本 + 注册表 + 管理员提权。
// 由 8805 推理后经对话页面 / P2P 下发调用，渲染进程通过 preload IPC 转到此处，
// 在 Electron 主进程执行；能力开关与审批由 8805 负责，本模块做路径/参数安全校验。

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const ALLOWED_TOOLS = new Set([
  'client_system_info',
  'client_disk_usage',
  'client_list_dir',
  'client_search_files',
  'client_large_files',
  'client_cleanup_scan',
  'client_read_file',
  'client_write_file',
  'client_edit_file',
  'client_move_path',
  'client_copy_path',
  'client_delete_path',
  'client_reveal_path',
  'client_run_command',
  'client_run_script',
  'client_registry_read',
  'client_registry_write',
  'client_registry_delete',
  'client_run_elevated',
]);

const MAX_OUTPUT_CHARS = 65536;
const MAX_FILE_WRITE_CHARS = 4 * 1024 * 1024;
const MAX_TIMEOUT_SEC = 240;

const SKIP_DIR_NAMES = new Set([
  '$recycle.bin',
  'system volume information',
  'winsxs',
  'servicing',
  'assembly',
  'driverstore',
  'catroot2',
  'windows defender',
  'windowsapps',
]);

const SENSITIVE_PATTERNS = [
  /\\appdata\\local\\google\\chrome\\user data(\\|$)/,
  /\\appdata\\local\\microsoft\\edge\\user data(\\|$)/,
  /\\appdata\\roaming\\mozilla\\firefox\\profiles(\\|$)/,
  /\\appdata\\roaming\\microsoft\\credentials(\\|$)/,
  /\\appdata\\roaming\\microsoft\\protect(\\|$)/,
  /\\.ssh(\\|$)/,
  /\\windows\\system32\\config(\\|$)/,
  /\\users\\[^\\]+\\ntuser\.(dat|ini)$/,
  /\\users\\[^\\]+\\appdata\\local\\microsoft\\windows\\usrclass(\\|$)/,
  /\\documents and settings(\\|$)/,
];

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeLower(p) {
  return String(p || '').replace(/\//g, '\\').toLowerCase();
}

function isSensitivePath(p) {
  const lower = normalizeLower(p);
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(lower));
}

function toNativePath(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('缺少 path 参数');
  if (input.includes('\0')) throw new Error('路径无效');
  const raw = input.trim();
  if (/^\\\\[?.]\\/.test(raw)) throw new Error('不支持的路径');
  if (!/^[A-Za-z]:[\\/]/.test(raw) && !/^\\\\[^\\]+\\[^\\]+/.test(raw)) {
    throw new Error('请使用 Windows 绝对路径（例如 C:\\Users\\name\\Downloads）');
  }
  return path.resolve(raw);
}

function truncateText(text, limit = MAX_OUTPUT_CHARS) {
  const str = String(text || '');
  if (str.length <= limit) return { text: str, truncated: false };
  return { text: str.slice(0, limit), truncated: true };
}

/** 删除等破坏性操作禁止直接作用于磁盘根目录、系统目录或用户主目录本身。 */
function isProtectedTarget(native) {
  const resolved = path.resolve(native);
  const parsed = path.parse(resolved);
  if (normalizeLower(resolved) === normalizeLower(parsed.root)) return true;
  const home = path.resolve(os.homedir());
  if (normalizeLower(resolved) === normalizeLower(home)) return true;
  const winDir = path.resolve(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows');
  const blockExact = [
    winDir,
    path.join(parsed.root, 'Users'),
    path.join(parsed.root, 'Program Files'),
    path.join(parsed.root, 'Program Files (x86)'),
    path.join(parsed.root, 'ProgramData'),
  ];
  const lower = normalizeLower(resolved);
  return blockExact.some((item) => normalizeLower(path.resolve(item)) === lower);
}

function assertSafeWritablePath(native, label = '路径') {
  if (isSensitivePath(native)) throw new Error(`${label}属于敏感路径，不允许操作`);
  return native;
}

function runExec(file, args, opts = {}) {
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 60000);
  return new Promise((resolve) => {
    const started = Date.now();
    execFile(
      file,
      args,
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        cwd: opts.cwd,
        env: opts.env || process.env,
      },
      (error, stdout, stderr) => {
        const out = String(stdout || '');
        const err = String(stderr || '');
        let exitCode = 0;
        let timedOut = false;
        let message = '';
        if (error) {
          if (error.code === 'ETIMEDOUT' || error.killed || error.signal === 'SIGTERM') {
            timedOut = true;
          }
          exitCode = typeof error.code === 'number' ? error.code : 1;
          message = error.message || String(error);
        }
        const outText = truncateText(out);
        const errText = truncateText(err);
        resolve({
          exit_code: exitCode,
          timed_out: timedOut,
          error: message,
          stdout: outText.text,
          stderr: errText.text,
          truncated: outText.truncated || errText.truncated || undefined,
          duration_ms: Date.now() - started,
        });
      },
    );
  });
}

function psQuote(text) {
  return `'${String(text == null ? '' : text).replace(/'/g, "''")}'`;
}

async function runElevatedScript(body, opts = {}) {
  const timeoutSec = clampInt(opts.timeoutSec, 120, 5, MAX_TIMEOUT_SEC);
  const dir = path.join(os.tmpdir(), 'dragon-ai-elevated');
  await fsp.mkdir(dir, { recursive: true });
  const id = crypto.randomUUID().replace(/-/g, '');
  const scriptPath = path.join(dir, `task-${id}.ps1`);
  const outPath = path.join(dir, `out-${id}.txt`);
  const wrapper = [
    "$ErrorActionPreference = 'Continue'",
    'try {',
    '  $__dragon_out = & {',
    body,
    '  } 2>&1 | Out-String',
    '} catch {',
    '  $__dragon_out = ($_ | Out-String)',
    '}',
    `[System.IO.File]::WriteAllText(${psQuote(outPath)}, [string]$__dragon_out, (New-Object System.Text.UTF8Encoding($false)))`,
    '',
  ].join('\n');
  await fsp.writeFile(scriptPath, `\ufeff${wrapper}`, 'utf8');
  const innerCommand = `& ${psQuote(scriptPath)}`;
  const encoded = Buffer.from(innerCommand, 'utf16le').toString('base64');
  const launch = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -WindowStyle Hidden -PassThru -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand', ${psQuote(encoded)})`,
    '  exit $p.ExitCode',
    '} catch {',
    '  [Console]::Error.WriteLine($_.Exception.Message)',
    '  exit 1223',
    '}',
  ].join('\n');
  const started = Date.now();
  let timedOut = false;
  let launchResult;
  try {
    launchResult = await new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', launch],
        { windowsHide: true, timeout: timeoutSec * 1000, maxBuffer: 2 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error && (error.code === 'ETIMEDOUT' || error.killed)) timedOut = true;
          resolve({
            code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
            message: error ? error.message || String(error) : '',
          });
        },
      );
    });
    let output = '';
    try {
      output = await fsp.readFile(outPath, 'utf8');
    } catch {
      output = '';
    }
    const outText = truncateText(output);
    let error = launchResult.message || '';
    if (!timedOut && launchResult.code === 1223) {
      error = '用户取消了 UAC 管理员授权（或提权被拒绝）';
    } else if (!timedOut && launchResult.code !== 0 && !outText.text.trim()) {
      error = launchResult.stderr.trim() || error || `提权进程退出码 ${launchResult.code}`;
    }
    return {
      output: outText.text,
      stdout: truncateText(launchResult.stdout).text,
      stderr: truncateText(launchResult.stderr).text,
      exit_code: launchResult.code,
      timed_out: timedOut,
      error: timedOut ? `提权任务执行超时（${timeoutSec} 秒），仍可能在等待 UAC 确认` : error,
      truncated: outText.truncated || undefined,
      duration_ms: Date.now() - started,
    };
  } finally {
    await fsp.rm(scriptPath, { force: true }).catch(() => {});
    await fsp.rm(outPath, { force: true }).catch(() => {});
  }
}


function listDriveRoots() {
  const roots = [];
  for (let code = 65; code <= 90; code += 1) {
    const letter = String.fromCharCode(code);
    const root = `${letter}:\\`;
    try {
      if (!fs.existsSync(root)) continue;
      const st = fs.statfsSync(root);
      if (!st || !st.blocks) continue;
      roots.push({ root, letter, st });
    } catch {
      /* 跳过无法访问/空光驱等 */
    }
  }
  return roots;
}

async function measureDir(root, opts = {}) {
  const deadline = opts.deadline || Date.now() + 20000;
  const maxEntries = opts.maxEntries || 60000;
  let size = 0;
  let files = 0;
  let entries = 0;
  let truncated = false;
  try {
    const st = await fsp.lstat(root);
    if (st.isFile()) return { size: st.size, files: 1, entries: 1, truncated: false };
    if (!st.isDirectory()) return { size: 0, files: 0, entries: 0, truncated: false };
  } catch {
    return { size: 0, files: 0, entries: 0, truncated: false };
  }
  const stack = [root];
  while (stack.length) {
    if (Date.now() > deadline || entries >= maxEntries) {
      truncated = true;
      break;
    }
    const dir = stack.pop();
    let handle;
    try {
      handle = await fsp.opendir(dir);
    } catch {
      continue;
    }
    try {
      for await (const entry of handle) {
        entries += 1;
        if (entries > maxEntries || Date.now() > deadline) {
          truncated = true;
          break;
        }
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_DIR_NAMES.has(entry.name.toLowerCase()) || isSensitivePath(full)) continue;
          stack.push(full);
          continue;
        }
        let info;
        try {
          info = await fsp.lstat(full);
        } catch {
          continue;
        }
        if (info.isFile()) {
          size += Number(info.size) || 0;
          files += 1;
        }
      }
    } catch {
      /* 忽略无法读取的子项 */
    }
  }
  return { size, files, entries, truncated };
}

async function walkDirectory(root, options, onEntry) {
  const deadline = options.deadline || Date.now() + 25000;
  const maxDepth = options.maxDepth;
  const maxEntries = options.maxEntries;
  let entries = 0;
  let truncated = false;
  let stopped = false;
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length) {
    if (Date.now() > deadline || entries >= maxEntries) {
      truncated = true;
      break;
    }
    const { dir, depth } = stack.pop();
    let handle;
    try {
      handle = await fsp.opendir(dir);
    } catch {
      continue;
    }
    try {
      for await (const entry of handle) {
        entries += 1;
        if (entries > maxEntries || Date.now() > deadline) {
          truncated = true;
          break;
        }
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        if (!isDir && !isFile) {
          try {
            const info = await fsp.lstat(full);
            isDir = info.isDirectory();
            isFile = info.isFile();
          } catch {
            continue;
          }
        }
        if (isDir) {
          if (
            depth < maxDepth
            && !SKIP_DIR_NAMES.has(entry.name.toLowerCase())
            && !isSensitivePath(full)
          ) {
            stack.push({ dir: full, depth: depth + 1 });
          }
          continue;
        }
        if (isFile) {
          const stop = await onEntry(full, entry.name);
          if (stop === true) {
            stopped = true;
            break;
          }
        }
      }
    } catch {
      /* 忽略无法读取的子项 */
    }
    if (stopped) break;
  }
  return { entries, truncated: truncated || stopped };
}

function compileMatcher(query) {
  const q = String(query || '').trim();
  if (!q) throw new Error('缺少 query 参数');
  if (/[*?]/.test(q)) {
    const escaped = q
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');
    let regex = null;
    try {
      regex = new RegExp(`^${escaped}$`, 'i');
    } catch {
      regex = null;
    }
    return regex
      ? (name) => regex.test(name)
      : (name) => name.toLowerCase().includes(q.toLowerCase());
  }
  const needle = q.toLowerCase();
  return (name) => name.toLowerCase().includes(needle);
}

function queryWindowsGpus() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '$rows = @(Get-CimInstance Win32_VideoController | ForEach-Object {',
    '  $ram = 0',
    '  if ($_.AdapterRAM) { try { $ram = [int64]$_.AdapterRAM } catch { $ram = 0 } }',
    '  [pscustomobject]@{',
    '    name = [string]$_.Name',
    '    video_processor = [string]$_.VideoProcessor',
    '    adapter_ram_bytes = $ram',
    '    driver_version = [string]$_.DriverVersion',
    '    pnp_device_id = [string]$_.PNPDeviceID',
    '  }',
    '})',
    'ConvertTo-Json -InputObject $rows -Compress',
  ].join('\n');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 8000 },
      (error, stdout) => {
        if (error) {
          resolve([]);
          return;
        }
        const text = String(stdout || '').trim();
        if (!text) {
          resolve([]);
          return;
        }
        try {
          const parsed = JSON.parse(text);
          const list = Array.isArray(parsed) ? parsed : [parsed];
          resolve(
            list
              .map((item) => ({
                name: String(item.name || '').trim(),
                video_processor: String(item.video_processor || '').trim(),
                adapter_ram_bytes: Number(item.adapter_ram_bytes) || 0,
                driver_version: String(item.driver_version || '').trim(),
                pnp_device_id: String(item.pnp_device_id || '').trim(),
              }))
              .filter((item) => item.name),
          );
        } catch {
          resolve([]);
        }
      },
    );
  });
}

async function toolSystemInfo() {
  const cpus = os.cpus() || [];
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const gpus = await queryWindowsGpus();
  let username = '';
  try {
    username = os.userInfo().username;
  } catch {
    username = process.env.USERNAME || '';
  }
  return {
    hostname: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    version: typeof os.version === 'function' ? os.version() : '',
    arch: os.arch(),
    username,
    homedir: os.homedir(),
    tmpdir: os.tmpdir(),
    uptime_sec: Math.round(os.uptime()),
    cpu: {
      model: cpus[0] ? cpus[0].model : '',
      cores: cpus.length,
      speed_mhz: cpus[0] ? cpus[0].speed : 0,
    },
    memory: {
      total_bytes: totalMem,
      free_bytes: freeMem,
      used_bytes: Math.max(0, totalMem - freeMem),
    },
    // Windows 显卡列表（Win32_VideoController）；adapter_ram_bytes 受 WMI 32 位字段限制，
    // 超过 4GB 的显存可能被截断，仅作概览参考。
    gpu: gpus,
    app: {
      name: 'DragonClient',
      electron: process.versions.electron || '',
      node: process.versions.node || '',
    },
  };
}

async function toolDiskUsage() {
  const drives = [];
  for (const item of listDriveRoots()) {
    try {
      const st = fs.statfsSync(item.root);
      const bsize = Number(st.bsize) || 0;
      const total = Number(st.blocks) * bsize;
      const free = Number(st.bavail) * bsize;
      drives.push({
        drive: `${item.letter}:`,
        root: item.root,
        total_bytes: total,
        free_bytes: free,
        used_bytes: Math.max(0, total - free),
        used_percent: total > 0 ? Math.round(((total - free) / total) * 1000) / 10 : 0,
      });
    } catch {
      /* 跳过不可用的盘符 */
    }
  }
  return {
    drives,
    total_bytes: drives.reduce((sum, d) => sum + d.total_bytes, 0),
    free_bytes: drives.reduce((sum, d) => sum + d.free_bytes, 0),
  };
}

async function toolListDir(args) {
  const native = toNativePath(args.path);
  if (isSensitivePath(native)) throw new Error('敏感路径不允许读取');
  const limit = clampInt(args.limit, 200, 1, 1000);
  const entries = await fsp.readdir(native, { withFileTypes: true });
  entries.sort((a, b) => {
    const aDir = a.isDirectory() ? 0 : 1;
    const bDir = b.isDirectory() ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  const truncated = entries.length > limit;
  const items = [];
  for (const entry of entries.slice(0, limit)) {
    const full = path.join(native, entry.name);
    let info = null;
    try {
      info = await fsp.lstat(full);
    } catch {
      info = null;
    }
    const isDir = entry.isDirectory() || Boolean(entry.isSymbolicLink() && info && info.isDirectory());
    items.push({
      name: entry.name,
      type: entry.isSymbolicLink() ? 'symlink' : isDir ? 'directory' : 'file',
      size: isDir ? undefined : info ? Number(info.size) || 0 : undefined,
      modified: info ? info.mtime.toISOString() : undefined,
      restricted: isSensitivePath(full) || entry.isSymbolicLink() || undefined,
    });
  }
  return {
    path: native,
    total: entries.length,
    truncated,
    entries: items,
  };
}

async function toolSearchFiles(args) {
  const root = toNativePath(args.path);
  if (isSensitivePath(root)) throw new Error('敏感路径不允许搜索');
  const matcher = compileMatcher(args.query);
  const maxResults = clampInt(args.max_results, 50, 1, 200);
  const maxDepth = clampInt(args.max_depth, 6, 0, 10);
  const matches = [];
  let stopped = false;
  const deadline = Date.now() + 25000;
  let entries = 0;
  let truncated = false;

  async function searchRoot(start) {
    const stack = [{ dir: start, depth: 0 }];
    while (stack.length) {
      if (stopped || Date.now() > deadline) {
        truncated = true;
        break;
      }
      if (entries >= 40000) {
        truncated = true;
        break;
      }
      const { dir, depth } = stack.pop();
      let handle;
      try {
        handle = await fsp.opendir(dir);
      } catch {
        continue;
      }
      try {
        for await (const entry of handle) {
          entries += 1;
          if (entries > 40000 || Date.now() > deadline) {
            truncated = true;
            break;
          }
          if (entry.isSymbolicLink()) continue;
          const full = path.join(dir, entry.name);
          let isDir = entry.isDirectory();
          let isFile = entry.isFile();
          if (!isDir && !isFile) {
            try {
              const info = await fsp.lstat(full);
              isDir = info.isDirectory();
              isFile = info.isFile();
            } catch {
              continue;
            }
          }
          if (isDir) {
            if (
              depth < maxDepth
              && !SKIP_DIR_NAMES.has(entry.name.toLowerCase())
              && !isSensitivePath(full)
            ) {
              stack.push({ dir: full, depth: depth + 1 });
            }
            continue;
          }
          if (!isFile || !matcher(entry.name)) continue;
          let info = null;
          try {
            info = await fsp.lstat(full);
          } catch {
            continue;
          }
          matches.push({
            path: full,
            name: entry.name,
            size: Number(info.size) || 0,
            modified: info.mtime.toISOString(),
          });
          if (matches.length >= maxResults) {
            stopped = true;
            break;
          }
        }
      } catch {
        /* 忽略不可读目录 */
      }
      if (stopped) break;
    }
  }

  let rootIsFile = false;
  try {
    const info = await fsp.stat(root);
    rootIsFile = info.isFile();
    if (rootIsFile) {
      if (matcher(path.basename(root))) {
        matches.push({
          path: root,
          name: path.basename(root),
          size: Number(info.size) || 0,
          modified: info.mtime.toISOString(),
        });
      }
    } else if (!info.isDirectory()) {
      throw new Error('目标不是文件或目录');
    }
  } catch (error) {
    if (error && error.message === '目标不是文件或目录') throw error;
    throw new Error('目录不存在或无法访问');
  }
  if (!rootIsFile) await searchRoot(root);
  return {
    path: root,
    query: String(args.query || ''),
    max_depth: maxDepth,
    scanned_entries: entries,
    truncated,
    total_returned: matches.length,
    matches,
  };
}

async function toolLargeFiles(args) {
  let roots = [];
  if (args.path) {
    const root = toNativePath(args.path);
    if (isSensitivePath(root)) throw new Error('敏感路径不允许扫描');
    roots = [root];
  } else {
    roots = listDriveRoots().map((item) => item.root);
  }
  const minBytes = clampInt(args.min_size_mb, 100, 1, 100000) * 1024 * 1024;
  const limit = clampInt(args.limit, 50, 1, 200);
  const maxDepth = clampInt(args.max_depth, 8, 1, 12);
  const deadline = Date.now() + 30000;
  const found = [];
  let scanned = 0;
  let truncated = false;

  for (const root of roots) {
    if (Date.now() > deadline) {
      truncated = true;
      break;
    }
    let rootIsFile = false;
    try {
      const info = await fsp.lstat(root);
      rootIsFile = info.isFile();
      if (rootIsFile && info.size >= minBytes) {
        found.push({ path: root, size: info.size, modified: info.mtime.toISOString() });
      }
      if (!info.isFile() && !info.isDirectory()) continue;
    } catch {
      continue;
    }
    if (rootIsFile) continue;
    const result = await walkDirectory(
      root,
      { deadline, maxDepth, maxEntries: 80000 },
      async (full) => {
        scanned += 1;
        let info;
        try {
          info = await fsp.lstat(full);
        } catch {
          return false;
        }
        if (info.isFile() && info.size >= minBytes) {
          found.push({ path: full, size: info.size, modified: info.mtime.toISOString() });
          if (found.length > 2000) {
            found.sort((a, b) => b.size - a.size);
            found.length = limit;
          }
        }
        if (Date.now() > deadline) return true;
        return false;
      },
    );
    if (result.truncated) truncated = true;
    if (Date.now() > deadline) {
      truncated = true;
      break;
    }
  }
  found.sort((a, b) => b.size - a.size);
  return {
    roots,
    min_size_mb: Math.round(minBytes / 1024 / 1024),
    scanned_files: scanned,
    truncated,
    total_returned: Math.min(found.length, limit),
    files: found.slice(0, limit),
  };
}

async function browserCacheDirs(userDataRoot, names) {
  const dirs = [];
  let entries = [];
  try {
    entries = await fsp.readdir(userDataRoot, { withFileTypes: true });
  } catch {
    return dirs;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const profile = path.join(userDataRoot, entry.name);
    for (const sub of names) {
      const candidate = path.join(profile, sub);
      try {
        const info = await fsp.lstat(candidate);
        if (info.isDirectory()) dirs.push(candidate);
      } catch {
        /* 目录不存在 */
      }
    }
  }
  for (const name of ['GrShaderCache', 'ShaderCache', 'GraphiteDawnCache']) {
    const candidate = path.join(userDataRoot, name);
    try {
      const info = await fsp.lstat(candidate);
      if (info.isDirectory()) dirs.push(candidate);
    } catch {
      /* 目录不存在 */
    }
  }
  return dirs;
}

async function toolCleanupScan() {
  const started = Date.now();
  const deadline = started + 90000;
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const windir = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const categories = [];
  let anyTruncated = false;

  async function addCategory(id, label, paths, risk, note) {
    const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
    const existing = [];
    let size = 0;
    let files = 0;
    let truncated = false;
    for (const dir of list) {
      if (Date.now() > deadline) {
        anyTruncated = true;
        break;
      }
      try {
        const info = await fsp.lstat(dir);
        if (!info.isDirectory()) continue;
      } catch {
        continue;
      }
      existing.push(dir);
      const measured = await measureDir(dir, {
        deadline: Math.min(deadline, Date.now() + 15000),
      });
      size += measured.size;
      files += measured.files;
      if (measured.truncated) {
        truncated = true;
        anyTruncated = true;
      }
    }
    if (!existing.length) return;
    categories.push({
      id,
      label,
      paths: existing,
      size_bytes: size,
      file_count: files,
      risk,
      note: note || '',
      truncated: truncated || undefined,
    });
  }

  // 临时文件
  await addCategory('temp', '用户临时文件（%TEMP%）', [os.tmpdir()], 'safe', '可安全清理，正在使用的文件会被跳过');
  await addCategory('windows_temp', 'Windows 临时文件', [path.join(windir, 'Temp')], 'safe', '可安全清理，部分文件需要管理员权限');

  // 浏览器缓存
  const chromeRoot = path.join(localAppData, 'Google', 'Chrome', 'User Data');
  const chromeCaches = await browserCacheDirs(chromeRoot, [
    'Cache',
    'Code Cache',
    'GPUCache',
    path.join('Service Worker', 'CacheStorage'),
  ]);
  await addCategory('chrome_cache', 'Chrome 浏览器缓存', chromeCaches, 'safe', '仅缓存目录，不含密码/书签/历史');

  const edgeRoot = path.join(localAppData, 'Microsoft', 'Edge', 'User Data');
  const edgeCaches = await browserCacheDirs(edgeRoot, [
    'Cache',
    'Code Cache',
    'GPUCache',
    path.join('Service Worker', 'CacheStorage'),
  ]);
  await addCategory('edge_cache', 'Edge 浏览器缓存', edgeCaches, 'safe', '仅缓存目录，不含密码/书签/历史');

  const firefoxDirs = [];
  const firefoxProfiles = path.join(roaming, 'Mozilla', 'Firefox', 'Profiles');
  try {
    const profiles = await fsp.readdir(firefoxProfiles, { withFileTypes: true });
    for (const entry of profiles) {
      if (!entry.isDirectory()) continue;
      const cache = path.join(firefoxProfiles, entry.name, 'cache2');
      try {
        const info = await fsp.lstat(cache);
        if (info.isDirectory()) firefoxDirs.push(cache);
      } catch {
        /* 无 cache2 */
      }
    }
  } catch {
    /* 未安装 Firefox */
  }
  await addCategory('firefox_cache', 'Firefox 浏览器缓存', firefoxDirs, 'safe', '仅缓存目录 cache2');

  // 系统与更新缓存
  await addCategory(
    'windows_update',
    'Windows 更新下载缓存',
    [path.join(windir, 'SoftwareDistribution', 'Download')],
    'careful',
    '清理后可释放空间，可能需要管理员权限；不建议在更新进行中操作',
  );
  await addCategory(
    'inet_cache',
    '系统网络缓存（INetCache）',
    [path.join(localAppData, 'Microsoft', 'Windows', 'INetCache')],
    'safe',
    'IE/系统组件网络缓存',
  );
  await addCategory(
    'crash_dumps',
    '程序崩溃转储',
    [path.join(localAppData, 'CrashDumps'), path.join(windir, 'Minidump')],
    'careful',
    '用于排查崩溃的转储文件，不需要排查时可删除',
  );
  await addCategory(
    'old_windows',
    '旧版 Windows 备份（Windows.old）',
    [path.join(path.parse(windir).root, 'Windows.old')],
    'careful',
    '升级残留，可释放大量空间；清理后无法回退到旧版本',
  );

  // 开发/包管理器缓存
  await addCategory('npm_cache', 'npm 缓存', [path.join(localAppData, 'npm-cache')], 'safe', '重新安装依赖时可自动重建');
  await addCategory('pip_cache', 'pip 缓存', [path.join(localAppData, 'pip', 'Cache')], 'safe', '重新安装 Python 包时可自动重建');
  await addCategory('yarn_cache', 'Yarn 缓存', [path.join(localAppData, 'Yarn', 'Cache')], 'safe', '重新安装依赖时可自动重建');
  await addCategory('gradle_cache', 'Gradle 缓存', [path.join(home, '.gradle', 'caches')], 'careful', 'Android/Java 构建缓存，重新构建会下载依赖');

  // 回收站（尽力统计，可能因权限读不全）
  const recycleDirs = [];
  for (const item of listDriveRoots()) {
    const dir = path.join(item.root, '$Recycle.Bin');
    try {
      const info = await fsp.stat(dir);
      if (info.isDirectory()) recycleDirs.push(dir);
    } catch {
      /* 无权限或不存在 */
    }
  }
  // measureDir 默认会跳过 $Recycle.Bin 名称，这里单独测量其内部
  for (const dir of recycleDirs) {
    const measured = await measureRecycleBin(dir, deadline);
    if (measured.exists) {
      categories.push({
        id: 'recycle_bin',
        label: '回收站',
        paths: recycleDirs,
        size_bytes: measured.size,
        file_count: measured.files,
        risk: 'careful',
        note: '包含已删除但未彻底清除的文件，清空回收站后不可恢复',
        truncated: measured.truncated || undefined,
      });
      if (measured.truncated) anyTruncated = true;
      break;
    }
  }

  // 下载目录里的大文件（>=20MB）
  const downloadsDir = path.join(home, 'Downloads');
  const largeDownloads = await scanDownloads(downloadsDir, deadline);
  if (largeDownloads.files.length) {
    categories.push({
      id: 'downloads_large',
      label: '下载目录中的大文件（≥20MB）',
      paths: [downloadsDir],
      size_bytes: largeDownloads.totalBytes,
      file_count: largeDownloads.files.length,
      risk: 'careful',
      note: '个人文件，请逐个确认后再决定是否删除',
      truncated: largeDownloads.truncated || undefined,
    });
  }

  categories.sort((a, b) => b.size_bytes - a.size_bytes);
  const safeBytes = categories
    .filter((item) => item.risk === 'safe')
    .reduce((sum, item) => sum + item.size_bytes, 0);
  return {
    hostname: os.hostname(),
    generated_at: new Date().toISOString(),
    duration_ms: Date.now() - started,
    truncated: anyTruncated || undefined,
    safe_reclaimable_bytes: safeBytes,
    total_scanned_bytes: categories.reduce((sum, item) => sum + item.size_bytes, 0),
    categories,
    large_downloads: largeDownloads.files,
  };
}

async function measureRecycleBin(root, deadline) {
  let size = 0;
  let files = 0;
  let truncated = false;
  const stack = [root];
  let entries = 0;
  while (stack.length) {
    if (Date.now() > deadline || entries > 30000) {
      truncated = true;
      break;
    }
    const dir = stack.pop();
    let handle;
    try {
      handle = await fsp.opendir(dir);
    } catch {
      continue;
    }
    try {
      for await (const entry of handle) {
        entries += 1;
        if (entries > 30000 || Date.now() > deadline) {
          truncated = true;
          break;
        }
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        try {
          const info = await fsp.lstat(full);
          size += Number(info.size) || 0;
          files += 1;
        } catch {
          /* 忽略无权限项 */
        }
      }
    } catch {
      /* 忽略 */
    }
  }
  return { exists: fs.existsSync(root), size, files, truncated };
}

async function scanDownloads(root, deadline) {
  const files = [];
  let totalBytes = 0;
  let truncated = false;
  const minBytes = 20 * 1024 * 1024;
  let exists = false;
  try {
    const info = await fsp.lstat(root);
    exists = info.isDirectory();
  } catch {
    exists = false;
  }
  if (!exists) return { files, totalBytes, truncated };
  const walkDeadline = Math.min(deadline, Date.now() + 15000);
  const result = await walkDirectory(
    root,
    { deadline: walkDeadline, maxDepth: 4, maxEntries: 15000 },
    async (full) => {
      let info;
      try {
        info = await fsp.lstat(full);
      } catch {
        return false;
      }
      if (info.isFile() && info.size >= minBytes) {
        files.push({ path: full, size: info.size, modified: info.mtime.toISOString() });
        totalBytes += info.size;
      }
      return Date.now() > walkDeadline;
    },
  );
  if (result.truncated) truncated = true;
  files.sort((a, b) => b.size - a.size);
  return { files: files.slice(0, 20), totalBytes, truncated };
}

async function toolReadFile(args) {
  const native = toNativePath(args.path);
  if (isSensitivePath(native)) throw new Error('敏感路径不允许读取');
  const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const maxBytes = clampInt(args.max_bytes, 32768, 1, 262144);
  let info;
  try {
    info = await fsp.stat(native);
  } catch {
    throw new Error('文件不存在或无法访问');
  }
  if (!info.isFile()) throw new Error('目标不是文件');
  if (offset >= info.size) {
    return { path: native, size: info.size, offset, bytes_read: 0, truncated: false, content: '' };
  }
  const length = Math.min(maxBytes, info.size - offset);
  const handle = await fsp.open(native, 'r');
  let bytesRead = 0;
  const buffer = Buffer.alloc(length);
  try {
    const result = await handle.read(buffer, 0, length, offset);
    bytesRead = result.bytesRead;
  } finally {
    await handle.close();
  }
  const slice = buffer.subarray(0, bytesRead);
  if (slice.includes(0)) throw new Error('二进制文件不支持读取');
  return {
    path: native,
    size: info.size,
    offset,
    bytes_read: bytesRead,
    truncated: offset + bytesRead < info.size,
    content: slice.toString('utf8'),
  };
}

// ---------- 阶段 2：受控文件操作 ----------

async function toolWriteFile(args) {
  const native = assertSafeWritablePath(toNativePath(args.path), '写入路径');
  if (isProtectedTarget(native)) throw new Error('不允许直接写入该受保护路径');
  if (typeof args.content !== 'string') throw new Error('content 必须是字符串');
  if (args.content.length > MAX_FILE_WRITE_CHARS) {
    throw new Error(`写入内容过大（上限 ${MAX_FILE_WRITE_CHARS} 字符）`);
  }
  const append = args.append === true;
  if (!append && args.create_parent === false) {
    // 仅在显式关闭时跳过创建父目录
  } else if (args.create_parent !== false) {
    await fsp.mkdir(path.dirname(native), { recursive: true });
  }
  let existed = false;
  try {
    const info = await fsp.stat(native);
    if (!info.isFile()) throw new Error('目标不是文件');
    existed = true;
  } catch (error) {
    if (error && error.message === '目标不是文件') throw error;
  }
  if (append) {
    await fsp.appendFile(native, args.content, 'utf8');
  } else {
    await fsp.writeFile(native, args.content, 'utf8');
  }
  const info = await fsp.stat(native);
  return {
    path: native,
    bytes: info.size,
    appended: append,
    mode: append ? 'append' : existed ? 'overwrite' : 'create',
  };
}

async function toolEditFile(args) {
  const native = assertSafeWritablePath(toNativePath(args.path), '编辑路径');
  if (isProtectedTarget(native)) throw new Error('不允许直接编辑该受保护路径');
  if (typeof args.old_text !== 'string' || !args.old_text) throw new Error('缺少 old_text 参数');
  if (typeof args.new_text !== 'string') throw new Error('缺少 new_text 参数');
  let info;
  try {
    info = await fsp.stat(native);
  } catch {
    throw new Error('文件不存在或无法访问');
  }
  if (!info.isFile()) throw new Error('目标不是文件');
  if (info.size > MAX_FILE_WRITE_CHARS) {
    throw new Error(`文件过大（上限 ${MAX_FILE_WRITE_CHARS} 字节），请使用脚本处理`);
  }
  const buffer = await fsp.readFile(native);
  if (buffer.includes(0)) throw new Error('二进制文件不支持文本编辑');
  const text = buffer.toString('utf8');
  const replaceAll = args.replace_all === true;
  const first = text.indexOf(args.old_text);
  if (first < 0) throw new Error('未找到要替换的原文（需精确匹配，含缩进与换行）');
  const occurrences = text.split(args.old_text).length - 1;
  if (occurrences > 1 && !replaceAll) {
    throw new Error(`原文出现 ${occurrences} 次，请提供更多上下文，或设置 replace_all=true`);
  }
  const next = replaceAll
    ? text.split(args.old_text).join(args.new_text)
    : text.slice(0, first) + args.new_text + text.slice(first + args.old_text.length);
  await fsp.writeFile(native, next, 'utf8');
  const after = await fsp.stat(native);
  return {
    path: native,
    replacements: replaceAll ? occurrences : 1,
    bytes: after.size,
  };
}

async function copyRecursive(source, target, overwrite) {
  const info = await fsp.lstat(source);
  if (info.isSymbolicLink()) throw new Error('不支持复制符号链接');
  await fsp.mkdir(path.dirname(target), { recursive: true });
  if (info.isDirectory()) {
    await fsp.mkdir(target, { recursive: true });
    const entries = await fsp.readdir(source, { withFileTypes: true });
    for (const entry of entries) {
      await copyRecursive(path.join(source, entry.name), path.join(target, entry.name), overwrite);
    }
    return;
  }
  if (!info.isFile()) throw new Error('源路径不是普通文件或目录');
  if (!overwrite) {
    await fsp.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  } else {
    await fsp.copyFile(source, target);
  }
}

async function toolMovePath(args) {
  const source = assertSafeWritablePath(toNativePath(args.source), '源路径');
  const target = assertSafeWritablePath(toNativePath(args.target), '目标路径');
  if (isProtectedTarget(source)) throw new Error('不允许移动该受保护路径');
  const overwrite = args.overwrite === true;
  let info;
  try {
    info = await fsp.lstat(source);
  } catch {
    throw new Error('源路径不存在或无法访问');
  }
  if (info.isSymbolicLink()) throw new Error('不支持移动符号链接');
  if (normalizeLower(source) === normalizeLower(target)) return { source, target, moved: false };
  let exists = true;
  try {
    await fsp.lstat(target);
  } catch {
    exists = false;
  }
  if (exists && !overwrite) throw new Error('目标路径已存在（可设置 overwrite=true 覆盖）');
  if (exists && overwrite) {
    const targetInfo = await fsp.lstat(target);
    if (targetInfo.isDirectory() && !info.isDirectory()) throw new Error('目标同名目录已存在');
    if (!targetInfo.isDirectory() && info.isDirectory()) await fsp.rm(target, { force: true });
    else if (targetInfo.isDirectory() && info.isDirectory()) await fsp.rm(target, { recursive: true, force: true });
  }
  await fsp.mkdir(path.dirname(target), { recursive: true });
  try {
    await fsp.rename(source, target);
  } catch (error) {
    if (error && error.code === 'EXDEV') {
      await copyRecursive(source, target, overwrite);
      await fsp.rm(source, { recursive: true, force: false });
    } else {
      throw error;
    }
  }
  return { source, target, moved: true };
}

async function toolCopyPath(args) {
  const source = assertSafeWritablePath(toNativePath(args.source), '源路径');
  const target = assertSafeWritablePath(toNativePath(args.target), '目标路径');
  if (isProtectedTarget(target)) throw new Error('不允许直接写入该受保护路径');
  const overwrite = args.overwrite === true;
  try {
    await fsp.lstat(source);
  } catch {
    throw new Error('源路径不存在或无法访问');
  }
  try {
    await fsp.lstat(target);
    if (!overwrite) throw new Error('目标路径已存在（可设置 overwrite=true 覆盖）');
    await fsp.rm(target, { recursive: true, force: true });
  } catch (error) {
    if (error && error.message.startsWith('目标路径已存在')) throw error;
  }
  await copyRecursive(source, target, overwrite);
  return { source, target, copied: true };
}

async function toolDeletePath(args) {
  const native = assertSafeWritablePath(toNativePath(args.path), '删除路径');
  if (isProtectedTarget(native)) throw new Error('拒绝删除磁盘根目录、系统目录或用户主目录');
  let info;
  try {
    info = await fsp.lstat(native);
  } catch {
    throw new Error('路径不存在或无法访问');
  }
  if (info.isSymbolicLink()) throw new Error('不支持删除符号链接，请手动处理');
  const permanent = args.permanent === true;
  const recursive = args.recursive === true;
  if (info.isDirectory() && !recursive) {
    const entries = await fsp.readdir(native);
    if (entries.length) throw new Error('目录非空，需要设置 recursive=true');
  }
  if (!permanent) {
    let shell = null;
    try {
      shell = require('electron').shell;
    } catch {
      shell = null;
    }
    if (!shell || typeof shell.trashItem !== 'function') {
      throw new Error('当前环境不支持回收站，若确认永久删除请设置 permanent=true');
    }
    await shell.trashItem(native);
    return { path: native, method: 'recycle_bin', type: info.isDirectory() ? 'directory' : 'file' };
  }
  await fsp.rm(native, { recursive: info.isDirectory(), force: true });
  return { path: native, method: 'permanent', type: info.isDirectory() ? 'directory' : 'file' };
}

async function toolRevealPath(args) {
  const native = toNativePath(args.path);
  if (isSensitivePath(native)) throw new Error('敏感路径不允许打开');
  const shell = require('electron').shell;
  let exists = false;
  try {
    const info = await fsp.stat(native);
    exists = true;
    if (info.isDirectory()) await shell.openPath(native);
    else shell.showItemInFolder(native);
  } catch {
    exists = false;
  }
  if (!exists) throw new Error('路径不存在或无法访问');
  return { path: native, opened: true };
}

// ---------- 阶段 3：命令 / 脚本 ----------

function normalizeCwd(value) {
  if (value === undefined || value === null || String(value).trim() === '') return undefined;
  const cwd = toNativePath(String(value));
  if (isSensitivePath(cwd)) throw new Error('敏感目录不允许作为工作目录');
  let info;
  try {
    info = fs.statSync(cwd);
  } catch {
    throw new Error('工作目录不存在或无法访问');
  }
  if (!info.isDirectory()) throw new Error('cwd 不是目录');
  return cwd;
}

function buildEnv(extra) {
  const env = { ...process.env };
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    for (const [key, value] of Object.entries(extra)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (value === null || value === undefined) delete env[key];
      else env[key] = String(value);
    }
  }
  env.PYTHONIOENCODING = env.PYTHONIOENCODING || 'utf-8';
  return env;
}

async function toolRunCommand(args) {
  const command = String(args.command || '').trim();
  if (!command) throw new Error('缺少 command 参数');
  if (command.length > 16000) throw new Error('命令过长');
  const shellName = String(args.shell || 'cmd').toLowerCase();
  if (!['cmd', 'powershell', 'pwsh'].includes(shellName)) {
    throw new Error('shell 仅支持 cmd 或 powershell');
  }
  const cwd = normalizeCwd(args.cwd);
  const timeoutSec = clampInt(args.timeout_sec, 60, 1, MAX_TIMEOUT_SEC);
  const env = buildEnv(args.env);
  const timeoutMs = timeoutSec * 1000;
  let file;
  let fileArgs;
  if (shellName === 'cmd') {
    file = 'cmd.exe';
    fileArgs = ['/d', '/s', '/c', `chcp 65001>nul & ${command}`];
  } else {
    const exe = shellName === 'pwsh' ? 'pwsh.exe' : 'powershell.exe';
    file = exe;
    fileArgs = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; ${command}`,
    ];
  }
  const result = await runExec(file, fileArgs, { cwd, timeoutMs, env });
  return {
    shell: shellName,
    command,
    cwd: cwd || process.cwd(),
    timeout_sec: timeoutSec,
    ...result,
  };
}

async function toolRunScript(args) {
  const script = String(args.script || '');
  if (!script.trim()) throw new Error('缺少 script 参数');
  if (script.length > MAX_FILE_WRITE_CHARS) throw new Error('脚本内容过大');
  let language = String(args.language || 'powershell').toLowerCase();
  if (language === 'cmd') language = 'bat';
  if (!['powershell', 'bat', 'python'].includes(language)) {
    throw new Error('language 仅支持 powershell / bat / cmd / python');
  }
  const cwd = normalizeCwd(args.cwd);
  const timeoutSec = clampInt(args.timeout_sec, 60, 1, MAX_TIMEOUT_SEC);
  const extraArgs = Array.isArray(args.args) ? args.args.map((item) => String(item)) : [];
  if (extraArgs.some((item) => item.length > 2000)) throw new Error('脚本参数过长');
  const dir = path.join(os.tmpdir(), 'dragon-ai-scripts');
  await fsp.mkdir(dir, { recursive: true });
  const id = crypto.randomUUID().replace(/-/g, '');
  const ext = language === 'powershell' ? '.ps1' : language === 'bat' ? '.bat' : '.py';
  const file = path.join(dir, `script-${id}${ext}`);
  const env = buildEnv(args.env);
  try {
    if (language === 'powershell') {
      await fsp.writeFile(file, `﻿${script}`, 'utf8');
    } else if (language === 'bat') {
      const body = script.replace(/\r?\n/g, '\r\n');
      await fsp.writeFile(file, `@echo off\r\nchcp 65001>nul\r\n${body}\r\n`, 'utf8');
    } else {
      await fsp.writeFile(file, script, 'utf8');
    }
    let result;
    if (language === 'powershell') {
      result = await runExec(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...extraArgs],
        { cwd, timeoutMs: timeoutSec * 1000, env },
      );
    } else if (language === 'bat') {
      result = await runExec(
        'cmd.exe',
        ['/d', '/s', '/c', file, ...extraArgs],
        { cwd, timeoutMs: timeoutSec * 1000, env },
      );
    } else {
      const runPython = async (exe, prefix) => runExec(
        exe,
        [...prefix, file, ...extraArgs],
        { cwd, timeoutMs: timeoutSec * 1000, env },
      );
      result = await runPython('python', []);
      if (!result.timed_out && /ENOENT/.test(result.error || '')) {
        result = await runPython('py', ['-3']);
      }
      if (!result.timed_out && result.exit_code === 9009) {
        result = await runPython('py', ['-3']);
      }
    }
    return {
      language,
      timeout_sec: timeoutSec,
      cwd: cwd || process.cwd(),
      ...result,
    };
  } finally {
    await fsp.rm(file, { force: true }).catch(() => {});
  }
}

// ---------- 阶段 3：注册表 ----------

const REG_KEY_RE = /^(?:HKEY_LOCAL_MACHINE|HKEY_CURRENT_USER|HKEY_CLASSES_ROOT|HKEY_USERS|HKEY_CURRENT_CONFIG|HKLM|HKCU|HKCR|HKU|HKCC)\\[^\\]/i;
const REG_VALUE_TYPES = new Set([
  'REG_SZ', 'REG_EXPAND_SZ', 'REG_DWORD', 'REG_QWORD', 'REG_BINARY', 'REG_MULTI_SZ', 'REG_NONE',
]);
const REG_SENSITIVE_PATTERNS = [
  /^hklm\\sam(\\|$)/i,
  /^hklm\\security(\\|$)/i,
  /^hklm\\system\\currentcontrolset\\control\\lsa(\\|$)/i,
  /^hklm\\bcd00000000(\\|$)/i,
  /^hk(?:lm|ey_local_machine)\\system\\currentcontrolset\\services\\(?:samss|lsa)(\\|$)/i,
];
const REG_CRITICAL_TARGETS = [
  /^hk(?:lm|ey_local_machine)\\(?:software|system|sam|security)(\\|$)/i,
  /^hk(?:cu|ey_current_user)$/i,
  /^hk(?:u|ey_users)$/i,
  /^hk(?:cr|ey_classes_root)$/i,
  /^hk(?:lm|ey_local_machine)$/i,
];

function normalizeRegKey(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('缺少 key 参数');
  const key = value.trim().replace(/[\\/]+$/g, '');
  if (/\0/.test(key) || /\n|\r/.test(key)) throw new Error('注册表键名无效');
  if (!REG_KEY_RE.test(key)) {
    throw new Error('请使用完整注册表根键，例如 HKLM\\Software\\... 或 HKCU\\Software\\...');
  }
  if (REG_SENSITIVE_PATTERNS.some((pattern) => pattern.test(key))) {
    throw new Error('该注册表键属于系统敏感区域，不允许操作');
  }
  return key;
}

function regViewArgs(view) {
  const value = String(view || '').trim();
  if (!value) return [];
  if (value === '32') return ['/reg:32'];
  if (value === '64') return ['/reg:64'];
  throw new Error('view 仅支持 32 或 64');
}

async function backupRegKey(key, viewArgs) {
  const dir = path.join(os.tmpdir(), 'dragon-ai-reg-backup');
  await fsp.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeName = key.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 60);
  const backupPath = path.join(dir, `${safeName}-${stamp}.reg`);
  const result = await runExec('reg.exe', ['export', key, backupPath, '/y', ...viewArgs], {
    timeoutMs: 20000,
  });
  return result.exit_code === 0 ? backupPath : '';
}

async function runReg(args, timeoutMs = 30000) {
  // 经 cmd 切到 UTF-8 代码页，避免中文系统上 reg.exe 输出被按 UTF-8 解码成乱码。
  const quoted = args
    .map((item) => String(item))
    .map((item) => (/[\s"]/.test(item) ? `"${item.replace(/"/g, '\\"')}"` : item))
    .join(' ');
  return runExec('cmd.exe', ['/d', '/s', '/c', `chcp 65001>nul & reg.exe ${quoted}`], { timeoutMs });
}

async function toolRegistryRead(args) {
  const key = normalizeRegKey(args.key);
  const viewArgs = regViewArgs(args.view);
  const regArgs = ['query', key, ...viewArgs];
  const hasValueName = args.value_name !== undefined && args.value_name !== null;
  if (hasValueName) {
    const name = String(args.value_name);
    if (!name) regArgs.splice(2, 0, '/ve');
    else regArgs.splice(2, 0, '/v', name);
  }
  const result = await runReg(regArgs, 30000);
  if (result.exit_code !== 0 && result.exit_code !== 1) {
    if (/拒绝访问|Access is denied/i.test(result.stderr + result.stdout)) {
      throw new Error('拒绝访问：该注册表键需要管理员权限，可使用 client_run_elevated 或提升权限后重试');
    }
  }
  return {
    key,
    value_name: hasValueName ? String(args.value_name) : null,
    exists: result.exit_code === 0,
    exit_code: result.exit_code,
    stdout: result.stdout,
    stderr: result.stderr,
    truncated: result.truncated || undefined,
  };
}

function buildRegValueArgs(valueName, valueType, data) {
  const args = [];
  if (valueName === undefined || valueName === null || valueName === '') {
    args.push('/ve');
  } else {
    args.push('/v', String(valueName));
  }
  const type = String(valueType || 'REG_SZ').toUpperCase();
  if (!REG_VALUE_TYPES.has(type)) {
    throw new Error(`不支持的注册表值类型：${type}`);
  }
  args.push('/t', type, '/d', String(data == null ? '' : data));
  return args;
}

async function toolRegistryWrite(args) {
  const key = normalizeRegKey(args.key);
  const viewArgs = regViewArgs(args.view);
  const valueArgs = buildRegValueArgs(args.value_name, args.value_type, args.data);
  const elevate = args.elevate === true;
  if (elevate) {
    const regArgs = ['add', key, ...valueArgs, '/f', ...viewArgs];
    const script = [
      `& reg.exe @(${regArgs.map((item) => psQuote(item)).join(', ')}) 2>&1 | Out-String | Write-Output`,
      'Write-Output ("exit_code=" + $LASTEXITCODE)',
    ].join('\n');
    const result = await runElevatedScript(script, { timeoutSec: args.timeout_sec });
    if (result.timed_out) throw new Error(result.error);
    return {
      key,
      value_name: args.value_name == null ? '' : String(args.value_name),
      value_type: String(args.value_type || 'REG_SZ').toUpperCase(),
      elevated: true,
      ...result,
    };
  }
  const backupFile = await backupRegKey(key, viewArgs);
  const result = await runReg(['add', key, ...valueArgs, '/f', ...viewArgs], 30000);
  if (result.exit_code !== 0) {
    const detail = (result.stderr || result.stdout || result.error || '').trim();
    if (/拒绝访问|Access is denied|ERROR_ACCESS_DENIED|代码 5/i.test(detail)) {
      throw new Error('拒绝访问：写入该键需要管理员权限，请设置 elevate=true 重新提权执行');
    }
    throw new Error(`写入注册表失败：${detail || `退出码 ${result.exit_code}`}`);
  }
  return {
    key,
    value_name: args.value_name == null ? '' : String(args.value_name),
    value_type: String(args.value_type || 'REG_SZ').toUpperCase(),
    elevated: false,
    backup_file: backupFile || undefined,
    exit_code: result.exit_code,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

async function toolRegistryDelete(args) {
  const key = normalizeRegKey(args.key);
  const viewArgs = regViewArgs(args.view);
  const hasValueName = args.value_name !== undefined && args.value_name !== null;
  const recursive = args.recursive === true;
  if (!hasValueName) {
    if (REG_CRITICAL_TARGETS.some((pattern) => pattern.test(key))) {
      throw new Error('拒绝删除顶层/关键注册表项');
    }
    if (!recursive) throw new Error('删除整个注册表项需要 recursive=true');
  }
  const elevate = args.elevate === true;
  const targetArgs = hasValueName
    ? (String(args.value_name) ? ['/v', String(args.value_name)] : ['/ve'])
    : [];
  if (elevate) {
    const regArgs = ['delete', key, ...targetArgs, ...viewArgs, '/f'];
    const script = [
      `& reg.exe @(${regArgs.map((item) => psQuote(item)).join(', ')}) 2>&1 | Out-String | Write-Output`,
      'Write-Output ("exit_code=" + $LASTEXITCODE)',
    ].join('\n');
    const result = await runElevatedScript(script, { timeoutSec: args.timeout_sec });
    if (result.timed_out) throw new Error(result.error);
    return {
      key,
      value_name: hasValueName ? String(args.value_name) : null,
      elevated: true,
      ...result,
    };
  }
  const backupFile = await backupRegKey(key, viewArgs);
  const result = await runReg(['delete', key, ...targetArgs, ...viewArgs, '/f'], 30000);
  if (result.exit_code !== 0) {
    const detail = (result.stderr || result.stdout || result.error || '').trim();
    if (/拒绝访问|Access is denied|ERROR_ACCESS_DENIED|代码 5/i.test(detail)) {
      throw new Error('拒绝访问：删除该键需要管理员权限，请设置 elevate=true 重新提权执行');
    }
    throw new Error(`删除注册表失败：${detail || `退出码 ${result.exit_code}`}`);
  }
  return {
    key,
    value_name: hasValueName ? String(args.value_name) : null,
    elevated: false,
    backup_file: backupFile || undefined,
    exit_code: result.exit_code,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

// ---------- 阶段 3：管理员提权 ----------

async function toolRunElevated(args) {
  const command = String(args.command || args.script || '').trim();
  if (!command) throw new Error('缺少 command 参数（PowerShell 脚本内容）');
  if (command.length > MAX_FILE_WRITE_CHARS) throw new Error('命令内容过大');
  let body = command;
  const cwd = args.cwd ? normalizeCwd(String(args.cwd)) : '';
  if (cwd) body = `Set-Location -LiteralPath ${psQuote(cwd)}\n${command}`;
  const result = await runElevatedScript(body, { timeoutSec: args.timeout_sec });
  if (result.timed_out) throw new Error(result.error || '提权任务执行超时');
  if (result.exit_code !== 0 && !result.output.trim()) {
    throw new Error(result.error || `提权任务失败（退出码 ${result.exit_code}）`);
  }
  return {
    elevated: true,
    command,
    cwd: cwd || undefined,
    ...result,
  };
}

async function execute(tool, args) {
  switch (tool) {
    case 'client_system_info':
      return toolSystemInfo();
    case 'client_disk_usage':
      return toolDiskUsage();
    case 'client_list_dir':
      return toolListDir(args);
    case 'client_search_files':
      return toolSearchFiles(args);
    case 'client_large_files':
      return toolLargeFiles(args);
    case 'client_cleanup_scan':
      return toolCleanupScan();
    case 'client_read_file':
      return toolReadFile(args);
    case 'client_write_file':
      return toolWriteFile(args);
    case 'client_edit_file':
      return toolEditFile(args);
    case 'client_move_path':
      return toolMovePath(args);
    case 'client_copy_path':
      return toolCopyPath(args);
    case 'client_delete_path':
      return toolDeletePath(args);
    case 'client_reveal_path':
      return toolRevealPath(args);
    case 'client_run_command':
      return toolRunCommand(args);
    case 'client_run_script':
      return toolRunScript(args);
    case 'client_registry_read':
      return toolRegistryRead(args);
    case 'client_registry_write':
      return toolRegistryWrite(args);
    case 'client_registry_delete':
      return toolRegistryDelete(args);
    case 'client_run_elevated':
      return toolRunElevated(args);
    default:
      throw new Error(`不支持的本机工具：${tool}`);
  }
}

function appendAudit(userData, entry) {
  if (!userData) return;
  try {
    const file = path.join(userData, 'ai-audit.log');
    void fsp
      .appendFile(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`)
      .catch(() => {});
  } catch {
    /* 审计失败不影响执行 */
  }
}

function createAiTools({ isAllowedSender, userData } = {}) {
  const { ipcMain } = require('electron');
  ipcMain.handle('dragon-client:ai-tool', async (event, tool, args) => {
    let allowed = false;
    try {
      allowed = typeof isAllowedSender === 'function' ? isAllowedSender(event) === true : false;
    } catch {
      allowed = false;
    }
    if (!allowed) return { ok: false, error: '未授权的调用' };
    const name = String(tool || '');
    if (!ALLOWED_TOOLS.has(name)) {
      return { ok: false, error: `不支持的本机工具：${name}` };
    }
    const params = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const started = Date.now();
    try {
      const result = await execute(name, params);
      appendAudit(userData, {
        tool: name,
        args: params,
        ok: true,
        duration_ms: Date.now() - started,
      });
      return { ok: true, result };
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      appendAudit(userData, {
        tool: name,
        args: params,
        ok: false,
        error: message,
        duration_ms: Date.now() - started,
      });
      return { ok: false, error: message };
    }
  });
}

module.exports = { createAiTools, execute };
