'use strict';

const { app, BrowserWindow, Tray, Menu, nativeImage, dialog, shell, Notification } = require('electron');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const PORT = Number(process.env.LAUNCHER_PORT || 8804);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const ICON_PATH = path.join(__dirname, 'assets', 'icon.ico');
const childWindows = new Set();

function childWindowOptions(targetUrl) {
  let isLocal = false;
  try {
    isLocal = new URL(targetUrl, BASE_URL).origin === new URL(BASE_URL).origin;
  } catch (_) {
    isLocal = false;
  }
  const options = {
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    icon: ICON_PATH,
    autoHideMenuBar: true,
    backgroundColor: '#f2f3f5',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
  // 外部网页使用独立会话，避免与启动器共享 127.0.0.1 的登录 cookie。
  if (!isLocal) {
    options.webPreferences.partition = 'persist:dragon-web';
  }
  return options;
}

function isHttpUrl(url) {
  return url.protocol === 'http:' || url.protocol === 'https:';
}

function handleWindowOpen(rawUrl) {
  try {
    const target = new URL(rawUrl, BASE_URL);
    if (isHttpUrl(target)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: childWindowOptions(target.href),
      };
    }
    if (target.protocol === 'mailto:' || target.protocol === 'tel:') {
      shell.openExternal(target.href);
    }
  } catch (err) {
    console.error('[launcher-ui] 处理新窗口失败:', err);
  }
  return { action: 'deny' };
}

function createChildWindow(rawUrl) {
  const target = new URL(rawUrl, BASE_URL);
  const options = childWindowOptions(target.href);
  options.show = false;
  const child = new BrowserWindow(options);
  child.setMenuBarVisibility(false);
  child.once('ready-to-show', () => child.show());
  child.loadURL(target.href);
  childWindows.add(child);
  child.on('closed', () => childWindows.delete(child));
  return child;
}

app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => handleWindowOpen(url));
  contents.on('will-navigate', (event, rawUrl) => {
    let target;
    try {
      target = new URL(rawUrl, BASE_URL);
    } catch (_) {
      event.preventDefault();
      return;
    }
    const mainContents = mainWindow && mainWindow.webContents;
    if (contents === mainContents) {
      if (target.href === contents.getURL()) return;
      if (target.origin === new URL(BASE_URL).origin
          && (target.pathname === '/' || target.pathname === '/index.html')) {
        return;
      }
      event.preventDefault();
      if (isHttpUrl(target)) {
        createChildWindow(target.href);
      } else if (target.protocol === 'mailto:' || target.protocol === 'tel:') {
        shell.openExternal(target.href);
      }
      return;
    }
    // 子窗口允许在自身窗口内继续浏览 http(s)，其余协议一律拦截。
    if (!isHttpUrl(target) && target.protocol !== 'about:') {
      event.preventDefault();
    }
  });
});

// 开机自启/远程桌面会话里 GPU 初始化可能失败，导致窗口白屏；改用软件渲染更稳定
app.disableHardwareAcceleration();

let mainWindow = null;
let tray = null;
let serviceProcess = null;
let serviceOwned = false;
let quitting = false;
let bootstrapPromise = null;
let pageRetry = 0;
let cacheCleared = false;
let serviceState = 'unknown';   // unknown | starting | up | down | restarting
let recoveryAttempts = 0;
let ensurePromise = null;
let healthTimer = null;
let healthFailures = 0;
let logFile = null;

if (process.argv.includes('--set-autostart')) {
  // 供安装/配置脚本调用：注册开机自启后立即退出
  app.whenReady().then(() => {
    const exePath = process.execPath;
    app.setLoginItemSettings({
      openAtLogin: true,
      path: exePath,
      args: ['--hidden'],
    });
    console.log(`[launcher-ui] 已设置开机自启: ${exePath}`);
    app.quit();
  });
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (event, commandLine) => {
    // 开机自启的隐藏实例不应抢着弹窗；只有用户手动打开时才显示窗口
    if (!commandLine.includes('--hidden')) showWindow();
  });
  app.on('window-all-closed', () => {
    // 常驻托盘，关闭窗口不退出
  });
  app.on('before-quit', () => {
    quitting = true;
  });
  app.whenReady().then(() => {
    bootstrapPromise = bootstrap();
    bootstrapPromise.catch((err) => log(`启动流程出错: ${err && err.stack ? err.stack : err}`));
  });
}

