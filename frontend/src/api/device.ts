import type { DirectoryListing, Entry } from './types'

/**
 * 手机本机存储的虚拟路径：
 *   /_device/...           -> /storage/emulated/0/...
 *   /_sdcard/<volId>/...   -> /storage/<volId>/...
 *
 * 只有 Android 客户端注入的 DragonAndroid 桥才会提供本地文件服务。
 */
export const DEVICE_ROOT = '/_device'
export const SDCARD_ROOT = '/_sdcard'
/** 本机根目录里指向云盘的合成入口（不是真实路径）。 */
export const CLOUD_SOURCE_PATH = '/__cloud__'

const DEFAULT_PRIMARY = '/storage/emulated/0'
const DEVICE_LIMITS = ['download', 'upload', 'delete'] as const

interface RawEntry {
  name: string
  path: string
  dir: boolean
  size: number
  mtime: number
  mime: string
  restricted?: boolean
}

interface RawRoots {
  primary: string
  volumes: { id: string; label: string; path: string }[]
}

let primaryRoot = DEFAULT_PRIMARY
let cachedBase = ''
let rootsCache: { at: number; value: RawRoots } | null = null
let accessCache: { at: number; value: boolean } | null = null

function normalize(value: string): string {
  const parts = value
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.')
  return parts.length ? `/${parts.join('/')}` : '/'
}

function joinVirtual(base: string, name: string): string {
  const normalized = normalize(base)
  return normalized === '/' ? `/${name}` : `${normalized}/${name}`
}

function encodeNative(path: string): string {
  return path
    .split('/')
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join('/')
}

export function isAndroidDevice(): boolean {
  return typeof window !== 'undefined' && typeof window.DragonAndroid?.getLocalServerUrl === 'function'
}

export function deviceBaseUrl(): string {
  if (!isAndroidDevice()) return ''
  if (!cachedBase) {
    try {
      cachedBase = window.DragonAndroid?.getLocalServerUrl?.() || ''
    } catch {
      cachedBase = ''
    }
  }
  return cachedBase
}

export function hasStorageAccess(): boolean {
  if (!isAndroidDevice()) return false
  if (accessCache && Date.now() - accessCache.at < 1500) return accessCache.value
  let value = false
  try {
    value = Boolean(window.DragonAndroid?.hasStorageAccess?.())
  } catch {
    value = false
  }
  accessCache = { at: Date.now(), value }
  return value
}

export function requestStorageAccess(): void {
  try {
    window.DragonAndroid?.requestStorageAccess?.()
  } catch {
    /* 忽略：桥不可用 */
  }
}

/** 从系统设置返回后刷新权限缓存。 */
export function clearStorageAccessCache(): void {
  accessCache = null
}

export function isDevicePath(value: string | null | undefined): boolean {
  if (!value) return false
  const path = normalize(value)
  return (
    path === DEVICE_ROOT ||
    path.startsWith(`${DEVICE_ROOT}/`) ||
    path === SDCARD_ROOT ||
    path.startsWith(`${SDCARD_ROOT}/`)
  )
}

/** 可移除存储卷（SD 卡等），供「位置」首页使用。 */
export async function deviceVolumes(
  signal?: AbortSignal,
): Promise<{ id: string; label: string }[]> {
  if (!isAndroidDevice()) return []
  const roots = await loadRoots(signal)
  return roots.volumes.map((volume) => ({
    id: volume.id,
    label: volume.label || volume.id,
  }))
}

export function isDeviceRoot(value: string): boolean {
  const path = normalize(value)
  return path === DEVICE_ROOT || path === SDCARD_ROOT || /^\/_sdcard\/[^/]+$/.test(path)
}

export function toNativePath(value: string): string {
  const path = normalize(value)
  if (path === DEVICE_ROOT) return primaryRoot
  if (path.startsWith(`${DEVICE_ROOT}/`)) {
    return primaryRoot + path.slice(DEVICE_ROOT.length)
  }
  if (path.startsWith(`${SDCARD_ROOT}/`)) {
    const rest = path.slice(SDCARD_ROOT.length + 1)
    const slash = rest.indexOf('/')
    const id = slash >= 0 ? rest.slice(0, slash) : rest
    const tail = slash >= 0 ? rest.slice(slash) : ''
    return `/storage/${id}${tail}`
  }
  throw new Error('不是本机路径')
}

export function fromNativePath(path: string): string {
  if (path === primaryRoot) return DEVICE_ROOT
  if (path.startsWith(`${primaryRoot}/`)) return DEVICE_ROOT + path.slice(primaryRoot.length)
  const primaryMatch = /^\/storage\/emulated\/\d+(\/.*)?$/.exec(path)
  if (primaryMatch) {
    return DEVICE_ROOT + (primaryMatch[1] ?? '')
  }
  const volumeMatch = /^\/storage\/([^/]+)(\/.*)?$/.exec(path)
  if (volumeMatch && volumeMatch[1] !== 'self') {
    return `${SDCARD_ROOT}/${volumeMatch[1]}${volumeMatch[2] ?? ''}`
  }
  return path
}

