import i18n from '../i18n'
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
  reportAndroidKeepAliveEvent,
} from '../api/androidKeepAlive'
import type { P2PConfig, P2PDevice, P2PShare } from '../api/p2p'
import { handleProviderRequest, providerErrorMessage, type ProviderContext } from './provider'
import {
  BINARY_FLAG_LAST,
  BINARY_FRAGMENT_BYTES,
  BINARY_FRAME_FRAGMENT,
  BINARY_FRAME_REQUEST,
  BINARY_FRAME_RESPONSE,
  CAP_BINARY,
  bytesToBase64,
  decodeBinaryFrame,
  encodeBinaryFragment,
  encodeBinaryFrame,
  isBinaryPayload,
  type RpcRequest,
  type RpcResponse,
  type TunnelMessage,
} from './protocol'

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
  sendText: (text: string) => void
  sendBinary: (bytes: Uint8Array) => void
  close: () => void
}

type ReplySink = (message: RpcResponse, payload?: Uint8Array) => void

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
/** 降级中继后自动重试 P2P：首次 1 秒，失败后指数退避，最长 30 秒一次。 */
const P2P_UPGRADE_BASE_MS = 1_000
const P2P_UPGRADE_MAX_MS = 30_000
/** P2P 短暂 disconnected 的恢复宽限；超时仍未恢复则切换中继并快速重试直连。 */
const P2P_DISCONNECT_GRACE_MS = 2500
/** 设备链路心跳：每 4 秒探测一次，单次 2.5 秒超时，连续 2 次失败判定死链。 */
const PEER_HEARTBEAT_INTERVAL_MS = 4_000
const PEER_HEARTBEAT_TIMEOUT_MS = 2_500
const PEER_HEARTBEAT_MAX_MISSES = 2
/** 主服务器 WebSocket 超过该时间无任何消息即判定半开连接并重建。 */
const SERVER_STALE_MS = 45_000
const SERVER_PING_INTERVAL_MS = 15_000
/** DataChannel 单条消息上限通常为 256KB（部分环境 64KB），大消息按字符数分片后重组。 */
const P2P_FRAGMENT_CHARS = 8192
const P2P_FRAGMENT_MARKER = '__dragonP2PFrag'