async function bootstrap() {
  Menu.setApplicationMenu(null);
  app.setAppUserModelId('com.dragon.dragonserver.launcher');

  // 先把托盘建起来：即使服务启动失败，用户也能从托盘重试/退出。
  createTray();

  const root = resolveProjectRoot();
  if (!fs.existsSync(path.join(root, 'LauncherApp.py'))) {
    dialog.showErrorBox(
      '找不到启动器服务脚本',
      `未找到 ${path.join(root, 'LauncherApp.py')}。\n`
      + '请把界面目录（launcher-app）放在 DragonServer 项目目录下，'
      + '或设置环境变量 LAUNCHER_ROOT 指向项目根目录。',
    );
    quitting = true;
    app.quit();
    return;
  }

  if (await isServiceUp()) {
    setServiceState('up');
    log('检测到 8804 已在运行，启动器只负责托盘');
  } else if (await ensureService()) {
    log('8804 已启动');
  } else {
    log('8804 启动失败，保留托盘等待手动重试');
    notify('DragonServer 服务未启动', '右键托盘图标选择“启动服务”重试。');
  }

  startHealthMonitor();
  if (!process.argv.includes('--hidden')) {
    createWindow();
  }
}

function createWindow() {
  if (mainWindow) {
    showWindow();
    return mainWindow;
  }

  pageRetry = 0;
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 860,
    minHeight: 560,
    icon: ICON_PATH,
    autoHideMenuBar: true,
    backgroundColor: '#f2f3f5',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  bindPageLoad(mainWindow);
  loadPage(mainWindow);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    if (readUiSettings().close_action === 'quit') {
      quitApp();
    } else {
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  // 窗口打开/导航策略统一在 app.on('web-contents-created') 中处理：
  // 所有 http(s) 页面都开 Electron 子窗口；外部页面使用独立会话。


  return mainWindow;
}

async function showWindow() {
  // 开机自启时启动流程可能还没跑完（服务尚未监听），必须等它完成再开窗口，
  // 否则 loadURL 会失败并且页面永久空白。
  await app.whenReady();
  if (bootstrapPromise) {
    try {
      await bootstrapPromise;
    } catch (_) { /* bootstrap 已记录错误 */ }
  }
  if (quitting) return;

  const win = mainWindow || createWindow();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function loadPage(win) {
  if (!win || win.isDestroyed() || quitting) return;
  // 加载失败由 did-fail-load 统一重试；这里只吞掉 Promise 拒绝，避免未捕获异常
  const load = () => win.loadURL(`${BASE_URL}/`).catch(() => {});
  if (cacheCleared) {
    load();
    return;
  }
  // 每次启动清一次 HTTP 缓存：服务端静态文件更新后（如 AccountManager.js），
  // 避免继续使用缓存里的旧前端代码。
  cacheCleared = true;
  win.webContents.session.clearCache().catch(() => {}).then(load);
}

function bindPageLoad(win) {
  win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || quitting || win.isDestroyed()) return;
    if (errorCode === -3) return; // ERR_ABORTED：被新的导航取消，不算失败
    pageRetry += 1;
    const delay = Math.min(500 * pageRetry, 5000);
    log(`页面加载失败(${errorCode} ${errorDescription})，${delay}ms 后第 ${pageRetry} 次重试`);
    setTimeout(() => loadPage(win), delay);
  });
  win.webContents.on('did-finish-load', () => {
    pageRetry = 0;
    log('界面加载完成');
  });
  win.webContents.on('render-process-gone', (event, details) => {
    log(`渲染进程退出: ${details && details.reason}`);
    if (!quitting && !win.isDestroyed()) {
      setTimeout(() => loadPage(win), 1000);
    }
  });
}

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  console.log(line.trim());
  try {
    const dir = path.join(resolveProjectRoot(), 'log');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'launcher-ui.log'), line);
  } catch (_) { /* 写日志失败不影响功能 */ }
}

