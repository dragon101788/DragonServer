/**
 * 客户端互联隧道 Agent：
 * - 用设备令牌连到主服务器 /api/p2p/ws（在线状态 + 信令 + 中继）
 * - 访问其他设备时优先 WebRTC DataChannel 直连，失败/浏览器端走主服务器中继
 * - 处理隧道内的 JSON-RPC（list/stat/read/write/mkdir/delete）
 * - 桌面端作为被访问方，通过 provider.ts 读写本机共享目录
 */

import { ensureApiBase } from '../api/http'
import { getStoredToken, parseJwt } from '../api/token'
import {
  installAndroidBridgeHooks,
  notifyAndroidP2PActivity,
  onAndroidResume,
} from '../api/androidKeepAlive'
import type { P2PConfig, P2PDevice, P2PShare } from '../api/p2p'
import { handleProviderRequest, providerErrorMessage, type ProviderContext } from './provider'
import type { RpcRequest, RpcResponse, TunnelMessage } from './protocol'

export type P2PStatus = 'idle' | 'connecting' | 'online' | 'offline' | 'error'

export interface P2PState {
  status: P2PStatus
  deviceId: string
  name: string
  platform: string
  error: string
  transport: 'p2p' | 'relay' | ''
}

interface Identity {
  deviceId: string
  token: string
  platform: string
}

interface PendingRequest {
  peerId: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: number
}

interface Link {
  peerId: string
  kind: 'p2p' | 'relay'
  send: (message: TunnelMessage) => void
  close: () => void
}

interface OfferSession {
  peerId: string
  session: string
  pc: RTCPeerConnection
  dc: RTCDataChannel
  settled: boolean
  resolve: (link: Link) => void
  reject: (error: Error) => void
  timer: number
}

interface IncomingSession {
  peerId: string
  session: string
  pc: RTCPeerConnection
  link: Link | null
}

const IDENTITY_PREFIX = 'dragon.p2p.identity:'
const RELAY_FORCE_KEY = 'dragon.p2p.relay'
const RELAY_UP = 0x01
const RELAY_DOWN = 0x02
const WEBRTC_TIMEOUT = 4000
/** DataChannel 单条消息上限通常为 256KB（部分环境 64KB），大消息按字符数分片后重组。 */
const P2P_FRAGMENT_CHARS = 8192
const P2P_FRAGMENT_MARKER = '__dragonP2PFrag'

/** 超过 DataChannel 单条上限的 JSON 文本分片发送；小消息保持原样发送。 */
function sendDataChannelText(dc: RTCDataChannel, text: string): void {
  if (dc.readyState !== 'open') throw new Error('P2P 通道已关闭')
  if (text.length <= P2P_FRAGMENT_CHARS) {
    dc.send(text)
    return
  }
  let start = 0
  while (start < text.length) {
    let end = Math.min(text.length, start + P2P_FRAGMENT_CHARS)
    // 不要从代理对中间切开，避免单条消息出现孤立代理项。
    if (end < text.length) {
      const code = text.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end -= 1
    }
    dc.send(
      JSON.stringify({
        [P2P_FRAGMENT_MARKER]: 1,
        d: text.slice(start, end),
        last: end >= text.length,
      }),
    )
    start = end
  }
}

/** 返回读取器：处理 DataChannel 文本，必要时把分片重组成完整 JSON 文本（未完成返回 null）。 */
function createDataChannelReader(): (data: unknown) => string | null {
  let buffer = ''
  return (data) => {
    if (typeof data !== 'string') return null
    let parsed: Record<string, unknown> | null = null
    try {
      parsed = JSON.parse(data) as Record<string, unknown>
    } catch {
      // 不是分片信封时按原始文本处理
    }
    if (parsed && parsed[P2P_FRAGMENT_MARKER] === 1 && typeof parsed.d === 'string') {
      buffer += parsed.d
      if (parsed.last === true) {
        const complete = buffer
        buffer = ''
        return complete
      }
      return null
    }
    return data
  }
}

