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
