import { formatBytes } from './format'

/** 把字节/秒格式化成 “12.3 MB/s”；无有效速度时返回空字符串。 */
export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return ''
  return `${formatBytes(bytesPerSecond)}/s`
}

export interface SpeedMeter {
  /** 记录当前已传输字节数，返回平滑后的速度（字节/秒）。 */
  update: (loaded: number, now?: number) => number
  reset: () => void
}

/**
 * 滑动窗口测速：保留最近 windowMs 内的采样点，至少积累 minElapsedMs 才输出结果，
 * 避免进度回调抖动导致速度数字乱跳。已传输字节数回退（例如切换文件）时自动重新计时。
 */
export function createSpeedMeter(windowMs = 1200, minElapsedMs = 300): SpeedMeter {
  let samples: { at: number; loaded: number }[] = []
  return {
    reset() {
      samples = []
    },
    update(loaded, now = Date.now()) {
      const value = Math.max(0, Number(loaded) || 0)
      const last = samples[samples.length - 1]
      if (last && value < last.loaded) samples = []
      samples.push({ at: now, loaded: value })
      while (samples.length > 2 && now - samples[0].at > windowMs) samples.shift()
      const first = samples[0]
      const elapsed = now - first.at
      if (samples.length < 2 || elapsed < minElapsedMs) return 0
      return Math.max(0, Math.round(((value - first.loaded) / elapsed) * 1000))
    },
  }
}
