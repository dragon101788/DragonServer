/**
 * Android 端后台保活与权限桥接：
 * - 原生 KeepAliveService 在手动开启后通过前台服务 + 唤醒锁维持 P2P 连接；
 * - 自动结束时长了配置（10 分钟 / 30 分钟 / 2 小时 / 6 小时 / 1 天），
 *   超时没有远程访问/传输后原生端自动停止保活；
 * - 这里统一暴露状态读取、启动/停止、权限跳转回调与恢复事件订阅。
 */

import i18n from '../i18n'

export interface KeepAliveState {
  running: boolean
  idleTimeoutMs: number
  batteryIgnored: boolean
  notificationGranted: boolean
  storageGranted: boolean
  lastStopReason: string
  wakeLockHeld: boolean
  wifiLockHeld: boolean
  manufacturer: string
  model: string
  sdkInt: number
  startedAt: number
  lastTickAt: number
  lastTickAckAt: number
  jsStalled: boolean
  tickCount: number
  events: string
}

export interface KeepAliveTimeoutOption {
  value: number
  label: string
}

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 30 * MINUTE_MS

/** 后台保活自动结束时长选项（毫秒）。 */
export const KEEP_ALIVE_TIMEOUT_OPTIONS: KeepAliveTimeoutOption[] = [
  { value: 10 * MINUTE_MS, label: '10 分钟' },
  { value: 30 * MINUTE_MS, label: '30 分钟' },
  { value: 2 * HOUR_MS, label: '2 小时' },
  { value: 6 * HOUR_MS, label: '6 小时' },
  { value: 1 * DAY_MS, label: '1 天' },
]

/** 把毫秒时长格式化成「10 分钟 / 2 小时 / 1 天」。 */
export function keepAliveTimeoutLabel(timeoutMs: number): string {
  const match = KEEP_ALIVE_TIMEOUT_OPTIONS.find((option) => option.value === timeoutMs)
  if (match) return match.label
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_KEEP_ALIVE_TIMEOUT_MS
  if (ms >= DAY_MS && ms % DAY_MS === 0) return i18n.t('{{count}} 天', { count: ms / DAY_MS })
  if (ms >= HOUR_MS && ms % HOUR_MS === 0) return i18n.t('{{count}} 小时', { count: ms / HOUR_MS })
  return i18n.t('{{count}} 分钟', { count: Math.max(1, Math.round(ms / MINUTE_MS)) })
}

const DEFAULT_STATE: KeepAliveState = {
  running: false,
  idleTimeoutMs: DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  batteryIgnored: false,
  notificationGranted: true,
  storageGranted: false,
  lastStopReason: '',
  wakeLockHeld: true,
  wifiLockHeld: true,
  manufacturer: '',
  model: '',
  sdkInt: 0,
  startedAt: 0,
  lastTickAt: 0,
  lastTickAckAt: 0,
  jsStalled: false,
  tickCount: 0,
  events: '',
}

const resumeListeners = new Set<() => void>()
const keepAliveListeners = new Set<(reason: string) => void>()
let hooksInstalled = false

function bridge() {
  if (typeof window === 'undefined') return undefined
  return window.DragonAndroid
}

export function isAndroidKeepAliveSupported(): boolean {
  const api = bridge()
  return (
    typeof api?.getKeepAliveState === 'function' &&
    (typeof api?.startKeepAlive === 'function' ||
      typeof api?.startKeepAliveWithTimeout === 'function')
  )
}

/** 旧版安卓外壳不支持自定义保活时长，只能沿用固定的 30 分钟。 */
export function supportsAndroidKeepAliveTimeout(): boolean {
  return typeof bridge()?.startKeepAliveWithTimeout === 'function'
}

export function getKeepAliveState(): KeepAliveState {
  const api = bridge()
  if (typeof api?.getKeepAliveState !== 'function') return { ...DEFAULT_STATE }
  try {
    const raw = api.getKeepAliveState()
    if (!raw) return { ...DEFAULT_STATE }
    const parsed = JSON.parse(raw) as Partial<KeepAliveState>
    return {
      running: Boolean(parsed.running),
      idleTimeoutMs: Number(parsed.idleTimeoutMs) || DEFAULT_STATE.idleTimeoutMs,
      batteryIgnored: Boolean(parsed.batteryIgnored),
      notificationGranted: parsed.notificationGranted !== false,
      storageGranted: Boolean(parsed.storageGranted),
      lastStopReason: String(parsed.lastStopReason || ''),
      wakeLockHeld: parsed.wakeLockHeld !== false,
      wifiLockHeld: parsed.wifiLockHeld !== false,
      manufacturer: String(parsed.manufacturer || ''),
      model: String(parsed.model || ''),
      sdkInt: Number(parsed.sdkInt) || 0,
      startedAt: Number(parsed.startedAt) || 0,
      lastTickAt: Number(parsed.lastTickAt) || 0,
      lastTickAckAt: Number(parsed.lastTickAckAt) || 0,
      jsStalled: Boolean(parsed.jsStalled),
      tickCount: Number(parsed.tickCount) || 0,
      events: String(parsed.events || ''),
    }
  } catch {
    return { ...DEFAULT_STATE }
  }
}

