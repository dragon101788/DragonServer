'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// 只暴露“复制/粘贴系统文件”两个动作；下载、上传、路径校验都在主进程完成。
contextBridge.exposeInMainWorld('dragonDesktop', {
  isDesktop: true,
  // 桥接 API 版本：前端可据此判断客户端是否具备某批通用能力（旧客户端为 undefined）。
  // 4：新增 AI 本机工具执行通道 aiTool（只读诊断 / 后续高权限能力）。
  apiVersion: 4,
  // 客户端 AI 本机工具：由 8805 推理后下发，主进程执行诊断/文件/命令/注册表/提权能力。
  aiTool: (tool, args) => ipcRenderer.invoke('dragon-client:ai-tool', tool, args),
  // 远程设备流式预览：主进程 dragon-local://remote-stream 协议请求，由渲染进程经 P2P 隧道读取。
  remoteStream: {
    onRequest: (handler) => {
      ipcRenderer.removeAllListeners('dragon-client:remote-stream:request');
      ipcRenderer.on('dragon-client:remote-stream:request', (_event, request) => {
        Promise.resolve()
          .then(() => handler(request))
          .then(
            (reply) => {
              ipcRenderer.send('dragon-client:remote-stream:response', {
                ...(reply && typeof reply === 'object' ? reply : {}),
                id: request.id,
              });
            },
            (error) => {
              ipcRenderer.send('dragon-client:remote-stream:response', {
                id: request.id,
                ok: false,
                error: String((error && error.message) || error),
              });
            },
          );
      });
    },
  },
  copyFiles: (entries, token, apiBase) =>
    ipcRenderer.invoke('dragon-client:copy-files', entries, token, apiBase),
  pasteFiles: (target, token, apiBase) =>
    ipcRenderer.invoke('dragon-client:paste-files', target, token, apiBase),
  openSettings: () => ipcRenderer.send('dragon-client:open-settings'),
  getServerUrl: () => ipcRenderer.sendSync('dragon-client:get-server-url'),
  getDefaultServerUrl: () => ipcRenderer.sendSync('dragon-client:get-default-server-url'),
  saveServerUrl: (url) => ipcRenderer.invoke('dragon-client:save-server-url', url),
  getClientSettings: () => ipcRenderer.invoke('dragon-client:client-settings:get'),
  saveClientSettings: (patch) =>
    ipcRenderer.invoke('dragon-client:client-settings:save', patch),
  // 自绘标题栏窗口按钮（仅主窗口无边框时使用）。
  minimizeWindow: () => ipcRenderer.send('dragon-client:window:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.send('dragon-client:window:toggle-maximize'),
  closeWindow: () => ipcRenderer.send('dragon-client:window:close'),
  isWindowMaximized: () => ipcRenderer.sendSync('dragon-client:window:is-maximized') === true,
  onWindowState: (callback) => {
    ipcRenderer.on('dragon-client:window-state', (_event, state) => {
      try {
        callback(state);
      } catch {
        /* 渲染进程异常不影响窗口控制 */
      }
    });
  },
  offWindowState: () => ipcRenderer.removeAllListeners('dragon-client:window-state'),
  getApiBaseUrl: () => ipcRenderer.sendSync('dragon-client:get-api-base'),
  getPublicUrl: () => ipcRenderer.sendSync('dragon-client:get-public-url'),
  getDeviceName: () => ipcRenderer.sendSync('dragon-client:get-device-name'),
  getUiVersion: () => ipcRenderer.sendSync('dragon-client:get-ui-version'),
  checkUiUpdate: (manual) => ipcRenderer.send('dragon-client:check-ui-update', Boolean(manual)),
  onUiUpdateResult: (callback) => {
    ipcRenderer.on('dragon-client:ui-update-result', (_event, status, manual) => {
      try {
        callback(status, manual);
      } catch {
        /* 渲染进程异常不影响更新 */
      }
    });
  },
  offUiUpdateResult: () => ipcRenderer.removeAllListeners('dragon-client:ui-update-result'),
  checkUpdates: (manual) => ipcRenderer.send('dragon-client:check-updates', Boolean(manual)),
  onUpdateProgress: (callback) => {
    ipcRenderer.on('dragon-client:update-progress', (_event, info) => {
      try {
        callback(info);
      } catch {
        /* 渲染进程异常不影响更新 */
      }
    });
  },
  offUpdateProgress: () => ipcRenderer.removeAllListeners('dragon-client:update-progress'),
  onUpdateResult: (callback) => {
    ipcRenderer.on('dragon-client:update-result', (_event, result) => {
      try {
        callback(result);
      } catch {
        /* 渲染进程异常不影响更新 */
      }
    });
  },
  offUpdateResult: () => ipcRenderer.removeAllListeners('dragon-client:update-result'),
  downloadUpdate: () => ipcRenderer.invoke('dragon-client:download-update'),
  cancelDownloadUpdate: () => ipcRenderer.send('dragon-client:cancel-download-update'),
  openDownloadsFolder: () => ipcRenderer.invoke('dragon-client:open-downloads-folder'),
  // 主窗口下载：进度推送与取消（右下角下载队列）。
  listDownloads: () => ipcRenderer.invoke('dragon-client:downloads:list'),
  onDownloadTask: (callback) => {
    ipcRenderer.removeAllListeners('dragon-client:download-task');
    ipcRenderer.on('dragon-client:download-task', (_event, task) => {
      try {
        callback(task);
      } catch {
        /* 渲染进程异常不影响下载 */
      }
    });
  },
  offDownloadTask: () => ipcRenderer.removeAllListeners('dragon-client:download-task'),
  cancelDownload: (id) => ipcRenderer.send('dragon-client:download-cancel', id),
  openDownload: (id) => ipcRenderer.invoke('dragon-client:downloads:open', id),
  showDownloadInFolder: (id) =>
    ipcRenderer.invoke('dragon-client:downloads:show-in-folder', id),
  onCopyFilesProgress: (callback) => {
    ipcRenderer.on('dragon-client:copy-files-progress', (_event, info) => {
      try {
        callback(info);
      } catch {
        /* 渲染进程异常不影响复制 */
      }
    });
  },
  offCopyFilesProgress: () => ipcRenderer.removeAllListeners('dragon-client:copy-files-progress'),
  cancelCopyFiles: () => ipcRenderer.send('dragon-client:cancel-copy-files'),
  onPasteFilesProgress: (callback) => {
    ipcRenderer.on('dragon-client:paste-files-progress', (_event, info) => {
      try {
        callback(info);
      } catch {
        /* 渲染进程异常不影响粘贴 */
      }
    });
  },
  offPasteFilesProgress: () => ipcRenderer.removeAllListeners('dragon-client:paste-files-progress'),
  cancelPasteFiles: () => ipcRenderer.send('dragon-client:cancel-paste-files'),
  openInstallFolder: () => ipcRenderer.invoke('dragon-client:open-install-folder'),
  quitApp: () => ipcRenderer.send('dragon-client:quit-app'),
  syncAuthToken: (token) => ipcRenderer.send('dragon-client:sync-auth', token),
  clearAuthToken: () => ipcRenderer.send('dragon-client:clear-auth'),
  // 视频画中画浮窗：主窗口开/关浮窗，浮窗读取载荷并通知关闭。
  openVideoPip: (payload) => ipcRenderer.invoke('dragon-client:video-pip:open', payload),
  getVideoPipPayload: () => ipcRenderer.invoke('dragon-client:video-pip:get'),
  updateVideoPip: (payload) => ipcRenderer.invoke('dragon-client:video-pip:update', payload),
  closeVideoPip: () => ipcRenderer.invoke('dragon-client:video-pip:close'),
  onVideoPipPayload: (callback) => {
    ipcRenderer.removeAllListeners('dragon-client:video-pip:payload');
    ipcRenderer.on('dragon-client:video-pip:payload', (_event, payload) => {
      try {
        callback(payload);
      } catch {
        /* 渲染进程异常不影响浮窗换片 */
      }
    });
  },
  offVideoPipPayload: () => ipcRenderer.removeAllListeners('dragon-client:video-pip:payload'),
  onVideoPipClosed: (callback) => {
    ipcRenderer.removeAllListeners('dragon-client:video-pip:closed');
    ipcRenderer.on('dragon-client:video-pip:closed', () => {
      try {
        callback();
      } catch {
        /* 渲染进程异常不影响浮窗关闭 */
      }
    });
  },
  offVideoPipClosed: () => ipcRenderer.removeAllListeners('dragon-client:video-pip:closed'),
  // 画中画浮窗：按视频分辨率适配窗口比例；切换系统全屏。
  fitVideoPipWindow: (width, height) =>
    ipcRenderer.invoke('dragon-client:video-pip:fit', { width, height }),
  setVideoPipFullscreen: (flag) =>
    ipcRenderer.invoke('dragon-client:video-pip:set-fullscreen', Boolean(flag)),
  // 通用辅助窗口（浮窗/小窗）：前端新增 ?xxx=1 路由页面即可，无需再改主进程。
  // options: { id, query, data, title, width, height, minWidth, minHeight,
  //   resizable, frame, alwaysOnTop, minimizable, maximizable, skipTaskbar, backgroundColor }
  openAuxWindow: (options) => ipcRenderer.invoke('dragon-client:aux-window:open', options),
  updateAuxWindow: (id, patch) => ipcRenderer.invoke('dragon-client:aux-window:update', { id, patch }),
  closeAuxWindow: (id) => ipcRenderer.invoke('dragon-client:aux-window:close', id),
  focusAuxWindow: (id) => ipcRenderer.invoke('dragon-client:aux-window:focus', id),
  listAuxWindows: () => ipcRenderer.invoke('dragon-client:aux-window:list'),
  getAuxWindowInfo: () => ipcRenderer.invoke('dragon-client:aux-window:info'),
  onAuxWindowData: (callback) => {
    ipcRenderer.removeAllListeners('dragon-client:aux-window:data');
    ipcRenderer.on('dragon-client:aux-window:data', (_event, data) => {
      try {
        callback(data);
      } catch {
        /* 渲染进程异常不影响浮窗 */
      }
    });
  },
  offAuxWindowData: () => ipcRenderer.removeAllListeners('dragon-client:aux-window:data'),
  onAuxWindowClosed: (callback) => {
    ipcRenderer.removeAllListeners('dragon-client:aux-window:closed');
    ipcRenderer.on('dragon-client:aux-window:closed', (_event, info) => {
      try {
        callback(info);
      } catch {
        /* 渲染进程异常不影响浮窗关闭 */
      }
    });
  },
  offAuxWindowClosed: () => ipcRenderer.removeAllListeners('dragon-client:aux-window:closed'),
  setMainWindowAlwaysOnTop: (flag) =>
    ipcRenderer.invoke('dragon-client:main-window:always-on-top', Boolean(flag)),
  // 通用系统集成：外部链接、资源管理器定位、默认应用打开、系统通知、文件对话框。
  openExternal: (url) => ipcRenderer.invoke('dragon-client:system:open-external', url),
  showItemInFolder: (fullPath) =>
    ipcRenderer.invoke('dragon-client:system:show-item-in-folder', fullPath),
  openPath: (targetPath) => ipcRenderer.invoke('dragon-client:system:open-path', targetPath),
  notify: (payload) => ipcRenderer.invoke('dragon-client:system:notify', payload),
  showOpenDialog: (options) => ipcRenderer.invoke('dragon-client:dialog:open', options),
  showSaveDialog: (options) => ipcRenderer.invoke('dragon-client:dialog:save', options),
  listOpenWithApps: (extension) =>
    ipcRenderer.invoke('dragon-client:open-with:list', { extension }),
  getOpenWithPrefs: () => ipcRenderer.sendSync('dragon-client:open-with:prefs'),
  openWith: (payload) => ipcRenderer.invoke('dragon-client:open-with', payload),
  cancelOpenWith: () => ipcRenderer.invoke('dragon-client:open-with:cancel'),
  forgetOpenWith: (extension) =>
    ipcRenderer.invoke('dragon-client:open-with:forget', { extension }),
  onOpenWithProgress: (callback) => {
    ipcRenderer.on('dragon-client:open-with-progress', (_event, info) => {
      try {
        callback(info);
      } catch {
        /* 渲染进程异常不影响打开流程 */
      }
    });
  },
  offOpenWithProgress: () => ipcRenderer.removeAllListeners('dragon-client:open-with-progress'),
  // 拖出文件到系统；拖回窗口时用 pathsForFiles + resolveDragOut 反查云盘条目。
  dragOut: (entries, token, apiBase) =>
    ipcRenderer.invoke('dragon-client:drag-out', { entries, token, apiBase }),
  startDragOut: () => ipcRenderer.invoke('dragon-client:drag-out:start'),
  cancelDragOut: () => ipcRenderer.invoke('dragon-client:drag-out:cancel'),
  resolveDragOut: (paths) => ipcRenderer.invoke('dragon-client:drag-out:resolve', paths),
  pathsForFiles: (files) => {
    const list = Array.from(files || []);
    return list
      .map((file) => {
        try {
          return webUtils.getPathForFile(file);
        } catch {
          return '';
        }
      })
      .filter(Boolean);
  },
  onDragOutProgress: (callback) => {
    ipcRenderer.on('dragon-client:drag-out-progress', (_event, info) => {
      try {
        callback(info);
      } catch {
        /* 渲染进程异常不影响拖拽 */
      }
    });
  },
  offDragOutProgress: () => ipcRenderer.removeAllListeners('dragon-client:drag-out-progress'),
  // 本机目录：只在本机文件模块可用的平台暴露，前端据此决定是否显示“此电脑”。
  localFs: process.platform === 'win32'
    ? {
        roots: () => ipcRenderer.invoke('dragon-client:local:roots'),
        list: (nativePath) => ipcRenderer.invoke('dragon-client:local:list', nativePath),
        stat: (nativePath) => ipcRenderer.invoke('dragon-client:local:stat', nativePath),
        thumb: (nativePath, size) =>
          ipcRenderer.invoke('dragon-client:local:thumb', nativePath, size),
        search: (nativePath, query) =>
          ipcRenderer.invoke('dragon-client:local:search', nativePath, query),
        mkdir: (nativePath) => ipcRenderer.invoke('dragon-client:local:mkdir', nativePath),
        read: (nativePath, offset, length) =>
          ipcRenderer.invoke('dragon-client:local:read', nativePath, offset, length),
        write: (nativePath, offset, data) =>
          ipcRenderer.invoke('dragon-client:local:write', nativePath, offset, data),
        rename: (nativePath, newName) =>
          ipcRenderer.invoke('dragon-client:local:rename', nativePath, newName),
        remove: (nativePath, permanent) =>
          ipcRenderer.invoke('dragon-client:local:delete', nativePath, Boolean(permanent)),
        move: (nativePath, target) =>
          ipcRenderer.invoke('dragon-client:local:move', nativePath, target),
        replace: (nativePath, target) =>
          ipcRenderer.invoke('dragon-client:local:replace', nativePath, target),
        copy: (nativePath, target, overwrite) =>
          ipcRenderer.invoke('dragon-client:local:copy', nativePath, target, Boolean(overwrite)),
        open: (nativePath) => ipcRenderer.invoke('dragon-client:local:open', nativePath),
        chooseDirectory: () => ipcRenderer.invoke('dragon-client:local:choose-directory'),
        startDrag: (nativePaths) =>
          ipcRenderer.invoke('dragon-client:local:drag:start', nativePaths),
        reveal: (nativePath) => ipcRenderer.invoke('dragon-client:local:reveal', nativePath),
        listNetwork: () => ipcRenderer.invoke('dragon-client:local:network:list'),
        addNetwork: (networkPath, label) =>
          ipcRenderer.invoke('dragon-client:local:network:add', networkPath, label),
        removeNetwork: (networkPath) =>
          ipcRenderer.invoke('dragon-client:local:network:remove', networkPath),
      }
    : undefined,
});

contextBridge.exposeInMainWorld('dragonClientError', {
  retry: () => ipcRenderer.send('dragon-client:error:retry'),
  openSettings: () => ipcRenderer.send('dragon-client:error:open-settings'),
});