/** 超过 DataChannel 单条上限的 JSON 文本分片发送；小消息保持原样发送。 */
function sendDataChannelText(dc: RTCDataChannel, text: string): void {
  if (dc.readyState !== 'open') throw new Error(i18n.t('P2P 通道已关闭'))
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

/** DataChannel 二进制发送：超过分片大小时按 [magic,ver,FRAGMENT,last] 封头切块，有序通道上顺序到达。 */
function sendDataChannelBinary(dc: RTCDataChannel, bytes: Uint8Array): void {
  if (dc.readyState !== 'open') throw new Error(i18n.t('P2P 通道已关闭'))
  if (bytes.length <= BINARY_FRAGMENT_BYTES) {
    dc.send(bytes as unknown as ArrayBufferView<ArrayBuffer>)
    return
  }
  for (let start = 0; start < bytes.length; start += BINARY_FRAGMENT_BYTES) {
    const end = Math.min(bytes.length, start + BINARY_FRAGMENT_BYTES)
    const last = end >= bytes.length
    const fragment = encodeBinaryFragment(bytes.subarray(start, end), last)
    dc.send(fragment as unknown as ArrayBufferView<ArrayBuffer>)
  }
}

function channelBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  return null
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
  if (platform === 'desktop') return desktopDeviceName() || i18n.t('我的电脑')
  if (platform === 'android') return androidDeviceName() || i18n.t('我的手机')
  return i18n.t('浏览器')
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
  private startingSince = 0
  private startAbort: AbortController | null = null
  private startGen = 0
  private connectingSince = 0
  private stopped = false
  private wsOpenWaiters: (() => void)[] = []
  private reconnectTimer: number | null = null
  private reconnectAttempt = 0
  private pingTimer: number | null = null
  private lastServerAt = 0
  private lastStartAt = 0
  private links = new Map<string, Link>()
  private binaryPeers = new Set<string>()
  private binaryFragments = new Map<string, Uint8Array[]>()
  private connecting = new Map<string, Promise<Link>>()
  private pending = new Map<string, PendingRequest>()
  private providerOrderChains = new Map<string, Promise<void>>()
  private requestSeq = 0
  private outgoing = new Map<string, OfferSession>()
  private incoming = new Map<string, IncomingSession>()
  private upgradeTimers = new Map<string, number>()
  private upgradeNextAt = new Map<string, number>()
  private upgradeAttempts = new Map<string, number>()
  private upgrading = new Map<string, Promise<'p2p' | 'relay' | ''>>()
  private linkHeartbeatTimers = new Map<string, number>()
  private signalChain: Promise<void> = Promise.resolve()
  private providerContext: ProviderContext = {
    baseUrl: () => serverBase(),
    deviceHeaders: () => this.deviceHeaders(),
    getMe: () => this.me,
    refreshMe: () => this.refreshMe(),
  }

  getState(): P2PState {
    return { ...this.state }
  }

  getMe(): P2PDevice | null {
    return this.me
  }

  /** 读取本机设备标识（即使当前窗口尚未启动 P2P 连接），用于设置页排除自身设备。 */
  peekDeviceId(): string {
    if (this.identity?.deviceId) return this.identity.deviceId
    if (this.me?.id) return this.me.id
    try {
      const token = getStoredToken()
      const payload = token ? parseJwt(token) : null
      const username = payload?.username || ''
      if (!username) return ''
      return loadIdentity(username)?.deviceId || ''
    } catch {
      return ''
    }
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

  /** 手动重试某设备的 P2P 直连；成功后替换当前中继链路并返回 'p2p'。 */
  async retryP2P(peerId: string): Promise<'p2p' | 'relay' | ''> {
    if (this.links.get(peerId)?.kind !== 'relay') return this.getTransport(peerId)
    try {
      await this.ensureStarted()
    } catch {
      return this.getTransport(peerId)
    }
    this.upgradeAttempts.set(peerId, 0)
    this.clearUpgradeTimer(peerId)
    return this.tryUpgradeToP2P(peerId)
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
    const previousStatus = this.state.status
    this.state = { ...this.state, ...patch }
    if (patch.status !== undefined && patch.status !== previousStatus) {
      reportAndroidKeepAliveEvent(
        `p2p_${patch.status}`,
        this.state.error || this.state.transport || '',
      )
    }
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
      throw new Error(i18n.t('互联服务尚未连接，请稍后重试'))
    }
  }

  async start(): Promise<void> {
    const token = getStoredToken()
    const payload = token ? parseJwt(token) : null
    const username = payload?.username || ''
    if (!token || !username) throw new Error(i18n.t('未登录'))
    if (this.starting) return this.starting
    if (this.startedFor === username && this.state.status === 'online' && this.ws) return
    if (this.startedFor === username && this.state.status === 'connecting' && this.ws) return
    this.stopped = false
    const previousUser = this.startedFor
    this.startedFor = username
    this.username = username
    if (previousUser && previousUser !== username) this.resetSession()

    const gen = ++this.startGen
    const abort = typeof AbortController !== 'undefined' ? new AbortController() : null
    this.startAbort = abort
    this.startingSince = Date.now()
    let task: Promise<void>
    task = this.doStart(token, username, gen, abort?.signal).finally(() => {
      if (this.starting === task) {
        this.starting = null
        this.startingSince = 0
        this.startAbort = null
      }
    })
    this.starting = task
    return this.starting
  }

  /** 取消仍在进行的启动流程（后台卡死在注册/建链时由原生心跳触发重来）。 */
  private abortStarting(): void {
    this.startGen += 1
    try {
      this.startAbort?.abort()
    } catch {
      /* 忽略 */
    }
    this.startAbort = null
    this.starting = null
    this.startingSince = 0
  }

  private async doStart(
    token: string,
    username: string,
    gen: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const stale = () => gen !== this.startGen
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
          signal,
        })
        if (!response.ok) {
          const text = await response.text().catch(() => '')
          const error = new Error(text || i18n.t('设备注册失败（HTTP {{status}}）', { status: response.status })) as Error & {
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
      if (stale()) return

      try {
        const configResponse = await fetch(`${serverBase()}/api/p2p/config`, {
          cache: 'no-store',
          signal,
        })
        if (configResponse.ok) this.config = (await configResponse.json()) as P2PConfig
      } catch {
        /* 配置获取失败时使用默认设置 */
      }
      if (stale()) return
      await this.refreshMe(signal)
      if (stale()) return
      await this.connectSocket(identity)
    } catch (error) {
      if (stale()) return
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
    this.clearUpgradeScheduling()
    this.clearAllLinkHeartbeats()
    const links = [...this.links.values()]
    this.links.clear()
    this.binaryPeers.clear()
    this.binaryFragments.clear()
    this.connecting.clear()
    for (const pending of this.pending.values()) {
      window.clearTimeout(pending.timer)
      pending.reject(new Error(i18n.t('连接已重置')))
    }
    this.pending.clear()
    for (const link of links) {
      try {
        link.close()
      } catch {
        /* 忽略 */
      }
    }
    for (const session of this.outgoing.values()) {
      window.clearTimeout(session.timer)
      try {
        session.pc.close()
      } catch {
        /* 忽略 */
      }
      if (!session.settled) {
        session.settled = true
        session.reject(new Error(i18n.t('连接已重置')))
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
    this.abortStarting()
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
      this.connectingSince = Date.now()
      const timer = window.setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error(i18n.t('连接互联服务超时')))
      }, 10000)
      ws.onopen = () => {
        window.clearTimeout(timer)
        if (this.ws !== ws) return
        this.reconnectAttempt = 0
        this.connectingSince = 0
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
        this.connectingSince = 0
        if (this.pingTimer !== null) {
          window.clearInterval(this.pingTimer)
          this.pingTimer = null
        }
        this.emit({ status: 'offline', transport: '' })
        this.closeTransports(i18n.t('连接已断开'))
        if (!settled) {
          settled = true
          reject(new Error(i18n.t('连接互联服务失败')))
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
    this.clearUpgradeScheduling()
    this.clearAllLinkHeartbeats()
    const links = [...this.links.values()]
    this.links.clear()
    this.binaryPeers.clear()
    this.binaryFragments.clear()
    this.connecting.clear()
    for (const pending of this.pending.values()) {
      window.clearTimeout(pending.timer)
      pending.reject(new Error(reason))
    }
    this.pending.clear()
    for (const link of links) {
      try {
        link.close()
      } catch {
        /* 忽略 */
      }
    }
  }

  private startPing(): void {
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer)
    this.pingTimer = window.setInterval(() => {
      const ws = this.ws
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      if (this.lastServerAt > 0 && Date.now() - this.lastServerAt > SERVER_STALE_MS) {
        this.forceReconnect(true)
        return
      }
      this.sendPing()
      this.retryDueRelayUpgrades()
    }, SERVER_PING_INTERVAL_MS)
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
    const now = Date.now()
    // 息屏后 WebView 定时器会被节流，启动流程（注册/拉配置）卡住时由原生心跳兜底重来。
    if (this.starting) {
      if (this.startingSince && now - this.startingSince > 20_000) {
        this.abortStarting()
        this.forceReconnect(true)
      }
      return
    }
    const ws = this.ws
    if (ws && ws.readyState === WebSocket.OPEN) {
      // 连续多次心跳没有收到服务端任何响应，判定连接已失效并强制重连。
      if (this.lastServerAt > 0 && now - this.lastServerAt > SERVER_STALE_MS) {
        this.forceReconnect(true)
        return
      }
      this.sendPing()
      this.retryDueRelayUpgrades()
      return
    }
    if (ws && ws.readyState === WebSocket.CONNECTING) {
      // 半开网络下 socket 可能长时间停在 CONNECTING，超时后强制重建。
      if (!this.connectingSince || now - this.connectingSince > 15_000) {
        this.forceReconnect(true)
      }
      return
    }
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
      // 息屏/切后台再回来常见临时网络异常，立即重试一次中继设备的 P2P。
      this.retryRelayLinksNow()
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
    if (this.stopped || !this.username) return
    if (this.starting) {
      if (!this.startingSince || Date.now() - this.startingSince < 15_000) return
      this.abortStarting()
    }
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

  async refreshMe(signal?: AbortSignal): Promise<P2PDevice | null> {
    if (!this.identity) return this.me
    const response = await fetch(`${serverBase()}/api/p2p/me`, {
      headers: this.deviceHeaders(),
      cache: 'no-store',
      signal,
    })
    if (!response.ok) return this.me
    this.me = (await response.json()) as P2PDevice
    this.emit({ name: this.me.name, platform: this.me.platform, deviceId: this.me.id })
    return this.me
  }

  async updateMe(patch: { name?: string; allow_remote?: boolean }): Promise<P2PDevice> {
    if (!this.identity) throw new Error(i18n.t('设备尚未注册'))
    const response = await fetch(`${serverBase()}/api/p2p/me`, {
      method: 'PATCH',
      headers: { ...this.deviceHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    })
    if (!response.ok) throw new Error(i18n.t('保存设备设置失败（HTTP {{status}}）', { status: response.status }))
    this.me = (await response.json()) as P2PDevice
    this.emit({ name: this.me.name, platform: this.me.platform })
    return this.me
  }

  async setShares(
    shares: { path: string; label?: string; access?: 'readonly' | 'readwrite' }[],
  ): Promise<P2PShare[]> {
    if (!this.identity) throw new Error(i18n.t('设备尚未注册'))
    const response = await fetch(`${serverBase()}/api/p2p/me/shares`, {
      method: 'PUT',
      headers: { ...this.deviceHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shares }),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(text || i18n.t('保存共享目录失败（HTTP {{status}}）', { status: response.status }))
    }
    const data = (await response.json()) as { shares: P2PShare[] }
    if (this.me) this.me = { ...this.me, shares: data.shares }
    return data.shares
  }

  // ---------------- 发请求 ----------------

  /**
   * 发送 RPC 请求。binary 非空时（read/write/thumb 等）优先以二进制帧携带数据；
   * 对端尚未声明支持二进制帧时自动回退为 JSON + base64，保证新旧客户端互通。
   */
  async request<T = unknown>(
    peerId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30000,
    binary?: Uint8Array,
  ): Promise<T> {
    await this.ensureStarted()
    const link = await this.ensureLink(peerId)
    if (method !== 'ping') notifyAndroidP2PActivity()
    const id = `r${++this.requestSeq}_${Date.now()}`
    const useBinary = Boolean(binary) && this.binaryPeers.has(peerId)
    const request: RpcRequest = {
      kind: 'req',
      id,
      method,
      params,
      cap: CAP_BINARY,
    }
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(i18n.t('远程设备响应超时')))
      }, timeoutMs)
      this.pending.set(id, {
        peerId,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      })
      try {
        if (useBinary && binary) {
          const frame = encodeBinaryFrame(BINARY_FRAME_REQUEST, request as unknown as Record<string, unknown>, binary)
          link.sendBinary(frame)
        } else {
          if (binary) {
            request.params = { ...params, data: bytesToBase64(binary) }
          }
          link.sendText(JSON.stringify(request))
        }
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
      this.startLinkHeartbeat(peerId, relay)
      // 可能是偶发网络异常导致的降级，稍后自动重试 P2P 直连。
      this.scheduleP2PUpgrade(peerId)
      return relay
    })().finally(() => {
      this.connecting.delete(peerId)
    })
    this.connecting.set(peerId, task)
    return task
  }

  /** 当前环境是否具备 P2P 直连能力（浏览器端、强制中继或未配置 STUN 时为否）。 */
  canUseP2P(): boolean {
    if (detectPlatform() === 'web') return false
    try {
      if (localStorage.getItem(RELAY_FORCE_KEY) === '1') return false
    } catch {
      /* 无法读取本地设置时按默认允许直连 */
    }
    if (typeof RTCPeerConnection === 'undefined') return false
    return Boolean(this.config?.stun_servers?.length)
  }

  private canAttemptP2P(): boolean {
    if (!this.canUseP2P()) return false
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    return true
  }

  private clearUpgradeTimer(peerId: string): void {
    const timer = this.upgradeTimers.get(peerId)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      this.upgradeTimers.delete(peerId)
    }
    this.upgradeNextAt.delete(peerId)
  }

  private clearUpgradeScheduling(): void {
    for (const timer of this.upgradeTimers.values()) window.clearTimeout(timer)
    this.upgradeTimers.clear()
    this.upgradeNextAt.clear()
    this.upgradeAttempts.clear()
  }

  private failPendingForPeer(peerId: string, error: Error): void {
    for (const [id, pending] of [...this.pending]) {
      if (pending.peerId !== peerId) continue
      window.clearTimeout(pending.timer)
      this.pending.delete(id)
      pending.reject(error)
    }
  }

  private clearLinkHeartbeat(peerId: string): void {
    const timer = this.linkHeartbeatTimers.get(peerId)
    if (timer !== undefined) {
      window.clearInterval(timer)
      this.linkHeartbeatTimers.delete(peerId)
    }
  }

  private clearAllLinkHeartbeats(): void {
    for (const timer of this.linkHeartbeatTimers.values()) window.clearInterval(timer)
    this.linkHeartbeatTimers.clear()
  }

  /** 为当前链路启动轻量心跳：连续失败判定死链并立即失败该设备的挂起请求。 */
  private startLinkHeartbeat(peerId: string, link: Link): void {
    this.clearLinkHeartbeat(peerId)
    let misses = 0
    let probing = false
    const timer = window.setInterval(() => {
      if (this.stopped || this.links.get(peerId) !== link) {
        this.clearLinkHeartbeat(peerId)
        return
      }
      if (probing) return
      probing = true
      void this.request(peerId, 'ping', {}, PEER_HEARTBEAT_TIMEOUT_MS)
        .then(() => {
          misses = 0
        })
        .catch(() => {
          if (this.stopped || this.links.get(peerId) !== link) return
          misses += 1
          if (misses >= PEER_HEARTBEAT_MAX_MISSES) {
            this.handleLinkLost(peerId, link, i18n.t('远程设备连接无响应'))
          }
        })
        .finally(() => {
          probing = false
        })
    }, PEER_HEARTBEAT_INTERVAL_MS)
    this.linkHeartbeatTimers.set(peerId, timer)
  }

  private handleLinkLost(peerId: string, link: Link, reason: string): void {
    if (this.links.get(peerId) !== link) return
    this.links.delete(peerId)
    this.clearLinkHeartbeat(peerId)
    this.binaryFragments.delete(`p2p:${peerId}`)
    for (const [key, entry] of [...this.incoming]) {
      if (entry.link === link) this.incoming.delete(key)
    }
    try {
      link.close()
    } catch {
      /* 忽略 */
    }
    this.failPendingForPeer(peerId, new Error(reason))
    if (
      link.kind === 'p2p'
      && !this.stopped
      && this.ws
      && this.ws.readyState === WebSocket.OPEN
    ) {
      // 直连断开后立刻切回中继保持可用，并按快速退避重新尝试打洞。
      const relay = this.createRelayLink(peerId)
      this.links.set(peerId, relay)
      this.startLinkHeartbeat(peerId, relay)
      this.upgradeAttempts.set(peerId, 0)
      this.clearUpgradeTimer(peerId)
      this.scheduleP2PUpgrade(peerId)
      this.emit({ transport: 'relay' })
    }
  }

  private scheduleP2PUpgrade(peerId: string): void {
    if (!this.canAttemptP2P()) return
    if (this.upgradeTimers.has(peerId) || this.upgrading.has(peerId)) return
    if (this.links.get(peerId)?.kind !== 'relay') return
    const attempts = this.upgradeAttempts.get(peerId) ?? 0
    const delay = Math.min(
      P2P_UPGRADE_MAX_MS,
      P2P_UPGRADE_BASE_MS * 2 ** Math.min(attempts, 5),
    )
    this.upgradeNextAt.set(peerId, Date.now() + delay)
    const timer = window.setTimeout(() => {
      this.upgradeTimers.delete(peerId)
      this.upgradeNextAt.delete(peerId)
      void this.tryUpgradeToP2P(peerId)
    }, delay)
    this.upgradeTimers.set(peerId, timer)
  }

  /** 前台定时/原生保活 tick 触发：到期的中继链路重新尝试打洞。 */
  private retryDueRelayUpgrades(): void {
    if (!this.canAttemptP2P()) return
    const now = Date.now()
    for (const [peerId, link] of [...this.links]) {
      if (link.kind !== 'relay' || this.upgrading.has(peerId)) continue
      const nextAt = this.upgradeNextAt.get(peerId)
      if (nextAt === undefined) {
        this.scheduleP2PUpgrade(peerId)
        continue
      }
      if (now < nextAt) continue
      this.clearUpgradeTimer(peerId)
      void this.tryUpgradeToP2P(peerId)
    }
  }

  /** 回到前台/网络切换时立即重试所有中继设备，不再等退避计时。 */
  private retryRelayLinksNow(): void {
    if (!this.canAttemptP2P()) return
    for (const [peerId, link] of [...this.links]) {
      if (link.kind !== 'relay' || this.upgrading.has(peerId)) continue
      this.upgradeAttempts.set(peerId, 0)
      this.clearUpgradeTimer(peerId)
      void this.tryUpgradeToP2P(peerId)
    }
  }

  /** 尝试把某设备的中继链路升级为 P2P；失败保持中继并按退避继续重试。 */
  private tryUpgradeToP2P(peerId: string): Promise<'p2p' | 'relay' | ''> {
    const running = this.upgrading.get(peerId)
    if (running) return running
    const previous = this.links.get(peerId)
    if (!previous || previous.kind !== 'relay') {
      return Promise.resolve(this.getTransport(peerId))
    }
    if (!this.canAttemptP2P()) return Promise.resolve(this.getTransport(peerId))
    let failed = false
    const task = (async (): Promise<'p2p' | 'relay' | ''> => {
      try {
        const link = await this.connectWebRTC(peerId)
        if (this.stopped || this.links.get(peerId) !== link) {
          try {
            link.close()
          } catch {
            /* 忽略 */
          }
          return this.getTransport(peerId)
        }
        try {
          previous.close()
        } catch {
          /* 忽略 */
        }
        this.clearUpgradeTimer(peerId)
        this.upgradeAttempts.delete(peerId)
        this.emit({ transport: 'p2p' })
        return 'p2p'
      } catch {
        failed = true
        return this.getTransport(peerId)
      }
    })().finally(() => {
      this.upgrading.delete(peerId)
      if (failed && this.links.get(peerId)?.kind === 'relay') {
        this.upgradeAttempts.set(peerId, (this.upgradeAttempts.get(peerId) ?? 0) + 1)
        this.scheduleP2PUpgrade(peerId)
      }
    })
    this.upgrading.set(peerId, task)
    return task
  }

  private createRelayLink(peerId: string): Link {
    const encoder = new TextEncoder()
    return {
      peerId,
      kind: 'relay',
      sendText: (text) => {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
          throw new Error(i18n.t('互联服务未连接'))
        }
        const payload = encoder.encode(text)
        this.ws.send(new Uint8Array(buildRelayFrame(peerId, payload)))
      },
      sendBinary: (bytes) => {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
          throw new Error(i18n.t('互联服务未连接'))
        }
        this.ws.send(new Uint8Array(buildRelayFrame(peerId, bytes)))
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

  /** 绑定 DataChannel 的文本/二进制入站消息，统一交给隧道消息分发。 */
  private attachDataChannel(
    peerId: string,
    dc: RTCDataChannel,
    getLink: () => Link | null,
  ): void {
    dc.binaryType = 'arraybuffer'
    const readMessage = createDataChannelReader()
    const reply: ReplySink = (response, payload) => {
      const link = getLink()
      if (!link || dc.readyState !== 'open') return
      try {
        this.sendReply(link, peerId, response, payload)
      } catch {
        /* 通道关闭或已断开，等待对端超时处理 */
      }
    }
    dc.onmessage = (event) => {
      const data = event.data
      if (typeof data === 'string') {
        const text = readMessage(data)
        if (text === null) return
        this.handleLinkText(peerId, text, 'p2p', reply)
        return
      }
      const bytes = channelBytes(data)
      if (bytes) this.handleLinkBinary(peerId, bytes, 'p2p', reply)
    }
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
          this.failOffer(session, new Error(i18n.t('P2P 直连超时')))
        }, WEBRTC_TIMEOUT),
      }
      this.outgoing.set(session, entry)
      pc.onicecandidate = (event) => {
        if (event.candidate) {
          this.sendSignal(peerId, session, { candidate: event.candidate.toJSON() })
        }
      }
      let link: Link | null = null
      let graceTimer: number | null = null
      const clearGrace = () => {
        if (graceTimer !== null) {
          window.clearTimeout(graceTimer)
          graceTimer = null
        }
      }
      const failBeforeOpen = (error: Error) => {
        if (!entry.settled) this.failOffer(session, error)
      }
      dc.onopen = () => {
        if (entry.settled) return
        entry.settled = true
        window.clearTimeout(entry.timer)
        this.outgoing.delete(session)
        const created: Link = {
          peerId,
          kind: 'p2p',
          sendText: (text) => sendDataChannelText(dc, text),
          sendBinary: (bytes) => sendDataChannelBinary(dc, bytes),
          close: () => {
            clearGrace()
            try {
              dc.close()
              pc.close()
            } catch {
              /* 忽略 */
            }
            this.binaryFragments.delete(`p2p:${peerId}`)
            if (this.links.get(peerId) === created) this.links.delete(peerId)
          },
        }
        link = created
        this.links.set(peerId, created)
        this.startLinkHeartbeat(peerId, created)
        this.clearUpgradeTimer(peerId)
        this.upgradeAttempts.delete(peerId)
        entry.resolve(created)
      }
      this.attachDataChannel(peerId, dc, () => link)
      dc.onclose = () => {
        clearGrace()
        if (!link) {
          failBeforeOpen(new Error(i18n.t('P2P 通道已关闭')))
          return
        }
        this.handleLinkLost(peerId, link, i18n.t('P2P 通道已关闭'))
      }
      pc.onconnectionstatechange = () => {
        const state = pc.connectionState
        if (!link) {
          if (state === 'failed' || state === 'closed') {
            failBeforeOpen(new Error(i18n.t('P2P 连接失败')))
          }
          return
        }
        if (state === 'connected') {
          clearGrace()
          return
        }
        if (state === 'disconnected') {
          if (graceTimer !== null) return
          graceTimer = window.setTimeout(() => {
            graceTimer = null
            if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
              if (link) this.handleLinkLost(peerId, link, i18n.t('P2P 连接中断'))
            }
          }, P2P_DISCONNECT_GRACE_MS)
          return
        }
        if (state === 'failed' || state === 'closed') {
          clearGrace()
          this.handleLinkLost(peerId, link, i18n.t('P2P 连接失败'))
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
        this.failOffer(session, new Error(String(message.error || i18n.t('信令失败'))))
      }
      return
    }
    if (type === 'relay-error') {
      const target = String(message.to || '')
      const error = new Error(String(message.error || i18n.t('中继失败')))
      this.failPendingForPeer(target, error)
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
    // 浏览器端/强制中继模式只走主服务器中继，不接受对端发起的直连邀请。
    if (!this.canUseP2P()) return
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
    let graceTimer: number | null = null
    const clearGrace = () => {
      if (graceTimer !== null) {
        window.clearTimeout(graceTimer)
        graceTimer = null
      }
    }
    this.incoming.set(key, entry)
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal(from, session, { candidate: event.candidate.toJSON() })
      }
    }
    pc.ondatachannel = (event) => {
      const dc = event.channel
      let link: Link | null = null
      dc.onopen = () => {
        const previous = this.links.get(from)
        const created: Link = {
          peerId: from,
          kind: 'p2p',
          sendText: (text) => sendDataChannelText(dc, text),
          sendBinary: (bytes) => sendDataChannelBinary(dc, bytes),
          close: () => {
            clearGrace()
            try {
              dc.close()
              pc.close()
            } catch {
              /* 忽略 */
            }
            this.binaryFragments.delete(`p2p:${from}`)
            if (this.links.get(from) === created) this.links.delete(from)
          },
        }
        link = created
        entry.link = created
        // 对端发起直连时，本端若还停留在中继或尚未建链，直接切到 P2P。
        if (!previous || previous.kind === 'relay') {
          this.links.set(from, created)
          if (previous?.kind === 'relay') {
            try {
              previous.close()
            } catch {
              /* 忽略 */
            }
          }
          this.clearUpgradeTimer(from)
          this.upgradeAttempts.delete(from)
          this.startLinkHeartbeat(from, created)
          this.emit({ transport: 'p2p' })
        }
      }
      this.attachDataChannel(from, dc, () => link)
      dc.onclose = () => {
        clearGrace()
        if (entry.link) {
          this.handleLinkLost(from, entry.link, i18n.t('P2P 通道已关闭'))
        }
      }
    }
    pc.onconnectionstatechange = () => {
      const state = pc.connectionState
      if (!entry.link) {
        if (state === 'closed' || state === 'failed') {
          this.incoming.delete(key)
        }
        return
      }
      if (state === 'connected') {
        clearGrace()
        return
      }
      if (state === 'disconnected') {
        if (graceTimer !== null) return
        graceTimer = window.setTimeout(() => {
          graceTimer = null
          if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
            this.incoming.delete(key)
            if (entry.link) this.handleLinkLost(from, entry.link, i18n.t('P2P 连接中断'))
          }
        }, P2P_DISCONNECT_GRACE_MS)
        return
      }
      if (state === 'failed' || state === 'closed') {
        clearGrace()
        this.incoming.delete(key)
        if (entry.link) this.handleLinkLost(from, entry.link, i18n.t('P2P 连接失败'))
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
    const reply: ReplySink = (message, binaryPayload) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
      const wire = this.encodeReply(from, message, binaryPayload)
      if (wire.binary) {
        this.ws.send(new Uint8Array(buildRelayFrame(from, wire.binary)))
      } else if (wire.text !== undefined) {
        const encoded = new TextEncoder().encode(wire.text)
        this.ws.send(new Uint8Array(buildRelayFrame(from, encoded)))
      }
    }
    if (isBinaryPayload(payload)) {
      this.handleLinkBinary(from, payload, 'relay', reply)
      return
    }
    let text: string
    try {
      text = new TextDecoder().decode(payload)
    } catch {
      return
    }
    this.handleLinkText(from, text, 'relay', reply)
  }

  // ---------------- 隧道消息 ----------------

  private sendReply(link: Link, peerId: string, response: RpcResponse, payload?: Uint8Array): void {
    const wire = this.encodeReply(peerId, response, payload)
    if (wire.binary) link.sendBinary(wire.binary)
    else if (wire.text !== undefined) link.sendText(wire.text)
  }

  private encodeReply(
    peerId: string,
    response: RpcResponse,
    payload?: Uint8Array,
  ): { binary?: Uint8Array; text?: string } {
    if (payload && this.binaryPeers.has(peerId)) {
      return {
        binary: encodeBinaryFrame(
          BINARY_FRAME_RESPONSE,
          response as unknown as Record<string, unknown>,
          payload,
        ),
      }
    }
    if (!payload) return { text: JSON.stringify(response) }
    const base =
      response.result && typeof response.result === 'object' && !Array.isArray(response.result)
        ? (response.result as Record<string, unknown>)
        : {}
    return {
      text: JSON.stringify({ ...response, result: { ...base, data: bytesToBase64(payload) } }),
    }
  }

  private handleLinkText(
    peerId: string,
    text: string,
    kind: 'p2p' | 'relay',
    reply: ReplySink,
  ): void {
    let message: TunnelMessage
    try {
      message = JSON.parse(text) as TunnelMessage
    } catch {
      return
    }
    if (!message || typeof message !== 'object') return
    if (typeof message.cap === 'number' && (message.cap & CAP_BINARY)) {
      this.binaryPeers.add(peerId)
    }
    if (this.state.transport !== kind) this.emit({ transport: kind })
    if (message.kind === 'res') {
      this.resolvePending(message)
      return
    }
    if (message.kind === 'req') {
      this.dispatchRequest(peerId, message, kind, undefined, reply)
    }
  }

  private resolvePending(message: RpcResponse): void {
    const pending = this.pending.get(message.id)
    if (!pending) return
    window.clearTimeout(pending.timer)
    this.pending.delete(message.id)
    if (message.ok) pending.resolve(message.result)
    else pending.reject(new Error(message.error || i18n.t('远程操作失败')))
  }

  private executeProviderRequest(
    peerId: string,
    request: RpcRequest,
    binary: Uint8Array | undefined,
    reply: ReplySink,
  ): Promise<void> {
    return (async () => {
      try {
        const raw = await handleProviderRequest(this.providerContext, peerId, request, binary)
        let result: unknown = raw
        let payload: Uint8Array | undefined
        if (
          raw &&
          typeof raw === 'object' &&
          (raw as { binaryData?: unknown }).binaryData instanceof Uint8Array
        ) {
          const { binaryData, ...rest } = raw as { binaryData: Uint8Array } & Record<string, unknown>
          payload = binaryData
          result = rest
        }
        reply({ kind: 'res', id: request.id, ok: true, result, cap: CAP_BINARY } as RpcResponse, payload)
      } catch (error) {
        reply({
          kind: 'res',
          id: request.id,
          ok: false,
          error: providerErrorMessage(error),
          cap: CAP_BINARY,
        } as RpcResponse)
      }
    })()
  }

  private dispatchRequest(
    peerId: string,
    request: RpcRequest,
    kind: 'p2p' | 'relay',
    binary: Uint8Array | undefined,
    reply: ReplySink,
  ): void {
    const method = String(request.method || '')
    if (method !== 'ping') notifyAndroidP2PActivity()
    const orderedWrite =
      method === 'write' || method === 'uploadCommit' || method === 'uploadAbort'
    if (!orderedWrite) {
      void this.executeProviderRequest(peerId, request, binary, reply)
      void kind
      return
    }
    // 同一上传临时文件的写/提交/中止必须严格按到达顺序执行：
    // 既保证分块流水线写入顺序，也兼容旧版桌面端 offset===0 截断语义。
    const params = (request.params || {}) as Record<string, unknown>
    const key = `${peerId}|${String(params.accessId ?? '')}|${String(params.rel ?? '')}|${String(params.uploadId ?? '')}`
    const previous = this.providerOrderChains.get(key) ?? Promise.resolve()
    const task = previous
      .catch(() => undefined)
      .then(() => this.executeProviderRequest(peerId, request, binary, reply))
    const tail = task.catch(() => undefined)
    this.providerOrderChains.set(key, tail)
    void tail.then(() => {
      if (this.providerOrderChains.get(key) === tail) this.providerOrderChains.delete(key)
    })
    void kind
  }

  private handleLinkBinary(
    peerId: string,
    bytes: Uint8Array,
    kind: 'p2p' | 'relay',
    reply: ReplySink,
  ): void {
    if (!isBinaryPayload(bytes)) return
    if (bytes[2] === BINARY_FRAME_FRAGMENT) {
      const last = (bytes[3] & BINARY_FLAG_LAST) !== 0
      const key = `${kind}:${peerId}`
      const chunks = this.binaryFragments.get(key) || []
      chunks.push(bytes.subarray(8))
      if (!last) {
        this.binaryFragments.set(key, chunks)
        return
      }
      this.binaryFragments.delete(key)
      const total = chunks.reduce((sum, item) => sum + item.length, 0)
      const merged = new Uint8Array(total)
      let cursor = 0
      for (const item of chunks) {
        merged.set(item, cursor)
        cursor += item.length
      }
      this.handleBinaryFrame(peerId, merged, kind, reply)
      return
    }
    this.handleBinaryFrame(peerId, bytes, kind, reply)
  }

  private handleBinaryFrame(
    peerId: string,
    bytes: Uint8Array,
    kind: 'p2p' | 'relay',
    reply: ReplySink,
  ): void {
    const frame = decodeBinaryFrame(bytes)
    if (!frame) return
    const cap = typeof frame.meta.cap === 'number' ? frame.meta.cap : 0
    if (cap & CAP_BINARY) this.binaryPeers.add(peerId)
    if (this.state.transport !== kind) this.emit({ transport: kind })
    if (frame.type === BINARY_FRAME_RESPONSE) {
      const id = String(frame.meta.id || '')
      const pending = this.pending.get(id)
      if (!pending) return
      window.clearTimeout(pending.timer)
      this.pending.delete(id)
      if (frame.meta.ok === false) {
        pending.reject(new Error(String(frame.meta.error || i18n.t('远程操作失败'))))
        return
      }
      const base =
        frame.meta.result && typeof frame.meta.result === 'object' && !Array.isArray(frame.meta.result)
          ? (frame.meta.result as Record<string, unknown>)
          : {}
      pending.resolve({ ...base, data: frame.payload })
      return
    }
    if (frame.type === BINARY_FRAME_REQUEST) {
      const params =
        frame.meta.params && typeof frame.meta.params === 'object' && !Array.isArray(frame.meta.params)
          ? (frame.meta.params as Record<string, unknown>)
          : {}
      const request: RpcRequest = {
        kind: 'req',
        id: String(frame.meta.id || ''),
        method: String(frame.meta.method || ''),
        params,
        cap,
      }
      this.dispatchRequest(peerId, request, kind, frame.payload, reply)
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