function serverBase(): string {
  return ensureApiBase() || window.location.origin
}

function socketUrl(deviceId: string, token: string): string {
  const base = serverBase().replace(/^http/i, 'ws').replace(/\/+$/, '')
  return `${base}/api/p2p/ws?device_id=${encodeURIComponent(deviceId)}&token=${encodeURIComponent(token)}`
}

function detectPlatform(): 'desktop' | 'android' | 'web' {
  if (typeof window === 'undefined') return 'web'
  if (window.DragonAndroid?.getLocalServerUrl) return 'android'
  if (window.dragonDesktop?.isDesktop) return 'desktop'
  return 'web'
}

function androidDeviceName(): string {
  try {
    const bridgeName = window.DragonAndroid?.getDeviceName?.()
    if (bridgeName && bridgeName.trim()) return bridgeName.trim()
  } catch {
    /* 旧版 APK 没有该桥接方法时回退到 UA */
  }
  try {
    const ua = navigator.userAgent || ''
    const match = /\(Linux;\s*Android[^;]*;\s*([^;)]+)/i.exec(ua)
    const model = match?.[1]?.replace(/\s+Build\/.*$/i, '').trim()
    if (model && model !== 'K' && model.toLowerCase() !== 'wv') return model
  } catch {
    /* 解析失败使用默认名称 */
  }
  return ''
}

function desktopDeviceName(): string {
  try {
    const bridgeName = window.dragonDesktop?.getDeviceName?.()
    if (bridgeName && bridgeName.trim()) return bridgeName.trim()
  } catch {
    /* 旧版桌面客户端没有该桥接方法时回退默认名称 */
  }
  return ''
}

function defaultName(platform: string): string {
  if (platform === 'desktop') return desktopDeviceName() || '我的电脑'
  if (platform === 'android') return androidDeviceName() || '我的手机'
  return '浏览器'
}

function loadIdentity(username: string): Identity | null {
  try {
    const raw = localStorage.getItem(IDENTITY_PREFIX + username)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<Identity>
    if (typeof parsed.deviceId === 'string' && typeof parsed.token === 'string') {
      return {
        deviceId: parsed.deviceId,
        token: parsed.token,
        platform: typeof parsed.platform === 'string' ? parsed.platform : 'other',
      }
    }
  } catch {
    /* 损坏的本地身份忽略，重新注册 */
  }
  return null
}

function saveIdentity(username: string, identity: Identity): void {
  try {
    localStorage.setItem(IDENTITY_PREFIX + username, JSON.stringify(identity))
  } catch {
    /* 隐私模式等存储不可用时仅在本次会话使用 */
  }
}

function buildRelayFrame(targetId: string, payload: Uint8Array): Uint8Array {
  const target = new TextEncoder().encode(targetId)
  const frame = new Uint8Array(3 + target.length + payload.length)
  frame[0] = RELAY_UP
  frame[1] = (target.length >> 8) & 0xff
  frame[2] = target.length & 0xff
  frame.set(target, 3)
  frame.set(payload, 3 + target.length)
  return frame
}

function parseRelayFrame(bytes: Uint8Array): { from: string; payload: Uint8Array } | null {
  if (bytes.length < 4 || bytes[0] !== RELAY_DOWN) return null
  const fromLen = (bytes[1] << 8) | bytes[2]
  if (fromLen <= 0 || bytes.length < 3 + fromLen) return null
  try {
    const from = new TextDecoder().decode(bytes.subarray(3, 3 + fromLen))
    return { from, payload: bytes.subarray(3 + fromLen) }
  } catch {
    return null
  }
}

