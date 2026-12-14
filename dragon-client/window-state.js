'use strict';

/**
 * 主窗口大小/位置/最大化状态持久化。
 * 纯函数为主，便于在无 Electron 环境下单测；读写失败一律回退默认值。
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_BOUNDS = { width: 1280, height: 860 };
const DEFAULT_MIN = { width: 900, height: 600 };

function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * 校验/夹取保存的窗口矩形：
 * - 宽高限制在最小尺寸与显示器工作区之间；
 * - 找不到可见显示器时丢弃坐标（让系统居中）；
 * - 坐标夹到显示器工作区内，避免窗口跑到已拔掉的屏幕上。
 */
function normalizeBounds(raw, displays, minSize = DEFAULT_MIN) {
  const minWidth = numberOr(minSize.width, DEFAULT_MIN.width);
  const minHeight = numberOr(minSize.height, DEFAULT_MIN.height);

  const areas = (Array.isArray(displays) ? displays : [])
    .map((display) => display?.workArea)
    .filter(
      (area) =>
        area
        && Number.isFinite(area.x)
        && Number.isFinite(area.y)
        && Number.isFinite(area.width)
        && Number.isFinite(area.height)
        && area.width > 0
        && area.height > 0,
    );

  const rawWidth = numberOr(raw?.width, DEFAULT_BOUNDS.width);
  const rawHeight = numberOr(raw?.height, DEFAULT_BOUNDS.height);
  let width = Math.max(minWidth, Math.round(rawWidth));
  let height = Math.max(minHeight, Math.round(rawHeight));

  if (!areas.length) {
    return { width, height };
  }

  const hasPosition = Number.isFinite(raw?.x) && Number.isFinite(raw?.y);
  let x = hasPosition ? Math.round(raw.x) : null;
  let y = hasPosition ? Math.round(raw.y) : null;

  // 找一个与窗口重叠面积最大的显示器；完全不在任何屏幕内则回退主屏居中。
  let area = null;
  if (hasPosition) {
    let bestOverlap = 0;
    for (const candidate of areas) {
      const overlapX = Math.max(
        0,
        Math.min(x + width, candidate.x + candidate.width) - Math.max(x, candidate.x),
      );
      const overlapY = Math.max(
        0,
        Math.min(y + height, candidate.y + candidate.height) - Math.max(y, candidate.y),
      );
      const overlap = overlapX * overlapY;
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        area = candidate;
      }
    }
  }

  if (!area) {
    area = areas[0];
    const clampedWidth = Math.min(width, area.width);
    const clampedHeight = Math.min(height, area.height);
    return {
      width: Math.max(minWidth, clampedWidth),
      height: Math.max(minHeight, clampedHeight),
      x: area.x + Math.round((area.width - Math.max(minWidth, clampedWidth)) / 2),
      y: area.y + Math.round((area.height - Math.max(minHeight, clampedHeight)) / 2),
    };
  }

  width = Math.max(minWidth, Math.min(width, area.width));
  height = Math.max(minHeight, Math.min(height, area.height));
  x = Math.min(Math.max(x, area.x), area.x + area.width - width);
  y = Math.min(Math.max(y, area.y), area.y + area.height - height);
  return { x, y, width, height };
}

function load(file, displays, minSize = DEFAULT_MIN) {
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    parsed = null;
  }
  const bounds = normalizeBounds(parsed, displays, minSize);
  return {
    bounds,
    maximized: Boolean(parsed && parsed.maximized === true),
  };
}

function save(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = {
      x: Number.isFinite(state?.x) ? Math.round(state.x) : undefined,
      y: Number.isFinite(state?.y) ? Math.round(state.y) : undefined,
      width: Number.isFinite(state?.width) ? Math.round(state.width) : DEFAULT_BOUNDS.width,
      height: Number.isFinite(state?.height) ? Math.round(state.height) : DEFAULT_BOUNDS.height,
      maximized: Boolean(state?.maximized),
    };
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, file);
    return true;
  } catch {
    return false;
  }
}

module.exports = { DEFAULT_BOUNDS, DEFAULT_MIN, normalizeBounds, load, save };
