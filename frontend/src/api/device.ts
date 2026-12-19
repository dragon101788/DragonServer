import type { DirectoryListing, Entry } from './types'
import i18n from '../i18n'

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

/** 桌面端（Windows）是否具备本机文件能力。旧版外壳没有 localFs 字段。 */
export function isDesktopLocalDevice(): boolean {
  return typeof window !== 'undefined' && Boolean(window.dragonDesktop?.localFs)
}

/** 当前平台是否支持访问本机目录（安卓手机存储 / Windows 磁盘）。 */
export function isLocalDevice(): boolean {
  return isAndroidDevice() || isDesktopLocalDevice()
}

function localFs() {
  return window.dragonDesktop?.localFs
}

function winToNative(virtualPath: string): string {
  const normalized = normalize(virtualPath)
  const rest = normalized.slice(DEVICE_ROOT.length + 1)
  if (rest.startsWith('UNC/')) {
    return `\\\\${rest.slice(4).replace(/\//g, '\\')}`
  }
  if (rest === '') throw new Error(i18n.t('不是具体的本机位置'))
  // "C:" -> "C:\"；"C:/work" -> "C:\work"
  if (/^[A-Za-z]:$/.test(rest)) return `${rest}\\`
  return rest.replace(/\//g, '\\')
}

function winToVirtual(nativePath: string): string {
  const slashed = nativePath.replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(slashed)) {
    return `${DEVICE_ROOT}/${slashed}`.replace(/\/$/, '')
  }
  if (slashed.startsWith('//')) {
    return `${DEVICE_ROOT}/UNC/${slashed.slice(2)}`.replace(/\/$/, '')
  }
  return slashed
}

const DRIVE_KIND_LABELS: Record<string, string> = {
  fixed: i18n.t('本地磁盘'),
  removable: i18n.t('可移动磁盘'),
  network: i18n.t('网络驱动器'),
}

let desktopRootsCache: {
  at: number
  value: Awaited<ReturnType<NonNullable<ReturnType<typeof localFs>>['roots']>>
} | null = null

async function loadDesktopRoots() {
  if (desktopRootsCache && Date.now() - desktopRootsCache.at < 10_000) return desktopRootsCache.value
  const value = await localFs()!.roots()
  desktopRootsCache = { at: Date.now(), value }
  return value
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
  return (
    path === DEVICE_ROOT ||
    path === SDCARD_ROOT ||
    /^\/_sdcard\/[^/]+$/.test(path) ||
    /^\/_device\/[A-Za-z]:$/.test(path) ||
    /^\/_device\/UNC\/[^/]+\/[^/]+$/.test(path)
  )
}

export function toNativePath(value: string): string {
  const path = normalize(value)
  if (isDesktopLocalDevice()) return winToNative(path)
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
  throw new Error(i18n.t('不是本机路径'))
}

export function fromNativePath(path: string): string {
  if (isDesktopLocalDevice()) return winToVirtual(path)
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
  if (segment === '_device') return isDesktopLocalDevice() ? i18n.t('此电脑') : i18n.t('本机存储')
  if (segment === 'UNC') return i18n.t('网络位置')
  if (segment === '_sdcard') return i18n.t('SD 卡')
  if (path.startsWith(`${SDCARD_ROOT}/`) && !path.slice(SDCARD_ROOT.length + 1).includes('/')) {
    return i18n.t('SD 卡 · {{name}}', { name: deviceVolumeLabel(segment) })
  }
  return segment
}

/* ------------------------------------------------------------------ HTTP */

