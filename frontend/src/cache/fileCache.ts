import { isDevicePath } from '../api/device'
import {
  androidDownloadToDisk,
  canSaveBlobToDownloads,
  canSaveUrlToDownloads,
  saveRemoteToDownloads,
  saveUrlToDownloads,
} from '../api/androidDownload'
import { ensureRemoteBlobUrl, isRemotePath } from '../api/remote'
import { apiFetch } from '../api/http'
import { download, fetchFileBytes, webdavPath, webdavUrl } from '../api/webdav'
import type { Entry } from '../api/types'
import { previewKind } from '../utils/preview'
import { readContentBlob, writeContentBlob } from './blobCache'
import { currentCacheScope } from './dirCache'
import { getCachePreferences, type CacheFileType } from './settings'

/**
 * 小文件内容缓存（文本/文档/图片/音乐/视频/压缩包等）。
 * - 键包含服务器/账号作用域、文件类型分组、路径与版本号（modified|size）。
 * - 文件更新后版本号变化会自然换键，旧内容由 LRU 淘汰。
 * - 缓存关闭、总开关关闭、该类型关闭或文件超过「单个文件缓存上限」时不再读写缓存。
 */

const FILE_KEY_VERSION = 1

export type CacheEntryLike = Pick<Entry, 'path' | 'size'> & {
  modified?: string
  type?: Entry['type']
}

export function fileCacheVersion(entry: { modified?: string; size: number }): string {
  return `${entry.modified || ''}|${entry.size}`
}

export function fileCacheKey(path: string, group: CacheFileType, version: string): string {
  return `file|${FILE_KEY_VERSION}|${currentCacheScope()}|${group}|${path}|${version}`
}

/** 单个文件缓存上限（字节）。 */
export function maxCacheableFileBytes(): number {
  return getCachePreferences().maxFileMb * 1024 * 1024
}

/** 根据条目类型推断所属缓存分组；不缓存返回 null。 */
export function cacheGroupForEntry(entry: Entry): CacheFileType | null {
  const kind = previewKind(entry)
  switch (kind) {
    case 'text':
    case 'markdown':
    case 'csv':
    case 'json':
    case 'html':
      return 'text'
    case 'docx':
      return 'docx'
    case 'xlsx':
      return 'xlsx'
    case 'pdf':
      return 'pdf'
    case 'image':
      return 'image'
    case 'audio':
      return 'audio'
    case 'video':
      return 'video'
    case 'archive':
      return 'archive'
    default:
      return null
  }
}

/** 当前设置下该文件是否允许走本地小文件缓存（含类型开关与单文件大小上限）。 */
export function canCachePreview(entry: CacheEntryLike, group: CacheFileType): boolean {
  if (entry.type && entry.type !== 'file') return false
  if (isDevicePath(entry.path)) return false
  if (isRemotePath(entry.path)) return false
  const size = Number(entry.size)
  if (!Number.isFinite(size) || size <= 0) return false
  const preferences = getCachePreferences()
  if (!preferences.enabled || preferences.fileTypes[group] === false) return false
  return size <= preferences.maxFileMb * 1024 * 1024
}

const inflight = new Map<string, Promise<Blob>>()

async function fetchRemoteBlob(path: string, maxBytes: number): Promise<Blob> {
  const response = isDevicePath(path)
    ? await fetch(webdavUrl(path))
    : await apiFetch(`/WEBDAV${webdavPath(path)}`)
  if (!response.ok) {
    throw new Error(`读取文件失败（HTTP ${response.status}）`)
  }
  const length = Number(response.headers.get('content-length') || 0)
  if (length > maxBytes) {
    throw new Error('文件过大，无法在线预览，请下载后查看')
  }
  const buffer = await response.arrayBuffer()
  if (buffer.byteLength > maxBytes) {
    throw new Error('文件过大，无法在线预览，请下载后查看')
  }
  const contentType = response.headers.get('content-type') || 'application/octet-stream'
  return new Blob([buffer], { type: contentType })
}

/** 读取已缓存的小文件 Blob（只查本地缓存，不发起网络请求）。 */
export async function getCachedEntryBlob(
  entry: CacheEntryLike,
  group: CacheFileType,
): Promise<Blob | null> {
  if (!canCachePreview(entry, group)) return null
  try {
    const key = fileCacheKey(entry.path, group, fileCacheVersion(entry))
    const blob = await readContentBlob(key)
    return blob && blob.size > 0 ? blob : null
  } catch {
    return null
  }
}

