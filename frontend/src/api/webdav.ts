import { apiFetch, ensureApiBase } from './http'
import { getStoredToken } from './token'
import { throttleP2P } from '../p2p/transferControl'
import {
  deviceCopy,
  deviceList,
  deviceMkdir,
  deviceMove,
  deviceOpen,
  devicePut,
  deviceRawUrl,
  deviceRemove,
  deviceSearch,
  deviceStat,
  deviceThumbUrl,
  isDevicePath,
  isLocalDevice,
} from './device'
import type { Capability, DirectoryListing, Entry, Quota } from './types'
import {
  ensureRemoteBlobUrl,
  getRemoteBlobUrl,
  isRemotePath,
  remoteCopy,
  remoteGetEntry,
  remoteList,
  remoteMkdir,
  remoteMove,
  remotePut,
  remoteReadAll,
  remoteReadArrayBuffer,
  remoteRemove,
  remoteSearch,
  type RemoteTransferProgressHandler,
} from './remote'
import {
  buildRemoteStreamUrl,
  buildRemoteThumbUrl,
  isRemoteStreamReady,
} from './remoteStream'
import i18n from '../i18n'

const DAV_NS = 'DAV:'

const LIST_PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:">
  <D:prop>
    <D:displayname/>
    <D:resourcetype/>
    <D:getcontenttype/>
    <D:getcontentlength/>
    <D:getlastmodified/>
    <D:creationdate/>
    <D:readonly/>
    <D:limits/>
  </D:prop>
</D:propfind>`

// 配额属性会让后端对每个资源递归统计目录大小；大目录/整盘虚拟目录会非常慢。
// 只在独立的 depth=0 请求里获取配额，目录列表不要带 quota 元素。
const QUOTA_PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:">
  <D:prop>
    <D:quota-available-bytes/>
    <D:quota-used-bytes/>
  </D:prop>
</D:propfind>`

export function normalizePath(value: string | null | undefined): string {
  if (!value) return '/'
  const parts = value
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.')
  return parts.length ? `/${parts.join('/')}` : '/'
}

export function dirname(value: string): string {
  const path = normalizePath(value)
  if (path === '/') return '/'
  const parts = path.split('/').filter(Boolean)
  parts.pop()
  return parts.length ? `/${parts.join('/')}` : '/'
}

export function encodePath(value: string): string {
  return normalizePath(value)
    .split('/')
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join('/')
}

export function webdavPath(value: string): string {
  const encoded = encodePath(value)
  return encoded ? `/${encoded}` : '/'
}

function serverFileUrl(value: string): string {
  return `${ensureApiBase()}/WEBDAV${webdavPath(value)}`
}

/**
 * 打包客户端里页面源是 https://localhost，<img>/<video>/<a> 无法设置 Authorization。
 * 除原生 Cookie 外，再在 URL 上带 token，保证媒体与下载一定能鉴权。
 */
function withAuthQuery(url: string): string {
  if (!ensureApiBase()) return url
  const token = getStoredToken()
  if (!token) return url
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
}

export function webdavUrl(value: string): string {
  if (isDevicePath(value)) return deviceRawUrl(value)
  if (isRemotePath(value)) {
    return isRemoteStreamReady() ? buildRemoteStreamUrl(value) : getRemoteBlobUrl(value)
  }
  return withAuthQuery(serverFileUrl(value))
}

export function thumbUrl(
  value: string,
  size = 256,
  version?: string,
  folderShallow = false,
): string {
  if (isDevicePath(value)) return deviceThumbUrl(value, size, version)
  if (isRemotePath(value)) {
    return isRemoteStreamReady() ? buildRemoteThumbUrl(value, size, version) : ''
  }
  const params = new URLSearchParams({ thumb: String(size) })
  if (version) params.set('v', version)
  if (folderShallow) {
    params.set('folder', 'shallow')
    // 文件夹缩略图渲染逻辑变更时递增，绕过浏览器里旧的占位图缓存。
    params.set('tv', '4')
  }
  return withAuthQuery(`${serverFileUrl(value)}?${params.toString()}`)
}

function textOf(prop: Element, localName: string): string {
  return prop.getElementsByTagNameNS(DAV_NS, localName)[0]?.textContent?.trim() || ''
}

