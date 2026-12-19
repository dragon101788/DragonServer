import i18n from '../i18n'
/**
 * 远程文件流式预览桥：
 * - 在页面里注册 Service Worker（public/dragon-remote-stream.js）
 * - 接收 SW 发来的 meta/read/thumb 请求，经 P2P 隧道按 Range 读取远程文件
 * - SW 不可用时组件回退到整文件 Blob 方案
 */

import { useSyncExternalStore } from 'react'
import { bytesToBase64 } from '../p2p/protocol'
import {
  openRemoteRangeReader,
  remoteThumb,
  type RemoteRangeReader,
} from './remote'

interface StreamRequest {
  __dragonRemoteStream?: boolean
  action?: string
  path?: string
  offset?: number
  length?: number
  size?: number
  port?: MessagePort
}

let installed = false
let streamReady = false
let nativeMode = false
let initPromise: Promise<boolean> | null = null
const readyListeners = new Set<() => void>()
const readers = new Map<string, Promise<RemoteRangeReader>>()

function setStreamReady(value: boolean): void {
  if (streamReady === value) return
  streamReady = value
  for (const listener of [...readyListeners]) {
    try {
      listener()
    } catch {
      /* 忽略监听器异常 */
    }
  }
}

function subscribeStreamReady(listener: () => void): () => void {
  readyListeners.add(listener)
  return () => readyListeners.delete(listener)
}

function getReader(path: string): Promise<RemoteRangeReader> {
  const existing = readers.get(path)
  if (existing) return existing
  const task = openRemoteRangeReader(path).catch((error) => {
    readers.delete(path)
    throw error
  })
  readers.set(path, task)
  if (readers.size > 8) {
    const oldest = readers.keys().next().value as string | undefined
    if (oldest && oldest !== path) readers.delete(oldest)
  }
  return task
}

const thumbQueue: (() => void)[] = []
let activeThumbs = 0

function scheduleThumb<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      activeThumbs += 1
      void task()
        .then(resolve, reject)
        .finally(() => {
          activeThumbs -= 1
          const next = thumbQueue.shift()
          if (next) next()
        })
    }
    if (activeThumbs < 4) run()
    else thumbQueue.push(run)
  })
}

function toTransferable(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

async function handleMessage(
  data: StreamRequest,
): Promise<{ reply: Record<string, unknown>; transfer?: Transferable[] }> {
  if (data.action === 'meta') {
    const reader = await getReader(data.path || '')
    return { reply: { ok: true, size: reader.size, mime: reader.mime } }
  }
  if (data.action === 'read') {
    const reader = await getReader(data.path || '')
    const bytes = await reader.read(Number(data.offset) || 0, Number(data.length) || 0)
    const buffer = toTransferable(bytes)
    return { reply: { ok: true, data: buffer }, transfer: [buffer] }
  }
  if (data.action === 'thumb') {
    const path = data.path || ''
    const size = Number(data.size) || 256
    const result = await scheduleThumb(() => remoteThumb(path, size))
    if (!result.data.length) throw new Error(i18n.t('缩略图为空'))
    const buffer = toTransferable(result.data)
    return { reply: { ok: true, data: buffer, mime: result.mime }, transfer: [buffer] }
  }
  throw new Error(i18n.t('未知的远程流操作'))
}

function installBridge(): void {
  if (installed) return
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  installed = true
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
    const data = event.data as StreamRequest | null
    if (!data || data.__dragonRemoteStream !== true) return
    const port = data.port
    if (!port) return
    void handleMessage(data).then(
      (result) => {
        try {
          port.postMessage(result.reply, result.transfer || [])
        } catch {
          /* 页面已关闭或端口已断开 */
        }
      },
      (error: unknown) => {
        try {
          port.postMessage({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
        } catch {
          /* 忽略 */
        }
      },
    )
  })
}

function basePath(): string {
  const base = import.meta.env.BASE_URL || '/'
  return base.endsWith('/') ? base : `${base}/`
}

export function isRemoteStreamReady(): boolean {
  return streamReady
}

/** 组件订阅流式通道是否就绪，就绪后触发重渲染以刷新缩略图/媒体地址。 */
export function useRemoteStreamReady(): boolean {
  return useSyncExternalStore(
    subscribeStreamReady,
    () => streamReady,
    () => false,
  )
}

export function initRemoteStream(): Promise<boolean> {
  if (initPromise) return initPromise
  installBridge()
  // 桌面客户端：dragon:// 自定义协议不支持 Service Worker，改走主进程
  // dragon-local://remote-stream 协议 + IPC 桥接读取。
  const nativeBridge = typeof window !== 'undefined' ? window.dragonDesktop?.remoteStream : undefined
  if (nativeBridge?.onRequest) {
    nativeMode = true
    nativeBridge.onRequest(async (request) => {
      const result = await handleMessage({ ...request, __dragonRemoteStream: true })
      const reply = { ...result.reply }
      const data = reply.data as ArrayBuffer | undefined
      if (data) reply.data = bytesToBase64(new Uint8Array(data))
      return reply
    })
    setStreamReady(true)
    initPromise = Promise.resolve(true)
    return initPromise
  }
  initPromise = (async () => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false
    try {
      const base = basePath()
      await navigator.serviceWorker.register(`${base}dragon-remote-stream.js`, { scope: base })
      await navigator.serviceWorker.ready
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, 2500)
          const onChange = () => {
            window.clearTimeout(timer)
            navigator.serviceWorker.removeEventListener('controllerchange', onChange)
            resolve()
          }
          navigator.serviceWorker.addEventListener('controllerchange', onChange)
        })
      }
      setStreamReady(Boolean(navigator.serviceWorker.controller))
      return streamReady
    } catch {
      setStreamReady(false)
      return false
    }
  })()
  return initPromise
}

export function buildRemoteStreamUrl(virtualPath: string): string {
  if (nativeMode) {
    return `dragon-local://remote-stream/?path=${encodeURIComponent(virtualPath)}`
  }
  return `${basePath()}__dragon_remote_stream__?path=${encodeURIComponent(virtualPath)}`
}

export function buildRemoteThumbUrl(
  virtualPath: string,
  size: number,
  version?: string,
): string {
  const params = new URLSearchParams({ path: virtualPath, size: String(size) })
  if (version) params.set('v', version)
  if (nativeMode) return `dragon-local://remote-thumb/?${params.toString()}`
  return `${basePath()}__dragon_remote_thumb__?${params.toString()}`
}
