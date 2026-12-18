/**
 * Android 端后台保活与权限桥接：
 * - 原生 KeepAliveService 在手动开启后通过前台服务 + 唤醒锁维持 P2P 连接；
 * - 约 30 分钟没有远程访问/传输后原生端自动停止保活；
 * - 这里统一暴露状态读取、启动/停止、权限跳转回调与恢复事件订阅。
 */

export interface KeepAliveState {
  running: boolean
  idleTimeoutMs: number
  batteryIgnored: boolean
  notificationGranted: boolean
  storageGranted: boolean
  lastStopReason: string
}

const DEFAULT_STATE: KeepAliveState = {
  running: false,
  idleTimeoutMs: 30 * 60 * 1000,
  batteryIgnored: false,
  notificationGranted: true,
  storageGranted: false,
  lastStopReason: '',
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
  return typeof api?.getKeepAliveState === 'function' && typeof api?.startKeepAlive === 'function'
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
    }
  } catch {
    return { ...DEFAULT_STATE }
  }
}

export function startAndroidKeepAlive(): boolean {
  const api = bridge()
  if (typeof api?.startKeepAlive !== 'function') return false
  try {
    return Boolean(api.startKeepAlive())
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
