import { readContentBlob, writeContentBlob } from './blobCache'
import { currentCacheScope } from './dirCache'
import { getCachePreferences } from './settings'

/**
 * 缩略图内容缓存：键包含服务器/账号作用域、尺寸、文件或文件夹、路径与版本号。
 * 版本号（modified || size）变化时会自然产出新键，旧缩略图靠 LRU 淘汰。
 */

const THUMB_KEY_VERSION = 1
// 文件夹缩略图策略变化时递增，只让文件夹缩略图本地缓存失效，不影响普通图片/视频缩略图。
const FOLDER_THUMB_KEY_VERSION = 3

export function thumbCacheKey(
  path: string,
  size: number,
  version: string,
  folderShallow = false,
): string {
  return `thumb|${THUMB_KEY_VERSION}|${currentCacheScope()}|${size}|${folderShallow ? `folder-${FOLDER_THUMB_KEY_VERSION}` : 'file'}|${path}|${version || ''}`
}

const inflight = new Map<string, Promise<Blob | null>>()

/**
 * 读取或下载缩略图：优先本地 Blob 缓存，未命中时拉取并写入缓存。
 * 同一键并发请求只发一次网络；失败/非图片响应返回 null，由调用方回退原始 URL。
 */
export function loadThumbBlob(src: string, cacheKey: string): Promise<Blob | null> {
  if (!src || !cacheKey) return Promise.resolve(null)
  const preferences = getCachePreferences()
  if (!preferences.enabled || !preferences.cacheThumbnails) return Promise.resolve(null)
  const existing = inflight.get(cacheKey)
  if (existing) return existing
  const task = (async (): Promise<Blob | null> => {
    const cached = await readContentBlob(cacheKey)
    if (cached) return cached
    const response = await fetch(src, { credentials: 'include' })
    if (!response.ok) return null
    const blob = await response.blob()
    if (!blob.size) return null
    const headerType = (response.headers.get('content-type') || '').toLowerCase()
    const type = (blob.type || headerType).toLowerCase()
    if (!type.startsWith('image/')) return null
    await writeContentBlob(cacheKey, blob, 'thumb', undefined)
    return blob
  })()
    .catch(() => null)
    .finally(() => {
      inflight.delete(cacheKey)
    })
  inflight.set(cacheKey, task)
  return task
}
