'use strict';

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  nativeImage,
  clipboard,
  ClipboardItem,
  ipcMain,
  protocol,
  screen,
  session,
  shell,
  globalShortcut,
  dialog,
  Notification,
} = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL, fileURLToPath } = require('node:url');

const client = require('./clipboard');
const settingsStore = require('./settings');
const { createOpenWith } = require('./open-with');
const { createDragOut } = require('./drag-out');
const { createLocalFs, SCHEME: LOCAL_SCHEME } = require('./local-fs');
const { createAiTools } = require('./ai-tools');
const windowState = require('./window-state');
const { UiUpdater } = require('./ui-updater');
const { ClientUpdater } = require('./client-updater');
const { createAuxWindows } = require('./aux-window');

const APP_SCHEME = 'dragon';
const APP_HOST = 'ui';
const APP_ORIGIN = 'dragon://ui';
const APP_URL = 'dragon://ui/';

// Windows 的媒体键 / 系统媒体控制走 Chromium 的 MediaSession。
app.commandLine.appendSwitch('enable-features', 'HardwareMediaKeyHandling,MediaSessionService');
if (process.platform === 'win32') {
  // 让系统通知（托盘/操作中心）归属于 DragonClient。
  app.setAppUserModelId('com.dragon.dragonclient');
}

// 自定义协议必须是 standard/secure，localStorage、fetch、CORS 才会按正常源处理。
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      serviceWorkers: true,
    },
  },
  {
    scheme: LOCAL_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

let localFs = null;

// 测试/便携场景可以把设置放到独立目录；必须在读取 userData 之前设置。
if (process.env.DRAGON_CLIENT_USER_DATA) {
  const override = path.resolve(process.env.DRAGON_CLIENT_USER_DATA);
  try {
    fs.mkdirSync(override, { recursive: true });
    app.setPath('userData', override);
  } catch {
    /* 设置失败时继续使用默认 userData */
  }
}

// Windows：物理左键是否仍按住。渲染进程在 dragstart 里 preventDefault 后，
// Chromium 可能补发一个合成的 mouseup，不能拿它判断用户是否已经松手；
// 若在松手后调用 startDrag，主进程会卡在一个等不到 drop 的原生拖拽循环里。
function leftMouseButtonDown() {
  if (process.platform !== 'win32') return Promise.resolve(true);
  const script = [
    '$sig = \'[DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);\'',
    'Add-Type -MemberDefinition $sig -Name Key -Namespace Win',
    "if (([Win.Key]::GetAsyncKeyState(1) -band 0x8000) -ne 0) { '1' } else { '0' }",
  ].join('\n');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 5000 },
      (error, stdout) => resolve(!error && String(stdout || '').trim() === '1'),
    );
  });
}

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
}

// 服务端这些路径返回文件内容而不是页面（云盘文件、聊天附件下载）。
// 若用 window.open 打开，Electron 会先建出一个空白窗口再触发下载，窗口会一直白着留在屏幕上，
// 因此统一拦下来交给主窗口的 downloadURL 发起下载。
function isServerFileUrl(value) {
  try {
    const url = value instanceof URL ? value : new URL(value);
    let pathname = url.pathname || '';
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      /* 保留原始 pathname */
    }
    if (pathname.startsWith('/WEBDAV/')) return true;
    if (
      pathname.startsWith('/api/agent/uploads/') &&
      url.searchParams.get('download') === '1'
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

// Node 的 URL 不把自定义协议当 standard，origin 会变成 "null"；这里显式归一化。
function originKey(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'dragon:' && url.host === 'ui') return APP_ORIGIN;
    return url.origin;
  } catch {
    return '';
  }
}

const appSettings = settingsStore.load(app.getPath('userData'));
const windowStatePath = path.join(app.getPath('userData'), 'window-state.json');
let serverUrl = process.env.DRAGON_CLIENT_URL || appSettings.serverUrl;
let serverOrigin = originOf(serverUrl);
if (!serverOrigin && appSettings.serverUrl) {
  serverUrl = appSettings.serverUrl;
  serverOrigin = originOf(serverUrl);
}
let allowedOrigins = new Set([serverOrigin, APP_ORIGIN].filter(Boolean));
let uiUpdater = null;
let clientUpdater = null;
let updateCheckRunning = false;
let activeDownloadAbort = null;

// 主窗口内触发的文件下载：弹出保存对话框选择位置，并把进度推送给右下角下载队列。
const desktopDownloads = new Map(); // id -> DownloadItem
const desktopDownloadTasks = new Map(); // id -> 最新任务快照（供界面重载后恢复）
const desktopDownloadOwners = new Map(); // id -> 发起下载的窗口 webContents
let desktopDownloadSeq = 0;
const DESKTOP_DOWNLOAD_HISTORY = 20;

