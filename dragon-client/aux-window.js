'use strict';

// 通用辅助窗口（浮窗 / 小窗）管理器。
//
// 目标：以后新增独立小窗功能（画中画、桌面歌词/音乐小窗、图片/文档浮窗、聊天小窗等）
// 只需前端热更新新增一个 ?xxx=1 路由页面，通过 window.dragonDesktop.openAuxWindow /
// updateAuxWindow / getAuxWindowInfo / onAuxWindowData / onAuxWindowClosed 与主窗口
// 通信（跨窗口高频同步可直接用同源 BroadcastChannel），不再需要修改主进程打包发版。
//
// 安全约束：
// - 只有主窗口可以创建 / 更新 / 关闭辅助窗口；
// - 窗口只加载 dragon://ui/ 前端资源，禁止打开新窗口与跨源导航；
// - 窗口选项与载荷数据均做白名单与大小限制。

const MAX_DATA_BYTES = 1024 * 1024;
const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const QUERY_KEY_RE = /^[a-zA-Z0-9_-]{1,40}$/;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeQuery(query) {
  if (!query || typeof query !== 'object' || Array.isArray(query)) return '';
  const params = new URLSearchParams();
  let count = 0;
  for (const [key, value] of Object.entries(query)) {
    if (count >= 16) break;
    if (!QUERY_KEY_RE.test(key)) continue;
    if (
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    ) {
      continue;
    }
    const text = String(value);
    if (text.length > 512) continue;
    params.set(key, text);
    count += 1;
  }
  return params.toString();
}

function normalizeData(data) {
  if (data === undefined) return { provided: false, value: null };
  let json;
  try {
    json = JSON.stringify(data);
  } catch {
    return { provided: true, error: '画中画数据无法序列化' };
  }
  if (typeof json !== 'string') return { provided: true, error: '辅助窗口数据无效' };
  if (Buffer.byteLength(json, 'utf8') > MAX_DATA_BYTES) {
    return { provided: true, error: '辅助窗口数据过大' };
  }
  // 存入深拷贝，避免渲染进程后续修改影响主进程缓存。
  return { provided: true, value: JSON.parse(json) };
}

function normalizeTitle(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const text = value.trim().slice(0, 200);
  return text || fallback;
}

