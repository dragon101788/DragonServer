import { useCallback, useEffect, useRef, useState } from 'react'
import { onAndroidResume } from '../api/androidKeepAlive'
import { agentSocketUrl } from './api'

type Handler = (tag: string, body: Record<string, unknown>) => void

export interface AgentSocket {
  connected: boolean
  send: (tag: string, body?: Record<string, unknown>) => boolean
}

/** 正常心跳间隔：隐藏页面的 setInterval 会被节流，原生保活定时器会兜底补发。 */
const PING_INTERVAL_MS = 25_000
/** 超过这么久没收到服务端任何消息（含 pong），判定连接已失效并重建。 */
const STALE_MS = 70_000
const CONNECT_TIMEOUT_MS = 15_000
/** 回到前台时探测连接是否仍然有效，最多等这么久。 */
const RESUME_PROBE_MS = 4_000

// 原生保活 / AI 任务服务定时触发，绕过 WebView 在息屏、后台时的定时器节流。
const nativeTickListeners = new Set<() => void>()
if (typeof window !== 'undefined') {
  window.__dragonAgentTick = () => {
    for (const listener of [...nativeTickListeners]) {
      try {
        listener()
      } catch {
        /* 忽略监听器异常 */
      }
    }
  }
}

export function useAgentSocket(onEvent: Handler): AgentSocket {
  const handlerRef = useRef(onEvent)
  const socketRef = useRef<WebSocket | null>(null)
  const [connected, setConnected] = useState(false)

  useEffect(() => {
    handlerRef.current = onEvent
  }, [onEvent])

  useEffect(() => {
    let closed = false
    let retry = 0
    let retryTimer: number | null = null
    let heartbeat: number | null = null
    let probeTimer: number | null = null
    let lastServerAt = 0
    let lastPingAt = 0
    let socketOpenedAt = 0

    const clearRetry = () => {
      if (retryTimer != null) {
        window.clearTimeout(retryTimer)
        retryTimer = null
      }
    }
    const clearProbe = () => {
      if (probeTimer != null) {
        window.clearTimeout(probeTimer)
        probeTimer = null
      }
    }
    const clearHeartbeat = () => {
      if (heartbeat != null) {
        window.clearInterval(heartbeat)
        heartbeat = null
      }
    }
    const clearTimers = () => {
      clearRetry()
      clearHeartbeat()
      clearProbe()
    }

    function schedule(delayOverride?: number) {
      if (closed || retryTimer != null) return
      const delay = delayOverride ?? Math.min(10_000, 800 * 2 ** Math.min(retry, 4))
      retry += 1
      retryTimer = window.setTimeout(() => {
        retryTimer = null
        open()
      }, delay)
    }

    function ping(socket: WebSocket) {
      if (socket.readyState !== WebSocket.OPEN) return
      try {
        socket.send(JSON.stringify({ tag: 'agent_ping', body: {} }))
        lastPingAt = Date.now()
      } catch {
        // 发送失败交给 onclose / 原生心跳处理
      }
    }

    function reconnectNow() {
      if (closed) return
      clearTimers()
      const socket = socketRef.current
      socketRef.current = null
      setConnected(false)
      if (socket) detach(socket)
      open()
    }

    function detach(socket: WebSocket) {
      socket.onopen = null
      socket.onmessage = null
      socket.onclose = null
      socket.onerror = null
      try {
        socket.close()
      } catch {
        /* 忽略 */
      }
    }

    function open() {
      if (closed) return
      const existing = socketRef.current
      if (existing && existing.readyState <= WebSocket.OPEN) return
      if (existing) {
        socketRef.current = null
        detach(existing)
      }
      let socket: WebSocket
      try {
        socket = new WebSocket(agentSocketUrl())
      } catch {
        schedule()
        return
      }
      socketRef.current = socket
      socketOpenedAt = Date.now()
      lastServerAt = socketOpenedAt
      lastPingAt = 0

      socket.onopen = () => {
        if (closed || socketRef.current !== socket) return
        retry = 0
        const now = Date.now()
        socketOpenedAt = now
        lastServerAt = now
        setConnected(true)
        ping(socket)
        clearHeartbeat()
        heartbeat = window.setInterval(() => {
          if (closed || socketRef.current !== socket) return
          if (socket.readyState !== WebSocket.OPEN) return
          if (lastServerAt > 0 && Date.now() - lastServerAt > STALE_MS) {
            reconnectNow()
            return
          }
          ping(socket)
        }, PING_INTERVAL_MS)
      }

      socket.onmessage = (event) => {
        lastServerAt = Date.now()
        let payload: { tag?: string; body?: Record<string, unknown> }
        try {
          payload = JSON.parse(event.data)
        } catch {
          return
        }
        if (!payload.tag) return
        handlerRef.current(payload.tag, payload.body ?? {})
      }

      socket.onclose = () => {
        // 已被主动替换的旧连接关闭时不要影响新连接的定时器。
        if (socketRef.current !== socket) return
        socketRef.current = null
        setConnected(false)
        clearTimers()
        schedule()
      }

      socket.onerror = () => {
        try {
          socket.close()
        } catch {
          /* ignore */
        }
      }
    }

    /**
     * 原生定时器（每约 15-20 秒）直接调用：绕过后台时被节流的 setTimeout/setInterval，
     * 负责补发心跳、判定僵死连接并立即重连，保证息屏时也能收到 AI 完成事件。
     */
    function checkAlive() {
      if (closed) return
      const now = Date.now()
      const socket = socketRef.current
      if (!socket) {
        clearRetry()
        open()
        return
      }
      if (socket.readyState === WebSocket.OPEN) {
        if (lastServerAt > 0 && now - lastServerAt > STALE_MS) {
          reconnectNow()
          return
        }
        if (now - lastPingAt >= 20_000) ping(socket)
        return
      }
      if (socket.readyState === WebSocket.CONNECTING) {
        if (now - socketOpenedAt > CONNECT_TIMEOUT_MS) reconnectNow()
        return
      }
      reconnectNow()
    }

    /** 回到前台或网络恢复：立即探测，无响应则重建连接。 */
    function resume() {
      if (closed) return
      const socket = socketRef.current
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        clearRetry()
        reconnectNow()
        return
      }
      if (socket.readyState === WebSocket.OPEN) {
        const before = lastServerAt
        ping(socket)
        clearProbe()
        probeTimer = window.setTimeout(() => {
          probeTimer = null
          if (closed) return
          if (socketRef.current === socket && lastServerAt === before) reconnectNow()
        }, RESUME_PROBE_MS)
      }
    }

    nativeTickListeners.add(checkAlive)
    const offResume = onAndroidResume(resume)
    const onVisibility = () => {
      if (!document.hidden) resume()
    }
    const onOnline = () => resume()
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    window.addEventListener('online', onOnline)

    open()
    return () => {
      closed = true
      nativeTickListeners.delete(checkAlive)
      offResume()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
      window.removeEventListener('online', onOnline)
      clearTimers()
      const socket = socketRef.current
      socketRef.current = null
      if (socket) detach(socket)
    }
  }, [])

  const send = useCallback((tag: string, body: Record<string, unknown> = {}) => {
    const socket = socketRef.current
    if (!socket || socket.readyState !== WebSocket.OPEN) return false
    socket.send(JSON.stringify({ tag, body }))
    return true
  }, [])

  return { connected, send }
}
