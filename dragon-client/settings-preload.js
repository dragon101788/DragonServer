'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dragonClientSettings', {
  load: () => ipcRenderer.invoke('dragon-client:settings:get'),
  save: (url) => ipcRenderer.invoke('dragon-client:settings:save', url),
  close: () => ipcRenderer.send('dragon-client:settings:close'),
});
