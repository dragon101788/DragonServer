'use strict';

// 验证「正在准备文件」阶段可以取消：下载慢文件时取消后请求中止、临时文件清理。
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createOpenWith } = require('../open-with.js');

async function main() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'dragon-open-with-'));
  let closed = false;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '50000000' });
    const chunk = Buffer.alloc(64 * 1024, 1);
    let sent = 0;
    const timer = setInterval(() => {
      if (closed || sent >= 50000000) {
        clearInterval(timer);
        res.end();
        return;
      }
      const ok = res.write(chunk);
      sent += chunk.length;
      if (!ok) res.once('drain', () => {});
    }, 15);
    req.on('close', () => clearInterval(timer));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const openWith = createOpenWith({
    userData,
    getServerOrigin: () => `http://127.0.0.1:${port}`,
    shell: { openPath: async () => '' },
  });

  const started = Date.now();
  const task = openWith.open({
    token: 'test',
    webdavPath: '/big.bin',
    mode: 'default',
    onProgress: () => {},
  });

  await new Promise((resolve) => setTimeout(resolve, 1200));
  const canceled = openWith.cancel();
  const result = await task;
  const elapsed = Date.now() - started;
  closed = true;
  server.close();

  const cacheDir = path.join(userData, 'open-cache');
  const leftovers = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
  console.log('cancel returned:', canceled);
  console.log('result:', JSON.stringify(result));
  console.log('elapsed ms:', elapsed);
  console.log('leftover cache files:', leftovers);

  const ok = canceled === true
    && result.ok === false
    && result.canceled === true
    && !leftovers.some((name) => name.endsWith('.part'));
  fs.rmSync(userData, { recursive: true, force: true });
  if (!ok) {
    process.exitCode = 1;
    console.log('OPEN WITH CANCEL SMOKE FAIL');
    return;
  }
  console.log('OPEN WITH CANCEL SMOKE OK');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