/** 可移除存储卷的名称（SD 卡）；根目录还没加载过时退回卷 ID。 */
export function deviceVolumeLabel(id: string): string {
  const volume = rootsCache?.value.volumes.find((item) => item.id === id)
  return volume?.label || id
}

export function deviceCrumbLabel(segment: string, path: string): string {
  if (segment === '_device') return '本机存储'
  if (segment === '_sdcard') return 'SD 卡'
  if (path.startsWith(`${SDCARD_ROOT}/`) && !path.slice(SDCARD_ROOT.length + 1).includes('/')) {
    return `SD 卡 · ${deviceVolumeLabel(segment)}`
  }
  return segment
}

/* ------------------------------------------------------------------ HTTP */

async function deviceFetch(pathAndQuery: string, init: RequestInit = {}): Promise<Response> {
  const base = deviceBaseUrl()
  if (!base) throw new Error('本机存储不可用')
  const response = await fetch(`${base}${pathAndQuery}`, {
    ...init,
    cache: 'no-store',
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(text || `本机操作失败（HTTP ${response.status}）`)
  }
  return response
}

async function deviceJson<T>(pathAndQuery: string, init: RequestInit = {}): Promise<T> {
  const response = await deviceFetch(pathAndQuery, init)
  return (await response.json()) as T
}

function postJson(path: string, body: unknown): Promise<Response> {
  return deviceFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function deviceLimits(type: 'file' | 'directory', restricted: boolean): Entry['limits'] {
  if (restricted) return []
  if (type === 'directory') return [...DEVICE_LIMITS]
  return ['download', 'delete']
}

function toEntry(virtualBase: string, raw: RawEntry): Entry {
  const type = raw.dir ? 'directory' : 'file'
  const restricted = Boolean(raw.restricted)
  return {
    path: raw.path ? fromNativePath(raw.path) : joinVirtual(virtualBase, raw.name),
    name: raw.name,
    type,
    readonly: restricted,
    contentType: raw.dir ? 'httpd/unix-directory' : raw.mime || 'application/octet-stream',
    size: raw.size || 0,
    created: '',
    modified: raw.mtime ? new Date(raw.mtime).toISOString() : '',
    limits: deviceLimits(type, restricted),
  }
}

function selfEntry(path: string, restricted = false): Entry {
  const name =
    path === DEVICE_ROOT ? '本机存储' : path === SDCARD_ROOT ? 'SD 卡' : path.split('/').pop() || path
  return {
    path,
    name,
    type: 'directory',
    readonly: restricted,
    contentType: 'httpd/unix-directory',
    size: 0,
    created: '',
    modified: '',
    limits: deviceLimits('directory', restricted),
  }
}

async function loadRoots(signal?: AbortSignal): Promise<RawRoots> {
  if (rootsCache && Date.now() - rootsCache.at < 60_000) return rootsCache.value
  const value = await deviceJson<RawRoots>('/roots', { signal })
  if (value.primary) primaryRoot = value.primary
  rootsCache = { at: Date.now(), value }
  return value
}

function volumeEntries(roots: RawRoots): Entry[] {
  return roots.volumes.map((volume) => {
    const path = `${SDCARD_ROOT}/${volume.id}`
    return {
      path,
      name: `SD 卡 · ${volume.label || volume.id}`,
      type: 'directory' as const,
      readonly: true,
      contentType: 'httpd/unix-directory',
      size: 0,
      created: '',
      modified: '',
      // 卷根不允许复制/移动，避免把整块存储拖到云盘。
      limits: [] as Entry['limits'],
    }
  })
}

/* ------------------------------------------------------------------ 查询 */

export async function deviceList(
  virtualPath: string,
  signal?: AbortSignal,
): Promise<DirectoryListing> {
  const path = normalize(virtualPath)

  if (path === DEVICE_ROOT || path === SDCARD_ROOT) {
    const roots = await loadRoots(signal)
    const volumes = volumeEntries(roots)
    if (path === SDCARD_ROOT) {
      return { entries: volumes, self: selfEntry(path), quota: null }
    }
    const listing = await deviceJson<{ entries: RawEntry[] }>(
      `/list?path=${encodeURIComponent(primaryRoot)}`,
      { signal },
    )
    return {
      entries: [...volumes, ...listing.entries.map((item) => toEntry(path, item))],
      self: selfEntry(path),
      quota: null,
    }
  }

  const native = toNativePath(path)
  const listing = await deviceJson<{ entries: RawEntry[] }>(
    `/list?path=${encodeURIComponent(native)}`,
    { signal },
  )
  return {
    entries: listing.entries.map((item) => toEntry(path, item)),
    self: selfEntry(path),
    quota: null,
  }
}

export async function deviceStat(virtualPath: string): Promise<Entry | null> {
  const path = normalize(virtualPath)
  if (path === DEVICE_ROOT || path === SDCARD_ROOT || /^\/_sdcard\/[^/]+$/.test(path)) {
    return selfEntry(path)
  }
  const native = toNativePath(path)
  const raw = await deviceJson<RawEntry>(`/stat?path=${encodeURIComponent(native)}`)
  return toEntry(path, raw)
}

export async function deviceSearch(
  virtualPath: string,
  query: string,
  signal?: AbortSignal,
): Promise<Entry[]> {
  const path = normalize(virtualPath)
  const native = path === DEVICE_ROOT ? primaryRoot : toNativePath(path)
  const result = await deviceJson<{ entries: RawEntry[] }>(
    `/search?path=${encodeURIComponent(native)}&q=${encodeURIComponent(query)}`,
    { signal },
  )
  return result.entries.map((item) => toEntry(path, item))
}

/* ------------------------------------------------------------------ 写操作 */

export async function deviceMkdir(path: string): Promise<void> {
  await postJson('/mkdir', { path: toNativePath(path) })
}

export async function deviceRemove(path: string): Promise<void> {
  await postJson('/delete', { path: toNativePath(path) })
}

export async function deviceMove(source: string, target: string): Promise<void> {
  await postJson('/move', { path: toNativePath(source), target: toNativePath(target) })
}

export async function deviceCopy(source: string, target: string): Promise<void> {
  await postJson('/copy', { path: toNativePath(source), target: toNativePath(target) })
}

export function deviceOpen(path: string): void {
  try {
    window.DragonAndroid?.openLocalFile?.(toNativePath(path))
  } catch {
    /* 忽略 */
  }
}

export function deviceShare(path: string): void {
  try {
    window.DragonAndroid?.shareLocalFile?.(toNativePath(path))
  } catch {
    /* 忽略 */
  }
}

export interface DeviceProgress {
  loaded: number
  total: number
  percent: number
}

const LOCAL_CHUNK = 2 * 1024 * 1024

export function devicePut(
  path: string,
  file: Blob,
  onProgress?: (progress: DeviceProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const base = deviceBaseUrl()
  if (!base) return Promise.reject(new Error('本机存储不可用'))
  const native = toNativePath(path)
  const total = file.size
  const chunkSize = Math.min(LOCAL_CHUNK, Math.max(1, total))
  const chunks = total === 0 ? 1 : Math.ceil(total / chunkSize)

  // 用 fetch 分块写入。WebView 里跨源 XHR 上传偶尔会把已成功的请求报成网络错误。
  return (async () => {
    if (signal?.aborted) throw new DOMException('写入已取消', 'AbortError')
    for (let index = 0; index < chunks; index += 1) {
      if (signal?.aborted) throw new DOMException('写入已取消', 'AbortError')
      const start = index * chunkSize
      const end = Math.min(start + chunkSize, total)
      const blob = total === 0 ? new Blob([]) : file.slice(start, end)
      const response = await fetch(
        `${base}/upload?path=${encodeURIComponent(native)}&offset=${start}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: blob,
          signal,
        },
      )
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(text || `写入失败（HTTP ${response.status}）`)
      }
      onProgress?.({
        loaded: total === 0 ? 0 : end,
        total,
        percent: total > 0 ? Math.round((end / total) * 100) : 100,
      })
    }
    onProgress?.({ loaded: total, total, percent: 100 })
  })()
}

export function deviceRawUrl(path: string): string {
  const base = deviceBaseUrl()
  if (!base) return ''
  return `${base}/raw/${encodeNative(toNativePath(path))}`
}

export function deviceThumbUrl(
  path: string,
  size = 256,
  version?: string,
): string {
  const base = deviceBaseUrl()
  if (!base) return ''
  const params = new URLSearchParams({ path: toNativePath(path), size: String(size) })
  if (version) params.set('v', version)
  return `${base}/thumb?${params.toString()}`
}

export function deviceRootEntry(): Entry | null {
  if (!isAndroidDevice()) return null
  return {
    path: DEVICE_ROOT,
    name: '本机存储',
    type: 'directory',
    readonly: true,
    contentType: 'httpd/unix-directory',
    size: 0,
    created: '',
    modified: '',
    // 入口本身不参与复制/删除，点进去后再操作卷内的文件。
    limits: [],
  }
}