class P2PClient {
  private state: P2PState = {
    status: 'idle',
    deviceId: '',
    name: '',
    platform: 'web',
    error: '',
    transport: '',
  }
  private listeners = new Set<(state: P2PState) => void>()
  private ws: WebSocket | null = null
  private username = ''
  private identity: Identity | null = null
  private me: P2PDevice | null = null
  private config: P2PConfig | null = null
  private startedFor = ''
  private starting: Promise<void> | null = null
  private stopped = false
  private wsOpenWaiters: (() => void)[] = []
  private reconnectTimer: number | null = null
  private reconnectAttempt = 0
  private pingTimer: number | null = null
  private lastServerAt = 0
  private lastStartAt = 0
  private links = new Map<string, Link>()
  private connecting = new Map<string, Promise<Link>>()
  private pending = new Map<string, PendingRequest>()
  private requestSeq = 0
  private outgoing = new Map<string, OfferSession>()
  private incoming = new Map<string, IncomingSession>()
  private signalChain: Promise<void> = Promise.resolve()
  private providerContext: ProviderContext = {
    baseUrl: () => serverBase(),
    deviceHeaders: () => this.deviceHeaders(),
    getMe: () => this.me,
  }

  getState(): P2PState {
    return { ...this.state }
  }

  getMe(): P2PDevice | null {
    return this.me
  }

  getConfig(): P2PConfig | null {
    return this.config
  }

  /** 当前与某设备已建立的链路类型；尚未连接时返回空字符串。 */
  getTransport(peerId: string): 'p2p' | 'relay' | '' {
    return this.links.get(peerId)?.kind || ''
  }

  /** 探测与某设备的实际通道：P2P 优先，打洞失败走中继。 */
  async probeTransport(peerId: string, timeoutMs = 8000): Promise<'p2p' | 'relay' | ''> {
    try {
      await this.request(peerId, 'ping', {}, timeoutMs)
    } catch {
      return ''
    }
    return this.getTransport(peerId)
  }

  getIdentity(): Identity | null {
    return this.identity
  }

  deviceHeaders(): Record<string, string> {
    if (!this.identity) return {}
    return {
      'X-P2P-Device': this.identity.deviceId,
      'X-P2P-Token': this.identity.token,
    }
  }

  subscribe(listener: (state: P2PState) => void): () => void {
    this.listeners.add(listener)
    listener(this.getState())
    return () => this.listeners.delete(listener)
  }