function createAuxWindows({
  BrowserWindow,
  ipcMain,
  preloadPath,
  getMainWindow,
  getAppUrl,
  getAppOrigin,
  originKey,
}) {
  const entries = new Map(); // id -> entry
  let topMostTimer = null;

  function mainWindow() {
    const win = getMainWindow();
    return win && !win.isDestroyed() ? win : null;
  }

  function isMainSender(event) {
    const main = mainWindow();
    return Boolean(main && event.sender === main.webContents);
  }

  function entryForSender(event) {
    for (const entry of entries.values()) {
      if (entry.win.isDestroyed()) continue;
      if (entry.win.webContents === event.sender) return entry;
    }
    return null;
  }

  function raiseEntry(entry) {
    const win = entry.win;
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

  function raiseAllTopMost() {
    const main = mainWindow();
    if (!main || !main.isFocused()) return;
    for (const entry of entries.values()) {
      if (entry.alwaysOnTop && !entry.win.isDestroyed()) raiseEntry(entry);
    }
  }

  function hasTopMostEntry() {
    for (const entry of entries.values()) {
      if (entry.alwaysOnTop && !entry.win.isDestroyed()) return true;
    }
    return false;
  }

  function stopTopMostTimer() {
    if (!topMostTimer) return;
    clearInterval(topMostTimer);
    topMostTimer = null;
  }

  function syncTopMostTimer() {
    if (!hasTopMostEntry()) {
      stopTopMostTimer();
      return;
    }
    if (topMostTimer) return;
    topMostTimer = setInterval(() => {
      if (!hasTopMostEntry()) {
        stopTopMostTimer();
        return;
      }
      const main = mainWindow();
      const mainFocused = Boolean(main && main.isFocused());
      for (const entry of entries.values()) {
        const win = entry.win;
        if (!entry.alwaysOnTop || win.isDestroyed()) continue;
        try {
          if (!win.isAlwaysOnTop()) raiseEntry(entry);
          else if (mainFocused) win.moveTop();
        } catch {
          /* 窗口可能正在关闭 */
        }
      }
    }, 800);
    if (typeof topMostTimer.unref === 'function') topMostTimer.unref();
  }

  function attachWindowEvents(entry) {
    const { win } = entry;
    const onShowOrFullscreen = () => {
      if (entry.alwaysOnTop) raiseEntry(entry);
    };
    win.on('show', onShowOrFullscreen);
    win.on('restore', onShowOrFullscreen);
    win.on('enter-full-screen', onShowOrFullscreen);
    win.on('leave-full-screen', onShowOrFullscreen);
    win.on('blur', () => {
      const main = mainWindow();
      if (entry.alwaysOnTop && main && main.isFocused()) raiseEntry(entry);
    });
    win.on('closed', () => {
      if (entries.get(entry.id) === entry) entries.delete(entry.id);
      syncTopMostTimer();
      const owner = entry.owner;
      if (owner && !owner.isDestroyed()) {
        // 留一点时间让浮窗 beforeunload 里的 BroadcastChannel 状态先送达主窗口。
        setTimeout(() => {
          try {
            if (!owner.isDestroyed()) {
              owner.send('dragon-client:aux-window:closed', { id: entry.id });
            }
          } catch {
            /* 主窗口已销毁 */
          }
        }, 120);
      }
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (navEvent, url) => {
      if (originKey(url) !== getAppOrigin()) navEvent.preventDefault();
    });
  }

  function closeEntry(entry) {
    if (!entry || !entry.win || entry.win.isDestroyed()) return;
    try {
      entry.win.close();
    } catch {
      /* 窗口可能正在关闭 */
    }
  }

  ipcMain.handle('dragon-client:aux-window:open', async (event, options) => {
    if (!isMainSender(event)) return { ok: false, error: 'forbidden' };
    if (!options || typeof options !== 'object') {
      return { ok: false, error: '无效的窗口参数' };
    }
    const id = typeof options.id === 'string' ? options.id.trim() : '';
    if (!ID_RE.test(id)) return { ok: false, error: '无效的窗口标识' };

    const title = normalizeTitle(options.title, 'DragonClient');
    const dataResult = normalizeData(options.data);
    if (dataResult.error) return { ok: false, error: dataResult.error };

    const main = mainWindow();
    const existing = entries.get(id);
    if (existing && !existing.win.isDestroyed()) {
      if (dataResult.provided) {
        existing.data = dataResult.value;
        try {
          existing.win.webContents.send('dragon-client:aux-window:data', existing.data);
        } catch {
          /* 窗口可能正在关闭 */
        }
      }
      if (typeof options.title === 'string') {
        existing.title = title;
        try {
          existing.win.setTitle(title);
        } catch {
          /* 窗口可能正在关闭 */
        }
      }
      if (typeof options.alwaysOnTop === 'boolean') {
        existing.alwaysOnTop = options.alwaysOnTop;
        try {
          if (existing.alwaysOnTop) raiseEntry(existing);
          else existing.win.setAlwaysOnTop(false);
        } catch {
          /* 窗口可能正在关闭 */
        }
        syncTopMostTimer();
      }
      existing.win.show();
      existing.win.focus();
      if (existing.alwaysOnTop) raiseEntry(existing);
      return { ok: true, reused: true, id };
    }

    const width = clampInt(options.width, 480, 200, 4096);
    const height = clampInt(options.height, 320, 140, 4096);
    const minWidth = clampInt(options.minWidth, 260, 120, width);
    const minHeight = clampInt(options.minHeight, 160, 100, height);
    const alwaysOnTop = options.alwaysOnTop === true;
    const frame = options.frame === true;
    const resizable = options.resizable !== false;
    const minimizable = options.minimizable === true;
    const maximizable = options.maximizable === true;
    const skipTaskbar = options.skipTaskbar === true;
    const fullscreenable = options.fullscreenable !== false;
    const backgroundColor =
      typeof options.backgroundColor === 'string' &&
      /^#[0-9a-fA-F]{6}$/.test(options.backgroundColor)
        ? options.backgroundColor
        : '#ffffff';

    const win = new BrowserWindow({
      width,
      height,
      minWidth,
      minHeight,
      title,
      frame,
      thickFrame: true,
      resizable,
      minimizable,
      maximizable,
      fullscreenable,
      skipTaskbar,
      alwaysOnTop,
      backgroundColor,
      show: false,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    const entry = {
      id,
      win,
      owner: main ? main.webContents : event.sender,
      data: dataResult.provided ? dataResult.value : null,
      title,
      alwaysOnTop,
    };
    entries.set(id, entry);
    attachWindowEvents(entry);
    if (alwaysOnTop) {
      raiseEntry(entry);
      syncTopMostTimer();
    }
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      win.show();
      win.focus();
      if (entry.alwaysOnTop) raiseEntry(entry);
    });

    const query = normalizeQuery(options.query);
    const appUrl = getAppUrl();
    let targetUrl;
    try {
      targetUrl = new URL(appUrl);
      if (query) targetUrl.search = query;
    } catch {
      if (!win.isDestroyed()) win.destroy();
      entries.delete(id);
      syncTopMostTimer();
      return { ok: false, error: '无效的应用地址' };
    }
    try {
      await win.loadURL(targetUrl.href);
      return { ok: true, id };
    } catch {
      if (!win.isDestroyed()) win.destroy();
      if (entries.get(id) === entry) entries.delete(id);
      syncTopMostTimer();
      return { ok: false, error: '打开辅助窗口失败' };
    }
  });

  ipcMain.handle('dragon-client:aux-window:update', (event, payload) => {
    const id = payload && typeof payload === 'object' ? payload.id : '';
    const patch = payload && typeof payload === 'object' ? payload.patch : null;
    const entry = entries.get(id);
    if (!entry || entry.win.isDestroyed()) return { ok: false, error: 'not-open' };
    const fromOwner = isMainSender(event);
    const fromWindow = entry.win.webContents === event.sender;
    if (!fromOwner && !fromWindow) return { ok: false, error: 'forbidden' };
    if (!patch || typeof patch !== 'object') return { ok: false, error: '无效的更新参数' };

    let dataToPush;
    let hasData = false;
    if (Object.prototype.hasOwnProperty.call(patch, 'data')) {
      const dataResult = normalizeData(patch.data);
      if (dataResult.error) return { ok: false, error: dataResult.error };
      entry.data = dataResult.value;
      dataToPush = entry.data;
      hasData = true;
    }
    if (typeof patch.title === 'string') {
      entry.title = normalizeTitle(patch.title, entry.title);
      try {
        entry.win.setTitle(entry.title);
      } catch {
        /* 窗口可能正在关闭 */
      }
    }
    if (typeof patch.alwaysOnTop === 'boolean') {
      entry.alwaysOnTop = patch.alwaysOnTop;
      try {
        if (entry.alwaysOnTop) raiseEntry(entry);
        else entry.win.setAlwaysOnTop(false);
      } catch {
        /* 窗口可能正在关闭 */
      }
      syncTopMostTimer();
    }
    if (hasData && !fromWindow) {
      try {
        entry.win.webContents.send('dragon-client:aux-window:data', dataToPush);
      } catch {
        return { ok: false, error: '辅助窗口不可用' };
      }
    }
    return { ok: true };
  });

  ipcMain.handle('dragon-client:aux-window:info', (event) => {
    const entry = entryForSender(event);
    if (!entry) return null;
    return {
      id: entry.id,
      title: entry.title,
      data: entry.data,
    };
  });

  ipcMain.handle('dragon-client:aux-window:close', (event, id) => {
    const entry = entries.get(id);
    if (!entry || entry.win.isDestroyed()) return { ok: true };
    const fromOwner = isMainSender(event);
    const fromWindow = entry.win.webContents === event.sender;
    if (!fromOwner && !fromWindow) return { ok: false, error: 'forbidden' };
    closeEntry(entry);
    return { ok: true };
  });

  ipcMain.handle('dragon-client:aux-window:focus', (event, id) => {
    if (!isMainSender(event)) return { ok: false, error: 'forbidden' };
    const entry = entries.get(id);
    if (!entry || entry.win.isDestroyed()) return { ok: false, error: 'not-open' };
    entry.win.show();
    entry.win.focus();
    if (entry.alwaysOnTop) raiseEntry(entry);
    return { ok: true };
  });

  ipcMain.handle('dragon-client:aux-window:list', (event) => {
    if (!isMainSender(event)) return { ok: false, error: 'forbidden', windows: [] };
    const windows = [];
    for (const entry of entries.values()) {
      if (entry.win.isDestroyed()) continue;
      windows.push({
        id: entry.id,
        title: entry.title,
        alwaysOnTop: entry.alwaysOnTop,
        visible: entry.win.isVisible(),
        focused: entry.win.isFocused(),
      });
    }
    return { ok: true, windows };
  });

  // 主窗口获得焦点/恢复/最大化/全屏时，把置顶辅助窗口重新顶到最上层。
  function bindMainWindow(win) {
    if (!win || win.isDestroyed()) return;
    for (const eventName of [
      'focus',
      'show',
      'restore',
      'maximize',
      'unmaximize',
      'enter-full-screen',
      'leave-full-screen',
    ]) {
      win.on(eventName, raiseAllTopMost);
    }
  }

  function closeAll() {
    stopTopMostTimer();
    const list = Array.from(entries.values());
    entries.clear();
    for (const entry of list) {
      try {
        if (!entry.win.isDestroyed()) entry.win.destroy();
      } catch {
        /* 窗口可能已销毁 */
      }
    }
  }

  return {
    bindMainWindow,
    closeAll,
    /** 当前已打开的辅助窗口 id 列表（主进程内部使用）。 */
    ids: () => Array.from(entries.keys()),
  };
}

module.exports = { createAuxWindows };