function hrefToPath(href: string): string {
  let pathname = href
  try {
    // 打包客户端里页面在 https://localhost，PROPFIND 的 href 相对云盘服务器解析。
    pathname = new URL(href, ensureApiBase() || window.location.origin).pathname
  } catch {
    /* 保持原始 href */
  }
  const parts = pathname
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part)
      } catch {
        return part
      }
    })
  return parts.length ? `/${parts.join('/')}` : '/'
}

function parseLimits(raw: string): Capability[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is Capability =>
      item === 'download' || item === 'upload' || item === 'delete' || item === 'shared',
    )
  } catch {
    return []
  }
}

function parseQuota(prop: Element): Quota | null {
  const usedRaw = textOf(prop, 'quota-used-bytes')
  const availableRaw = textOf(prop, 'quota-available-bytes')
  if (!usedRaw && !availableRaw) return null
  const used = Number(usedRaw || 0)
  const available = Number(availableRaw || 0)
  if (!Number.isFinite(used) || !Number.isFinite(available)) return null
  return { used, available, total: used + available }
}

function findOkProp(response: Element): Element | null {
  const propstats = Array.from(response.getElementsByTagNameNS(DAV_NS, 'propstat'))
  for (const propstat of propstats) {
    const status = propstat.getElementsByTagNameNS(DAV_NS, 'status')[0]?.textContent || ''
    if (!status.includes('200')) continue
    const prop = propstat.getElementsByTagNameNS(DAV_NS, 'prop')[0]
    if (prop) return prop
  }
  return response.getElementsByTagNameNS(DAV_NS, 'prop')[0] ?? null
}

function parseEntry(path: string, prop: Element): Entry {
  const resourceType = prop.getElementsByTagNameNS(DAV_NS, 'resourcetype')[0]
  const isDirectory = Boolean(resourceType?.getElementsByTagNameNS(DAV_NS, 'collection').length)
  const readonlyText = textOf(prop, 'readonly').toLowerCase()
  const readonly =
    readonlyText === 'true' ||
    Boolean(prop.getElementsByTagNameNS(DAV_NS, 'activelock').length)
  const rawContentType = textOf(prop, 'getcontenttype')
  const contentType =
    rawContentType || (isDirectory ? 'httpd/unix-directory' : 'application/octet-stream')
  const size = Number(textOf(prop, 'getcontentlength') || 0) || 0
  const displayName = textOf(prop, 'displayname')
  const name = displayName || (path === '/' ? '/' : path.split('/').pop() || path)

  return {
    path,
    name,
    type: isDirectory ? 'directory' : 'file',
    readonly,
    contentType,
    size,
    created: textOf(prop, 'creationdate'),
    modified: textOf(prop, 'getlastmodified'),
    limits: parseLimits(textOf(prop, 'limits')),
  }
}

function parsePropfind(doc: Document): { entries: Entry[]; quota: Quota | null } {
  const responses = Array.from(doc.getElementsByTagNameNS(DAV_NS, 'response'))
  const entries: Entry[] = []
  let quota: Quota | null = null

  for (const response of responses) {
    const href = response.getElementsByTagNameNS(DAV_NS, 'href')[0]?.textContent?.trim()
    if (!href) continue
    const prop = findOkProp(response)
    if (!prop) continue
    const path = hrefToPath(href)
    entries.push(parseEntry(path, prop))
    quota = quota ?? parseQuota(prop)
  }

  return { entries, quota }
}

interface PropfindResult {
  doc: Document | null
  etag: string | null
  notModified: boolean
}