  private emit(patch: Partial<P2PState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of [...this.listeners]) {
      try {
        listener(this.getState())
      } catch {
        /* 监听器异常不影响隧道 */
      }
    }
  }

  async ensureStarted(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.state.status === 'online') {
      return
    }
    await this.start()
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('互联服务尚未连接，请稍后重试')
    }
  }

  async start(): Promise<void> {
    const token = getStoredToken()
    const payload = token ? parseJwt(token) : null
    const username = payload?.username || ''
    if (!token || !username) throw new Error('未登录')
    if (this.starting) return this.starting
    if (this.startedFor === username && this.state.status === 'online' && this.ws) return
    if (this.startedFor === username && this.state.status === 'connecting' && this.ws) return
    this.stopped = false
    const previousUser = this.startedFor
    this.startedFor = username
    this.username = username
    if (previousUser && previousUser !== username) this.resetSession()

    this.starting = this.doStart(token, username).finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async doStart(token: string, username: string): Promise<void> {
    this.lastStartAt = Date.now()
    this.emit({ status: 'connecting', error: '' })
    try {
      let identity = loadIdentity(username)
      const platform = identity?.platform || detectPlatform()
      const register = async (deviceId?: string) => {
        const response = await fetch(`${serverBase()}/api/p2p/devices/register`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            device_id: deviceId || undefined,
            name: defaultName(platform),
            platform,
          }),
        })
        if (!response.ok) {
          const text = await response.text().catch(() => '')
          const error = new Error(text || `设备注册失败（HTTP ${response.status}）`) as Error & {
            status?: number
          }
          error.status = response.status
          throw error
        }
        return (await response.json()) as { device: P2PDevice; token: string }
      }
      let registered: { device: P2PDevice; token: string }
      try {
        registered = await register(identity?.deviceId)
      } catch (error) {
        const status = (error as { status?: number }).status
        // 只有服务端明确返回 404（设备已被解绑/不存在）时才重新注册新设备；
        // 网络抖动、服务器重启等临时错误保留本机设备标识，稍后重试复用同一设备，
        // 避免每次失败都多出一个「我的手机」。
        if (identity?.deviceId && status === 404) {
          identity = null
          registered = await register()
        } else {
          throw error
        }
      }
      identity = { deviceId: registered.device.id, token: registered.token, platform }
      saveIdentity(username, identity)
      this.identity = identity
      this.me = { ...registered.device, shares: registered.device.shares || [] }

      try {
        const configResponse = await fetch(`${serverBase()}/api/p2p/config`, {
          cache: 'no-store',
        })
        if (configResponse.ok) this.config = (await configResponse.json()) as P2PConfig
      } catch {
        /* 配置获取失败时使用默认设置 */
      }
      await this.refreshMe()
      await this.connectSocket(identity)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.emit({ status: 'error', error: message })
      throw error instanceof Error ? error : new Error(message)
    }
  }

  private resetSession(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    for (const link of this.links.values()) {
      try {
        link.close()
      } catch {
        /* 忽略 */
      }
    }
    this.links.clear()
    this.connecting.clear()
    for (const pending of this.pending.values()) {
      window.clearTimeout(pending.timer)
      pending.reject(new Error('连接已重置'))
    }
    this.pending.clear()
    for (const session of this.outgoing.values()) {
      window.clearTimeout(session.timer)
      try {
        session.pc.close()
      } catch {
        /* 忽略 */
      }
    }
    this.outgoing.clear()
    for (const session of this.incoming.values()) {
      try {
        session.pc.close()
      } catch {
        /* 忽略 */
      }
    }
    this.incoming.clear()
    if (this.ws) {
      try {
        this.ws.onclose = null
        this.ws.close()
      } catch {
        /* 忽略 */
      }
      this.ws = null
    }
    this.wsOpenWaiters = []
  }

  stop(): void {
    this.stopped = true
    this.startedFor = ''
    this.username = ''
    this.resetSession()
    this.identity = null
    this.me = null
    this.emit({
      status: 'idle',
      deviceId: '',
      name: '',
      platform: detectPlatform(),
      error: '',
      transport: '',
    })
  }

  private connectSocket(identity: Identity): Promise<void> {
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const openWait = () => {
        if (settled) return
        settled = true
        resolve()
      }
      this.wsOpenWaiters.push(openWait)
      let ws: WebSocket
      try {
        ws = new WebSocket(socketUrl(identity.deviceId, identity.token))
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
        return
      }
      ws.binaryType = 'arraybuffer'
      this.ws = ws
      const timer = window.setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error('连接互联服务超时'))
      }, 10000)
      ws.onopen = () => {
        window.clearTimeout(timer)
        if (this.ws !== ws) return
        this.reconnectAttempt = 0
        this.lastServerAt = Date.now()
        this.emit({ status: 'online', error: '', deviceId: identity.deviceId })
        this.startPing()
        for (const waiter of this.wsOpenWaiters.splice(0)) waiter()
        openWait()
      }
      ws.onmessage = (event) => {
        if (this.ws !== ws) return
        this.lastServerAt = Date.now()
        if (typeof event.data === 'string') {
          this.handleServerText(event.data)
        } else if (event.data instanceof ArrayBuffer) {
          this.handleRelayBytes(new Uint8Array(event.data))
        } else if (event.data instanceof Blob) {
          void event.data.arrayBuffer().then((buffer) => {
            if (this.ws === ws) this.handleRelayBytes(new Uint8Array(buffer))
          })
        }
      }
      ws.onclose = () => {
        window.clearTimeout(timer)
        if (this.ws !== ws) return
        this.ws = null
        if (this.pingTimer !== null) {
          window.clearInterval(this.pingTimer)
          this.pingTimer = null
        }
        this.emit({ status: 'offline', transport: '' })
        this.closeTransports('连接已断开')
        if (!settled) {
          settled = true
          reject(new Error('连接互联服务失败'))
        }
        this.scheduleReconnect()
      }
      ws.onerror = () => {
        /* onclose 会处理重连 */
      }
    })
  }

  private scheduleReconnect(): void {
    if (this.stopped || !this.username || this.reconnectTimer !== null) return
    const delay = Math.min(10000, 1500 * 2 ** Math.min(this.reconnectAttempt, 4))
    this.reconnectAttempt += 1
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      if (this.stopped) return
      // 网络恢复或服务器重启后重新注册（令牌可能失效）并重连。
      this.startedFor = ''
      this.starting = null
      void this.start().catch(() => {
        this.scheduleReconnect()
      })
    }, delay)
  }

  private closeTransports(reason: string): void {
    for (const link of this.links.values()) {
      try {
        link.close()
      } catch {
        /* 忽略 */
      }
    }
    this.links.clear()
    this.connecting.clear()
    for (const pending of this.pending.values()) {
      window.clearTimeout(pending.timer)
      pending.reject(new Error(reason))
    }
    this.pending.clear()
  }

  private startPing(): void {
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer)
    this.pingTimer = window.setInterval(() => {
      this.sendPing()
    }, 25000)
  }

  private sendPing(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    try {
      this.ws.send(JSON.stringify({ type: 'ping' }))
    } catch {
      this.forceReconnect()
    }
  }

  /** 原生保活服务每约 20 秒触发一次，绕过 WebView 后台定时器节流。 */
  handleNativeTick(): void {
    if (this.stopped || !this.username) return
    const ws = this.ws
    if (ws && ws.readyState === WebSocket.OPEN) {
      const now = Date.now()
      // 连续多次心跳没有收到服务端任何响应，判定连接已失效并强制重连。
      if (this.lastServerAt > 0 && now - this.lastServerAt > 90_000) {
        this.forceReconnect()
        return
      }
      this.sendPing()
      return
    }
    if (ws && ws.readyState === WebSocket.CONNECTING) return
    this.forceReconnect()
  }

  /** 回到前台时快速检查通道；当前连接无响应时立即重建。 */
  handleForegroundResume(): void {
    if (this.stopped || !this.username) return
    this.reconnectAttempt = 0
    const ws = this.ws
    if (ws && ws.readyState === WebSocket.OPEN) {
      const before = this.lastServerAt
      this.sendPing()
      window.setTimeout(() => {
        if (this.ws === ws && this.lastServerAt === before) {
          this.forceReconnect()
        }
      }, 4000)
      return
    }
    if (this.starting) return
    this.forceReconnect(true)
  }

  /** 网络切换（Wi-Fi/移动网络）后立刻探测或重建连接。 */
  handleNetworkChanged(): void {
    if (this.stopped || !this.username) return
    this.reconnectAttempt = 0
    const ws = this.ws
    if (ws && ws.readyState === WebSocket.OPEN) {
      this.handleForegroundResume()
      return
    }
    if (this.starting) return
    this.forceReconnect(true)
  }

  private forceReconnect(immediate = false): void {
    if (this.stopped || !this.username || this.starting) return
    if (!immediate && Date.now() - this.lastStartAt < 8000) return
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.reconnectAttempt = 0
    this.startedFor = ''
    this.resetSession()
    void this.start().catch(() => {
      this.scheduleReconnect()
    })
  }

  async refreshMe(): Promise<P2PDevice | null> {
    if (!this.identity) return this.me
    const response = await fetch(`${serverBase()}/api/p2p/me`, {
      headers: this.deviceHeaders(),
      cache: 'no-store',
    })
    if (!response.ok) return this.me
    this.me = (await response.json()) as P2PDevice
    this.emit({ name: this.me.name, platform: this.me.platform, deviceId: this.me.id })
    return this.me
  }

  async updateMe(patch: { name?: string; allow_remote?: boolean }): Promise<P2PDevice> {
    if (!this.identity) throw new Error('设备尚未注册')
    const response = await fetch(`${serverBase()}/api/p2p/me`, {
      method: 'PATCH',
      headers: { ...this.deviceHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    })
    if (!response.ok) throw new Error(`保存设备设置失败（HTTP ${response.status}）`)
    this.me = (await response.json()) as P2PDevice
    this.emit({ name: this.me.name, platform: this.me.platform })
    return this.me
  }

  async setShares(
    shares: { path: string; label?: string; access?: 'readonly' | 'readwrite' }[],
  ): Promise<P2PShare[]> {
    if (!this.identity) throw new Error('设备尚未注册')
    const response = await fetch(`${serverBase()}/api/p2p/me/shares`, {
      method: 'PUT',
      headers: { ...this.deviceHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shares }),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(text || `保存共享目录失败（HTTP ${response.status}）`)
    }
    const data = (await response.json()) as { shares: P2PShare[] }
    if (this.me) this.me = { ...this.me, shares: data.shares }
    return data.shares
  }

  // ---------------- 发请求 ----------------

  async request<T = unknown>(
    peerId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30000,
  ): Promise<T> {
    await this.ensureStarted()
    const link = await this.ensureLink(peerId)
    if (method !== 'ping') notifyAndroidP2PActivity()
    const id = `r${++this.requestSeq}_${Date.now()}`
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('远程设备响应超时'))
      }, timeoutMs)
      this.pending.set(id, {
        peerId,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      })
      try {
        link.send({ kind: 'req', id, method, params } as RpcRequest)
        this.emit({ transport: link.kind })
      } catch (error) {
        window.clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private async ensureLink(peerId: string): Promise<Link> {
    const existing = this.links.get(peerId)
    if (existing) return existing
    const pending = this.connecting.get(peerId)
    if (pending) return pending
    const task = (async () => {
      const forceRelay =
        detectPlatform() === 'web' ||
        (() => {
          try {
            return localStorage.getItem(RELAY_FORCE_KEY) === '1'
          } catch {
            return false
          }
        })()
      if (!forceRelay && typeof RTCPeerConnection !== 'undefined' && this.config?.stun_servers?.length) {
        try {
          return await this.connectWebRTC(peerId)
        } catch {
          /* 打洞失败，降级主服务器中继 */
        }
      }
      const relay = this.createRelayLink(peerId)
      this.links.set(peerId, relay)
      return relay
    })().finally(() => {
      this.connecting.delete(peerId)
    })
    this.connecting.set(peerId, task)
    return task
  }

  private createRelayLink(peerId: string): Link {
    const encoder = new TextEncoder()
    return {
      peerId,
      kind: 'relay',
      send: (message) => {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
          throw new Error('互联服务未连接')
        }
        const payload = encoder.encode(JSON.stringify(message))
        this.ws.send(new Uint8Array(buildRelayFrame(peerId, payload)))
      },
      close: () => {
        if (this.links.get(peerId)?.kind === 'relay') this.links.delete(peerId)
      },
    }
  }

  // ---------------- WebRTC ----------------

  private sendSignal(peerId: string, session: string, data: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.ws.send(JSON.stringify({ type: 'signal', to: peerId, session, data }))
  }

  private connectWebRTC(peerId: string): Promise<Link> {
    return new Promise<Link>((resolve, reject) => {
      const pc = new RTCPeerConnection({ iceServers: this.config?.stun_servers || [] })
      const session = `s_${Math.random().toString(36).slice(2)}_${Date.now()}`
      const dc = pc.createDataChannel('dragon-tunnel', { ordered: true })
      const entry: OfferSession = {
        peerId,
        session,
        pc,
        dc,
        settled: false,
        resolve,
        reject,
        timer: window.setTimeout(() => {
          this.failOffer(session, new Error('P2P 直连超时'))
        }, WEBRTC_TIMEOUT),
      }
      this.outgoing.set(session, entry)
      pc.onicecandidate = (event) => {
        if (event.candidate) {
          this.sendSignal(peerId, session, { candidate: event.candidate.toJSON() })
        }
      }
      dc.onopen = () => {
        if (entry.settled) return
        entry.settled = true
        window.clearTimeout(entry.timer)
        this.outgoing.delete(session)
        const link: Link = {
          peerId,
          kind: 'p2p',
          send: (message) => sendDataChannelText(dc, JSON.stringify(message)),
          close: () => {
            try {
              dc.close()
              pc.close()
            } catch {
              /* 忽略 */
            }
            if (this.links.get(peerId) === link) this.links.delete(peerId)
          },
        }
        this.links.set(peerId, link)
        entry.resolve(link)
      }
      const readMessage = createDataChannelReader()
      dc.onmessage = (event) => {
        const text = readMessage(event.data)
        if (text === null) return
        this.handleLinkText(peerId, text, 'p2p', (reply) => {
          if (dc.readyState !== 'open') return
          try {
            sendDataChannelText(dc, JSON.stringify(reply))
          } catch {
            /* 通道关闭或已断开，等待对端超时处理 */
          }
        })
      }
      dc.onclose = () => {
        if (this.links.get(peerId)?.kind === 'p2p') this.links.delete(peerId)
      }
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') {
          this.failOffer(session, new Error('P2P 连接失败'))
        }
      }
      void pc
        .createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .then(() => {
          const description = pc.localDescription
          if (description) {
            this.sendSignal(peerId, session, { sdp: description.toJSON() })
          }
        })
        .catch((error) => this.failOffer(session, error))
    })
  }

  private failOffer(session: string, error: unknown): void {
    const entry = this.outgoing.get(session)
    if (!entry || entry.settled) return
    entry.settled = true
    window.clearTimeout(entry.timer)
    this.outgoing.delete(session)
    try {
      entry.pc.close()
    } catch {
      /* 忽略 */
    }
    entry.reject(error instanceof Error ? error : new Error(String(error)))
  }

  // ---------------- 信令 / 中继入站 ----------------

  private handleServerText(text: string): void {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(text) as Record<string, unknown>
    } catch {
      return
    }
    const type = message.type
    if (type === 'pong') return
    if (type === 'signal') {
      this.signalChain = this.signalChain
        .then(() => this.handleSignal(message))
        .catch(() => undefined)
      return
    }
    if (type === 'signal-error') {
      const session = String(message.session || '')
      if (session && this.outgoing.has(session)) {
        this.failOffer(session, new Error(String(message.error || '信令失败')))
      }
      return
    }
    if (type === 'relay-error') {
      const target = String(message.to || '')
      const error = new Error(String(message.error || '中继失败'))
      for (const [id, pending] of [...this.pending]) {
        if (pending.peerId === target) {
          window.clearTimeout(pending.timer)
          this.pending.delete(id)
          pending.reject(error)
        }
      }
    }
  }

  private async handleSignal(message: Record<string, unknown>): Promise<void> {
    const from = String(message.from || '')
    const session = String(message.session || '')
    const data = (message.data || {}) as Record<string, unknown>
    if (!from || !session) return
    if (data.sdp && typeof data.sdp === 'object') {
      const sdp = data.sdp as { type?: string; sdp?: string }
      if (sdp.type === 'offer') {
        await this.handleIncomingOffer(from, session, sdp)
        return
      }
      if (sdp.type === 'answer') {
        const out = this.outgoing.get(session)
        if (out && !out.settled) {
          try {
            await out.pc.setRemoteDescription(sdp as RTCSessionDescriptionInit)
          } catch (error) {
            this.failOffer(session, error)
          }
        }
        return
      }
    }
    if (data.candidate) {
      const out = this.outgoing.get(session)
      const inc = this.incoming.get(`${from}:${session}`)
      const pc = out?.pc || inc?.pc
      if (pc) {
        try {
          await pc.addIceCandidate(data.candidate as RTCIceCandidateInit)
        } catch {
          /* 候选添加失败忽略，等待其他候选 */
        }
      }
    }
  }

  private async handleIncomingOffer(
    from: string,
    session: string,
    sdp: { type?: string; sdp?: string },
  ): Promise<void> {
    const key = `${from}:${session}`
    const existing = this.incoming.get(key)
    if (existing) {
      try {
        existing.pc.close()
      } catch {
        /* 忽略 */
      }
      this.incoming.delete(key)
    }
    const pc = new RTCPeerConnection({ iceServers: this.config?.stun_servers || [] })
    const entry: IncomingSession = { peerId: from, session, pc, link: null }
    this.incoming.set(key, entry)
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal(from, session, { candidate: event.candidate.toJSON() })
      }
    }
    pc.ondatachannel = (event) => {
      const dc = event.channel
      const readMessage = createDataChannelReader()
      dc.onopen = () => {
        const link: Link = {
          peerId: from,
          kind: 'p2p',
          send: (message) => sendDataChannelText(dc, JSON.stringify(message)),
          close: () => {
            try {
              dc.close()
              pc.close()
            } catch {
              /* 忽略 */
            }
          },
        }
        entry.link = link
      }
      dc.onmessage = (event) => {
        const text = readMessage(event.data)
        if (text === null) return
        this.handleLinkText(from, text, 'p2p', (reply) => {
          if (dc.readyState !== 'open') return
          try {
            sendDataChannelText(dc, JSON.stringify(reply))
          } catch {
            /* 通道关闭或已断开，等待对端超时处理 */
          }
        })
      }
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'closed' || pc.connectionState === 'failed') {
        this.incoming.delete(key)
      }
    }
    try {
      await pc.setRemoteDescription(sdp as RTCSessionDescriptionInit)
      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      const description = pc.localDescription
      if (description) {
        this.sendSignal(from, session, { sdp: description.toJSON() })
      }
    } catch {
      try {
        pc.close()
      } catch {
        /* 忽略 */
      }
      this.incoming.delete(key)
    }
  }

  private handleRelayBytes(bytes: Uint8Array): void {
    const parsed = parseRelayFrame(bytes)
    if (!parsed) return
    const { from, payload } = parsed
    let text: string
    try {
      text = new TextDecoder().decode(payload)
    } catch {
      return
    }
    const reply = (message: TunnelMessage) => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        const encoded = new TextEncoder().encode(JSON.stringify(message))
        this.ws.send(new Uint8Array(buildRelayFrame(from, encoded)))
      }
    }
    this.handleLinkText(from, text, 'relay', reply)
  }

  // ---------------- 隧道消息 ----------------

  private handleLinkText(
    peerId: string,
    text: string,
    kind: 'p2p' | 'relay',
    reply: (message: TunnelMessage) => void,
  ): void {
    let message: TunnelMessage
    try {
      message = JSON.parse(text) as TunnelMessage
    } catch {
      return
    }
    if (!message || typeof message !== 'object') return
    if (this.state.transport !== kind) this.emit({ transport: kind })
    if (message.kind === 'res') {
      const pending = this.pending.get(message.id)
      if (!pending) return
      window.clearTimeout(pending.timer)
      this.pending.delete(message.id)
      if (message.ok) pending.resolve(message.result)
      else pending.reject(new Error(message.error || '远程操作失败'))
      return
    }
    if (message.kind === 'req') {
      if (message.method !== 'ping') notifyAndroidP2PActivity()
      void (async () => {
        try {
          const result = await handleProviderRequest(this.providerContext, peerId, message)
          reply({ kind: 'res', id: message.id, ok: true, result } as RpcResponse)
        } catch (error) {
          reply({
            kind: 'res',
            id: message.id,
            ok: false,
            error: providerErrorMessage(error),
          } as RpcResponse)
        }
      })()
    }
  }
}

export const p2pClient = new P2PClient()

installAndroidBridgeHooks()
onAndroidResume(() => p2pClient.handleForegroundResume())

if (typeof window !== 'undefined') {
  window.__dragonP2pTick = () => p2pClient.handleNativeTick()
  window.__dragonP2pNetworkChanged = () => p2pClient.handleNetworkChanged()
  window.addEventListener('online', () => p2pClient.handleNetworkChanged())
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) p2pClient.handleForegroundResume()
    })
  }
}
