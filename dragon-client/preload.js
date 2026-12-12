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
});

contextBridge.exposeInMainWorld('dragonClientError', {
  retry: () => ipcRenderer.send('dragon-client:error:retry'),
  openSettings: () => ipcRenderer.send('dragon-client:error:open-settings'),
});