export function startAndroidKeepAlive(timeoutMs?: number): boolean {
  const api = bridge()
  if (!api) return false
  try {
    if (timeoutMs && timeoutMs > 0 && typeof api.startKeepAliveWithTimeout === 'function') {
      return Boolean(api.startKeepAliveWithTimeout(timeoutMs))
    }
    if (typeof api.startKeepAlive === 'function') return Boolean(api.startKeepAlive())
    return false
  } catch {
    return false
  }
}

export function stopAndroidKeepAlive(): void {
  try {
    bridge()?.stopKeepAlive?.()
  } catch {
    /* 忽略：桥不可用 */
  }
}

export function notifyAndroidP2PActivity(): void {
  try {
    bridge()?.p2pActivity?.()
  } catch {
    /* 忽略：桥不可用 */
  }
}

/**
 * AI 回合运行期间的临时后台保活：原生端拉起前台服务并持有唤醒锁 / Wi-Fi 锁，
 * 防止息屏后进程被冻结或网络休眠导致收不到回合完成事件与提示音。
 */
export function setAndroidAiTaskActive(active: boolean): void {
  try {
    bridge()?.setAiTaskActive?.(active)
  } catch {
    /* 忽略：旧版客户端没有该桥方法 */
  }
}

export function isAndroidAiTaskKeepAliveSupported(): boolean {
  return typeof bridge()?.setAiTaskActive === 'function'
}

/** 消息守护：登录后常驻后台连接，息屏也能收到 AI / 脚本发来的消息和提问。 */
export function setAndroidInboxGuardActive(active: boolean): void {
  try {
    bridge()?.setInboxGuardActive?.(active)
  } catch {
    /* 忽略：旧版客户端没有该桥方法 */
  }
}

export function isAndroidInboxGuardSupported(): boolean {
  return typeof bridge()?.setInboxGuardActive === 'function'
}

export function isAndroidInboxGuardActive(): boolean {
  try {
    return Boolean(bridge()?.isInboxGuardActive?.())
  } catch {
    return false
  }
}

/** 把页面侧 P2P 状态变化写入原生保活诊断日志。 */
export function reportAndroidKeepAliveEvent(name: string, detail = ''): void {
  try {
    bridge()?.keepAliveEvent?.(name, detail)
  } catch {
    /* 忽略：桥不可用 */
  }
}

export function requestAndroidNotificationPermission(): void {
  try {
    bridge()?.requestNotificationPermission?.()
  } catch {
    /* 忽略：桥不可用 */
  }
}

export function openAndroidNotificationSettings(): void {
  try {
    bridge()?.openNotificationSettings?.()
  } catch {
    /* 忽略：桥不可用 */
  }
}

export function openAndroidAppDetailsSettings(): void {
  try {
    bridge()?.openAppDetailsSettings?.()
  } catch {
    /* 忽略：桥不可用 */
  }
}

export function requestAndroidIgnoreBatteryOptimizations(): void {
  try {
    bridge()?.requestIgnoreBatteryOptimizations?.()
  } catch {
    /* 忽略：桥不可用 */
  }
}

/** 订阅原生 onResume / 权限结果回调，用于刷新状态并快速恢复通道。 */
export function onAndroidResume(listener: () => void): () => void {
  installAndroidBridgeHooks()
  resumeListeners.add(listener)
  return () => resumeListeners.delete(listener)
}

/** 订阅保活状态变化（空闲自动停止等），reason 为原生停止原因。 */
export function onKeepAliveChanged(listener: (reason: string) => void): () => void {
  installAndroidBridgeHooks()
  keepAliveListeners.add(listener)
  return () => keepAliveListeners.delete(listener)
}

export function installAndroidBridgeHooks(): void {
  if (hooksInstalled || typeof window === 'undefined') return
  hooksInstalled = true
  window.__dragonAndroidResume = () => {
    for (const listener of [...resumeListeners]) {
      try {
        listener()
      } catch {
        /* 忽略监听器异常 */
      }
    }
  }
  window.__dragonKeepAliveChanged = (reason) => {
    const text = String(reason || '')
    for (const listener of [...keepAliveListeners]) {
      try {
        listener(text)
      } catch {
        /* 忽略监听器异常 */
      }
    }
  }
}

installAndroidBridgeHooks()
