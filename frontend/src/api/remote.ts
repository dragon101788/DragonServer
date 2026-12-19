/** 远程设备文件访问：把其他客户端共享目录映射为 /_remote/<deviceId>/<accessId>/<rel...> 虚拟路径。 */

import { listP2PPeers, type P2PDevice } from './p2p'
import { p2pClient } from '../p2p/client'
import {
  base64ToBytes,
  CHUNK_BYTES,
  type AccessEntry,
} from '../p2p/protocol'
import { throttleP2P } from '../p2p/transferControl'
import type { DirectoryListing, Entry } from './types'
import i18n from '../i18n'

export const REMOTE_ROOT = '/_remote'

interface ParsedRemotePath {
  deviceId: string
  accessId: string
  rel: string
}

const MAX_BLOB_CACHE = 6

let peersCache: { at: number; devices: P2PDevice[] } | null = null
let peersPromise: Promise<P2PDevice[]> | null = null
let lastPeers: P2PDevice[] = []
const blobUrls = new Map<string, string>()
const blobPending = new Map<string, Promise<string>>()

export function normalizeRemotePath(value: string | null | undefined): string {
  if (!value) return '/'
  const parts = value
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.')
  return parts.length ? `/${parts.join('/')}` : '/'
}

export function isRemotePath(value: string | null | undefined): boolean {
  if (!value) return false
  const normalized = normalizeRemotePath(value)
  return normalized === REMOTE_ROOT || normalized.startsWith(`${REMOTE_ROOT}/`)
}

export function parseRemotePath(value: string): ParsedRemotePath | null {
  const normalized = normalizeRemotePath(value)
  if (!normalized.startsWith(`${REMOTE_ROOT}/`)) return null
  const parts = normalized.slice(REMOTE_ROOT.length + 1).split('/').filter(Boolean)
  return {
    deviceId: parts[0] || '',
    accessId: parts[1] || '',
    rel: parts.slice(2).join('/'),
  }
}

export function buildRemotePath(deviceId: string, accessId?: string, rel?: string): string {
  let path = `${REMOTE_ROOT}/${deviceId}`
  if (accessId) path += `/${accessId}`
  if (rel) path += `/${rel}`
  return path
}

export function invalidateRemotePeers(): void {
  peersCache = null
}

export async function loadRemotePeers(force = false): Promise<P2PDevice[]> {
  if (!force && peersCache && Date.now() - peersCache.at < 2000) return peersCache.devices
  if (peersPromise) return peersPromise
  peersPromise = listP2PPeers()
    .then((data) => {
      const devices = Array.isArray(data.devices) ? data.devices : []
      peersCache = { at: Date.now(), devices }
      lastPeers = devices
      return devices
    })
    .finally(() => {
      peersPromise = null
    })
  return peersPromise
}

function findDevice(devices: P2PDevice[], deviceId: string): P2PDevice | null {
  return devices.find((device) => device.id === deviceId) || null
}

function findAccess(device: P2PDevice, accessId: string): AccessEntry | null {
  return (device.access || []).find((item) => item.id === accessId) || null
}

function errorMessage(error: unknown): Error {
  if (error instanceof Error) return error
  return new Error(String(error))
}

async function remoteRequest<T>(
  deviceId: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 30000,
  binary?: Uint8Array,
): Promise<T> {
  const devices = await loadRemotePeers()
  const device = findDevice(devices, deviceId)
  if (!device) throw new Error(i18n.t('设备不存在或无权访问'))
  if (!device.online) throw new Error(i18n.t('目标设备离线'))
  return p2pClient.request<T>(deviceId, method, params, timeoutMs, binary)
}

function directoryLimits(readwrite: boolean): Entry['limits'] {
  return readwrite ? ['download', 'upload', 'delete'] : ['download']
}

function fileLimits(readwrite: boolean): Entry['limits'] {
  return readwrite ? ['download', 'delete'] : ['download']
}

function baseEntry(path: string, name: string, dir: boolean, readwrite: boolean): Entry {
  return {
    path,
    name,
    type: dir ? 'directory' : 'file',
    readonly: !readwrite,
    contentType: dir ? 'httpd/unix-directory' : 'application/octet-stream',
    size: 0,
    created: '',
    modified: '',
    limits: dir ? directoryLimits(readwrite) : fileLimits(readwrite),
  }
}

function selfDirectory(path: string, name: string, limits: Entry['limits']): Entry {
  return {
    path,
    name,
    type: 'directory',
    readonly: true,
    contentType: 'httpd/unix-directory',
    size: 0,
    created: '',
    modified: '',
    limits,
  }
}

interface ProviderRawEntry {
  name: string
  rel: string
  dir: boolean
  size: number
  mtime: number
  mime: string
  restricted?: boolean
}

