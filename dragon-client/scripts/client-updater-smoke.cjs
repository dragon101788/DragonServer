'use strict';

// 客户端本体更新冒烟：版本比较、release 清单下载校验、坏包拒绝、退出后助手脚本替换与回滚。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const AdmZip = require('adm-zip');
const {
  ClientUpdater,
  compareVersions,
  upgradeScriptSource,
} = require('../client-updater');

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

async function waitFor(predicate, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

async function main() {
  assert.equal(compareVersions('1.0.10', '1.0.9'), 1);
  assert.equal(compareVersions('2.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.0.9', '1.0.9'), 0);
  assert.equal(compareVersions('1.0.9', '1.0.10'), -1);
  console.log('✓ 版本号数字分段比较');

  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dragon-client-updater-'));
  const userData = path.join(tempRoot, 'userData');
  const installDir = path.join(tempRoot, 'DragonClient');
  await fsp.mkdir(installDir, { recursive: true });
  await fsp.mkdir(userData, { recursive: true });

  const zipBuffer = makeZip({
    'DragonClient.exe': 'new-exe',
    'resources/app.asar': 'new-asar',
  });
  let manifest = {
    desktop: {
      version: '2.0.0',
      file: 'DragonClient-2.0.0-win-x64.zip',
      url: '/client_release/DragonClient-2.0.0-win-x64.zip',
      size: zipBuffer.length,
      sha256: sha256(zipBuffer),
    },
  };
  let zipPayload = zipBuffer;
  const server = http.createServer((req, res) => {
    if (req.url === '/client_release/latest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(manifest));
      return;
    }
    if (req.url === '/client_release/DragonClient-2.0.0-win-x64.zip') {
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
    installDir,
    exePath: path.join(installDir, 'DragonClient.exe'),
    getServerOrigin: () => origin,
    getAppVersion: () => appVersion,
  });

  try {
    const progress = [];
    const result = await updater.check({ onProgress: (info) => progress.push(info) });
    assert.equal(result.status, 'downloaded');
    assert.equal(result.version, '2.0.0');
    assert.ok(progress.some((item) => item.percent === 100), '应上报下载进度');
    const pending = JSON.parse(
      fs.readFileSync(path.join(userData, 'updates', 'pending.json'), 'utf8'),
    );
    assert.equal(pending.version, '2.0.0');
    assert.ok(fs.existsSync(pending.zipPath));
    assert.ok(!fs.existsSync(pending.zipPath + '.part'));
    console.log('✓ 下载新版本 zip 并写入待安装记录');

    const again = await updater.check();
    assert.equal(again.status, 'downloaded');
    assert.equal(again.alreadyDownloaded, true);
    console.log('✓ 已下载相同版本不重复下载');

    // 已是新版：清理待安装记录并返回 latest。
    appVersion = '2.0.0';
    const latest = await updater.check();
    assert.equal(latest.status, 'latest');
    assert.ok(!fs.existsSync(path.join(userData, 'updates', 'pending.json')));
    console.log('✓ 已是最新版本时清理待安装记录');

    // 校验失败必须拒绝，不留下 pending。
    appVersion = '1.0.9';
    manifest.desktop.sha256 = '0'.repeat(64);
    const badHash = await updater.check();
    assert.equal(badHash.status, 'error');
    assert.ok(/校验失败/.test(badHash.error));
    assert.ok(!fs.existsSync(path.join(userData, 'updates', 'pending.json')));
    console.log('✓ SHA256 不一致的更新包被拒绝');

    // zip 结构不完整必须拒绝。
    manifest.desktop.sha256 = sha256(zipBuffer);
    zipPayload = makeZip({ 'DragonClient.exe': 'x' });
    manifest.desktop.size = zipPayload.length;
    manifest.desktop.sha256 = sha256(zipPayload);
    const badZip = await updater.check();
    assert.equal(badZip.status, 'error');
    assert.ok(/不完整/.test(badZip.error));
    console.log('✓ 内容不完整的更新包被拒绝');

    // 退出后助手脚本：等待旧进程退出 → 解压 → 备份并替换 → 清 pending。
    const oldInstall = path.join(tempRoot, 'FakeInstall');
    await fsp.mkdir(path.join(oldInstall, 'resources'), { recursive: true });
    await fsp.writeFile(path.join(oldInstall, 'DragonClient.exe'), 'old-exe');
    await fsp.writeFile(path.join(oldInstall, 'resources', 'app.asar'), 'old-asar');
    await fsp.writeFile(path.join(oldInstall, 'keep-old.txt'), 'old');
    const goodZip = makeZip({
      'DragonClient.exe': 'new-exe',
      'resources/app.asar': 'new-asar',
    });
    const zipPath = path.join(tempRoot, 'update.zip');
    await fsp.writeFile(zipPath, goodZip);
    const pendingPath = path.join(tempRoot, 'pending.json');
    await fsp.writeFile(pendingPath, '{}');
    const logPath = path.join(tempRoot, 'update.log');
    const scriptPath = path.join(tempRoot, 'apply-update.ps1');
    await fsp.writeFile(scriptPath, upgradeScriptSource(), 'utf8');

    // 一个稍后自行退出的子进程，模拟正在运行的旧客户端。
    const dummy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const dummyExited = new Promise((resolve) => dummy.on('exit', resolve));

    const helper = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-OldPid',
        String(dummy.pid),
        '-ZipPath',
        zipPath,
        '-InstallDir',
        oldInstall,
        '-ExePath',
        path.join(oldInstall, 'DragonClient.exe'),
        '-PendingPath',
        pendingPath,
        '-LogPath',
        logPath,
      ],
      { windowsHide: true, encoding: 'utf8' },
    );
    await dummyExited;
    const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    assert.equal(helper.status, 0, `助手脚本退出码 ${helper.status}: ${logText}`);
    assert.equal(fs.readFileSync(path.join(oldInstall, 'DragonClient.exe'), 'utf8'), 'new-exe');
    assert.equal(
      fs.readFileSync(path.join(oldInstall, 'resources', 'app.asar'), 'utf8'),
      'new-asar',
    );
    assert.ok(!fs.existsSync(path.join(oldInstall, 'keep-old.txt')));
    assert.ok(!fs.existsSync(pendingPath));
    const parentNames = fs.readdirSync(tempRoot);
    assert.ok(parentNames.some((name) => name.startsWith('FakeInstall.old-')), '应保留备份目录');
    assert.ok(!parentNames.some((name) => name.startsWith('FakeInstall.update-')), '应清理临时目录');
    console.log('✓ 助手脚本等待退出后替换安装目录并保留备份');

    // 失败回滚：更新包不存在时不修改旧目录。
    const rollbackInstall = path.join(tempRoot, 'RollbackInstall');
    await fsp.mkdir(rollbackInstall, { recursive: true });
    await fsp.writeFile(path.join(rollbackInstall, 'DragonClient.exe'), 'still-old');
    const rollbackRun = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-OldPid',
        String(process.pid),
        '-ZipPath',
        path.join(tempRoot, 'missing.zip'),
        '-InstallDir',
        rollbackInstall,
        '-ExePath',
        path.join(rollbackInstall, 'DragonClient.exe'),
        '-PendingPath',
        path.join(tempRoot, 'missing-pending.json'),
        '-LogPath',
        path.join(tempRoot, 'rollback.log'),
      ],
      { windowsHide: true, encoding: 'utf8' },
    );
    assert.notEqual(rollbackRun.status, 0);
    assert.equal(
      fs.readFileSync(path.join(rollbackInstall, 'DragonClient.exe'), 'utf8'),
      'still-old',
    );
    console.log('✓ 更新包缺失时不破坏旧目录');
  } finally {
    server.close();
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
