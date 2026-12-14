import { clearDirCache, getDirCacheStats } from './dirCache'
import {
  clearContentCache,
  enforceContentCacheLimit,
  getContentCacheUsage,
} from './blobCache'
import { getCachePreferences, setCachePreferences, type CachePreferences } from './settings'

export {
  CACHE_LIMIT_OPTIONS,
  DEFAULT_CACHE_LIMIT_MB,
  getCachePreferences,
  setCachePreferences,
  useCachePreferences,
  type CachePreferences,
} from './settings'

export interface LocalCacheUsage {
  contentBytes: number
  contentEntries: number
  dirEntries: number
  dirBytes: number
}

/** 清空全部客户端本地缓存（目录元数据 + 缩略图）。 */
export async function clearAllLocalCaches(): Promise<void> {
  await Promise.all([clearDirCache(), clearContentCache()])
}

export async function getLocalCacheUsage(): Promise<LocalCacheUsage> {
  const [content, dir] = await Promise.all([getContentCacheUsage(), getDirCacheStats()])
  return {
    contentBytes: content.bytes,
    contentEntries: content.entries,
    dirEntries: dir.entries,
    dirBytes: dir.bytes,
  }
}

/**
 * 更新缓存设置并立即生效：
 * - 关闭缓存时清空已有缓存；
 * - 调低容量上限时立即按 LRU 淘汰超额内容。
 */
export async function updateCachePreferences(
  patch: Partial<CachePreferences>,
): Promise<CachePreferences> {
  const before = getCachePreferences()
  const next = setCachePreferences(patch)
  if (before.enabled && !next.enabled) {
    await clearAllLocalCaches()
    return next
  }
  if (next.enabled) {
    await enforceContentCacheLimit()
  }
  return next
}
