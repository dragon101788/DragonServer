import { clearDirCache, getDirCacheStats } from './dirCache'
import {
  clearContentCache,
  enforceContentCacheLimit,
  getContentCacheUsage,
} from './blobCache'
import {
  CACHE_FILE_TYPES,
  getCachePreferences,
  setCachePreferences,
  type CacheFileType,
  type CachePreferences,
  type CachePreferencesPatch,
} from './settings'

export {
  CACHE_FILE_LIMIT_OPTIONS,
  CACHE_FILE_TYPES,
  CACHE_FILE_TYPE_LABELS,
  CACHE_LIMIT_OPTIONS,
  DEFAULT_CACHE_LIMIT_MB,
  DEFAULT_MAX_FILE_MB,
  getCachePreferences,
  isFileTypeCacheEnabled,
  setCachePreferences,
  useCachePreferences,
  type CacheFileType,
  type CachePreferences,
  type CachePreferencesPatch,
} from './settings'

export interface LocalCacheGroupUsage {
  bytes: number
  entries: number
}

export interface LocalCacheUsage {
  contentBytes: number
  contentEntries: number
  thumbBytes: number
  thumbEntries: number
  fileBytes: number
  fileEntries: number
  /** 小文件缓存按类型分组占用，用于展示缓存分布。 */
  fileGroups: Record<CacheFileType, LocalCacheGroupUsage>
  dirEntries: number
  dirBytes: number
}

function emptyFileGroups(): Record<CacheFileType, LocalCacheGroupUsage> {
  return Object.fromEntries(
    CACHE_FILE_TYPES.map((group) => [group, { bytes: 0, entries: 0 }]),
  ) as Record<CacheFileType, LocalCacheGroupUsage>
}

/** 只清空缩略图缓存。 */
export async function clearThumbnailCache(): Promise<void> {
  await clearContentCache({ category: 'thumb' })
}

/** 只清空小文件（预览内容）缓存。 */
export async function clearSmallFileCache(): Promise<void> {
  await clearContentCache({ category: 'file' })
}

/** 只清空目录清单缓存。 */
export async function clearDirectoryCache(): Promise<void> {
  await clearDirCache()
}

export async function getLocalCacheUsage(): Promise<LocalCacheUsage> {
  const [content, dir] = await Promise.all([getContentCacheUsage(), getDirCacheStats()])
  const fileGroups = emptyFileGroups()
  for (const [group, value] of Object.entries(content.fileGroups)) {
    const key = (CACHE_FILE_TYPES as readonly string[]).includes(group)
      ? (group as CacheFileType)
      : 'text'
    fileGroups[key].bytes += value.bytes
    fileGroups[key].entries += value.entries
  }
  return {
    contentBytes: content.bytes,
    contentEntries: content.entries,
    thumbBytes: content.thumbBytes,
    thumbEntries: content.thumbEntries,
    fileBytes: content.fileBytes,
    fileEntries: content.fileEntries,
    fileGroups,
    dirEntries: dir.entries,
    dirBytes: dir.bytes,
  }
}

/**
 * 更新缓存设置并立即生效：
 * - 关闭缓存时清空已有缓存；
 * - 关闭某一缓存类型时清空该类型已缓存的内容；
 * - 调低容量上限时立即按 LRU 淘汰超额内容。
 */
export async function updateCachePreferences(
  patch: CachePreferencesPatch,
): Promise<CachePreferences> {
  const before = getCachePreferences()
  const next = setCachePreferences(patch)
  if (before.enabled && !next.enabled) {
    await Promise.all([clearDirCache(), clearContentCache()])
    return next
  }
  if (!next.enabled) return next

  if (before.cacheListings && !next.cacheListings) {
    await clearDirectoryCache()
  }
  if (before.cacheThumbnails && !next.cacheThumbnails) {
    await clearThumbnailCache()
  }
  const turnedOffGroups = CACHE_FILE_TYPES.filter(
    (group) => before.fileTypes[group] && !next.fileTypes[group],
  )
  for (const group of turnedOffGroups) {
    await clearContentCache({ category: 'file', group })
  }
  await enforceContentCacheLimit()
  return next
}