function readUiSettings() {
  try {
    const file = path.join(resolveProjectRoot(), 'config', 'ui_settings.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch (_) {
    return {};
  }
}

function createTray() {
  let image = nativeImage.createFromPath(ICON_PATH);
  if (image.isEmpty()) {
    image = nativeImage.createEmpty();
  }
  tray = new Tray(image);
  tray.setToolTip('DragonServer 启动器');
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
  rebuildTrayMenu();
}

function rebuildTrayMenu() {
  if (!tray) return;
  const openAtLogin = app.getLoginItemSettings().openAtLogin;

  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示启动器', click: () => showWindow() },
    { label: '在浏览器中打开', click: () => shell.openExternal(`${BASE_URL}/`) },
    { type: 'separator' },
    { label: `服务: ${serviceStateLabel()}`, enabled: false },
    {
      label: '启动服务',
      enabled: serviceState === 'down',
      click: () => { void ensureService(); },
    },
    { label: `端口: ${PORT}`, enabled: false },
    { type: 'separator' },
    {
      label: '随 Windows 启动',
      type: 'checkbox',
      checked: openAtLogin,
      click: (item) => setAutoStart(item.checked),
    },
    { label: '打开日志目录', click: () => shell.openPath(path.join(resolveProjectRoot(), 'log')) },
    { type: 'separator' },
    { label: '退出', click: () => quitApp() },
  ]));
}

function setAutoStart(enabled) {
  app.setLoginItemSettings({
    openAtLogin: enabled,
    path: process.execPath,
    args: ['--hidden'],
  });
  rebuildTrayMenu();
}

function requestService(reqPath, { method = 'GET', timeout = 1500 } = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port: PORT, path: reqPath, method, timeout },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

async function isServiceUp() {
  return (await requestService('/api/service/info')) === 200;
}

async function waitForService(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isServiceUp()) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

function resolveProjectRoot() {
  // 1. 显式指定优先
  if (process.env.LAUNCHER_ROOT) {
    return path.resolve(process.env.LAUNCHER_ROOT);
  }
  // 2. 目录版：exe 可能在项目根目录，也可能在 launcher-app 这类子目录里
  if (app.isPackaged) {
    const exeDir = path.dirname(process.execPath);
    for (const dir of [exeDir, path.dirname(exeDir)]) {
      if (fs.existsSync(path.join(dir, 'LauncherApp.py'))) {
        return dir;
      }
    }
    return exeDir;
  }
  // 3. 开发模式：launcher-ui 的上一级目录
  return path.join(__dirname, '..');
}

function resolveServiceCommand() {
  const root = resolveProjectRoot();
  const script = path.join(root, 'LauncherApp.py');
  const venvPython = path.join(root, '.venv', 'Scripts', process.platform === 'win32' ? 'python.exe' : 'bin/python');
  const python = process.env.LAUNCHER_PYTHON
    || (fs.existsSync(venvPython) ? venvPython : (process.platform === 'win32' ? 'python' : 'python3'));

  const args = [
    '-u', script,
    '--no-tray',
    '--port', String(PORT),
    '--parent-pid', String(process.pid),
  ];

  return { command: python, args, cwd: root };
}

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(`[launcher-ui] ${message}`);
  try {
    if (!logFile) {
      const dir = path.join(resolveProjectRoot(), 'log');
      fs.mkdirSync(dir, { recursive: true });
      logFile = path.join(dir, 'launcher-ui.log');
    }
    fs.appendFileSync(logFile, `${line}\n`);
  } catch (_) { /* 日志失败不影响主流程 */ }
}

function notify(title, body) {
  try {
    if (Notification.isSupported()) {
      new Notification({ title, body, icon: ICON_PATH }).show();
    }
  } catch (_) { /* ignore */ }
}

function serviceStateLabel() {
  return {
    up: '运行中',
    down: '未运行',
    starting: '启动中…',
    restarting: '重启中…',
    unknown: '未知',
  }[serviceState] || '未知';
}

function setServiceState(state) {
  serviceState = state;
  if (tray) {
    tray.setToolTip(`DragonServer 启动器 · 服务${serviceStateLabel()}`);
    rebuildTrayMenu();
  }
}