async function propfind(
  path: string,
  depth: '0' | '1' | 'infinity',
  signal?: AbortSignal,
  body: string = LIST_PROPFIND_BODY,
  timeoutMs?: number,
  ifNoneMatch?: string,
  enableConditional = false,
): Promise<PropfindResult> {
  const headers: Record<string, string> = {
    Depth: depth,
    'Content-Type': 'application/xml; charset=utf-8',
  }
  if (enableConditional) {
    // 自定义标记头：服务端仅对我们前端启用目录 ETag/304，不影响第三方 WebDAV 客户端。
    headers['X-Dragon-Cache-Validate'] = '1'
    if (ifNoneMatch) headers['If-None-Match'] = ifNoneMatch
  }
  const response = await apiFetch(
    `/WEBDAV${webdavPath(path)}`,
    {
      method: 'PROPFIND',
      headers,
      body,
      signal,
    },
    { timeoutMs: timeoutMs ?? (depth === 'infinity' ? 120_000 : 30_000) },
  )

  const etag = response.headers.get('etag')
  if (response.status === 304) {
    return { doc: null, etag: etag ?? ifNoneMatch ?? null, notModified: true }
  }

  const text = await response.text()
  const doc = new DOMParser().parseFromString(text, 'application/xml')
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error(i18n.t('目录响应解析失败'))
  }
  return { doc, etag, notModified: false }
}

export interface ListDirectoryOptions {
  /** 缓存里的目录版本号；命中服务端 304 时复用 cachedListing，不重新解析响应。 */
  ifNoneMatch?: string
  cachedListing?: DirectoryListing
}

export async function listDirectory(
  path: string,
  signal?: AbortSignal,
  options: ListDirectoryOptions = {},
): Promise<DirectoryListing> {
  const normalized = normalizePath(path)
  if (isDevicePath(normalized)) return deviceList(normalized, signal)
  if (isRemotePath(normalized)) return remoteList(normalized, signal, options)

  // 云盘根目录不再插入「本机存储」虚拟入口，来源切换统一走顶部来源图标 / 更多菜单。
  const localRoot = normalized === '/' && isLocalDevice()
  const conditional =
    options.ifNoneMatch && options.cachedListing ? options.ifNoneMatch : undefined

  try {
    // 安卓客户端离线时不要让根目录等待 30s。
    const result = await propfind(
      normalized,
      '1',
      signal,
      LIST_PROPFIND_BODY,
      localRoot ? 5_000 : undefined,
      conditional,
      true,
    )
    if (result.notModified && options.cachedListing) {
      return { ...options.cachedListing, etag: result.etag ?? conditional }
    }
    if (!result.doc) throw new Error(i18n.t('目录响应解析失败'))
    const { entries, quota } = parsePropfind(result.doc)
    const self = entries.find((entry) => entry.path === normalized) ?? null
    const children = entries.filter((entry) => entry.path !== normalized)
    return {
      entries: children,
      self,
      quota,
      etag: result.etag ?? undefined,
    }
  } catch (error) {
    // 本机客户端离线/服务器不可达时，根目录仍返回离线占位，界面显示离线提示。
    if (localRoot) {
      return {
        entries: [],
        self: null,
        quota: null,
        serverOffline: true,
      }
    }
    throw error
  }
}

export async function getEntry(path: string, signal?: AbortSignal): Promise<Entry | null> {
  if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
  const normalized = normalizePath(path)
  if (isDevicePath(normalized)) return deviceStat(normalized)
  if (isRemotePath(normalized)) return remoteGetEntry(normalized)

  const result = await propfind(normalized, '0', signal)
  if (!result.doc) return null
  const { entries } = parsePropfind(result.doc)
  return entries.find((entry) => entry.path === normalized) ?? entries[0] ?? null
}

export async function getQuota(): Promise<Quota | null> {
  const result = await propfind('/', '0', undefined, QUOTA_PROPFIND_BODY)
  if (!result.doc) return null
  return parsePropfind(result.doc).quota
}

export async function searchFiles(
  path: string,
  query: string,
  signal?: AbortSignal,
): Promise<Entry[]> {
  const normalized = normalizePath(path)
  if (isDevicePath(normalized)) return deviceSearch(normalized, query, signal)
  if (isRemotePath(normalized)) return remoteSearch(normalized, query, signal)
  const response = await apiFetch(
    `/WEBDAV${webdavPath(normalized)}`,
    {
      method: 'PROPFIND',
      headers: {
        Depth: 'infinity',
        Search: encodeURIComponent(query),
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: LIST_PROPFIND_BODY,
      signal,
    },
    { timeoutMs: 120_000 },
  )

  const text = await response.text()
  const doc = new DOMParser().parseFromString(text, 'application/xml')
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error(i18n.t('搜索结果解析失败'))
  }
  const { entries } = parsePropfind(doc)
  return entries.filter((entry) => entry.path !== normalized)
}

