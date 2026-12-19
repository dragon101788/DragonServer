import { remoteThumb } from '../api/remote'
import { readContentBlob, writeContentBlob } from './blobCache'
import { thumbCacheKey } from './contentCache'
import { getCachePreferences } from './settings'
import i18n from '../i18n'

/**
 * 远程缩略图本地缓存（不走 Service Worker 的环境使用）：
 * 与 CachedImage 共用同一套 thumbCacheKey 与 IndexedDB Blob 缓存，
 * 只在内存里保留有限的 object URL 并由调用方按需懒加载。
 */

const MAX_URLS = 300
const urls = new Map<string, string>()
const inflight = new Map<string, Promise<string>>()

function remember(key: string, url: string): void {
  urls.delete(key)
  urls.set(key, url)
  while (urls.size > MAX_URLS) {
    const oldest = urls.keys().next().value as string | undefined
    if (!oldest) break
    const oldUrl = urls.get(oldest)
    urls.delete(oldest)
    if (oldUrl) URL.revokeObjectURL(oldUrl)
  }
}

export function loadRemoteThumbUrl(
  path: string,
  size: number,
  version: string,
  folder: boolean,
): Promise<string> {
  const key = thumbCacheKey(path, size, version, folder)
  const existing = urls.get(key)
  if (existing) {
    remember(key, existing)
    return Promise.resolve(existing)
  }
  const pending = inflight.get(key)
  if (pending) return pending
  const task = (async (): Promise<string> => {
    const preferences = getCachePreferences()
    const cacheable = preferences.enabled && preferences.cacheThumbnails
    let blob: Blob | null = null
    if (cacheable) {
      try {
        blob = await readContentBlob(key)
      } catch {
        blob = null
      }
    }
    if (!blob) {
      const result = await remoteThumb(path, size)
      if (!result.data.length) throw new Error(i18n.t('缩略图为空'))
      const copy = new Uint8Array(result.data.length)
      copy.set(result.data)
      blob = new Blob([copy.buffer], { type: result.mime || 'image/jpeg' })
      if (cacheable) {
        try {
          await writeContentBlob(key, blob, 'thumb', undefined)
        } catch {
          /* 缓存写入失败不影响显示 */
        }
      }
    }
    const url = URL.createObjectURL(blob)
    remember(key, url)
    return url
  })().finally(() => {
    inflight.delete(key)
  })
  inflight.set(key, task)
  return task
}
