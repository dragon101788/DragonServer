import { useCallback, useEffect, useRef, useState } from 'react'
import { agentSocketUrl } from './api'

type Handler = (tag: string, body: Record<string, unknown>) => void

export interface AgentSocket {
  connected: boolean
  send: (tag: string, body?: Record<string, unknown>) => boolean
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

    const clearTimers = () => {
      if (retryTimer != null) {
        window.clearTimeout(retryTimer)
        retryTimer = null
      }
      if (heartbeat != null) {
        window.clearInterval(heartbeat)
        heartbeat = null
      }
    }

    function schedule() {
      if (closed) return
      const delay = Math.min(10_000, 800 * 2 ** Math.min(retry, 4))
      retry += 1
      retryTimer = window.setTimeout(open, delay)
    }

    function open() {
      if (closed) return
      let socket: WebSocket
      try {
        socket = new WebSocket(agentSocketUrl())
      } catch {
        schedule()
        return
      }
      socketRef.current = socket

      socket.onopen = () => {
        retry = 0
        setConnected(true)
        heartbeat = window.setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ tag: 'agent_ping', body: {} }))
          }
        }, 25_000)
      }

      socket.onmessage = (event) => {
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
        setConnected(false)
        clearTimers()
        if (socketRef.current === socket) socketRef.current = null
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

    open()
    return () => {
      closed = true
      clearTimers()
      const socket = socketRef.current
      socketRef.current = null
      if (socket) {
        try {
          socket.close()
        } catch {
          /* ignore */
        }
      }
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