export async function fetchFileBytes(
  path: string,
  maxBytes = 2 * 1024 * 1024,
): Promise<ArrayBuffer> {
  if (isRemotePath(path)) return remoteReadArrayBuffer(path, maxBytes)
  const response = isDevicePath(path)
    ? await fetch(webdavUrl(path))
    : await apiFetch(`/WEBDAV${webdavPath(path)}`)
  if (!response.ok) {
    throw new Error(i18n.t('读取文件失败（HTTP {{status}}）', { status: response.status }))
  }
  const length = Number(response.headers.get('content-length') || 0)
  if (length > maxBytes) {
    throw new Error(i18n.t('文件过大，无法在线预览，请下载后查看'))
  }
  const buffer = await response.arrayBuffer()
  if (buffer.byteLength > maxBytes) {
    throw new Error(i18n.t('文件过大，无法在线预览，请下载后查看'))
  }
  return buffer
}

export async function fetchText(path: string, maxBytes = 2 * 1024 * 1024): Promise<string> {
  if (isRemotePath(path)) {
    const { bytes } = await remoteReadAll(path, { maxBytes })
    const text = new TextDecoder('utf-8').decode(bytes)
    if (text.length > maxBytes) {
      throw new Error(i18n.t('文件过大，无法在线预览，请下载后查看'))
    }
    return text
  }
  const response = isDevicePath(path)
    ? await fetch(webdavUrl(path))
    : await apiFetch(`/WEBDAV${webdavPath(path)}`)
  if (!response.ok) {
    throw new Error(i18n.t('读取文件失败（HTTP {{status}}）', { status: response.status }))
  }
  const length = Number(response.headers.get('content-length') || 0)
  if (length > maxBytes) {
    throw new Error(i18n.t('文件过大，无法在线预览，请下载后查看'))
  }
  const text = await response.text()
  if (text.length > maxBytes) {
    throw new Error(i18n.t('文件过大，无法在线预览，请下载后查看'))
  }
  return text
}

export function joinPath(directory: string, name: string): string {
  const base = normalizePath(directory)
  return base === '/' ? `/${name}` : `${base}/${name}`
}

export function basename(path: string): string {
  const normalized = normalizePath(path)
  return normalized === '/' ? '/' : normalized.split('/').pop() || normalized
}

export async function mkdir(path: string): Promise<void> {
  if (isDevicePath(path)) {
    await deviceMkdir(path)
    return
  }
  if (isRemotePath(path)) {
    await remoteMkdir(path)
    return
  }
  await apiFetch(`/WEBDAV${webdavPath(path)}`, { method: 'MKCOL' })
}

export async function remove(path: string, permanent = false): Promise<void> {
  if (isDevicePath(path)) {
    await deviceRemove(path, permanent)
    return
  }
  if (isRemotePath(path)) {
    await remoteRemove(path, permanent)
    return
  }
  await apiFetch(`/WEBDAV${webdavPath(path)}`, { method: 'DELETE' })
}

function destinationHeader(path: string): string {
  return `/${encodePath(path)}`
}

export async function move(
  source: string,
  destination: string,
  overwrite = false,
  timeoutMs = 30_000,
  signal?: AbortSignal,
  onProgress?: RemoteTransferProgressHandler,
): Promise<void> {
  if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
  if (isRemotePath(source) || isRemotePath(destination)) {
    if (isRemotePath(source) && isRemotePath(destination)) {
      await remoteMove(source, destination, signal, onProgress)
      return
    }
    throw new Error(i18n.t('跨端移动需要使用传输流程'))
  }
  const sourceDevice = isDevicePath(source)
  const targetDevice = isDevicePath(destination)
  if (sourceDevice || targetDevice) {
    if (!sourceDevice || !targetDevice) throw new Error(i18n.t('跨端移动需要使用传输流程'))
    await deviceMove(source, destination)
    return
  }
  await apiFetch(
    `/WEBDAV${webdavPath(source)}`,
    {
      method: 'MOVE',
      headers: {
        Destination: destinationHeader(destination),
        Overwrite: overwrite ? 'T' : 'F',
      },
      signal,
    },
    { timeoutMs },
  )
}

