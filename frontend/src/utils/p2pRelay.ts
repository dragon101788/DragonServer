import { p2pClient } from '../p2p/client'
import { isChildAppWindow } from './childWindows'
import { onWindowMessage, postWindowMessage, type WindowBusMessage } from './windowBus'
import i18n from '../i18n'

/**
 * 跨窗口 P2P RPC：
 * 主窗口负责维护本机 P2P 连接；独立的对话子窗口等未持有 P2P 连接的窗口，
 * 通过 BroadcastChannel 把请求交给在线的窗口代发，避免多个窗口用同一设备标识互相顶掉连接。
 */
export async function requestP2PRemote<T>(
  peerId: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 60000,
): Promise<T> {
  if (!isChildAppWindow() || p2pClient.getState().status === 'online') {
    return p2pClient.request<T>(peerId, method, params, timeoutMs)
  }
  return new Promise<T>((resolve, reject) => {
    const id = `win-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    let settled = false
    let timer = 0
    let off = () => {}
    const finish = (action: () => void) => {
      if (settled) return
      settled = true
      off()
      window.clearTimeout(timer)
      action()
    }
    off = onWindowMessage((message) => {
      if (message.type !== 'dragon-p2p-rpc-response' || message.id !== id) return
      finish(() => {
        if (message.ok) resolve(message.result as T)
        else reject(new Error(String(message.error || i18n.t('远程设备请求失败'))))
      })
    })
    timer = window.setTimeout(() => {
      finish(() => reject(new Error(i18n.t('没有找到在线的互联窗口，请确认主窗口已打开'))))
    }, Math.max(5000, timeoutMs + 5000))
    postWindowMessage({
      type: 'dragon-p2p-rpc-request',
      id,
      peerId,
      method,
      params,
      timeoutMs,
    } as WindowBusMessage)
  })
}

/** 在线窗口（主窗口）安装一次：代为执行其它窗口发来的 P2P RPC 请求。 */
export function installP2PRemoteResponder(): () => void {
  return onWindowMessage((message) => {
    if (message.type !== 'dragon-p2p-rpc-request') return
    if (p2pClient.getState().status !== 'online') return
    const id = String(message.id || '')
    if (!id) return
    const peerId = String(message.peerId || '')
    const method = String(message.method || '')
    const params = (
      message.params && typeof message.params === 'object' ? message.params : {}
    ) as Record<string, unknown>
    const timeoutMs = Math.max(5000, Number(message.timeoutMs) || 60000)
    void p2pClient.request(peerId, method, params, timeoutMs).then(
      (result) => postWindowMessage({
        type: 'dragon-p2p-rpc-response', id, ok: true, result,
      } as WindowBusMessage),
      (error) => postWindowMessage({
        type: 'dragon-p2p-rpc-response',
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      } as WindowBusMessage),
    )
  })
}
