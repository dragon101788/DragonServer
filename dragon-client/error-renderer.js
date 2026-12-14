'use strict';

const params = new URLSearchParams(window.location.search);
const failedUrl = document.getElementById('failed-url');
failedUrl.textContent = params.get('url') || '';

document.getElementById('retry').addEventListener('click', () => {
  window.dragonClientError.retry();
});

document.getElementById('settings').addEventListener('click', () => {
  window.dragonClientError.openSettings();
});

// 无边框主窗口的窗口按钮（错误页也属于主窗口）。
const desktop = window.dragonDesktop;
const windowControls = document.getElementById('window-controls');
const maxButton = document.getElementById('win-max');
if (desktop && typeof desktop.minimizeWindow === 'function') {
  windowControls.hidden = false;
  document.getElementById('win-min').addEventListener('click', () => desktop.minimizeWindow());
  document.getElementById('win-close').addEventListener('click', () => desktop.closeWindow());
  const syncMax = () => {
    let maximized = false;
    try {
      maximized = Boolean(desktop.isWindowMaximized && desktop.isWindowMaximized());
    } catch {
      maximized = false;
    }
    maxButton.textContent = maximized ? '❐' : '□';
    const label = maximized ? '向下还原' : '最大化';
    maxButton.setAttribute('aria-label', label);
    maxButton.title = label;
  };
  maxButton.addEventListener('click', () => desktop.toggleMaximizeWindow());
  if (desktop.onWindowState) {
    desktop.onWindowState(() => syncMax());
  }
  syncMax();
} else {
  windowControls.hidden = true;
}