export async function copy(
  source: string,
  destination: string,
  overwrite = false,
  timeoutMs = 30_000,
  signal?: AbortSignal,
  onProgress?: RemoteTransferProgressHandler,
): Promise<void> {
  if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
  if (isRemotePath(source) || isRemotePath(destination)) {
    if (isRemotePath(source) && isRemotePath(destination)) {
      await remoteCopy(source, destination, signal, onProgress)
      return
    }
    throw new Error(i18n.t('跨端复制需要使用传输流程'))
  }
  const sourceDevice = isDevicePath(source)
  const targetDevice = isDevicePath(destination)
  if (sourceDevice || targetDevice) {
    if (!sourceDevice || !targetDevice) throw new Error(i18n.t('跨端复制需要使用传输流程'))
    await deviceCopy(source, destination)
    return
  }
  await apiFetch(
    `/WEBDAV${webdavPath(source)}`,
    {
      method: 'COPY',
      headers: {
        Destination: destinationHeader(destination),
        Overwrite: overwrite ? 'T' : 'F',
      },
      signal,
    },
    { timeoutMs },
  )
}

export interface UploadProgress {
  loaded: number
  total: number
  percent: number
  /** 远程上传从临时文件断点续传时为 true。 */
  resumed?: boolean
}

export function putFile(
  path: string,
  file: File,
  onProgress?: (progress: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (isDevicePath(path)) return devicePut(path, file, onProgress, signal)
  if (isRemotePath(path)) return remotePut(path, file, onProgress, signal)
  const url = webdavUrl(path)
  const token = getStoredToken()
  const total = file.size
  const chunkSize = 512 * 1024
  const chunked = total > chunkSize
  let currentXhr: XMLHttpRequest | null = null
  let aborted = false

  const abort = () => {
    aborted = true
    currentXhr?.abort()
  }

  if (signal) {
    if (signal.aborted) {
      return Promise.reject(new DOMException(i18n.t('上传已取消'), 'AbortError'))
    }
    signal.addEventListener('abort', abort, { once: true })
  }

  const sendChunk = (blob: Blob, start: number, end: number) =>
    new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      currentXhr = xhr
      xhr.open('PUT', url, true)
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
      if (chunked) {
        xhr.setRequestHeader('Content-Range', `bytes ${start}-${end - 1}/${total}`)
      }

      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable || !onProgress) return
        const loaded = Math.min(total, start + event.loaded)
        onProgress({
          loaded,
          total,
          percent: total > 0 ? Math.round((loaded / total) * 100) : 100,
        })
      }

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          if (onProgress) {
            onProgress({
              loaded: end,
              total,
              percent: total > 0 ? Math.round((end / total) * 100) : 100,
            })
          }
          resolve()
          return
        }
        reject(new Error(i18n.t('上传失败（HTTP {{status}}）', { status: xhr.status })))
      }
      xhr.onerror = () => reject(new Error(i18n.t('网络错误，上传失败')))
      xhr.onabort = () => reject(new DOMException(i18n.t('上传已取消'), 'AbortError'))
      xhr.send(blob)
    })

  return (async () => {
    try {
      if (!chunked) {
        await sendChunk(file, 0, total)
      } else {
        for (let start = 0; start < total; start += chunkSize) {
          if (aborted) throw new DOMException(i18n.t('上传已取消'), 'AbortError')
          const end = Math.min(start + chunkSize, total)
          await throttleP2P(end - start, signal)
          if (aborted) throw new DOMException(i18n.t('上传已取消'), 'AbortError')
          await sendChunk(file.slice(start, end), start, end)
        }
      }
      onProgress?.({ loaded: total, total, percent: 100 })
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  })()
}

export function download(path: string): void {
  if (isDevicePath(path)) {
    deviceOpen(path)
    return
  }
  if (isRemotePath(path)) {
    void ensureRemoteBlobUrl(path)
      .then((url) => {
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = basename(path)
        anchor.rel = 'noopener'
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
      })
      .catch((error) => {
        console.error('远程下载失败', error)
      })
    return
  }
  const anchor = document.createElement('a')
  anchor.href = webdavUrl(path)
  anchor.download = basename(path)
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}
