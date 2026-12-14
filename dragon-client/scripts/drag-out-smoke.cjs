'use strict';

// 拖出模块冒烟：下载到本地缓存、重复拖出复用缓存、拖回窗口反查条目、取消清理。
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createDragOut } = require('../drag-out');

const CONTENT = 'hello dragon drag out\n';
let hits = 0;

const server = http.createServer((req, res) => {
  hits += 1;
  if (!req.url.startsWith('/WEBDAV/')) {
    res.writeHead(404).end();
    return;
  }
  if (req.url.includes('/slow.bin')) {
    res.writeHead(200, { 'Content-Length': 1024 * 1024, 'Content-Type': 'application/octet-stream' });
    const timer = setInterval(() => {
      if (res.destroyed) {
        clearInterval(timer);
        return;
      }
      res.write(Buffer.alloc(64 * 1024));
    }, 20);
    res.on('close', () => clearInterval(timer));
    return;
  }
  res.writeHead(200, {
    'Content-Length': Buffer.byteLength(CONTENT),
    'Content-Type': 'text/plain',
  });
  res.end(CONTENT);
});

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const userData = await fsp.mkdtemp(path.join(os.tmpdir(), 'dragon-drag-out-'));
  const dragOut = createDragOut({ userData, getServerOrigin: () => origin });

  try {
    const progress = [];
    const first = await dragOut.prepare({
      token: 'test-token',
      entries: [{ path: '/docs/file.txt', name: 'file.txt', type: 'file', size: CONTENT.length }],
      onProgress: (info) => progress.push(info),
    });
    assert.equal(first.files.length, 1);
    const file = first.files[0];
    assert.equal(path.basename(file), 'file.txt');
    assert.equal(await fsp.readFile(file, 'utf8'), CONTENT);
    assert.ok(progress.some((item) => item.ready), '应发出 ready 事件');
    console.log('✓ 下载到缓存并使用原文件名');

    const resolved = dragOut.resolve([file]);
    assert.equal(resolved.entries.length, 1);
    assert.equal(resolved.entries[0].path, '/docs/file.txt');
    assert.equal(resolved.active, true);
    const other = dragOut.resolve([path.join(userData, 'elsewhere.txt')]);
    assert.equal(other.entries.length, 0);
    assert.equal(other.active, false, '成功反查后应解除拖出会话');
    console.log('✓ 拖回窗口时反查云盘条目');

    hits = 0;
    const second = await dragOut.prepare({
      token: 'test-token',
      entries: [{ path: '/docs/file.txt', name: 'file.txt', type: 'file', size: CONTENT.length }],
    });
    assert.equal(second.files[0], file);
    assert.equal(hits, 0, '大小未变时应复用缓存，不再请求服务器');
    console.log('✓ 再次拖出复用缓存');

    const slow = dragOut
      .prepare({
        token: 'test-token',
        entries: [{ path: '/docs/slow.bin', name: 'slow.bin', type: 'file', size: 1024 * 1024 }],
      })
      .then(
        () => null,
        (error) => error,
      );
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(dragOut.cancel(), true);
    const canceled = await slow;
    assert.match(String(canceled?.message || canceled), /已取消/);
    const cacheRoot = path.join(userData, 'drag-cache');
    const leftovers = [];
    const walk = async (dir) => {
      for (const name of await fsp.readdir(dir).catch(() => [])) {
        const full = path.join(dir, name);
        const info = await fsp.stat(full);
        if (info.isDirectory()) await walk(full);
        else if (name.endsWith('.part')) leftovers.push(full);
      }
    };
    await walk(cacheRoot);
    assert.deepEqual(leftovers, []);
    console.log('✓ 取消后清理临时文件');
  } finally {
    dragOut.close();
    await fsp.rm(userData, { recursive: true, force: true }).catch(() => {});
    server.close();
  }
  console.log('\nDRAG OUT SMOKE OK');
}

main().catch((error) => {
  console.error('✗', error);
  server.close();
  process.exit(1);
});