async function deviceFetch(pathAndQuery: string, init: RequestInit = {}): Promise<Response> {
  const base = deviceBaseUrl()
  if (!base) throw new Error(i18n.t('本机存储不可用'))
  const response = await fetch(`${base}${pathAndQuery}`, {
    ...init,
    cache: 'no-store',
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(text || i18n.t('本机操作失败（HTTP {{status}}）', { status: response.status }))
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
    path === DEVICE_ROOT ? i18n.t('本机存储') : path === SDCARD_ROOT ? i18n.t('SD 卡') : path.split('/').pop() || path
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
      name: i18n.t('SD 卡 · {{name}}', { name: volume.label || volume.id }),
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

function desktopLocationEntry(
  virtualPath: string,
  name: string,
  extra: Partial<Entry> = {},
): Entry {
  return {
    path: virtualPath,
    name,
    type: 'directory',
    readonly: true,
    contentType: 'httpd/unix-directory',
    size: 0,
    created: '',
    modified: '',
    // 位置入口本身不能整体复制、移动或删除，进入后再操作里面的内容。
    limits: [],
    ...extra,
  }
}

function desktopRootEntries(
  roots: NonNullable<typeof desktopRootsCache>['value'],
): Entry[] {
  // 桌面端本机首页只展示本地磁盘：不再列出常用文件夹、网络位置和映射的网络驱动器。
  const entries: Entry[] = []
  for (const drive of roots.drives) {
    if (drive.kind === 'network') continue
    const virtual = winToVirtual(`${drive.id}\\`)
    const kind = DRIVE_KIND_LABELS[drive.kind] || DRIVE_KIND_LABELS.fixed
    entries.push(
      desktopLocationEntry(virtual, drive.label ? `${drive.label} (${drive.id})` : `${kind} (${drive.id})`, {
        localKind: 'drive',
        driveKind: drive.kind,
        total: drive.size || undefined,
        free: drive.free || undefined,
      }),
    )
  }
  return entries
}

async function desktopDeviceList(
  virtualPath: string,
  signal?: AbortSignal,
): Promise<DirectoryListing> {
  const path = normalize(virtualPath)
  if (path === DEVICE_ROOT) {
    const roots = await loadDesktopRoots()
    if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
    return {
      entries: desktopRootEntries(roots),
      // 「此电脑」是合成位置，不能直接往里写文件。
      self: desktopLocationEntry(path, i18n.t('此电脑')),
      quota: null,
    }
  }
  const native = winToNative(path)
  const listing = await localFs()!.list(native)
  if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
  return {
    entries: listing.entries.map((item) => toEntry(path, item)),
    self: selfEntry(path),
    quota: null,
  }
}

export async function deviceList(
  virtualPath: string,
  signal?: AbortSignal,
): Promise<DirectoryListing> {
  if (isDesktopLocalDevice()) return desktopDeviceList(virtualPath, signal)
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
  if (isDesktopLocalDevice()) {
    const raw = await localFs()!.stat(native)
    return toEntry(path, raw)
  }
  const raw = await deviceJson<RawEntry>(`/stat?path=${encodeURIComponent(native)}`)
  return toEntry(path, raw)
}

export async function deviceSearch(
  virtualPath: string,
  query: string,
  signal?: AbortSignal,
): Promise<Entry[]> {
  const path = normalize(virtualPath)
  if (isDesktopLocalDevice()) {
    // 「此电脑」根没有单一真实目录，不在入口处递归搜索所有磁盘。
    if (path === DEVICE_ROOT) return []
    const result = await localFs()!.search(winToNative(path), query)
    if (signal?.aborted) throw new DOMException(i18n.t('已取消'), 'AbortError')
    return result.entries.map((item) => toEntry(path, item))
  }
  const native = path === DEVICE_ROOT ? primaryRoot : toNativePath(path)
  const result = await deviceJson<{ entries: RawEntry[] }>(
    `/search?path=${encodeURIComponent(native)}&q=${encodeURIComponent(query)}`,
    { signal },
  )
  return result.entries.map((item) => toEntry(path, item))
}

/* ------------------------------------------------------------------ 写操作 */

export async function deviceMkdir(path: string): Promise<void> {
  if (isDesktopLocalDevice()) {
    await localFs()!.mkdir(winToNative(path))
    return
  }
  await postJson('/mkdir', { path: toNativePath(path) })
}

/** 给界面判断错误类型用：Electron 传来的消息以 [CODE] 开头。 */
export function localErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  const message = error instanceof Error ? error.message : String(error || '')
  return /^\[([A-Z_]+)\]/.exec(message)?.[1] || ''
}

export function localErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error || '')
  return message.replace(/^\[[A-Z_]+\]\s*/, '')
}

export async function deviceRemove(path: string, permanent = false): Promise<void> {
  if (isDesktopLocalDevice()) {
    try {
      await localFs()!.remove(winToNative(path), permanent)
    } catch (error) {
      const wrapped = new Error(localErrorMessage(error)) as Error & { code?: string }
      wrapped.code = localErrorCode(error)
      throw wrapped
    }
    return
  }
  await postJson('/delete', { path: toNativePath(path) })
}

/** 桌面端本机路径是否位于网络位置（UNC 或映射的网络驱动器）。 */
export function isNetworkLocalPath(virtualPath: string): boolean {
  const path = normalize(virtualPath)
  if (path.startsWith(`${DEVICE_ROOT}/UNC/`)) return true
  const drive = /^\/_device\/([A-Za-z]:)/.exec(path)?.[1]?.toUpperCase()
  if (!drive) return false
  return Boolean(
    desktopRootsCache?.value.drives.some((item) => item.id === drive && item.kind === 'network'),
  )
}

