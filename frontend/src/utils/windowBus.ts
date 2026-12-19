/**
 * 同一应用多窗口之间的轻量同步总线（同源 BroadcastChannel）。
 * 用于剪贴板、主题/语言、登录态、文件变更刷新等跨窗口状态同步。
 */

export interface WindowBusMessage {
  type: string
  [key: string]: unknown
}

type WindowBusListener = (message: WindowBusMessage) => void

const listeners = new Set<WindowBusListener>()
let channel: BroadcastChannel | null = null
let initialized = false

function ensureChannel(): BroadcastChannel | null {
  if (channel) return channel
  if (typeof BroadcastChannel === 'undefined') return null
  try {
    channel = new BroadcastChannel('dragon-window-sync')
    channel.onmessage = (event: MessageEvent) => {
      const data = event.data as WindowBusMessage | null
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return
      for (const listener of [...listeners]) {
        try {
          listener(data)
        } catch {
          /* 单个监听器异常不影响其它同步 */
        }
      }
    }
  } catch {
    channel = null
  }
  return channel
}

export function postWindowMessage(message: WindowBusMessage): void {
  try {
    ensureChannel()?.postMessage(message)
  } catch {
    /* BroadcastChannel 不可用时仅当前窗口生效 */
  }
}

export function onWindowMessage(listener: WindowBusListener): () => void {
  initialized = true
  ensureChannel()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function isWindowBusReady(): boolean {
  return initialized && Boolean(channel)
}
