/** 远程设备文件访问：把其他客户端共享目录映射为 /_remote/<deviceId>/<accessId>/<rel...> 虚拟路径。 */

import { listP2PPeers, type P2PDevice } from './p2p'
import { p2pClient } from '../p2p/client'
import {
  base64ToBytes,
  bytesToBase64,
  CHUNK_BYTES,
  type AccessEntry,
} from '../p2p/protocol'
import type { DirectoryListing, Entry } from './types'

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
): Promise<T> {
  const devices = await loadRemotePeers()
  const device = findDevice(devices, deviceId)
  if (!device) throw new Error('设备不存在或无权访问')
  if (!device.online) throw new Error('目标设备离线')
  return p2pClient.request<T>(deviceId, method, params, timeoutMs)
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
  if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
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
      self: { ...selfDirectory(REMOTE_ROOT, '远程设备', []), readonly: true },
      quota: null,
      etag: `remote:${Date.now()}`,
    }
  }

  const parsed = parseRemotePath(normalized)
  if (!parsed || !parsed.deviceId) throw new Error('远程路径无效')
  const devices = await loadRemotePeers()
  const device = findDevice(devices, parsed.deviceId)
  if (!device) throw new Error('设备不存在或无权访问')

  if (!parsed.accessId) {
    if (!device.online) throw new Error('目标设备离线')
    const accessList = device.access || []
    const entries = accessList.map((access) => {
      const readwrite = access.access === 'readwrite'
      const suffix = access.prefix ? ` / ${access.prefix}` : ''
      const readonlyTag = readwrite ? '' : '（只读）'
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
  if (!access) throw new Error('无权访问该目录或授权已撤销')
  if (!device.online) throw new Error('目标设备离线')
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
  if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
  const term = String(query || '').trim()
  if (!term) return []
  const normalized = normalizeRemotePath(virtualPath)
  const parsed = parseRemotePath(normalized)
  if (!parsed || !parsed.deviceId) return []
  const devices = await loadRemotePeers()
  const device = findDevice(devices, parsed.deviceId)
  if (!device) throw new Error('设备不存在或无权访问')
  if (!device.online) throw new Error('目标设备离线')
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
  if (!access) throw new Error('无权访问该目录或授权已撤销')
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
    return { ...selfDirectory(REMOTE_ROOT, '远程设备', []), readonly: true }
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
  data: string
  length: number
}

export interface RemoteReadOptions {
  maxBytes?: number
  onProgress?: (loaded: number, total: number) => void
  signal?: AbortSignal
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
    throw new Error('不是可读取的远程文件')
  }
  const devices = await loadRemotePeers()
  const device = findDevice(devices, parsed.deviceId)
  if (!device) throw new Error('设备不存在或无权访问')
  const access = findAccess(device, parsed.accessId)
  if (!access) throw new Error('无权访问该文件或授权已撤销')
  if (!device.online) throw new Error('目标设备离线')
  const stat = await remoteRequest<ProviderRawEntry>(
    device.id,
    'stat',
    { accessId: access.id, rel: parsed.rel },
    15000,
  )
  if (stat.dir) throw new Error('不能读取目录')
  const size = Number(stat.size) || 0
  if (options.maxBytes !== undefined && size > options.maxBytes) {
    throw new Error('文件过大，无法在线预览，请下载后查看')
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
    return { mime: target.mime, size: 0 }
  }
  let offset = 0
  let guard = 0
  while (offset < target.size) {
    if (options.signal?.aborted) throw new DOMException('已取消', 'AbortError')
    if (++guard > 100000) throw new Error('文件传输次数过多')
    const length = Math.min(CHUNK_BYTES, target.size - offset)
    const result = await remoteRequest<ReadResult>(
      target.deviceId,
      'read',
      { accessId: target.accessId, rel: target.rel, offset, length },
      60000,
    )
    const bytes = base64ToBytes(result.data || '')
    if (!bytes.length) break
    onChunk(bytes)
    offset += bytes.length
    options.onProgress?.(Math.min(offset, target.size), target.size)
    if (bytes.length < length) break
  }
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
    throw new Error('不是可写入的远程路径')
  }
  const devices = await loadRemotePeers()
  const device = findDevice(devices, parsed.deviceId)
  if (!device) throw new Error('设备不存在或无权访问')
  const access = findAccess(device, parsed.accessId)
  if (!access) throw new Error('无权访问该目录或授权已撤销')
  if (access.access !== 'readwrite') throw new Error('当前授权为只读，不能上传文件')
  if (!device.online) throw new Error('目标设备离线')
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
  if (signal?.aborted) throw new DOMException('传输已取消', 'AbortError')
  const start = Math.max(0, Math.floor(offset))
  const end = Math.min(target.size, start + Math.max(0, Math.floor(length)))
  if (end <= start) return new Uint8Array(0)
  const out = new Uint8Array(end - start)
  let cursor = start
  let filled = 0
  while (cursor < end) {
    if (signal?.aborted) throw new DOMException('传输已取消', 'AbortError')
    const want = Math.min(CHUNK_BYTES, end - cursor)
    const result = await remoteRequest<ReadResult>(
      target.deviceId,
      'read',
      { accessId: target.accessId, rel: target.rel, offset: cursor, length: want },
      60000,
    )
    const bytes = base64ToBytes(result.data || '')
    if (!bytes.length) break
    const take = Math.min(bytes.length, want)
    out.set(bytes.subarray(0, take), filled)
    filled += take
    cursor += take
    if (bytes.length < want) break
  }
  return filled === out.length ? out : out.slice(0, filled)
}