function uniqueDownloadPath(dir, filename) {
  const safeName = filename || 'download';
  const ext = path.extname(safeName);
  const base = path.basename(safeName, ext) || 'download';
  let candidate = path.join(dir, safeName);
  let index = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${index})${ext}`);
    index += 1;
  }
  return candidate;
}

// 下载默认位置：优先上次选过的目录，其次系统「下载」目录。
function defaultDownloadDir() {
  try {
    const saved = settingsStore.load(app.getPath('userData')).lastDownloadDir;
    if (saved && fs.existsSync(saved) && fs.statSync(saved).isDirectory()) {
      return saved;
    }
  } catch {
    /* 回退到系统「下载」目录 */
  }
  return app.getPath('downloads');
}

function findFinishedDownload(event, id) {
  if (!frameAllowed(event) || typeof id !== 'string') return null;
  const task = desktopDownloadTasks.get(id);
  if (!task || task.state !== 'done' || !task.savePath) return null;
  return fs.existsSync(task.savePath) ? task : null;
}

function sendDownloadTask(task, ownerWebContents) {
  desktopDownloadTasks.set(task.id, task);
  if (ownerWebContents) desktopDownloadOwners.set(task.id, ownerWebContents);
  while (desktopDownloadTasks.size > DESKTOP_DOWNLOAD_HISTORY) {
    const oldest = desktopDownloadTasks.keys().next().value;
    if (oldest === undefined) break;
    desktopDownloadTasks.delete(oldest);
    desktopDownloadOwners.delete(oldest);
  }
  const owner = desktopDownloadOwners.get(task.id);
  const target =
    owner && !owner.isDestroyed()
      ? owner
      : mainWindow && !mainWindow.isDestroyed()
        ? mainWindow.webContents
        : null;
  if (!target) return;
  try {
    target.send('dragon-client:download-task', task);
  } catch {
    /* 页面尚未加载完成 */
  }
}

const openWith = createOpenWith({
  userData: app.getPath('userData'),
  getServerOrigin: () => serverOrigin,
  shell,
});

const dragOut = createDragOut({
  userData: app.getPath('userData'),
  getServerOrigin: () => serverOrigin,
});

let mainWindow = null;
let settingsWindow = null;
// 视频画中画浮窗：独立的置顶小窗口，内部渲染同一个前端的主播放器。
let videoPipWindow = null;
let videoPipPayload = null;
let videoPipTopMostTimer = null;
// 通用辅助窗口管理器（浮窗/小窗/多窗口子窗口）：未预先在主进程实现的窗口类功能可只靠前端热更新接入。
const auxWindows = createAuxWindows({
  BrowserWindow,
  ipcMain,
  preloadPath: path.join(__dirname, 'preload.js'),
  getMainWindow: () => mainWindow,
  getAppUrl: () => APP_URL,
  getAppOrigin: () => APP_ORIGIN,
  originKey,
  screen,
  userData: app.getPath('userData'),
  shell,
  isServerFileUrl,
  getServerOrigin: () => serverOrigin,
});
const activeNotifications = new Set();
let tray = null;
let trayHintShown = false;
let isQuitting = false;
let lastSystemPaths = new Set();
let lastTempRoot = '';
let copyBusy = false;
let copyAbort = null;
let pasteBusy = false;
let pasteAbort = null;
let showingErrorPage = false;
let registeredShortcut = '';
let shortcutError = '';

const settingsFileUrl = pathToFileURL(path.join(__dirname, 'settings.html')).href;
const errorFileUrl = pathToFileURL(path.join(__dirname, 'error.html')).href;

function frameAllowed(event) {
  try {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false;
    return allowedOrigins.has(originKey(event.senderFrame.url));
  } catch {
    return false;
  }
}

function baseAllowed(value) {
  try {
    return allowedOrigins.has(originKey(value));
  } catch {
    return false;
  }
}

function settingsFrameAllowed(event) {
  try {
    return Boolean(event.senderFrame) && event.senderFrame.url === settingsFileUrl;
  } catch {
    return false;
  }
}

function clientSettingsFrameAllowed(event) {
  return frameAllowed(event) || settingsFrameAllowed(event);
}

// 只有打包后的正式客户端才写入 Windows 登录启动项；开发运行 / 测试临时 userData 不动系统设置。
function launchAtStartupSupported() {
  return process.platform === 'win32' && app.isPackaged && !process.env.DRAGON_CLIENT_USER_DATA;
}

function applyLaunchAtStartup(enabled) {
  if (!launchAtStartupSupported()) return { ok: true };
  try {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
    const current = app.getLoginItemSettings();
    if (Boolean(current.openAtLogin) !== Boolean(enabled)) {
      return {
        ok: false,
        error: enabled ? '无法写入开机启动项' : '无法移除开机启动项',
      };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function registerGlobalShortcut(enabled, accelerator) {
  if (registeredShortcut) {
    try {
      globalShortcut.unregister(registeredShortcut);
    } catch {
      /* 已注销时忽略 */
    }
    registeredShortcut = '';
  }
  shortcutError = '';
  if (!enabled) return { ok: true };
  try {
    const ok = globalShortcut.register(accelerator, () => {
      toggleMainWindow();
    });
    if (!ok) {
      shortcutError = `快捷键 ${accelerator} 已被其他程序占用`;
      return { ok: false, error: shortcutError };
    }
    registeredShortcut = accelerator;
    return { ok: true };
  } catch (error) {
    shortcutError = error instanceof Error ? error.message : String(error);
    return { ok: false, error: shortcutError };
  }
}

function clientSettingsState() {
  return {
    ok: true,
    launchAtStartup: appSettings.launchAtStartup,
    startupSupported: launchAtStartupSupported(),
    globalShortcut: appSettings.globalShortcut,
    globalShortcutEnabled: appSettings.globalShortcutEnabled,
    defaultGlobalShortcut: settingsStore.DEFAULT_GLOBAL_SHORTCUT,
    shortcutRegistered:
      Boolean(registeredShortcut) && registeredShortcut === appSettings.globalShortcut,
    shortcutError: appSettings.globalShortcutEnabled ? shortcutError : '',
  };
}

function errorFrameAllowed(event) {
  try {
    return Boolean(event.senderFrame) && event.senderFrame.url.startsWith(errorFileUrl);
  } catch {
    return false;
  }
}

function showErrorPage() {
  if (!mainWindow || mainWindow.isDestroyed() || showingErrorPage) return;
  showingErrorPage = true;
  mainWindow
    .loadFile(path.join(__dirname, 'error.html'), { query: { url: serverUrl } })
    .catch(() => {});
}

function pathKey(value) {
  return path.resolve(value).toLowerCase();
}

function samePathSet(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

async function readSystemFilePaths() {
  if (!clipboard || typeof clipboard.read !== 'function') return [];
  const items = await clipboard.read();
  const paths = [];
  for (const item of items) {
    const types = Array.isArray(item.types) ? item.types : [];
    if (!types.includes('text/uri-list')) continue;
    const blob = await item.getType('text/uri-list');
    const text = await blob.text();
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      let url;
      try {
        url = new URL(line);
      } catch {
        continue;
      }
      if (url.protocol !== 'file:') continue;
      try {
        paths.push(fileURLToPath(url));
      } catch {
        /* 忽略无效 file URL */
      }
      if (paths.length >= client.MAX_ENTRIES) break;
    }
  }
  return [...new Set(paths)].slice(0, client.MAX_ENTRIES);
}

async function writeSystemFilePaths(paths) {
  if (!clipboard || typeof clipboard.write !== 'function' || typeof ClipboardItem !== 'function') {
    throw new Error('当前客户端版本不支持系统文件剪贴板');
  }
  const uriList = paths.map((item) => pathToFileURL(item).href).join('\r\n');
  await clipboard.write([new ClipboardItem({ 'text/uri-list': uriList })]);
}

function sendClientProgress(event, channel, info) {
  try {
    if (!event.sender.isDestroyed()) event.sender.send(channel, info);
  } catch {
    /* 窗口已关闭时忽略进度事件 */
  }
}

function isAbortError(error, controller) {
  return Boolean(
    controller?.signal?.aborted
    || error?.code === 'ABORTED'
    || error?.name === 'AbortError'
    || String(error?.message || '') === '已取消',
  );
}

ipcMain.handle('dragon-client:copy-files', async (event, entries, token, apiBase) => {
  if (!frameAllowed(event)) return { ok: false, error: '当前页面不允许使用系统剪贴板' };
  if (!baseAllowed(apiBase)) return { ok: false, error: '服务器地址不允许' };
  if (copyBusy) return { ok: false, error: '正在准备上一次复制的文件，请稍候' };

  copyBusy = true;
  const controller = new AbortController();
  copyAbort = controller;
  let tempRoot = '';
  try {
    const safeToken = client.validateToken(token);
    const safeEntries = client.validateEntries(entries);
    const base = client.validateBase(apiBase);

    tempRoot = client.newTempRoot();
    const result = await client.copyEntriesToTemp({
      base,
      token: safeToken,
      entries: safeEntries,
      tempRoot,
      signal: controller.signal,
      onProgress: (info) => sendClientProgress(event, 'dragon-client:copy-files-progress', info),
    });
    if (controller.signal.aborted) {
      await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
      return { ok: false, canceled: true, error: '已取消' };
    }
    if (!result.paths.length) {
      await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
      return {
        ok: false,
        error: result.failed[0]?.error || '没有可复制到系统剪贴板的文件',
        failed: result.failed.length,
      };
    }

    await writeSystemFilePaths(result.paths);
    lastSystemPaths = new Set(result.paths.map(pathKey));

    const previous = lastTempRoot;
    lastTempRoot = tempRoot;
    if (previous && previous !== tempRoot) {
      await fsp.rm(previous, { recursive: true, force: true }).catch(() => {});
    }
    return { ok: true, count: result.paths.length, failed: result.failed.length };
  } catch (error) {
    if (tempRoot) await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    if (isAbortError(error, controller)) {
      return { ok: false, canceled: true, error: '已取消' };
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (copyAbort === controller) copyAbort = null;
    copyBusy = false;
  }
});

ipcMain.on('dragon-client:cancel-copy-files', (event) => {
  if (!frameAllowed(event)) return;
  if (copyAbort) copyAbort.abort();
});

ipcMain.handle('dragon-client:paste-files', async (event, target, token, apiBase) => {
  if (!frameAllowed(event)) return { status: 'error', error: '当前页面不允许使用系统剪贴板' };
  if (!baseAllowed(apiBase)) return { status: 'error', error: '服务器地址不允许' };
  if (pasteBusy) return { status: 'error', error: '正在处理上一次粘贴，请稍候' };

  let safeToken;
  let base;
  let targetPath;
  try {
    safeToken = client.validateToken(token);
    if (typeof target !== 'string' || !target || target.length > client.MAX_PATH_LENGTH) {
      return { status: 'error', error: '目标目录参数错误' };
    }
    base = client.validateBase(apiBase);
    targetPath = client.safeWebdavPath(target);
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : String(error) };
  }

  pasteBusy = true;
  const controller = new AbortController();
  pasteAbort = controller;
  try {
    const paths = await readSystemFilePaths();
    if (controller.signal.aborted) return { status: 'canceled', error: '已取消' };
    if (!paths.length) return { status: 'empty' };
    if (samePathSet(new Set(paths.map(pathKey)), lastSystemPaths)) {
      return { status: 'self' };
    }

    const result = await client.pastePaths({
      base,
      token: safeToken,
      target: targetPath,
      sources: paths,
      signal: controller.signal,
      onProgress: (info) => sendClientProgress(event, 'dragon-client:paste-files-progress', info),
    });
    if (result.canceled || controller.signal.aborted) {
      return {
        status: 'canceled',
        imported: result.imported,
        failed: result.failed,
        error: '已取消',
      };
    }
    return {
      status: 'imported',
      imported: result.imported,
      failed: result.failed,
    };
  } catch (error) {
    if (isAbortError(error, controller)) {
      return { status: 'canceled', error: '已取消' };
    }
    return { status: 'error', error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (pasteAbort === controller) pasteAbort = null;
    pasteBusy = false;
  }
});

ipcMain.on('dragon-client:cancel-paste-files', (event) => {
  if (!frameAllowed(event)) return;
  if (pasteAbort) pasteAbort.abort();
});

function originMatchesServer(value) {
  try {
    return Boolean(serverOrigin) && originKey(value) === originKey(serverOrigin);
  } catch {
    return false;
  }
}

ipcMain.handle('dragon-client:open-with:list', async (event, payload) => {
  if (!frameAllowed(event)) return { ok: false, apps: [], error: '当前页面不允许打开本机应用' };
  try {
    const extension = typeof payload?.extension === 'string' ? payload.extension : '';
    const info = await openWith.list(extension);
    return { ok: true, apps: info.apps, preferred: info.preferred };
  } catch (error) {
    return {
      ok: false,
      apps: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.on('dragon-client:open-with:prefs', (event) => {
  event.returnValue = frameAllowed(event) ? openWith.getPrefs() : {};
});

ipcMain.handle('dragon-client:open-with', async (event, payload) => {
  if (!frameAllowed(event)) return { ok: false, error: '当前页面不允许打开本机应用' };
  try {
    if (!originMatchesServer(payload?.apiBase)) throw new Error('服务器地址不允许');
    const token = client.validateToken(payload?.token);
    const webdavPath = client.safeWebdavPath(payload?.path);
    const mode = payload?.mode;
    if (mode !== 'default' && mode !== 'app' && mode !== 'choose') {
      throw new Error('不支持的打开方式');
    }
    const appId = typeof payload?.appId === 'string' ? payload.appId : '';
    return await openWith.open({
      token,
      webdavPath,
      mode,
      appId,
      onProgress: (percent) => {
        try {
          if (!event.sender.isDestroyed()) {
            event.sender.send('dragon-client:open-with-progress', { percent });
          }
        } catch {
          /* 窗口已关闭 */
        }
      },
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('dragon-client:open-with:cancel', (event) => {
  if (!frameAllowed(event)) return { ok: false };
  try {
    return { ok: openWith.cancel() };
  } catch {
    return { ok: false };
  }
});

ipcMain.handle('dragon-client:open-with:forget', (event, payload) => {
  if (!frameAllowed(event)) return { ok: false, error: '当前页面不允许' };
  try {
    const extension = typeof payload?.extension === 'string' ? payload.extension : '';
    openWith.clearPref(extension);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('dragon-client:drag-out', async (event, payload) => {
  if (!frameAllowed(event)) return { ok: false, error: '当前页面不允许拖出文件' };
  if (!originMatchesServer(payload?.apiBase)) return { ok: false, error: '服务器地址不允许' };
  try {
    const token = client.validateToken(payload?.token);
    const result = await dragOut.prepare({
      token,
      entries: payload?.entries,
      onProgress: (info) => {
        try {
          if (!event.sender.isDestroyed()) {
            event.sender.send('dragon-client:drag-out-progress', info);
          }
        } catch {
          /* 窗口已关闭 */
        }
      },
    });
    if (!result.files.length) return { ok: false, error: '没有可拖出的文件' };
    return { ok: true, count: result.files.length };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, canceled: message.includes('已取消'), error: message };
  }
});

ipcMain.handle('dragon-client:drag-out:start', async (event) => {
  if (!frameAllowed(event)) return { ok: false, error: '当前页面不允许拖出文件' };
  try {
    const files = dragOut.preparedFiles();
    if (!files?.length) return { ok: false, error: '文件已过期，请重新拖动' };
    if (event.sender.isDestroyed()) return { ok: false, error: '窗口已关闭' };
    if (!(await leftMouseButtonDown())) {
      dragOut.disarm();
      return { ok: false, released: true, error: '已松开鼠标' };
    }

    let icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.ico'));
    if (!icon.isEmpty()) icon = icon.resize({ width: 32, height: 32 });
    const started = Date.now();
    event.sender.startDrag({ files, icon });
    // startDrag 会一直阻塞到 drop 结束；返回后不再接受“拖回窗口”的反查，
    // 避免稍后从资源管理器拖同一个缓存文件进来被误判成站内移动。
    dragOut.disarmSoon();
    // 极快返回通常说明拖拽没有真正开始。
    return { ok: true, dragged: Date.now() - started > 300 };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('dragon-client:local:drag:start', async (event, paths) => {
  const win = appWindowForEvent(event);
  if (!win || !localFs) return { ok: false, error: '当前页面不允许拖出文件' };
  try {
    const files = await localFs.dragPaths(paths);
    if (!(await leftMouseButtonDown())) return { ok: false, released: true, error: '已松开鼠标' };
    let icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.ico'));
    if (!icon.isEmpty()) icon = icon.resize({ width: 32, height: 32 });
    event.sender.startDrag({ files, icon });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('dragon-client:drag-out:cancel', (event) => {
  if (!frameAllowed(event)) return { ok: false };
  try {
    return { ok: dragOut.cancel() };
  } catch {
    return { ok: false };
  }
});

ipcMain.handle('dragon-client:drag-out:resolve', (event, paths) => {
  if (!frameAllowed(event)) return { entries: [], active: false };
  try {
    return dragOut.resolve(paths);
  } catch {
    return { entries: [], active: false };
  }
});

// 自绘标题栏的窗口按钮：主窗口（dragon://ui 与 file://error.html）和无边框辅助子窗口共用。
ipcMain.on('dragon-client:window:minimize', (event) => {
  const win = appWindowForEvent(event);
  if (win) win.minimize();
});

ipcMain.on('dragon-client:window:toggle-maximize', (event) => {
  const win = appWindowForEvent(event);
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});

ipcMain.on('dragon-client:window:close', (event) => {
  const win = appWindowForEvent(event);
  if (win) win.close();
});

ipcMain.on('dragon-client:window:is-maximized', (event) => {
  const win = appWindowForEvent(event);
  event.returnValue = Boolean(win && win.isMaximized());
});

// ---- 视频画中画浮窗（桌面客户端） ----
// Electron 不支持浏览器的 Document Picture-in-Picture 浮窗展示，这里用独立的置顶
// BrowserWindow 加载同一个前端页面（?videoPip=1），复用完整的主播放器控件。
// 画中画必须压在普通窗口之上；主窗口获得焦点/最大化/全屏时再顶一次，
// 避免浮窗被主窗口盖住。moveTop 不抢焦点，只调整最上层窗口间的堆叠顺序。
function raiseVideoPipWindow() {
  const win = videoPipWindow;
  if (!win || win.isDestroyed()) return;
  try {
    win.setAlwaysOnTop(true, 'screen-saver');
  } catch {
    try {
      win.setAlwaysOnTop(true);
    } catch {
      /* 窗口可能正在关闭 */
    }
  }
  try {
    win.moveTop();
  } catch {
    /* 窗口可能正在关闭 */
  }
}

function stopVideoPipTopMostWatch() {
  if (!videoPipTopMostTimer) return;
  clearInterval(videoPipTopMostTimer);
  videoPipTopMostTimer = null;
}

// 兜底巡检：置顶标记被外部重置（例如浮窗内切全屏）时立即补回；
// 主窗口处于焦点时重新抬到最上层窗口的顶部。
function startVideoPipTopMostWatch() {
  stopVideoPipTopMostWatch();
  videoPipTopMostTimer = setInterval(() => {
    const win = videoPipWindow;
    if (!win || win.isDestroyed()) {
      stopVideoPipTopMostWatch();
      return;
    }
    try {
      if (!win.isAlwaysOnTop()) {
        raiseVideoPipWindow();
      } else if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) {
        win.moveTop();
      }
    } catch {
      /* 窗口可能正在关闭 */
    }
  }, 800);
  if (typeof videoPipTopMostTimer.unref === 'function') videoPipTopMostTimer.unref();
}

function closeVideoPipWindow() {
  const win = videoPipWindow;
  videoPipWindow = null;
  videoPipPayload = null;
  stopVideoPipTopMostWatch();
  if (!win) return;
  try {
    if (!win.isDestroyed()) win.destroy();
  } catch {
    /* 窗口可能已销毁 */
  }
}

ipcMain.handle('dragon-client:video-pip:open', async (event, payload) => {
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender !== mainWindow.webContents
  ) {
    return { ok: false, error: 'forbidden' };
  }
  const entry = payload && typeof payload === 'object' ? payload.entry : null;
  if (
    !entry ||
    typeof entry.path !== 'string' ||
    typeof entry.name !== 'string' ||
    !entry.path
  ) {
    return { ok: false, error: '无效的视频信息' };
  }
  if (videoPipWindow && !videoPipWindow.isDestroyed()) {
    videoPipPayload = payload;
    try {
      videoPipWindow.setTitle(entry.name ? `画中画 - ${entry.name}` : '画中画');
      videoPipWindow.webContents.send('dragon-client:video-pip:payload', payload);
    } catch {
      /* 窗口可能正在关闭 */
    }
    videoPipWindow.show();
    videoPipWindow.focus();
    raiseVideoPipWindow();
    return { ok: true };
  }
  videoPipPayload = payload;
  const win = new BrowserWindow({
    width: 480,
    height: 270,
    minWidth: 140,
    minHeight: 90,
    title: payload.entry.name ? `画中画 - ${payload.entry.name}` : '画中画',
    frame: false,
    thickFrame: true,
    resizable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: true,
    alwaysOnTop: true,
    backgroundColor: '#000000',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  videoPipWindow = win;
  raiseVideoPipWindow();
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    win.show();
    win.focus();
    raiseVideoPipWindow();
    startVideoPipTopMostWatch();
  });
  win.on('show', raiseVideoPipWindow);
  win.on('restore', raiseVideoPipWindow);
  win.on('enter-full-screen', raiseVideoPipWindow);
  win.on('leave-full-screen', raiseVideoPipWindow);
  win.on('blur', () => {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) {
      raiseVideoPipWindow();
    }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (navEvent, url) => {
    if (originKey(url) !== APP_ORIGIN) navEvent.preventDefault();
  });
  win.on('closed', () => {
    if (videoPipWindow === win) videoPipWindow = null;
    videoPipPayload = null;
    stopVideoPipTopMostWatch();
    const target = mainWindow;
    // 留一点时间让浮窗 beforeunload 发送的进度经 BroadcastChannel 到达主窗口。
    setTimeout(() => {
      try {
        if (target && !target.isDestroyed()) {
          target.webContents.send('dragon-client:video-pip:closed');
        }
      } catch {
        /* 主窗口已销毁 */
      }
    }, 120);
  });
  try {
    await win.loadURL(`${APP_URL}?videoPip=1`);
    return { ok: true };
  } catch {
    if (!win.isDestroyed()) win.destroy();
    if (videoPipWindow === win) videoPipWindow = null;
    videoPipPayload = null;
    return { ok: false, error: '打开画中画窗口失败' };
  }
});

// 主窗口在画中画打开时切换到其他视频：更新载荷并通知浮窗换片。
ipcMain.handle('dragon-client:video-pip:update', (event, payload) => {
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender !== mainWindow.webContents
  ) {
    return { ok: false, error: 'forbidden' };
  }
  if (!videoPipWindow || videoPipWindow.isDestroyed()) {
    return { ok: false, error: 'not-open' };
  }
  const entry = payload && typeof payload === 'object' ? payload.entry : null;
  if (
    !entry ||
    typeof entry.path !== 'string' ||
    typeof entry.name !== 'string' ||
    !entry.path
  ) {
    return { ok: false, error: '无效的视频信息' };
  }
  videoPipPayload = payload;
  try {
    videoPipWindow.setTitle(entry.name ? `画中画 - ${entry.name}` : '画中画');
    videoPipWindow.webContents.send('dragon-client:video-pip:payload', payload);
  } catch {
    return { ok: false, error: '画中画窗口不可用' };
  }
  return { ok: true };
});

ipcMain.handle('dragon-client:video-pip:get', (event) => {
  if (!videoPipWindow || videoPipWindow.isDestroyed()) return null;
  if (event.sender !== videoPipWindow.webContents) return null;
  return videoPipPayload;
});

ipcMain.handle('dragon-client:video-pip:close', (event) => {
  const win = videoPipWindow;
  if (!win || win.isDestroyed()) return { ok: true };
  const fromPip = event.sender === win.webContents;
  const fromMain =
    mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
  if (!fromPip && !fromMain) return { ok: false, error: 'forbidden' };
  win.close();
  return { ok: true };
});

// 根据视频宽高比调整画中画窗口尺寸：保持面积不变、中心位置不变，并限制在当前屏幕工作区内。
ipcMain.handle('dragon-client:video-pip:fit', (event, payload) => {
  const win = videoPipWindow;
  if (!win || win.isDestroyed() || event.sender !== win.webContents) {
    return { ok: false, error: 'forbidden' };
  }
  const videoWidth = Number(payload && payload.width);
  const videoHeight = Number(payload && payload.height);
  if (
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0 ||
    videoWidth > 20000 ||
    videoHeight > 20000
  ) {
    return { ok: false, error: '无效的视频分辨率' };
  }
  // 全屏时不调整窗口尺寸，退出全屏后由前端按当前视频重新适配。
  if (win.isFullScreen()) return { ok: true, skipped: true };
  const bounds = win.getBounds();
  const aspect = videoWidth / videoHeight;
  const currentAspect = bounds.width / bounds.height;
  // 与当前窗口画幅接近（1% 以内）时保留用户手动调整的尺寸。
  if (Math.abs(aspect - currentAspect) / currentAspect < 0.01) {
    return { ok: true, unchanged: true };
  }
  const area = bounds.width * bounds.height;
  const display = screen.getDisplayMatching(bounds);
  const work = display.workArea;
  const maxWidth = Math.max(140, Math.floor(work.width * 0.9));
  const maxHeight = Math.max(90, Math.floor(work.height * 0.9));
  let width = Math.max(140, Math.min(maxWidth, Math.round(Math.sqrt(area * aspect))));
  let height = Math.max(90, Math.round(width / aspect));
  if (height > maxHeight) {
    height = maxHeight;
    width = Math.max(140, Math.round(height * aspect));
  }
  if (width > maxWidth) {
    width = maxWidth;
    height = Math.max(90, Math.round(width / aspect));
  }
  const centerX = bounds.x + bounds.width / 2;
  const centerY = bounds.y + bounds.height / 2;
  let x = Math.round(centerX - width / 2);
  let y = Math.round(centerY - height / 2);
  x = Math.min(Math.max(work.x, x), Math.max(work.x, work.x + work.width - width));
  y = Math.min(Math.max(work.y, y), Math.max(work.y, work.y + work.height - height));
  win.setBounds({ x, y, width, height });
  return { ok: true, bounds: { x, y, width, height } };
});

// 由画中画窗口请求切换系统全屏（无手势环境下由主进程带 userGesture 触发 HTML5 全屏）。
ipcMain.handle('dragon-client:video-pip:set-fullscreen', async (event, flag) => {
  const win = videoPipWindow;
  if (!win || win.isDestroyed() || event.sender !== win.webContents) {
    return { ok: false, error: 'forbidden' };
  }
  const on = Boolean(flag);
  try {
    if (on) {
      // 优先点击 ArtPlayer 自带的全屏按钮进入全屏，让播放器内部全屏状态与画面一致；
      // 等待播放器控件挂载完成，按钮不可用时退回整页全屏。
      const result = await win.webContents.executeJavaScript(
        `(async () => {
          if (document.fullscreenElement) return true;
          const deadline = Date.now() + 4000;
          let button = null;
          while (Date.now() < deadline) {
            if (document.fullscreenElement) return true;
            button = document.querySelector('.art-control-fullscreen');
            if (button) break;
            await new Promise((resolve) => setTimeout(resolve, 80));
          }
          if (button && typeof button.click === 'function') {
            button.click();
            const settleDeadline = Date.now() + 1500;
            while (Date.now() < settleDeadline) {
              if (document.fullscreenElement) return true;
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          }
          try {
            await document.documentElement.requestFullscreen();
            return Boolean(document.fullscreenElement);
          } catch (error) {
            return false;
          }
        })()`,
        true,
      );
      return { ok: Boolean(result) };
    }
    const exited = await win.webContents.executeJavaScript(
      `(async () => {
        if (!document.fullscreenElement) return true;
        const button = document.querySelector('.art-control-fullscreen');
        if (button && document.fullscreenElement.classList && document.fullscreenElement.classList.contains('art-video-player')) {
          button.click();
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        if (document.fullscreenElement) {
          try { await document.exitFullscreen(); } catch (error) { /* ignore */ }
        }
        return !document.fullscreenElement;
      })()`,
      true,
    );
    if (!win.isDestroyed() && win.isFullScreen()) win.setFullScreen(false);
    return { ok: Boolean(exited) };
  } catch {
    return { ok: false, error: '切换全屏失败' };
  }
});

// ---- 通用系统能力：后续小功能直接热更新前端调用，无需再改主进程 ----

function isAppContentSender(event) {
  if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) {
    return true;
  }
  try {
    const url = (event.senderFrame && event.senderFrame.url) || event.sender.getURL();
    return originKey(url) === APP_ORIGIN;
  } catch {
    return false;
  }
}

function sanitizeDialogFilters(filters) {
  if (!Array.isArray(filters)) return undefined;
  const out = [];
  for (const item of filters.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 60) : '';
    const extensions = Array.isArray(item.extensions)
      ? item.extensions
          .filter((ext) => typeof ext === 'string' && /^[a-zA-Z0-9*]{1,16}$/.test(ext))
          .slice(0, 30)
      : [];
    if (name && extensions.length) out.push({ name, extensions });
  }
  return out.length ? out : undefined;
}

ipcMain.handle('dragon-client:main-window:always-on-top', (event, flag) => {
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender !== mainWindow.webContents
  ) {
    return { ok: false, error: 'forbidden' };
  }
  const on = Boolean(flag);
  mainWindow.setAlwaysOnTop(on);
  return { ok: true, alwaysOnTop: on };
});

ipcMain.handle('dragon-client:system:open-external', async (event, rawUrl) => {
  if (!isAppContentSender(event)) return { ok: false, error: 'forbidden' };
  try {
    const url = new URL(String(rawUrl || ''));
    if (!['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol)) {
      return { ok: false, error: '不支持的外部链接类型' };
    }
    await shell.openExternal(url.href);
    return { ok: true };
  } catch {
    return { ok: false, error: '无效的外部链接' };
  }
});

ipcMain.handle('dragon-client:system:show-item-in-folder', (event, fullPath) => {
  if (!isAppContentSender(event)) return { ok: false, error: 'forbidden' };
  if (typeof fullPath !== 'string' || !fullPath.trim()) {
    return { ok: false, error: '无效的路径' };
  }
  try {
    const target = path.resolve(fullPath);
    if (!fs.existsSync(target)) return { ok: false, error: '文件不存在' };
    shell.showItemInFolder(target);
    return { ok: true };
  } catch {
    return { ok: false, error: '无法在文件夹中显示' };
  }
});

ipcMain.handle('dragon-client:system:open-path', async (event, targetPath) => {
  if (!isAppContentSender(event)) return { ok: false, error: 'forbidden' };
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return { ok: false, error: '无效的路径' };
  }
  try {
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) return { ok: false, error: '文件不存在' };
    const error = await shell.openPath(resolved);
    return error ? { ok: false, error } : { ok: true };
  } catch {
    return { ok: false, error: '打开失败' };
  }
});

ipcMain.handle('dragon-client:system:notify', (event, payload) => {
  if (!isAppContentSender(event)) return { ok: false, error: 'forbidden' };
  if (!Notification.isSupported()) return { ok: false, error: '当前系统不支持通知' };
  const info = payload && typeof payload === 'object' ? payload : {};
  const title = typeof info.title === 'string' ? info.title.trim().slice(0, 120) : '';
  const body = typeof info.body === 'string' ? info.body.trim().slice(0, 500) : '';
  if (!title && !body) return { ok: false, error: '通知内容为空' };
  try {
    const iconPath = path.join(__dirname, 'assets', 'icon.ico');
    const notification = new Notification({
      title: title || 'DragonClient',
      body,
      silent: info.silent === true,
      icon: fs.existsSync(iconPath) ? iconPath : undefined,
    });
    activeNotifications.add(notification);
    const release = () => {
      activeNotifications.delete(notification);
    };
    const sourceWindow = BrowserWindow.fromWebContents(event.sender);
    notification.on('click', () => {
      const win = sourceWindow && !sourceWindow.isDestroyed() ? sourceWindow : null;
      if (win) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      } else {
        showMainWindow();
      }
      release();
    });
    notification.on('close', release);
    notification.on('failed', release);
    notification.show();
    return { ok: true };
  } catch {
    return { ok: false, error: '发送通知失败' };
  }
});

ipcMain.handle('dragon-client:dialog:open', async (event, options) => {
  if (!isAppContentSender(event)) return { ok: false, error: 'forbidden' };
  const opts = options && typeof options === 'object' ? options : {};
  const requested = Array.isArray(opts.properties) ? opts.properties : [];
  const wantDirectory = requested.includes('openDirectory') && !requested.includes('openFile');
  const properties = wantDirectory ? ['openDirectory'] : ['openFile'];
  if (requested.includes('multiSelections')) properties.push('multiSelections');
  if (requested.includes('showHiddenFiles')) properties.push('showHiddenFiles');
  if (wantDirectory && requested.includes('createDirectory')) {
    properties.push('createDirectory');
  }
  const title = typeof opts.title === 'string' ? opts.title.trim().slice(0, 120) : undefined;
  const defaultPath =
    typeof opts.defaultPath === 'string' && opts.defaultPath.trim()
      ? path.resolve(opts.defaultPath).slice(0, 1000)
      : undefined;
  const filters = sanitizeDialogFilters(opts.filters);
  try {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(parent || undefined, {
      title,
      defaultPath,
      filters,
      properties,
    });
    return {
      ok: true,
      canceled: result.canceled,
      filePaths: Array.isArray(result.filePaths) ? result.filePaths : [],
    };
  } catch {
    return { ok: false, error: '打开文件选择框失败' };
  }
});

ipcMain.handle('dragon-client:dialog:save', async (event, options) => {
  if (!isAppContentSender(event)) return { ok: false, error: 'forbidden' };
  const opts = options && typeof options === 'object' ? options : {};
  const title = typeof opts.title === 'string' ? opts.title.trim().slice(0, 120) : undefined;
  const defaultPath =
    typeof opts.defaultPath === 'string' && opts.defaultPath.trim()
      ? path.resolve(opts.defaultPath).slice(0, 1000)
      : undefined;
  const filters = sanitizeDialogFilters(opts.filters);
  try {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showSaveDialog(parent || undefined, {
      title,
      defaultPath,
      filters,
    });
    return {
      ok: true,
      canceled: result.canceled,
      filePath: result.canceled ? '' : result.filePath || '',
    };
  } catch {
    return { ok: false, error: '打开保存对话框失败' };
  }
});

function applyServerUrl(nextUrl) {
  const origin = originOf(nextUrl);
  if (!origin) return;
  serverUrl = nextUrl;
  serverOrigin = origin;
  allowedOrigins = new Set([origin, APP_ORIGIN]);
  lastSystemPaths = new Set();
  showingErrorPage = false;
  loadApp();
}

function loadApp() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  showingErrorPage = false;
  mainWindow.loadURL(APP_URL).catch(() => {});
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// 全局快捷键：窗口已在最前面时再按一次隐藏到托盘，否则显示并聚焦。
function toggleMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (
    mainWindow.isFocused() &&
    mainWindow.isVisible() &&
    !mainWindow.isMinimized()
  ) {
    if (tray) {
      mainWindow.close();
    } else {
      mainWindow.minimize();
    }
    return;
  }
  showMainWindow();
}

function notifyTrayHint() {
  if (trayHintShown || !tray) return;
  trayHintShown = true;
  try {
    tray.displayBalloon({
      iconType: 'info',
      title: 'DragonClient',
      content: '客户端已最小化到托盘，双击托盘图标可重新打开。',
    });
  } catch {
    /* 系统不支持气泡提示时忽略 */
  }
}

function createTray() {
  if (tray) return;
  try {
    let icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.ico'));
    if (icon.isEmpty()) icon = nativeImage.createEmpty();
    tray = new Tray(icon);
    tray.setToolTip('DragonClient');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '打开 DragonClient', click: () => showMainWindow() },
        {
          label: '设置…',
          click: () => {
            showMainWindow();
            openSettingsWindow();
          },
        },
        { type: 'separator' },
        { label: '退出 DragonClient', click: () => app.quit() },
      ]),
    );
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
  } catch {
    /* 托盘不可用时按原来的关闭即退出行为 */
    tray = null;
  }
}

function openSettingsWindow() {
  if (settingsWindow) {
    try {
      if (!settingsWindow.isDestroyed()) {
        settingsWindow.show();
        settingsWindow.focus();
        return;
      }
    } catch {
      /* 窗口正在销毁，下面重新创建 */
    }
    settingsWindow = null;
  }

  const options = {
    width: 580,
    height: 640,
    resizable: false,
    minimizable: false,
    maximizable: false,
    autoHideMenuBar: true,
    title: 'DragonClient 设置',
    backgroundColor: '#f5f6f8',
    webPreferences: {
      preload: path.join(__dirname, 'settings-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
  if (mainWindow && !mainWindow.isDestroyed()) {
    options.parent = mainWindow;
    options.modal = true;
  }

  settingsWindow = new BrowserWindow(options);
  settingsWindow.setMenuBarVisibility(false);
  settingsWindow.loadFile(path.join(__dirname, 'settings.html')).catch(() => {});
  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });
}

ipcMain.handle('dragon-client:settings:get', (event) => {
  if (!settingsFrameAllowed(event)) return { ok: false, error: 'forbidden' };
  return {
    ok: true,
    serverUrl,
    defaultUrl: settingsStore.DEFAULT_URL,
    effectiveUrl: serverUrl,
  };
});

ipcMain.handle('dragon-client:settings:save', (event, rawUrl) => {
  if (!settingsFrameAllowed(event)) return { ok: false, error: 'forbidden' };
  try {
    const normalized = settingsStore.save(app.getPath('userData'), rawUrl);
    const changed = normalized !== appSettings.serverUrl;
    appSettings.serverUrl = normalized;
    if (changed) applyServerUrl(normalized);
    return { ok: true, serverUrl: normalized };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('dragon-client:client-settings:get', (event) => {
  if (!clientSettingsFrameAllowed(event)) return { ok: false, error: 'forbidden' };
  return clientSettingsState();
});

ipcMain.handle('dragon-client:client-settings:save', (event, patch) => {
  if (!clientSettingsFrameAllowed(event)) return { ok: false, error: 'forbidden' };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: '参数错误' };
  }
  const previous = {
    launchAtStartup: appSettings.launchAtStartup,
    globalShortcutEnabled: appSettings.globalShortcutEnabled,
    globalShortcut: appSettings.globalShortcut,
  };
  const next = { ...previous };
  try {
    if ('launchAtStartup' in patch) {
      if (typeof patch.launchAtStartup !== 'boolean') throw new Error('参数错误');
      if (
        patch.launchAtStartup !== previous.launchAtStartup &&
        !launchAtStartupSupported()
      ) {
        throw new Error('当前运行方式不支持设置开机启动');
      }
      next.launchAtStartup = patch.launchAtStartup;
    }
    if ('globalShortcutEnabled' in patch) {
      if (typeof patch.globalShortcutEnabled !== 'boolean') throw new Error('参数错误');
      next.globalShortcutEnabled = patch.globalShortcutEnabled;
    }
    if ('globalShortcut' in patch) {
      next.globalShortcut = settingsStore.normalizeShortcut(patch.globalShortcut);
    }

    const shortcutChanged =
      next.globalShortcutEnabled !== previous.globalShortcutEnabled ||
      next.globalShortcut !== previous.globalShortcut;
    if (shortcutChanged) {
      const applied = registerGlobalShortcut(
        next.globalShortcutEnabled,
        next.globalShortcut,
      );
      if (!applied.ok) {
        registerGlobalShortcut(previous.globalShortcutEnabled, previous.globalShortcut);
        return { ok: false, error: applied.error };
      }
    }

    const launchChanged = next.launchAtStartup !== previous.launchAtStartup;
    if (launchChanged) {
      const applied = applyLaunchAtStartup(next.launchAtStartup);
      if (!applied.ok) {
        if (shortcutChanged) {
          registerGlobalShortcut(previous.globalShortcutEnabled, previous.globalShortcut);
        }
        return { ok: false, error: applied.error };
      }
    }

    settingsStore.savePreferences(app.getPath('userData'), next);
    appSettings.launchAtStartup = next.launchAtStartup;
    appSettings.globalShortcutEnabled = next.globalShortcutEnabled;
    appSettings.globalShortcut = next.globalShortcut;
    return clientSettingsState();
  } catch (error) {
    if (
      next.globalShortcutEnabled !== previous.globalShortcutEnabled ||
      next.globalShortcut !== previous.globalShortcut
    ) {
      registerGlobalShortcut(previous.globalShortcutEnabled, previous.globalShortcut);
    }
    if (next.launchAtStartup !== previous.launchAtStartup) {
      applyLaunchAtStartup(previous.launchAtStartup);
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.on('dragon-client:settings:close', (event) => {
  if (!settingsFrameAllowed(event)) return;
  if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.close();
});

ipcMain.on('dragon-client:open-settings', (event) => {
  if (!frameAllowed(event)) return;
  openSettingsWindow();
});

ipcMain.on('dragon-client:error:retry', (event) => {
  if (!errorFrameAllowed(event)) return;
  loadApp();
});

ipcMain.on('dragon-client:error:open-settings', (event) => {
  if (!errorFrameAllowed(event)) return;
  openSettingsWindow();
});

ipcMain.on('dragon-client:get-api-base', (event) => {
  event.returnValue = frameAllowed(event) ? serverOrigin : '';
});

ipcMain.on('dragon-client:get-public-url', (event) => {
  event.returnValue = frameAllowed(event) && serverOrigin ? `${serverOrigin}/files/` : '';
});

ipcMain.on('dragon-client:get-server-url', (event) => {
  event.returnValue = frameAllowed(event) ? serverUrl : '';
});

ipcMain.on('dragon-client:get-device-name', (event) => {
  if (!frameAllowed(event)) {
    event.returnValue = '';
    return;
  }
  let name = '';
  try {
    name = os.hostname() || process.env.COMPUTERNAME || '';
  } catch {
    name = process.env.COMPUTERNAME || '';
  }
  event.returnValue = String(name || '').trim();
});

ipcMain.on('dragon-client:get-default-server-url', (event) => {
  event.returnValue = frameAllowed(event) ? settingsStore.DEFAULT_URL : '';
});

ipcMain.handle('dragon-client:save-server-url', (event, rawUrl) => {
  if (!frameAllowed(event)) return { ok: false, error: 'forbidden' };
  try {
    const normalized = settingsStore.save(app.getPath('userData'), rawUrl);
    appSettings.serverUrl = normalized;
    // 先返回结果给页面提示，再重新加载主界面，让新服务器地址生效。
    setTimeout(() => applyServerUrl(normalized), 250);
    return { ok: true, serverUrl: normalized };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.on('dragon-client:get-ui-version', (event) => {
  event.returnValue = frameAllowed(event) && uiUpdater ? uiUpdater.infoJson() : '{}';
});

ipcMain.on('dragon-client:check-ui-update', (event, manual) => {
  if (!frameAllowed(event)) return;
  void checkUiUpdate(Boolean(manual));
});

ipcMain.on('dragon-client:check-updates', (event, manual) => {
  if (!frameAllowed(event)) return;
  void checkAllUpdates(Boolean(manual));
});

ipcMain.handle('dragon-client:download-update', async (event) => {
  if (!frameAllowed(event)) return { status: 'error', error: 'forbidden' };
  if (!clientUpdater) return { status: 'error', error: '更新模块不可用' };
  if (activeDownloadAbort) return { status: 'error', error: '正在下载客户端更新' };
  const controller = new AbortController();
  activeDownloadAbort = controller;
  try {
    return await clientUpdater.download({
      onProgress: sendUpdateProgress,
      signal: controller.signal,
    });
  } finally {
    if (activeDownloadAbort === controller) activeDownloadAbort = null;
  }
});

ipcMain.on('dragon-client:cancel-download-update', (event) => {
  if (!frameAllowed(event)) return;
  if (activeDownloadAbort) activeDownloadAbort.abort();
});

ipcMain.handle('dragon-client:open-downloads-folder', async (event) => {
  if (!frameAllowed(event)) return { ok: false, error: 'forbidden' };
  try {
    const error = await shell.openPath(app.getPath('downloads'));
    return error ? { ok: false, error } : { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.handle('dragon-client:open-install-folder', async (event) => {
  if (!frameAllowed(event)) return { ok: false, error: 'forbidden' };
  try {
    const installDir = app.isPackaged ? path.dirname(process.execPath) : app.getAppPath();
    const error = await shell.openPath(installDir);
    return error ? { ok: false, error } : { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.on('dragon-client:quit-app', (event) => {
  if (!frameAllowed(event)) return;
  app.quit();
});

ipcMain.handle('dragon-client:downloads:list', (event) => {
  if (!frameAllowed(event)) return [];
  const sender = event.sender;
  const isMain = Boolean(mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents);
  return Array.from(desktopDownloadTasks.values()).filter((task) => {
    const owner = desktopDownloadOwners.get(task.id);
    if (owner) return owner === sender;
    return isMain;
  });
});

ipcMain.on('dragon-client:download-cancel', (event, id) => {
  if (!frameAllowed(event) || typeof id !== 'string') return;
  const item = desktopDownloads.get(id);
  if (!item) return;
  try {
    item.cancel();
  } catch {
    /* 下载可能已结束 */
  }
});

ipcMain.handle('dragon-client:downloads:open', async (event, id) => {
  if (!frameAllowed(event)) return { ok: false, error: 'forbidden' };
  const task = findFinishedDownload(event, id);
  if (!task) return { ok: false, error: '文件不存在或已被移动' };
  try {
    const error = await shell.openPath(task.savePath);
    return error ? { ok: false, error } : { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.handle('dragon-client:downloads:show-in-folder', (event, id) => {
  if (!frameAllowed(event)) return { ok: false, error: 'forbidden' };
  const task = findFinishedDownload(event, id);
  if (!task) return { ok: false, error: '文件不存在或已被移动' };
  try {
    shell.showItemInFolder(task.savePath);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.on('dragon-client:sync-auth', async (event, token) => {
  if (!frameAllowed(event) || typeof token !== 'string' || !serverOrigin) return;
  try {
    const secure = serverOrigin.startsWith('https://');
    await session.defaultSession.cookies.set({
      url: serverOrigin,
      name: 'token',
      value: token,
      secure,
      httpOnly: false,
      sameSite: secure ? 'no_restriction' : 'lax',
    });
  } catch {
    /* Cookie 仅用于 HTML 预览等跨站资源；失败不影响主流程 */
  }
});

ipcMain.on('dragon-client:clear-auth', async (event) => {
  if (!frameAllowed(event) || !serverOrigin) return;
  try {
    await session.defaultSession.cookies.remove(serverOrigin, 'token');
  } catch {
    /* 忽略 */
  }
});

async function checkUiUpdate(manual) {
  if (!uiUpdater) return;
  const status = await uiUpdater.check();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dragon-client:ui-update-result', status, Boolean(manual));
  }
}

function sendUpdateProgress(info) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dragon-client:update-progress', info);
  }
}

function sendUpdateResult(result) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dragon-client:update-result', result);
  }
}

async function checkAllUpdates(manual) {
  if (!uiUpdater) return;
  if (updateCheckRunning) {
    sendUpdateResult({
      app: { status: 'busy' },
      ui: 'latest',
      manual: Boolean(manual),
    });
    return;
  }
  updateCheckRunning = true;
  try {
    let appResult = { status: 'error', error: '客户端更新模块不可用' };
    if (clientUpdater) {
      appResult = await clientUpdater.check();
    }
    let uiResult = 'error';
    try {
      uiResult = await uiUpdater.check();
    } catch {
      uiResult = 'error';
    }
    sendUpdateResult({ app: appResult, ui: uiResult, manual: Boolean(manual) });
  } catch (error) {
    sendUpdateResult({
      app: {
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      },
      ui: 'error',
      manual: Boolean(manual),
    });
  } finally {
    updateCheckRunning = false;
  }
}

function displayWorkAreas() {
  const primary = screen.getPrimaryDisplay();
  const all = screen.getAllDisplays();
  return [primary, ...all.filter((display) => display.id !== primary.id)];
}

function readWindowState() {
  return windowState.load(
    windowStatePath,
    displayWorkAreas(),
    { width: 900, height: 600 },
  );
}

function saveMainWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    windowState.save(windowStatePath, {
      ...mainWindow.getNormalBounds(),
      maximized: mainWindow.isMaximized(),
    });
  } catch {
    /* 保存失败不影响关闭/退出 */
  }
}

function sendWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('dragon-client:window-state', {
      maximized: mainWindow.isMaximized(),
      fullScreen: mainWindow.isFullScreen(),
    });
  } catch {
    /* 页面尚未加载完成 */
  }
}

function mainWindowForEvent(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  return event.sender === mainWindow.webContents ? mainWindow : null;
}

// 主窗口或辅助子窗口发来的窗口控制请求，返回对应的 BrowserWindow。
function appWindowForEvent(event) {
  const main = mainWindowForEvent(event);
  if (main) return main;
  if (!frameAllowed(event)) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return null;
  return auxWindows.hasWindow(win) ? win : null;
}

function createWindow() {
  const saved = readWindowState();
  const options = {
    width: saved.bounds.width,
    height: saved.bounds.height,
    minWidth: 900,
    minHeight: 600,
    title: 'DragonClient',
    autoHideMenuBar: true,
    backgroundColor: '#f2f3f5',
    frame: false,
    thickFrame: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
  if (typeof saved.bounds.x === 'number' && typeof saved.bounds.y === 'number') {
    options.x = saved.bounds.x;
    options.y = saved.bounds.y;
  }

  mainWindow = new BrowserWindow(options);
  auxWindows.bindMainWindow(mainWindow);

  let shown = false;
  const reveal = () => {
    if (shown || !mainWindow || mainWindow.isDestroyed()) return;
    shown = true;
    if (saved.maximized) mainWindow.maximize();
    mainWindow.show();
    sendWindowState();
  };
  mainWindow.once('ready-to-show', reveal);
  const revealTimer = setTimeout(reveal, 3000);

  let saveTimer = null;
  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveMainWindowState();
    }, 250);
  };

  mainWindow.on('resize', scheduleSave);
  mainWindow.on('move', scheduleSave);
  mainWindow.on('maximize', () => {
    scheduleSave();
    sendWindowState();
  });
  mainWindow.on('unmaximize', () => {
    scheduleSave();
    sendWindowState();
  });
  mainWindow.on('enter-full-screen', sendWindowState);
  mainWindow.on('leave-full-screen', sendWindowState);
  mainWindow.webContents.on('did-finish-load', sendWindowState);

  // 主窗口获得焦点/恢复/最大化/全屏时，把画中画浮窗重新顶到最上层，避免被主窗口盖住。
  const keepVideoPipOnTop = () => {
    if (videoPipWindow && !videoPipWindow.isDestroyed()) raiseVideoPipWindow();
  };
  for (const eventName of [
    'focus',
    'show',
    'restore',
    'maximize',
    'unmaximize',
    'enter-full-screen',
    'leave-full-screen',
  ]) {
    mainWindow.on(eventName, keepVideoPipOnTop);
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url, APP_URL);
      const targetKey = originKey(target.href);
      if (targetKey === serverOrigin || targetKey === APP_ORIGIN) {
        if (targetKey === serverOrigin && isServerFileUrl(target)) {
          mainWindow.webContents.downloadURL(target.href);
          return { action: 'deny' };
        }
        return { action: 'allow' };
      }
      if (target.protocol === 'http:' || target.protocol === 'https:') {
        void shell.openExternal(target.href);
      }
    } catch {
      /* 忽略无效 URL */
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      const target = new URL(url, APP_URL);
      const targetKey = originKey(target.href);
      // 跨源 <a download> 的 download 属性会被 Chromium 忽略，变成顶层导航；
      // 云盘文件/聊天附件统一改成下载，避免主窗口被文件内容顶掉。
      if (targetKey === serverOrigin && isServerFileUrl(target)) {
        event.preventDefault();
        mainWindow?.webContents?.downloadURL(target.href);
        return;
      }
      if (targetKey !== serverOrigin && targetKey !== APP_ORIGIN) {
        event.preventDefault();
        if (target.protocol === 'http:' || target.protocol === 'https:') {
          void shell.openExternal(target.href);
        }
      }
    } catch {
      event.preventDefault();
    }
  });

  mainWindow.webContents.on(
    'did-fail-load',
    (_event, errorCode, _description, _validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      showErrorPage();
    },
  );

  // 关闭按钮最小化到托盘：后台继续下载、播放和推送；托盘菜单“退出”才真正退出。
  mainWindow.on('close', (event) => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveMainWindowState();
    if (isQuitting || !tray) return;
    event.preventDefault();
    mainWindow.hide();
    notifyTrayHint();
  });

  mainWindow.on('closed', () => {
    clearTimeout(revealTimer);
    if (saveTimer) clearTimeout(saveTimer);
    mainWindow = null;
    closeVideoPipWindow();
    auxWindows.closeAll();
  });

  loadApp();
}

function buildMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: '文件',
        submenu: [
          {
            label: '设置…',
            accelerator: 'CommandOrControl+,',
            click: () => openSettingsWindow(),
          },
          { type: 'separator' },
          { role: 'quit', label: '退出 DragonClient' },
        ],
      },
      {
        label: '视图',
        submenu: [
          { role: 'reload', label: '重新加载' },
          { role: 'forceReload', label: '强制重新加载' },
          { role: 'toggleDevTools', label: '开发者工具' },
          { type: 'separator' },
          { role: 'resetZoom', label: '实际大小' },
          { role: 'zoomIn', label: '放大' },
          { role: 'zoomOut', label: '缩小' },
          { type: 'separator' },
          { role: 'togglefullscreen', label: '全屏' },
        ],
      },
    ]),
  );
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(async () => {
    // 自用客户端：不校验 HTTPS 证书，支持自签名、IP 和域名不匹配。
    // 外部链接会交给系统浏览器，不在客户端内打开。
    session.defaultSession.setCertificateVerifyProc((_request, callback) => {
      callback(0);
    });

    // 兜底：若仍有弹窗触发了下载（例如响应头直接要求保存），下载结束后关闭该弹窗；
    // 同时弹出系统保存对话框让用户选择位置，并把进度推送到界面右下角的下载队列。
    session.defaultSession.on('will-download', (_event, item, webContents) => {
      const win = webContents ? BrowserWindow.fromWebContents(webContents) : null;
      // 只有非应用窗口的弹窗需要下载后关闭；主窗口/设置窗口/多窗口子窗口都保留。
      if (win && win !== mainWindow && win !== settingsWindow && !auxWindows.hasWindow(win)) {
        item.once('done', () => {
          try {
            if (!win.isDestroyed()) win.close();
          } catch {
            /* 忽略关闭失败 */
          }
        });
      }
      const ownerWebContents =
        win && (win === mainWindow || auxWindows.hasWindow(win))
          ? webContents
          : mainWindow && !mainWindow.isDestroyed()
            ? mainWindow.webContents
            : webContents;

      desktopDownloadSeq += 1;
      const id = `desktop-download-${Date.now()}-${desktopDownloadSeq}`;
      let name = item.getFilename() || 'download';
      let savePath = '';
      const defaultDir = defaultDownloadDir();
      // 不调用 setSavePath 时 Electron 会弹出系统保存对话框，由用户选择位置和文件名。
      try {
        item.setSaveDialogOptions({
          title: '选择保存位置',
          defaultPath: path.join(defaultDir, name),
        });
      } catch {
        try {
          fs.mkdirSync(defaultDir, { recursive: true });
          savePath = uniqueDownloadPath(defaultDir, name);
          item.setSavePath(savePath);
        } catch {
          savePath = '';
        }
      }
      desktopDownloads.set(id, item);

      const emit = (state) => {
        const chosen = item.getSavePath();
        if (chosen && chosen !== savePath) {
          savePath = chosen;
          name = path.basename(chosen) || name;
        }
        const received = item.getReceivedBytes();
        const total = item.getTotalBytes();
        const percent =
          total > 0
            ? Math.min(100, Math.round((received / total) * 100))
            : state === 'done'
              ? 100
              : 0;
        sendDownloadTask(
          {
            id,
            name,
            savePath,
            received,
            total,
            percent,
            state,
          },
          ownerWebContents,
        );
      };

      let lastSent = 0;
      emit('downloading');
      item.on('updated', (_event, state) => {
        const now = Date.now();
        if (now - lastSent < 150) return;
        lastSent = now;
        emit(state === 'interrupted' ? 'interrupted' : 'downloading');
      });
      item.once('done', (_event, state) => {
        desktopDownloads.delete(id);
        if (state === 'completed' && savePath) {
          try {
            settingsStore.saveLastDownloadDir(
              app.getPath('userData'),
              path.dirname(savePath),
            );
          } catch {
            /* 记住目录失败不影响下载 */
          }
        }
        emit(
          state === 'completed'
            ? 'done'
            : state === 'cancelled'
              ? 'canceled'
              : 'error',
        );
      });
    });

    await fsp.mkdir(client.CLIPBOARD_ROOT, { recursive: true }).catch(() => {});

    uiUpdater = new UiUpdater({
      appDir: __dirname,
      userData: app.getPath('userData'),
      getServerOrigin: () => serverOrigin,
    });
    uiUpdater.prepare();
    clientUpdater = new ClientUpdater({
      userData: app.getPath('userData'),
      // 仅用于清理旧版自动更新遗留的同级 .old-*/.update-* 目录。
      installDir: app.isPackaged ? path.dirname(process.execPath) : '',
      getServerOrigin: () => serverOrigin,
      getAppVersion: () => app.getVersion(),
      getDownloadsDir: () => app.getPath('downloads'),
    });
    clientUpdater.prepare();
    protocol.handle(APP_SCHEME, (request) => {
      let url;
      try {
        url = new URL(request.url);
      } catch {
        return new Response('bad request', { status: 400 });
      }
      if (url.host !== APP_HOST) {
        return new Response('not found', { status: 404 });
      }
      return uiUpdater.serve(url.pathname);
    });

    localFs = createLocalFs({
      getWindow: () => {
        try {
          const focused = BrowserWindow.getFocusedWindow();
          if (
            focused
            && !focused.isDestroyed()
            && (focused === mainWindow || auxWindows.hasWindow(focused))
          ) {
            return focused;
          }
        } catch {
          /* 回退到主窗口 */
        }
        return mainWindow;
      },
      getWindows: () => {
        const list = [];
        if (mainWindow && !mainWindow.isDestroyed()) list.push(mainWindow);
        list.push(...auxWindows.windows());
        return list;
      },
      isAllowedSender: (event) => frameAllowed(event) && isAppContentSender(event),
      userData: app.getPath('userData'),
    });

    createAiTools({
      isAllowedSender: (event) => frameAllowed(event) && isAppContentSender(event),
      userData: app.getPath('userData'),
    });

    void client.cleanupOldClipboardRoots();
    const startupResult = applyLaunchAtStartup(appSettings.launchAtStartup);
    if (!startupResult.ok) console.warn(`[startup] ${startupResult.error}`);
    const shortcutResult = registerGlobalShortcut(
      appSettings.globalShortcutEnabled,
      appSettings.globalShortcut,
    );
    if (!shortcutResult.ok) console.warn(`[shortcut] ${shortcutResult.error}`);
    buildMenu();
    createWindow();
    createTray();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else showMainWindow();
    });
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('will-quit', () => {
    closeVideoPipWindow();
    auxWindows.closeAll();
    try {
      globalShortcut.unregisterAll();
    } catch {
      /* 退出阶段忽略 */
    }
    if (tray) {
      tray.destroy();
      tray = null;
    }
    openWith.close();
    dragOut.close();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
