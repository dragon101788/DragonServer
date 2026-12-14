'use strict';

const {
  app,
  BrowserWindow,
  Menu,
  clipboard,
  ClipboardItem,
  ipcMain,
  protocol,
  session,
  shell,
} = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');

const client = require('./clipboard');
const settingsStore = require('./settings');
const { createOpenWith } = require('./open-with');
const { UiUpdater } = require('./ui-updater');

const APP_SCHEME = 'dragon';
const APP_HOST = 'ui';
const APP_ORIGIN = 'dragon://ui';
const APP_URL = 'dragon://ui/';

// Windows 的媒体键 / 系统媒体控制走 Chromium 的 MediaSession。
app.commandLine.appendSwitch('enable-features', 'HardwareMediaKeyHandling,MediaSessionService');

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
    },
  },
]);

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

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return '';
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
let serverUrl = process.env.DRAGON_CLIENT_URL || appSettings.serverUrl;
let serverOrigin = originOf(serverUrl);
if (!serverOrigin && appSettings.serverUrl) {
  serverUrl = appSettings.serverUrl;
  serverOrigin = originOf(serverUrl);
}
let allowedOrigins = new Set([serverOrigin, APP_ORIGIN].filter(Boolean));
let uiUpdater = null;

const openWith = createOpenWith({
  userData: app.getPath('userData'),
  getServerOrigin: () => serverOrigin,
  shell,
});

let mainWindow = null;
let settingsWindow = null;
let lastSystemPaths = new Set();
let lastTempRoot = '';
let copyBusy = false;
let showingErrorPage = false;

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

ipcMain.handle('dragon-client:copy-files', async (event, entries, token, apiBase) => {
  if (!frameAllowed(event)) return { ok: false, error: '当前页面不允许使用系统剪贴板' };
  if (!baseAllowed(apiBase)) return { ok: false, error: '服务器地址不允许' };
  if (copyBusy) return { ok: false, error: '正在准备上一次复制的文件，请稍候' };

  copyBusy = true;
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
    });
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
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    copyBusy = false;
  }
});

ipcMain.handle('dragon-client:paste-files', async (event, target, token, apiBase) => {
  if (!frameAllowed(event)) return { status: 'error', error: '当前页面不允许使用系统剪贴板' };
  if (!baseAllowed(apiBase)) return { status: 'error', error: '服务器地址不允许' };

  try {
    const safeToken = client.validateToken(token);
    if (typeof target !== 'string' || !target || target.length > client.MAX_PATH_LENGTH) {
      return { status: 'error', error: '目标目录参数错误' };
    }
    const base = client.validateBase(apiBase);

    const paths = await readSystemFilePaths();
    if (!paths.length) return { status: 'empty' };
    if (samePathSet(new Set(paths.map(pathKey)), lastSystemPaths)) {
      return { status: 'self' };
    }

    const result = await client.pastePaths({
      base,
      token: safeToken,
      target: client.safeWebdavPath(target),
      sources: paths,
    });
    return {
      status: 'imported',
      imported: result.imported,
      failed: result.failed,
    };
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : String(error) };
  }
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
    width: 560,
    height: 330,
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
    appSettings.serverUrl = normalized;
    applyServerUrl(normalized);
    return { ok: true, serverUrl: normalized };
  } catch (error) {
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

ipcMain.on('dragon-client:get-ui-version', (event) => {
  event.returnValue = frameAllowed(event) && uiUpdater ? uiUpdater.infoJson() : '{}';
});

ipcMain.on('dragon-client:check-ui-update', (event, manual) => {
  if (!frameAllowed(event)) return;
  void checkUiUpdate(Boolean(manual));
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

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: 'DragonClient',
    autoHideMenuBar: true,
    backgroundColor: '#f2f3f5',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url, APP_URL);
      const targetKey = originKey(target.href);
      if (targetKey === serverOrigin || targetKey === APP_ORIGIN) {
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

  mainWindow.on('closed', () => {
    mainWindow = null;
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
            label: '服务器设置…',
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
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    // 自用客户端：不校验 HTTPS 证书，支持自签名、IP 和域名不匹配。
    // 外部链接会交给系统浏览器，不在客户端内打开。
    session.defaultSession.setCertificateVerifyProc((_request, callback) => {
      callback(0);
    });

    await fsp.mkdir(client.CLIPBOARD_ROOT, { recursive: true }).catch(() => {});

    uiUpdater = new UiUpdater({
      appDir: __dirname,
      userData: app.getPath('userData'),
      getServerOrigin: () => serverOrigin,
    });
    uiUpdater.prepare();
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

    void client.cleanupOldClipboardRoots();
    buildMenu();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('will-quit', () => {
    openWith.close();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