function providerEntry(
  device: P2PDevice,
  access: AccessEntry,
  raw: ProviderRawEntry,
  requestedRel?: string,
): Entry {
  const readwrite = access.access === 'readwrite' && !raw.restricted
  const rel = requestedRel !== undefined ? requestedRel : String(raw.rel || '')
  const path = buildRemotePath(device.id, access.id, rel)
  const name = requestedRel !== undefined ? raw.name || rel.split('/').pop() || access.label : raw.name
  return {
    path,
    name,
    type: raw.dir ? 'directory' : 'file',
    readonly: !readwrite,
    contentType: raw.mime || (raw.dir ? 'httpd/unix-directory' : 'application/octet-stream'),
    size: Number(raw.size) || 0,
    created: '',
    modified: raw.mtime ? new Date(Number(raw.mtime)).toISOString() : '',
    limits: raw.dir ? directoryLimits(readwrite) : fileLimits(readwrite),
  }
}

export interface RemoteListOptions {
  ifNoneMatch?: string
  cachedListing?: DirectoryListing
}

export async function remoteList(
  virtualPath: string,
  signal?: AbortSignal,
  options: RemoteListOptions = {},
): Promise<DirectoryListing> {
  if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
  const normalized = normalizeRemotePath(virtualPath)

  if (normalized === REMOTE_ROOT) {
    const devices = await loadRemotePeers(true)
    const selfId = p2pClient.getMe()?.id || ''
    const entries: Entry[] = devices
      .filter((device) => device.online && device.id !== selfId)
      .map((device) => {
        const label = `${device.name}${device.is_own ? '' : ` · ${device.username}`}`
        const entry = baseEntry(buildRemotePath(device.id), label, true, false)
        entry.readonly = true
        entry.limits = []
        return entry
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    return {
      entries,
      self: { ...selfDirectory(REMOTE_ROOT, i18n.t('远程设备'), []), readonly: true },
      quota: null,
      etag: `remote:${Date.now()}`,
    }
  }

  const parsed = parseRemotePath(normalized)
  if (!parsed || !parsed.deviceId) throw new Error(i18n.t('远程路径无效'))
  const devices = await loadRemotePeers()
  const device = findDevice(devices, parsed.deviceId)
  if (!device) throw new Error(i18n.t('设备不存在或无权访问'))

  if (!parsed.accessId) {
    if (!device.online) throw new Error(i18n.t('目标设备离线'))
    const accessList = device.access || []
    const entries = accessList.map((access) => {
      const readwrite = access.access === 'readwrite'
      const suffix = access.prefix ? ` / ${access.prefix}` : ''
      const readonlyTag = readwrite ? '' : i18n.t('（只读）')
      return {
        ...baseEntry(
          buildRemotePath(device.id, access.id),
          `${access.label}${suffix}${readonlyTag}`,
          true,
          readwrite,
        ),
      }
    })
    return {
      entries,
      self: selfDirectory(buildRemotePath(device.id), device.name, []),
      quota: null,
      etag: `remote:${device.id}:${accessList.length}:${Date.now()}`,
    }
  }

  const access = findAccess(device, parsed.accessId)
  if (!access) throw new Error(i18n.t('无权访问该目录或授权已撤销'))
  if (!device.online) throw new Error(i18n.t('目标设备离线'))
  const etagPrefix = `remote:${device.id}:${access.id}:${parsed.rel}:`
  const providerEtag =
    options.ifNoneMatch?.startsWith(etagPrefix)
      ? options.ifNoneMatch.slice(etagPrefix.length)
      : ''
  const result = await remoteRequest<{
    entries?: ProviderRawEntry[]
    notModified?: boolean
    etag?: string
  }>(
    device.id,
    'list',
    {
      accessId: access.id,
      rel: parsed.rel,
      ...(providerEtag ? { ifNoneMatch: providerEtag } : {}),
    },
  )
  const readwrite = access.access === 'readwrite'
  const self = {
    ...selfDirectory(normalized, parsed.rel.split('/').pop() || access.label, directoryLimits(readwrite)),
    readonly: !readwrite,
  }
  const etag = result.etag ? `${etagPrefix}${result.etag}` : `remote:${Date.now()}`
  if (result.notModified && options.cachedListing) {
    return { ...options.cachedListing, self, quota: null, etag }
  }
  const entries = (result.entries || []).map((raw) => providerEntry(device, access, raw))
  return {
    entries,
    self,
    quota: null,
    etag,
  }
}

/** 在远程共享目录内递归搜索文件名（最多 500 项）。 */
export async function remoteSearch(
  virtualPath: string,
  query: string,
  signal?: AbortSignal,
): Promise<Entry[]> {
  if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
  const term = String(query || '').trim()
  if (!term) return []
  const normalized = normalizeRemotePath(virtualPath)
  const parsed = parseRemotePath(normalized)
  if (!parsed || !parsed.deviceId) return []
  const devices = await loadRemotePeers()
  const device = findDevice(devices, parsed.deviceId)
  if (!device) throw new Error(i18n.t('设备不存在或无权访问'))
  if (!device.online) throw new Error(i18n.t('目标设备离线'))
  if (!parsed.accessId) {
    const results: Entry[] = []
    for (const access of device.access || []) {
      const result = await remoteRequest<{ entries?: ProviderRawEntry[] }>(
        device.id,
        'search',
        { accessId: access.id, rel: '', query: term },
        120000,
      )
      for (const raw of result.entries || []) {
        if (results.length >= 500) break
        results.push(providerEntry(device, access, raw))
      }
      if (results.length >= 500) break
    }
    return results
  }
  const access = findAccess(device, parsed.accessId)
  if (!access) throw new Error(i18n.t('无权访问该目录或授权已撤销'))
  const result = await remoteRequest<{ entries?: ProviderRawEntry[] }>(
    device.id,
    'search',
    { accessId: access.id, rel: parsed.rel, query: term },
    120000,
  )
  return (result.entries || []).slice(0, 500).map((raw) => providerEntry(device, access, raw))
}

export async function remoteGetEntry(virtualPath: string): Promise<Entry | null> {
  const normalized = normalizeRemotePath(virtualPath)
  if (normalized === REMOTE_ROOT) {
    return { ...selfDirectory(REMOTE_ROOT, i18n.t('远程设备'), []), readonly: true }
  }
  const parsed = parseRemotePath(normalized)
  if (!parsed || !parsed.deviceId) return null
  const devices = await loadRemotePeers()
  const device = findDevice(devices, parsed.deviceId)
  if (!device) return null
  if (!parsed.accessId) {
    return selfDirectory(buildRemotePath(device.id), device.name, [])
  }
  const access = findAccess(device, parsed.accessId)
  if (!access) return null
  if (!parsed.rel) {
    const readwrite = access.access === 'readwrite'
    return {
      ...selfDirectory(normalized, access.label, directoryLimits(readwrite)),
      readonly: !readwrite,
    }
  }
  const raw = await remoteRequest<ProviderRawEntry>(
    device.id,
    'stat',
    { accessId: access.id, rel: parsed.rel },
    15000,
  ).catch((error) => {
    throw errorMessage(error)
  })
  return providerEntry(device, access, raw, parsed.rel)
}

interface ReadResult {
  /** 二进制帧返回 Uint8Array；旧版对端 JSON 回退返回 base64 字符串。 */
  data: Uint8Array | string
  length?: number
  mime?: string
}

/** 统一读取 RPC 返回的数据：二进制帧直接使用，旧版回退按 base64 解码。 */
function resultBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (typeof data === 'string') return base64ToBytes(data)
  return new Uint8Array(0)
}

export interface RemoteReadOptions {
  maxBytes?: number
  onProgress?: (loaded: number, total: number) => void
  signal?: AbortSignal
  /** 断点续传：从指定偏移开始读取（默认 0）。 */
  startOffset?: number
}

/** 单条设备链路上同时在途的 512KB 分块数（流水线窗口）。 */
const REMOTE_PIPELINE_WINDOW = 4

function abortError(): DOMException {
  return new DOMException(i18n.t('已取消'), 'AbortError')
}

function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

interface RemoteReadTarget {
  deviceId: string
  accessId: string
  rel: string
}

/**
 * 带窗口流水线的远程分块读取：最多 REMOTE_PIPELINE_WINDOW 个 read RPC 同时在途，
 * 响应按偏移顺序交给 onChunk，保持原有顺序语义并支持取消；返回已读取字节数。
 */
async function readRemoteChunksPipelined(
  target: RemoteReadTarget,
  startOffset: number,
  endOffset: number,
  onChunk: (offset: number, bytes: Uint8Array) => void | Promise<void>,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
  progressTotal?: number,
): Promise<number> {
  if (signal?.aborted) throw abortError()
  interface Slot {
    offset: number
    length: number
    promise: Promise<ReadResult>
  }
  const slots: Slot[] = []
  let nextOffset = startOffset
  let delivered = startOffset
  let stopped = false
  const fill = (): void => {
    while (!stopped && slots.length < REMOTE_PIPELINE_WINDOW && nextOffset < endOffset) {
      const offset = nextOffset
      const length = Math.min(CHUNK_BYTES, endOffset - offset)
      nextOffset += length
      const promise = remoteRequest<ReadResult>(
        target.deviceId,
        'read',
        { accessId: target.accessId, rel: target.rel, offset, length },
        60000,
      )
      // 提前拦截被丢弃请求的异常，避免取消/短读时出现未处理拒绝。
      void promise.catch(() => undefined)
      slots.push({ offset, length, promise })
    }
  }
  fill()
  try {
    while (slots.length) {
      if (signal?.aborted) throw abortError()
      const slot = slots.shift() as Slot
      const result = await waitWithAbort(slot.promise, signal)
      if (signal?.aborted) throw abortError()
      const bytes = resultBytes(result.data)
      if (!bytes.length) break
      const take = Math.min(bytes.length, slot.length)
      const chunk = take === bytes.length ? bytes : bytes.subarray(0, take)
      await onChunk(delivered, chunk)
      delivered += take
      onProgress?.(delivered, progressTotal ?? endOffset)
      if (take < slot.length) break
      fill()
    }
  } finally {
    stopped = true
  }
  return delivered - startOffset
}

async function remoteOpenRead(
  virtualPath: string,
  options: RemoteReadOptions,
): Promise<{
  deviceId: string
  accessId: string
  rel: string
  size: number
  mime: string
}> {
  const parsed = parseRemotePath(virtualPath)
  if (!parsed || !parsed.deviceId || !parsed.accessId || !parsed.rel) {
    throw new Error(i18n.t('不是可读取的远程文件'))
  }
  const devices = await loadRemotePeers()
  const device = findDevice(devices, parsed.deviceId)
  if (!device) throw new Error(i18n.t('设备不存在或无权访问'))
  const access = findAccess(device, parsed.accessId)
  if (!access) throw new Error(i18n.t('无权访问该文件或授权已撤销'))
  if (!device.online) throw new Error(i18n.t('目标设备离线'))
  const stat = await remoteRequest<ProviderRawEntry>(
    device.id,
    'stat',
    { accessId: access.id, rel: parsed.rel },
    15000,
  )
  if (stat.dir) throw new Error(i18n.t('不能读取目录'))
  const size = Number(stat.size) || 0
  if (options.maxBytes !== undefined && size > options.maxBytes) {
    throw new Error(i18n.t('文件过大，无法在线预览，请下载后查看'))
  }
  return {
    deviceId: device.id,
    accessId: access.id,
    rel: parsed.rel,
    size,
    mime: stat.mime || 'application/octet-stream',
  }
}

/**
 * 流式读取远程文件：每收到一块就交给 onChunk，不在内存里合并整文件，
 * 适合下载落盘等大文件场景。返回 MIME 与文件大小。
 */
export async function remoteStream(
  virtualPath: string,
  onChunk: (bytes: Uint8Array) => void,
  options: RemoteReadOptions = {},
): Promise<{ mime: string; size: number }> {
  const target = await remoteOpenRead(virtualPath, options)
  if (target.size === 0) {
    options.onProgress?.(0, 0)
    return { mime: target.mime, size: 0 }
  }
  const offset = Math.max(0, Math.min(target.size, Math.floor(Number(options.startOffset) || 0)))
  options.onProgress?.(offset, target.size)
  await readRemoteChunksPipelined(
    target,
    offset,
    target.size,
    async (_chunkOffset, bytes) => {
      await throttleP2P(bytes.length, options.signal)
      onChunk(bytes)
    },
    options.signal,
    options.onProgress,
    target.size,
  )
  return { mime: target.mime, size: target.size }
}

export async function remoteReadAll(
  virtualPath: string,
  options: RemoteReadOptions = {},
): Promise<{ bytes: Uint8Array; mime: string; size: number }> {
  const chunks: Uint8Array[] = []
  const { mime, size } = await remoteStream(
    virtualPath,
    (bytes) => {
      chunks.push(bytes)
    },
    options,
  )
  const total = chunks.reduce((sum, item) => sum + item.length, 0)
  const merged = new Uint8Array(total)
  let cursor = 0
  for (const chunk of chunks) {
    merged.set(chunk, cursor)
    cursor += chunk.length
  }
  return { bytes: merged, mime, size }
}

export async function remoteReadArrayBuffer(virtualPath: string, maxBytes: number): Promise<ArrayBuffer> {
  const { bytes } = await remoteReadAll(virtualPath, { maxBytes })
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  return copy.buffer
}

interface RemoteTarget {
  deviceId: string
  accessId: string
  rel: string
}

async function resolveRemoteWrite(virtualPath: string): Promise<RemoteTarget> {
  const parsed = parseRemotePath(virtualPath)
  if (!parsed || !parsed.deviceId || !parsed.accessId || !parsed.rel) {
    throw new Error(i18n.t('不是可写入的远程路径'))
  }
  const devices = await loadRemotePeers()
  const device = findDevice(devices, parsed.deviceId)
  if (!device) throw new Error(i18n.t('设备不存在或无权访问'))
  const access = findAccess(device, parsed.accessId)
  if (!access) throw new Error(i18n.t('无权访问该目录或授权已撤销'))
  if (access.access !== 'readwrite') throw new Error(i18n.t('当前授权为只读，不能上传文件'))
  if (!device.online) throw new Error(i18n.t('目标设备离线'))
  return { deviceId: device.id, accessId: access.id, rel: parsed.rel }
}

export interface RemoteRangeReader {
  size: number
  mime: string
  read: (offset: number, length: number, signal?: AbortSignal) => Promise<Uint8Array>
}

async function readRemoteTargetRange(
  target: { deviceId: string; accessId: string; rel: string; size: number },
  offset: number,
  length: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
  const start = Math.max(0, Math.floor(offset))
  const end = Math.min(target.size, start + Math.max(0, Math.floor(length)))
  if (end <= start) return new Uint8Array(0)
  const out = new Uint8Array(end - start)
  let filled = 0
  await readRemoteChunksPipelined(
    target,
    start,
    end,
    async (offset, bytes) => {
      await throttleP2P(bytes.length, signal)
      const at = offset - start
      out.set(bytes, at)
      filled = Math.max(filled, at + bytes.length)
    },
    signal,
  )
  return filled === out.length ? out : out.slice(0, filled)
}

/** 打开远程文件的随机读取句柄（供流式预览/分段读取复用同一次 stat）。 */
export async function openRemoteRangeReader(
  virtualPath: string,
  signal?: AbortSignal,
): Promise<RemoteRangeReader> {
  if (signal?.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
  const target = await remoteOpenRead(virtualPath, {})
  return {
    size: target.size,
    mime: target.mime,
    read: (offset, length, abort) => readRemoteTargetRange(target, offset, length, abort),
  }
}

/**
 * 读取远程文件的一段字节（跨端复制/移动用），自动按隧道分块上限循环拉取。
 * 偏移超出文件末尾时返回空数组。
 */
export async function remoteReadRange(
  virtualPath: string,
  offset: number,
  length: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
  const target = await remoteOpenRead(virtualPath, {})
  return readRemoteTargetRange(target, offset, length, signal)
}

/** 把一块数据写入远程文件指定偏移（跨端复制/移动用），单块不超过隧道分块上限。 */
export async function remoteWriteChunk(
  virtualPath: string,
  offset: number,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
  if (bytes.length > CHUNK_BYTES) throw new Error(i18n.t('写入分块过大'))
  const target = await resolveRemoteWrite(virtualPath)
  await throttleP2P(bytes.length, signal)
  await remoteRequest(
    target.deviceId,
    'write',
    { accessId: target.accessId, rel: target.rel, offset },
    60000,
    bytes,
  )
}

export interface RemoteUploadProgress {
  loaded: number
  total: number
  percent: number
  /** 从临时文件恢复续传时为 true。 */
  resumed?: boolean
}

const UPLOAD_RESUME_PREFIX = 'dragon.p2p.upload:'

function newUploadId(): string {
  return `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

function resumeStorageKey(virtualPath: string, file: Blob): string {
  const modified = Number((file as Blob & { lastModified?: number }).lastModified) || 0
  return `${UPLOAD_RESUME_PREFIX}${virtualPath}:${file.size}:${modified}`
}

function readResumeId(key: string): string {
  try {
    const value = sessionStorage.getItem(key) || ''
    return /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : ''
  } catch {
    return ''
  }
}

function writeResumeId(key: string, uploadId: string): void {
  try {
    if (uploadId) sessionStorage.setItem(key, uploadId)
    else sessionStorage.removeItem(key)
  } catch {
    /* 隐私模式等存储不可用时无法跨刷新续传 */
  }
}

function unsupportedMethod(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('不支持的操作')
}

/**
 * 上传文件到远程设备：
 * - 先写同目录临时文件（*.dragon-part-<uploadId>），写完后原子替换目标，取消/失败不留半成品；
 * - 临时文件与 uploadId 记在 sessionStorage，断网或重试时从已写入位置继续；
 * - 旧版被访问端不支持 uploadBegin/uploadCommit 时自动回退为直接分块写入。
 */
export async function remotePut(
  virtualPath: string,
  file: Blob,
  onProgress?: (progress: RemoteUploadProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const target = await resolveRemoteWrite(virtualPath)
  const total = file.size
  const storageKey = resumeStorageKey(virtualPath, file)
  let uploadId = readResumeId(storageKey) || newUploadId()

  let offset = 0
  let resumable = true
  let supportsPipeline = false
  try {
    const begin = await remoteRequest<{ offset?: number; pipeline?: boolean }>(
      target.deviceId,
      'uploadBegin',
      { accessId: target.accessId, rel: target.rel, uploadId, size: total },
      30000,
    )
    offset = Math.max(0, Math.min(total, Math.floor(Number(begin.offset) || 0)))
    supportsPipeline = begin.pipeline === true
    writeResumeId(storageKey, uploadId)
  } catch (error) {
    if (signal?.aborted) throw new DOMException(i18n.t('上传已取消'), 'AbortError')
    if (!unsupportedMethod(error)) throw error
    resumable = false
    offset = 0
    uploadId = ''
  }

  if (offset > 0) {
    onProgress?.({
      loaded: offset,
      total,
      percent: total > 0 ? Math.round((offset / total) * 100) : 100,
      resumed: true,
    })
  }

  const writeChunk = async (start: number, bytes: Uint8Array): Promise<void> => {
    const params: Record<string, unknown> = {
      accessId: target.accessId,
      rel: target.rel,
      offset: start,
    }
    if (resumable && uploadId) params.uploadId = uploadId
    await remoteRequest(target.deviceId, 'write', params, 60000, bytes)
  }

  try {
    if (total === 0) {
      await writeChunk(0, new Uint8Array(0))
    } else {
      const pipelineWindow = resumable && supportsPipeline ? REMOTE_PIPELINE_WINDOW : 1
      const reportProgress = (loaded: number): void => {
        onProgress?.({
          loaded,
          total,
          percent: total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 100,
        })
      }
      const queue: Promise<void>[] = []
      const inFlight = new Set<Promise<void>>()
      let nextCursor = offset
      let completedBytes = offset
      let failed: unknown = null
      let hasFailed = false
      const recordFailure = (error: unknown): void => {
        if (!hasFailed) {
          hasFailed = true
          failed = error
        }
      }
      try {
        while (nextCursor < total) {
          if (hasFailed) throw failed ?? new Error(i18n.t('上传失败'))
          if (signal?.aborted) throw new DOMException(i18n.t('上传已取消'), 'AbortError')
          while (queue.length >= pipelineWindow) {
            await queue.shift()
          }
          if (hasFailed) throw failed ?? new Error(i18n.t('上传失败'))
          if (signal?.aborted) throw new DOMException(i18n.t('上传已取消'), 'AbortError')
          const start = nextCursor
          const end = Math.min(start + CHUNK_BYTES, total)
          nextCursor = end
          const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer())
          if (hasFailed) throw failed ?? new Error(i18n.t('上传失败'))
          if (signal?.aborted) throw new DOMException(i18n.t('上传已取消'), 'AbortError')
          await throttleP2P(bytes.length, signal)
          if (hasFailed) throw failed ?? new Error(i18n.t('上传失败'))
          if (signal?.aborted) throw new DOMException(i18n.t('上传已取消'), 'AbortError')
          const task = writeChunk(start, bytes).then(() => {
            completedBytes += bytes.length
            reportProgress(completedBytes)
          })
          void task.catch((error: unknown) => {
            recordFailure(error)
          })
          queue.push(task)
          inFlight.add(task)
          void task.then(
            () => inFlight.delete(task),
            () => inFlight.delete(task),
          )
        }
        while (queue.length) await queue.shift()
        if (hasFailed) throw failed ?? new Error(i18n.t('上传失败'))
      } catch (error) {
        recordFailure(error)
        // 等已在途写入结束，避免 uploadAbort 删除临时文件后又被晚到的写入重建。
        await Promise.allSettled([...inFlight])
        throw failed ?? error
      }
    }
    if (resumable && uploadId) {
      await remoteRequest(
        target.deviceId,
        'uploadCommit',
        { accessId: target.accessId, rel: target.rel, uploadId },
        60000,
      )
      writeResumeId(storageKey, '')
    }
    onProgress?.({ loaded: total, total, percent: 100 })
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      if (resumable && uploadId) {
        await remoteRequest(
          target.deviceId,
          'uploadAbort',
          { accessId: target.accessId, rel: target.rel, uploadId },
          15000,
        ).catch(() => undefined)
        writeResumeId(storageKey, '')
      }
      throw error instanceof DOMException ? error : new DOMException(i18n.t('上传已取消'), 'AbortError')
    }
    // 网络/超时等错误保留临时文件与 uploadId，下次上传同一文件可续传。
    throw error
  }
}

export async function remoteMkdir(virtualPath: string): Promise<void> {
  const parsed = parseRemotePath(virtualPath)
  if (!parsed || !parsed.deviceId || !parsed.accessId || !parsed.rel) {
    throw new Error(i18n.t('不是可创建的远程路径'))
  }
  await remoteRequest(parsed.deviceId, 'mkdir', { accessId: parsed.accessId, rel: parsed.rel })
}

export async function remoteThumb(
  virtualPath: string,
  size: number,
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; mime: string }> {
  if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
  const parsed = parseRemotePath(virtualPath)
  if (!parsed || !parsed.deviceId || !parsed.accessId) {
    throw new Error(i18n.t('无法读取该远程项目的缩略图'))
  }
  const requested = Math.max(64, Math.min(1024, Math.round(size) || 256))
  const result = await remoteRequest<ReadResult>(
    parsed.deviceId,
    'thumb',
    { accessId: parsed.accessId, rel: parsed.rel, size: requested },
    30000,
  )
  return {
    data: resultBytes(result.data),
    mime: result.mime || 'image/jpeg',
  }
}

interface RemoteEndpoint {
  deviceId: string
  accessId: string
  rel: string
}

function resolveRemoteEndpoint(value: string, action: string): RemoteEndpoint {
  const parsed = parseRemotePath(value)
  if (!parsed || !parsed.deviceId || !parsed.accessId || !parsed.rel) {
    throw new Error(i18n.t('不是可{{action}}的远程路径', { action: i18n.t(action) }))
  }
  return { deviceId: parsed.deviceId, accessId: parsed.accessId, rel: parsed.rel }
}

async function ensureRemoteEndpoint(endpoint: RemoteEndpoint, needWrite: boolean): Promise<void> {
  const devices = await loadRemotePeers()
  const device = findDevice(devices, endpoint.deviceId)
  if (!device) throw new Error(i18n.t('设备不存在或无权访问'))
  const access = findAccess(device, endpoint.accessId)
  if (!access) throw new Error(i18n.t('无权访问该目录或授权已撤销'))
  if (!device.online) throw new Error(i18n.t('目标设备离线'))
  if (needWrite && access.access !== 'readwrite') {
    throw new Error(i18n.t('当前授权为只读，不能修改文件'))
  }
}

export interface RemoteTransferProgress {
  loaded: number
  total: number
  percent: number
}

export type RemoteTransferProgressHandler = (progress: RemoteTransferProgress) => void

/** 跨共享目录/跨设备复制：先规划目录树与总字节，再逐块复制到目标临时文件后移动替换；失败时清理目标。 */
async function copyRemoteAcross(
  source: RemoteEndpoint,
  destination: RemoteEndpoint,
  signal?: AbortSignal,
  onProgress?: RemoteTransferProgressHandler,
): Promise<void> {
  await ensureRemoteEndpoint(source, false)
  await ensureRemoteEndpoint(destination, true)

  const dirs: { src: string; dst: string }[] = []
  const files: { src: string; dst: string; size: number }[] = []
  let rootIsDir = false

  const planEntry = async (srcRel: string, dstRel: string, top: boolean): Promise<void> => {
    if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
    const stat = await remoteRequest<ProviderRawEntry>(
      source.deviceId,
      'stat',
      { accessId: source.accessId, rel: srcRel },
      15000,
    )
    if (stat.dir) {
      if (top) rootIsDir = true
      dirs.push({ src: srcRel, dst: dstRel })
      const listing = await remoteRequest<{ entries?: ProviderRawEntry[] }>(
        source.deviceId,
        'list',
        { accessId: source.accessId, rel: srcRel },
        30000,
      )
      for (const child of listing.entries || []) {
        if (child.restricted) continue
        const childSrc = child.rel || `${srcRel}/${child.name}`
        await planEntry(childSrc, `${dstRel}/${child.name}`, false)
      }
      return
    }
    files.push({ src: srcRel, dst: dstRel, size: Math.max(0, Number(stat.size) || 0) })
  }

  await planEntry(source.rel, destination.rel, true)
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
  let loadedBytes = 0
  let createdTopDir = false

  const report = (forceDone = false): void => {
    if (!onProgress) return
    const loaded = forceDone ? totalBytes : loadedBytes
    onProgress({
      loaded,
      total: totalBytes,
      percent:
        forceDone ? 100 : totalBytes > 0 ? Math.min(99, Math.round((loaded / totalBytes) * 100)) : 0,
    })
  }
  report()

  const copyFile = async (
    srcRel: string,
    dstRel: string,
    size: number,
  ): Promise<void> => {
    const uploadId = newUploadId()
    const tempRel = `${dstRel}.dragon-part-${uploadId}`
    try {
      if (size <= 0) {
        await remoteRequest(
          destination.deviceId,
          'write',
          { accessId: destination.accessId, rel: tempRel, offset: 0 },
          60000,
          new Uint8Array(0),
        )
      } else {
        const bytesRead = await readRemoteChunksPipelined(
          { deviceId: source.deviceId, accessId: source.accessId, rel: srcRel },
          0,
          size,
          async (offset, bytes) => {
            if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
            await throttleP2P(bytes.length, signal)
            await remoteRequest(
              destination.deviceId,
              'write',
              { accessId: destination.accessId, rel: tempRel, offset },
              60000,
              bytes,
            )
            loadedBytes += bytes.length
            report()
          },
          signal,
        )
        if (bytesRead !== size) throw new Error(i18n.t('远程文件读取不完整'))
      }
      if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
      await remoteRequest(
        destination.deviceId,
        'move',
        { accessId: destination.accessId, rel: tempRel, targetRel: dstRel },
        60000,
      )
    } catch (error) {
      await remoteRequest(
        destination.deviceId,
        'delete',
        { accessId: destination.accessId, rel: tempRel, permanent: true },
        15000,
      ).catch(() => undefined)
      throw error
    }
  }

  try {
    for (const dir of dirs) {
      if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
      await remoteRequest(destination.deviceId, 'mkdir', {
        accessId: destination.accessId,
        rel: dir.dst,
      })
      if (dir.dst === destination.rel) createdTopDir = true
    }
    for (const file of files) {
      if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
      await copyFile(file.src, file.dst, file.size)
    }
    report(true)
  } catch (error) {
    // 复制目录失败时清理本次新建的目标目录，避免留下半成品。
    if (rootIsDir && createdTopDir) {
      await remoteRequest(
        destination.deviceId,
        'delete',
        { accessId: destination.accessId, rel: destination.rel, permanent: true },
        15000,
      ).catch(() => undefined)
    }
    throw error
  }
}

export async function remoteMove(
  source: string,
  destination: string,
  signal?: AbortSignal,
  onProgress?: RemoteTransferProgressHandler,
): Promise<void> {
  if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
  const from = resolveRemoteEndpoint(source, '移动')
  const to = resolveRemoteEndpoint(destination, '移动')
  if (from.deviceId === to.deviceId && from.accessId === to.accessId) {
    if (from.rel === to.rel) return
    await remoteRequest(from.deviceId, 'move', {
      accessId: from.accessId,
      rel: from.rel,
      targetRel: to.rel,
    })
    return
  }
  // 跨共享目录/跨设备移动：先完整复制到目标（临时文件原子替换），成功后再删除源。
  await ensureRemoteEndpoint(from, true)
  await copyRemoteAcross(from, to, signal, onProgress)
  if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
  await remoteRequest(from.deviceId, 'delete', {
    accessId: from.accessId,
    rel: from.rel,
    permanent: true,
  })
}

export async function remoteCopy(
  source: string,
  destination: string,
  signal?: AbortSignal,
  onProgress?: RemoteTransferProgressHandler,
): Promise<void> {
  if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
  const from = resolveRemoteEndpoint(source, '复制')
  const to = resolveRemoteEndpoint(destination, '复制')
  if (from.deviceId === to.deviceId && from.accessId === to.accessId) {
    if (from.rel === to.rel) return
    await remoteRequest(from.deviceId, 'copy', {
      accessId: from.accessId,
      rel: from.rel,
      targetRel: to.rel,
    })
    return
  }
  await copyRemoteAcross(from, to, signal, onProgress)
}

export async function remoteRemove(virtualPath: string, permanent = false): Promise<void> {
  const parsed = parseRemotePath(virtualPath)
  if (!parsed || !parsed.deviceId || !parsed.accessId || !parsed.rel) {
    throw new Error(i18n.t('不是可删除的远程路径'))
  }
  await remoteRequest(parsed.deviceId, 'delete', {
    accessId: parsed.accessId,
    rel: parsed.rel,
    permanent,
  })
}

// ---------------- 预览/下载用 Blob URL ----------------

export function getRemoteBlobUrl(path: string): string {
  return blobUrls.get(path) || ''
}

export async function ensureRemoteBlobUrl(
  path: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<string> {
  const existing = blobUrls.get(path)
  if (existing) return existing
  const pending = blobPending.get(path)
  if (pending) return pending
  const task = remoteReadAll(path, { onProgress })
    .then(({ bytes, mime }) => {
      const copy = new Uint8Array(bytes.length)
      copy.set(bytes)
      const blob = new Blob([copy.buffer], { type: mime || 'application/octet-stream' })
      const url = URL.createObjectURL(blob)
      if (blobUrls.size >= MAX_BLOB_CACHE) {
        const oldest = blobUrls.keys().next().value as string | undefined
        if (oldest) {
          const oldUrl = blobUrls.get(oldest)
          blobUrls.delete(oldest)
          if (oldUrl) URL.revokeObjectURL(oldUrl)
        }
      }
      blobUrls.set(path, url)
      return url
    })
    .finally(() => {
      blobPending.delete(path)
    })
  blobPending.set(path, task)
  return task
}

export function revokeRemoteBlobUrls(): void {
  for (const url of blobUrls.values()) URL.revokeObjectURL(url)
  blobUrls.clear()
}

export function remoteCrumbLabel(segment: string): string {
  if (segment === '_remote') return i18n.t('远程设备')
  const device = lastPeers.find((item) => item.id === segment)
  if (device) return device.name
  for (const item of lastPeers) {
    const access = (item.access || []).find((entry) => entry.id === segment)
    if (access) return access.label
  }
  return segment
}