export async function deviceRename(path: string, newName: string): Promise<Entry> {
  if (!isDesktopLocalDevice()) throw new Error(i18n.t('当前环境不支持重命名本机文件'))
  const renamed = await localFs()!.rename(winToNative(path), newName).catch((error) => {
    throw new Error(localErrorMessage(error))
  })
  const virtual = winToVirtual(renamed.path)
  const stat = await deviceStat(virtual)
  return (
    stat || {
      path: virtual,
      name: newName,
      type: 'file',
      readonly: false,
      contentType: 'application/octet-stream',
      size: 0,
      created: '',
      modified: '',
      limits: ['download', 'delete'],
    }
  )
}

export async function deviceMove(source: string, target: string): Promise<void> {
  if (isDesktopLocalDevice()) {
    await localFs()!.move(winToNative(source), winToNative(target)).catch((error) => {
      throw new Error(localErrorMessage(error))
    })
    return
  }
  await postJson('/move', { path: toNativePath(source), target: toNativePath(target) })
}

export async function deviceCopy(source: string, target: string): Promise<void> {
  if (isDesktopLocalDevice()) {
    await localFs()!.copy(winToNative(source), winToNative(target), false).catch((error) => {
      throw new Error(localErrorMessage(error))
    })
    return
  }
  await postJson('/copy', { path: toNativePath(source), target: toNativePath(target) })
}

export function deviceOpen(path: string): void {
  if (isDesktopLocalDevice()) {
    void localFs()!
      .open(winToNative(path))
      .catch(() => {
        /* 打开失败由界面在调用前校验；这里不抛未处理的 Promise */
      })
    return
  }
  try {
    window.DragonAndroid?.openLocalFile?.(toNativePath(path))
  } catch {
    /* 忽略 */
  }
}

