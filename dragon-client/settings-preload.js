'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dragonClientSettings', {
  load: () => ipcRenderer.invoke('dragon-client:settings:get'),
  save: (url) => ipcRenderer.invoke('dragon-client:settings:save', url),
  getClientSettings: () => ipcRenderer.invoke('dragon-client:client-settings:get'),
  saveClientSettings: (patch) =>
    ipcRenderer.invoke('dragon-client:client-settings:save', patch),
  close: () => ipcRenderer.send('dragon-client:settings:close'),
});
