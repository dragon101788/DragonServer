'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const state = require('../window-state');

const displays = [
  { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
  { workArea: { x: 1920, y: 0, width: 1280, height: 1024 } },
];

async function main() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dragon-window-state-'));
  const file = path.join(dir, 'window-state.json');

  try {
    const empty = state.load(file, displays);
    assert.equal(empty.bounds.width, 1280);
    assert.equal(empty.bounds.height, 860);
    assert.equal(empty.maximized, false);
    console.log('✓ 无状态文件时返回默认尺寸');

    await fsp.writeFile(file, '{bad json', 'utf8');
    const broken = state.load(file, displays);
    assert.equal(broken.bounds.width, 1280);
    assert.equal(broken.maximized, false);
    console.log('✓ 损坏文件回退默认值');

    assert.equal(state.save(file, { x: 120, y: 80, width: 1400, height: 900, maximized: true }), true);
    const restored = state.load(file, displays);
    assert.deepEqual(restored, {
      bounds: { x: 120, y: 80, width: 1400, height: 900 },
      maximized: true,
    });
    console.log('✓ 保存并恢复位置/尺寸/最大化');

    // 完全在所有屏幕之外：回退到主屏居中。
    const offAll = state.normalizeBounds(
      { x: 9000, y: -500, width: 1400, height: 900 },
      displays,
    );
    assert.equal(offAll.x, 260);
    assert.equal(offAll.y, 70);
    // 部分越界：夹回当前显示器工作区。
    const clamped = state.normalizeBounds(
      { x: 1000, y: 900, width: 1400, height: 900 },
      displays,
    );
    assert.deepEqual(clamped, { x: 520, y: 140, width: 1400, height: 900 });
    console.log('✓ 越界坐标夹回可见屏幕');

    const huge = state.normalizeBounds(
      { x: 100, y: 100, width: 5000, height: 4000 },
      displays,
    );
    assert.ok(huge.width <= 1920 && huge.height <= 1040);
    assert.ok(huge.x >= 0 && huge.y >= 0);
    console.log('✓ 超大尺寸限制在当前显示器工作区');

    const tiny = state.normalizeBounds({ width: 300, height: 200 }, displays);
    assert.equal(tiny.width, 900);
    assert.equal(tiny.height, 600);
    console.log('✓ 小于最小尺寸时抬到最小值');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }

  console.log('\nWINDOW STATE SMOKE OK');
}

main().catch((error) => {
  console.error('✗', error);
  process.exit(1);
});