/** 打开远程文件的随机读取句柄（供流式预览/分段读取复用同一次 stat）。 */
export async function openRemoteRangeReader(
  virtualPath: string,
  signal?: AbortSignal,
): Promise<RemoteRangeReader> {
  if (signal?.aborted) throw new DOMException('传输已取消', 'AbortError')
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
  if (signal?.aborted) throw new DOMException('传输已取消', 'AbortError')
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
  if (signal?.aborted) throw new DOMException('传输已取消', 'AbortError')
  if (bytes.length > CHUNK_BYTES) throw new Error('写入分块过大')
  const target = await resolveRemoteWrite(virtualPath)
  await remoteRequest(
    target.deviceId,
    'write',
    { accessId: target.accessId, rel: target.rel, offset, data: bytesToBase64(bytes) },
    60000,
  )
}

export interface RemoteUploadProgress {
  loaded: number
  total: number
  percent: number
}

export async function remotePut(
  virtualPath: string,
  file: Blob,
  onProgress?: (progress: RemoteUploadProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const target = await resolveRemoteWrite(virtualPath)
  const total = file.size
  const chunkSize = Math.min(CHUNK_BYTES, Math.max(1, total))
  const chunks = total === 0 ? 1 : Math.ceil(total / chunkSize)
  for (let index = 0; index < chunks; index += 1) {
    if (signal?.aborted) throw new DOMException('上传已取消', 'AbortError')
    const offset = index * chunkSize
    const end = Math.min(offset + chunkSize, total)
    const blob = total === 0 ? new Blob([]) : file.slice(offset, end)
    const bytes = new Uint8Array(await blob.arrayBuffer())
    await remoteRequest(
      target.deviceId,
      'write',
      { accessId: target.accessId, rel: target.rel, offset, data: bytesToBase64(bytes) },
      60000,
    )
    onProgress?.({
      loaded: total === 0 ? 0 : end,
      total,
      percent: total > 0 ? Math.round((end / total) * 100) : 100,
    })
  }
  onProgress?.({ loaded: total, total, percent: 100 })
}

export async function remoteMkdir(virtualPath: string): Promise<void> {
  const parsed = parseRemotePath(virtualPath)
  if (!parsed || !parsed.deviceId || !parsed.accessId || !parsed.rel) {
    throw new Error('不是可创建的远程路径')
  }
  await remoteRequest(parsed.deviceId, 'mkdir', { accessId: parsed.accessId, rel: parsed.rel })
}

export async function remoteThumb(
  virtualPath: string,
  size: number,
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; mime: string }> {
  if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
  const parsed = parseRemotePath(virtualPath)
  if (!parsed || !parsed.deviceId || !parsed.accessId) {
    throw new Error('无法读取该远程项目的缩略图')
  }
  const requested = Math.max(64, Math.min(1024, Math.round(size) || 256))
  const result = await remoteRequest<{ data?: string; mime?: string }>(
    parsed.deviceId,
    'thumb',
    { accessId: parsed.accessId, rel: parsed.rel, size: requested },
    30000,
  )
  return {
    data: base64ToBytes(result.data || ''),
    mime: result.mime || 'image/jpeg',
  }
}

function resolveRemotePair(source: string, destination: string, action: string) {
  const from = parseRemotePath(source)
  const to = parseRemotePath(destination)
  if (!from || !to || !from.deviceId || !from.accessId || !from.rel || !to.rel) {
    throw new Error(`不是可${action}的远程路径`)
  }
  if (from.deviceId !== to.deviceId || from.accessId !== to.accessId) {
    throw new Error(`远程文件暂不支持跨共享目录${action}`)
  }
  return { deviceId: from.deviceId, accessId: from.accessId, rel: from.rel, targetRel: to.rel }
}

export async function remoteMove(source: string, destination: string): Promise<void> {
  const pair = resolveRemotePair(source, destination, '移动')
  if (pair.rel === pair.targetRel) return
  await remoteRequest(pair.deviceId, 'move', {
    accessId: pair.accessId,
    rel: pair.rel,
    targetRel: pair.targetRel,
  })
}

export async function remoteCopy(source: string, destination: string): Promise<void> {
  const pair = resolveRemotePair(source, destination, '复制')
  if (pair.rel === pair.targetRel) return
  await remoteRequest(pair.deviceId, 'copy', {
    accessId: pair.accessId,
    rel: pair.rel,
    targetRel: pair.targetRel,
  })
}

export async function remoteRemove(virtualPath: string, permanent = false): Promise<void> {
  const parsed = parseRemotePath(virtualPath)
  if (!parsed || !parsed.deviceId || !parsed.accessId || !parsed.rel) {
    throw new Error('不是可删除的远程路径')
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

export async function ensureRemoteBlobUrl(path: string): Promise<string> {
  const existing = blobUrls.get(path)
  if (existing) return existing
  const pending = blobPending.get(path)
  if (pending) return pending
  const task = remoteReadAll(path)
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
  if (segment === '_remote') return '远程设备'
  const device = lastPeers.find((item) => item.id === segment)
  if (device) return device.name
  for (const item of lastPeers) {
    const access = (item.access || []).find((entry) => entry.id === segment)
    if (access) return access.label
  }
  return segment
}
