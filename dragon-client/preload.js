'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// 只暴露“复制/粘贴系统文件”两个动作；下载、上传、路径校验都在主进程完成。
contextBridge.exposeInMainWorld('dragonDesktop', {
  isDesktop: true,
  copyFiles: (entries, token, apiBase) =>
    ipcRenderer.invoke('dragon-client:copy-files', entries, token, apiBase),
  pasteFiles: (target, token, apiBase) =>
    ipcRenderer.invoke('dragon-client:paste-files', target, token, apiBase),
  openSettings: () => ipcRenderer.send('dragon-client:open-settings'),
  getApiBaseUrl: () => ipcRenderer.sendSync('dragon-client:get-api-base'),
  getPublicUrl: () => ipcRenderer.sendSync('dragon-client:get-public-url'),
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
  syncAuthToken: (token) => ipcRenderer.send('dragon-client:sync-auth', token),
  clearAuthToken: () => ipcRenderer.send('dragon-client:clear-auth'),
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
});

contextBridge.exposeInMainWorld('dragonClientError', {
  retry: () => ipcRenderer.send('dragon-client:error:retry'),
  openSettings: () => ipcRenderer.send('dragon-client:error:open-settings'),
});
