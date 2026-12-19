'use strict';

// 客户端完整包（便携版）检查冒烟：版本比较、仅检查不下载、下载到「下载」目录并校验。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { ClientUpdater, compareVersions } = require('../client-updater');

function makeZip(files) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.from(content));
  }
  return zip.toBuffer();
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function main() {
  assert.equal(compareVersions('1.0.10', '1.0.9'), 1);
  assert.equal(compareVersions('2.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.0.9', '1.0.9'), 0);
  assert.equal(compareVersions('1.0.9', '1.0.10'), -1);
  console.log('✓ 版本号数字分段比较');

  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dragon-client-updater-'));
  const userData = path.join(tempRoot, 'userData');
  const downloadsDir = path.join(tempRoot, 'Downloads');
  await fsp.mkdir(userData, { recursive: true });

  const zipBuffer = makeZip({
    'DragonClient/DragonClient.exe': 'new-exe',
    'DragonClient/resources/app.asar': 'new-asar',
  });
  const manifest = {
    desktop: {
      version: '2.0.0',
      file: 'DragonClient-2.0.0-win-x64.zip',
      url: '/client_release/DragonClient-2.0.0-win-x64.zip',
      size: zipBuffer.length,
      sha256: sha256(zipBuffer),
      notes: ['新增日历与待办同步', '修复私信消息气泡归属'],
    },
  };
  let zipPayload = zipBuffer;
  let zipRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/client_release/latest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(manifest));
      return;
    }
    if (req.url === '/client_release/DragonClient-2.0.0-win-x64.zip') {
      zipRequests += 1;
      res.writeHead(200, { 'Content-Length': zipPayload.length });
      res.end(zipPayload);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let appVersion = '1.0.9';
  const updater = new ClientUpdater({
    userData,
    getServerOrigin: () => origin,
    getAppVersion: () => appVersion,
    getDownloadsDir: () => downloadsDir,
  });

  try {
    const available = await updater.check();
    assert.equal(available.status, 'available');
    assert.equal(available.version, '2.0.0');
    assert.deepEqual(available.notes, ['新增日历与待办同步', '修复私信消息气泡归属']);
    assert.equal(zipRequests, 0, '检查阶段不应下载完整包');
    assert.ok(!fs.existsSync(path.join(userData, 'updates')), '不应创建旧自动更新目录');
    console.log('✓ 仅检查发现新版本，不自动下载');

    const progress = [];
    const downloaded = await updater.download({ onProgress: (info) => progress.push(info) });
    assert.equal(downloaded.status, 'downloaded');
    assert.equal(downloaded.version, '2.0.0');
    assert.equal(downloaded.path, path.join(downloadsDir, 'DragonClient-2.0.0-win-x64.zip'));
    assert.ok(fs.existsSync(downloaded.path));
    assert.ok(!fs.existsSync(`${downloaded.path}.part`));
    assert.ok(progress.some((item) => item.stage === 'download' && item.percent === 100));
    assert.ok(!fs.existsSync(path.join(userData, 'updates')), '不应写入待安装记录');
    console.log('✓ 下载完整包到「下载」目录并通过校验');

    appVersion = '2.0.0';
    const latest = await updater.check();
    assert.equal(latest.status, 'latest');
    const latestDownload = await updater.download();
    assert.equal(latestDownload.status, 'latest');
    console.log('✓ 已是最新版本时不提示下载');

    appVersion = '1.0.9';
    manifest.desktop.sha256 = '0'.repeat(64);
    const badHash = await updater.download();
    assert.equal(badHash.status, 'error');
    assert.ok(/校验失败/.test(badHash.error));
    assert.ok(!fs.existsSync(`${path.join(downloadsDir, manifest.desktop.file)}.part`));
    console.log('✓ SHA256 不一致的更新包被拒绝且清理临时文件');

    manifest.desktop.sha256 = sha256(zipBuffer);
    zipPayload = makeZip({ 'DragonClient.exe': 'x' });
    manifest.desktop.size = zipPayload.length;
    manifest.desktop.sha256 = sha256(zipPayload);
    const badZip = await updater.download();
    assert.equal(badZip.status, 'error');
    assert.ok(/不完整/.test(badZip.error));
    console.log('✓ 内容不完整的更新包被拒绝');

    // prepare() 清理历史自动更新遗留物。
    await fsp.mkdir(path.join(userData, 'updates'), { recursive: true });
    await fsp.writeFile(path.join(userData, 'updates', 'pending.json'), '{}');
    await fsp.mkdir(path.join(userData, 'updater'), { recursive: true });
    await fsp.writeFile(path.join(userData, 'updater', 'apply-update.ps1'), 'legacy');
    updater.prepare();
    assert.ok(!fs.existsSync(path.join(userData, 'updates')));
    assert.ok(!fs.existsSync(path.join(userData, 'updater')));
    console.log('✓ 启动清理旧版自动更新残留目录');
  } finally {
    server.close();
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