async function loadEntryBlob(
  entry: CacheEntryLike,
  group: CacheFileType,
  maxBytes: number,
): Promise<Blob> {
  if (!canCachePreview(entry, group)) {
    return fetchRemoteBlob(entry.path, maxBytes)
  }
  const key = fileCacheKey(entry.path, group, fileCacheVersion(entry))
  const existing = inflight.get(key)
  if (existing) return existing

  const task = (async (): Promise<Blob> => {
    try {
      const cached = await readContentBlob(key)
      if (cached && cached.size > 0 && cached.size <= maxBytes) return cached
    } catch {
      /* 缓存读取失败时回退网络 */
    }
    const blob = await fetchRemoteBlob(entry.path, maxBytes)
    try {
      await writeContentBlob(key, blob, 'file', group)
    } catch {
      /* 缓存写入失败不影响使用 */
    }
    return blob
  })().finally(() => {
    inflight.delete(key)
  })

  inflight.set(key, task)
  return task
}

/**
 * 读取小文件 Blob：优先本地缓存，未命中时下载并写入缓存。
 * 设备本机路径 / 缓存关闭 / 类型关闭 / 超过单文件上限时直接走网络不缓存。
 */
export async function fetchEntryBlob(
  entry: CacheEntryLike,
  group: CacheFileType,
  maxBytes: number,
): Promise<Blob> {
  return loadEntryBlob(entry, group, maxBytes)
}

/** 后台把文件预热进本地缓存（用于图片/音乐/视频等流式媒体）；失败静默忽略。 */
export async function warmEntryCache(
  entry: CacheEntryLike,
  group: CacheFileType,
): Promise<void> {
  if (!canCachePreview(entry, group)) return
  try {
    await loadEntryBlob(entry, group, maxCacheableFileBytes())
  } catch {
    /* 网络失败/文件过大时不缓存 */
  }
}

export interface ResolvedMediaSource {
  url: string
  revoke: () => void
}

/**
 * 解析媒体播放/显示地址：本地已有缓存时返回 blob URL（离线可用）；
 * 未命中时返回网络地址，并在后台预热缓存，下次打开走本地。
 */
export async function resolveMediaSource(
  entry: CacheEntryLike,
  group: CacheFileType,
  fallbackUrl: string,
): Promise<ResolvedMediaSource> {
  if (canCachePreview(entry, group)) {
    const cached = await getCachedEntryBlob(entry, group)
    if (cached) {
      const url = URL.createObjectURL(cached)
      return { url, revoke: () => URL.revokeObjectURL(url) }
    }
    void warmEntryCache(entry, group)
  }
  return { url: fallbackUrl, revoke: () => {} }
}

/**
 * 读取小文件字节：优先本地 Blob 缓存（离线也能预览），未命中时下载并写入缓存。
 * 设备本机路径 / 缓存关闭 / 该类型关闭时回退为直连下载。
 */
export async function fetchPreviewBytes(
  entry: Entry,
  group: CacheFileType,
  maxBytes: number,
): Promise<ArrayBuffer> {
  if (!canCachePreview(entry, group)) {
    return fetchFileBytes(entry.path, maxBytes)
  }
  const blob = await loadEntryBlob(entry, group, maxBytes)
  return blob.arrayBuffer()
}

/** 与 fetchText 等价，但会走小文件本地缓存。 */
export async function fetchPreviewText(
  entry: Entry,
  group: CacheFileType,
  maxBytes: number,
): Promise<string> {
  const buffer = await fetchPreviewBytes(entry, group, maxBytes)
  return new TextDecoder('utf-8').decode(buffer)
}

/** 下载文件：符合小文件缓存条件时先从本地缓存/网络取完整 Blob，再触发浏览器下载。 */
export async function downloadEntry(entry: Entry): Promise<void> {
  // Android 客户端：WebView 里 anchor 下载不可用，统一交给原生桥落盘到系统 Download 目录。
  if (isRemotePath(entry.path) && canSaveBlobToDownloads()) {
    await androidDownloadToDisk(entry.name, (onProgress) =>
      saveRemoteToDownloads(entry.path, entry.name, { onProgress }),
    )
    return
  }
  if (!isDevicePath(entry.path) && !isRemotePath(entry.path) && canSaveUrlToDownloads()) {
    await androidDownloadToDisk(entry.name, (onProgress) =>
      saveUrlToDownloads(webdavUrl(entry.path), entry.name, '', { onProgress }),
    )
    return
  }
  const group = cacheGroupForEntry(entry)
  if (group && canCachePreview(entry, group)) {
    try {
      const blob = await loadEntryBlob(entry, group, maxCacheableFileBytes())
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = entry.name
      anchor.rel = 'noopener'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
      return
    } catch {
      /* 取缓存/下载失败时回退到原来的直链下载 */
    }
  }
  if (isRemotePath(entry.path)) {
    const url = await ensureRemoteBlobUrl(entry.path)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = entry.name
    anchor.rel = 'noopener'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    return
  }
  download(entry.path)
}
