import { queryClient } from '../queryClient'
import {
  clearDirCache,
  currentCacheScope,
  dropCachedListings,
} from './dirCache'

/**
 * 写操作成功后统一使目录缓存失效：既删 IndexedDB 里的持久化条目，
 * 也让 React Query 里的 ['dir', path] / ['tree', path] 重新拉取。
 */
export function invalidateDirs(paths: string[]): void {
  const unique = Array.from(new Set(paths.filter(Boolean)))
  if (!unique.length) return
  void dropCachedListings(currentCacheScope(), unique)
  for (const path of unique) {
    void queryClient.invalidateQueries({ queryKey: ['dir', path] })
    void queryClient.invalidateQueries({ queryKey: ['tree', path] })
  }
}

/** 结构变化（目录移动/删除、跨端传输等）可能影响大量子路径，整体清空目录缓存。 */
export function invalidateAllDirs(): void {
  void clearDirCache()
  void queryClient.invalidateQueries({ queryKey: ['dir'] })
  void queryClient.invalidateQueries({ queryKey: ['tree'] })
}