export function deviceReveal(path: string): void {
  if (!isDesktopLocalDevice()) return
  try {
    localFs()!.reveal(winToNative(path))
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
  if (isDesktopLocalDevice()) {
    const native = winToNative(path)
    const total = file.size
    const chunkSize = Math.min(LOCAL_CHUNK, Math.max(1, total))
    const chunks = total === 0 ? 1 : Math.ceil(total / chunkSize)
    return (async () => {
      for (let index = 0; index < chunks; index += 1) {
        if (signal?.aborted) throw new DOMException(i18n.t('写入已取消'), 'AbortError')
        const start = index * chunkSize
        const end = Math.min(start + chunkSize, total)
        const blob = total === 0 ? new Blob([]) : file.slice(start, end)
        const bytes = new Uint8Array(await blob.arrayBuffer())
        await localFs()!.write(native, start, bytes).catch((error) => {
          throw new Error(localErrorMessage(error))
        })
        onProgress?.({
          loaded: total === 0 ? 0 : end,
          total,
          percent: total > 0 ? Math.round((end / total) * 100) : 100,
        })
      }
      onProgress?.({ loaded: total, total, percent: 100 })
    })()
  }
  const base = deviceBaseUrl()
  if (!base) return Promise.reject(new Error(i18n.t('本机存储不可用')))
  const native = toNativePath(path)
  const total = file.size
  const chunkSize = Math.min(LOCAL_CHUNK, Math.max(1, total))
  const chunks = total === 0 ? 1 : Math.ceil(total / chunkSize)

  // 用 fetch 分块写入。WebView 里跨源 XHR 上传偶尔会把已成功的请求报成网络错误。
  return (async () => {
    if (signal?.aborted) throw new DOMException(i18n.t('写入已取消'), 'AbortError')
    for (let index = 0; index < chunks; index += 1) {
      if (signal?.aborted) throw new DOMException(i18n.t('写入已取消'), 'AbortError')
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
        throw new Error(text || i18n.t('写入失败（HTTP {{status}}）', { status: response.status }))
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
  const normalized = normalize(path)
  if (normalized === DEVICE_ROOT || normalized === SDCARD_ROOT) return ''
  if (isDesktopLocalDevice()) {
    const params = new URLSearchParams({ path: winToNative(path) })
    return `dragon-local://file/?${params.toString()}`
  }
  const base = deviceBaseUrl()
  if (!base) return ''
  return `${base}/raw/${encodeNative(toNativePath(path))}`
}

export function deviceThumbUrl(
  path: string,
  size = 256,
  version?: string,
): string {
  const normalized = normalize(path)
  // 根入口没有对应的原生路径，返回空地址交给调用方回退到图标，不要抛错击穿渲染。
  if (normalized === DEVICE_ROOT || normalized === SDCARD_ROOT) return ''
  if (isDesktopLocalDevice()) {
    // 由系统生成缩略图；无法生成时主进程退回文件类型图标。
    const params = new URLSearchParams({ path: winToNative(path), size: String(size) })
    if (version) params.set('v', version)
    return `dragon-local://thumb/?${params.toString()}`
  }
  const base = deviceBaseUrl()
  if (!base) return ''
  const params = new URLSearchParams({ path: toNativePath(path), size: String(size) })
  if (version) params.set('v', version)
  return `${base}/thumb?${params.toString()}`
}

export function deviceRootEntry(): Entry | null {
  if (!isLocalDevice()) return null
  return {
    path: DEVICE_ROOT,
    name: isDesktopLocalDevice() ? i18n.t('此电脑') : i18n.t('本机存储'),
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

/** 供跨端传输模块按偏移写入本机文件（桌面端）。空分块也会创建空文件。 */
export async function deviceWriteChunk(path: string, offset: number, bytes: Uint8Array): Promise<void> {
  await localFs()!.write(winToNative(path), offset, bytes).catch((error) => {
    throw new Error(localErrorMessage(error))
  })
}

/** 添加/移除用户配置的网络位置；完成后清掉根目录缓存，界面刷新即可看到。 */
export async function addLocalNetworkLocation(networkPath: string, label: string): Promise<void> {
  if (!isDesktopLocalDevice()) return
  await localFs()!.addNetwork(networkPath, label).catch((error) => {
    throw new Error(localErrorMessage(error))
  })
  desktopRootsCache = null
}

export async function removeLocalNetworkLocation(networkPath: string): Promise<void> {
  if (!isDesktopLocalDevice()) return
  await localFs()!.removeNetwork(networkPath).catch((error) => {
    throw new Error(localErrorMessage(error))
  })
  desktopRootsCache = null
}

/** 供跨端传输模块按偏移读取本机文件（桌面端）。 */
export async function deviceReadChunk(
  path: string,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  return localFs()!
    .read(winToNative(path), offset, length)
    .catch((error) => {
      throw new Error(localErrorMessage(error))
    })
}

/** 桌面端本机文件状态（mtime 为毫秒），供在线文本编辑做冲突检测。 */
export async function desktopLocalStat(path: string) {
  return localFs()!
    .stat(winToNative(path))
    .catch((error) => {
      throw new Error(localErrorMessage(error))
    })
}

/** 桌面端本机文件整体覆盖写入：先写同目录临时文件，再原子替换目标文件。 */
export async function desktopLocalWriteFile(path: string, bytes: Uint8Array): Promise<void> {
  const fs = localFs()!
  const native = winToNative(path)
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  const temp = `${native}.dragon-text-${suffix}.tmp`
  try {
    await fs.write(temp, 0, bytes)
    if (typeof fs.replace === 'function') {
      await fs.replace(temp, native)
    } else {
      await fs.write(native, 0, bytes)
      await fs.remove(temp, true)
    }
  } catch (error) {
    try {
      await fs.remove(temp, true)
    } catch {
      /* 临时文件可能未创建 */
    }
    throw new Error(localErrorMessage(error))
  }
}

/** 弹出系统目录选择框，返回可访问的虚拟路径；取消时为 null。 */
export async function chooseLocalDirectory(): Promise<string | null> {
  if (!isDesktopLocalDevice()) return null
  const native = await localFs()!.chooseDirectory()
  if (!native) return null
  return winToVirtual(native)
}

/** 把地址栏里输入的 Windows 路径（D:\work、D:/work、\\nas\share）转成本机虚拟路径。 */
export function localVirtualPathFromInput(raw: string): string | null {
  if (!isDesktopLocalDevice()) return null
  let value = raw.trim()
  if (!value) return null
  if (value.startsWith('\\\\') || value.startsWith('//')) {
    value = `\\\\${value.slice(2).replace(/[\\/]+/g, '\\')}`
  } else {
    value = value.replace(/\//g, '\\')
  }
  if (/^[A-Za-z]:$/.test(value)) value += '\\'
  if (!/^[A-Za-z]:\\/.test(value) && !/^\\\\[^\\]+\\[^\\]+/.test(value)) return null
  return winToVirtual(value)
}