async function ensureService() {
  if (quitting) return false;
  if (ensurePromise) return ensurePromise;

  ensurePromise = (async () => {
    if (serviceProcess && serviceProcess.exitCode !== null) {
      serviceProcess = null;
    }
    if (await isServiceUp()) {
      setServiceState('up');
      recoveryAttempts = 0;
      healthFailures = 0;
      return true;
    }

    const root = resolveProjectRoot();
    if (!fs.existsSync(path.join(root, 'LauncherApp.py'))) {
      log(`未找到 ${path.join(root, 'LauncherApp.py')}`);
      setServiceState('down');
      return false;
    }

    if (!serviceProcess) {
      // 可能是外部启动的 8804 正在启动中，先等一小会儿再决定是否拉起。
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (await isServiceUp()) {
        setServiceState('up');
        recoveryAttempts = 0;
        return true;
      }
      setServiceState(recoveryAttempts > 0 ? 'restarting' : 'starting');
      spawnService();
    }
    const ready = await waitForService(30000);
    if (ready) {
      setServiceState('up');
      recoveryAttempts = 0;
      healthFailures = 0;
      log('服务已就绪');
      return true;
    }

    if (serviceProcess) {
      killService();
    }
    setServiceState('down');
    recoveryAttempts += 1;
    log(`服务启动失败（第 ${recoveryAttempts} 次）`);
    if (recoveryAttempts < 3 && !quitting) {
      const delay = Math.min(30000, 2000 * recoveryAttempts);
      setTimeout(() => { if (!quitting) void ensureService(); }, delay);
    } else if (!quitting) {
      notify('DragonServer 服务未运行', '右键托盘图标选择“启动服务”重试。');
    }
    return false;
  })();

  try {
    return await ensurePromise;
  } finally {
    ensurePromise = null;
  }
}

function startHealthMonitor() {
  if (healthTimer) clearInterval(healthTimer);
  healthTimer = setInterval(async () => {
    if (quitting || ensurePromise) return;
    const up = await isServiceUp();
    if (up) {
      healthFailures = 0;
      if (serviceState !== 'up') setServiceState('up');
      return;
    }
    healthFailures += 1;
    // 单次超时可能只是 8804 正在忙，连续两次（约 10 秒）才判定异常。
    if (healthFailures < 2) return;
    if (serviceState === 'up' || serviceState === 'unknown') {
      log('健康检查：8804 连续不可达');
      setServiceState('down');
      setTimeout(() => { if (!quitting) void ensureService(); }, 800);
    }
  }, 5000);
}

function spawnService() {
  if (quitting) return;
  if (serviceProcess && serviceProcess.exitCode === null) return;

  const { command, args, cwd } = resolveServiceCommand();
  log(`启动服务: ${command} ${args.join(' ')}`);
  try {
    serviceProcess = spawn(command, args, {
      cwd,
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch (err) {
    serviceProcess = null;
    log(`启动服务失败: ${err}`);
    setServiceState('down');
    return;
  }
  serviceOwned = true;
  setServiceState('starting');
  if (quitting) {
    killService();
    return;
  }

  serviceProcess.on('error', (err) => {
    serviceProcess = null;
    log(`服务启动失败: ${err}`);
    setServiceState('down');
    if (!quitting) {
      setTimeout(() => { if (!quitting) void ensureService(); }, 1500);
    }
  });

  serviceProcess.on('exit', (code, signal) => {
    serviceProcess = null;
    if (quitting) return;
    log(`服务退出 code=${code} signal=${signal}`);
    setServiceState('down');
    // 关键：服务退出不再关闭启动器；保留托盘并自动重启。
    setTimeout(() => { if (!quitting) void ensureService(); }, 1500);
  });
}

function killService() {
  if (!serviceProcess) return;
  const pid = serviceProcess.pid;
  serviceProcess = null;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch (err) {
    console.error('[launcher-ui] 结束服务失败:', err);
  }
}

async function quitApp() {
  if (quitting) return;
  quitting = true;
  if (healthTimer) {
    clearInterval(healthTimer);
    healthTimer = null;
  }

  if (serviceOwned) {
    // 通知服务先停止受管程序，再退出
    await requestService('/api/service/shutdown', { method: 'POST', timeout: 3000 });
    for (let i = 0; i < 30 && serviceProcess; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    killService();
  }

  if (tray) {
    tray.destroy();
    tray = null;
  }
  app.quit();
}
