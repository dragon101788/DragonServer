import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { listDirectory } from '../api/webdav'
import type { DirectoryListing } from '../api/types'
import { isRemotePath } from '../api/remote'
import { cacheScope, getCachedListing, putCachedListing } from '../cache/dirCache'
import { useAuthStore } from '../stores/auth'

interface CachedEntry {
  scope: string
  path: string
  listing: DirectoryListing
}

export interface UseDirectoryListingOptions {
  /** 默认 ['dir', path]；目录树节点传 ['tree', path]。 */
  queryKey?: readonly unknown[]
  enabled?: boolean
}

/**
 * 目录查询：先展示 IndexedDB 里的缓存，再后台 PROPFIND 校验并替换。
 * 缓存里有目录版本号（ETag）时会带 If-None-Match，服务端未变化直接回 304，
 * 命中后复用缓存数据，不重新传输/解析 XML。
 * 每次挂载/切换目录都会重新校验（staleTime: 0），保证能看到其它设备或 AI 的改动。
 * 校验失败但有缓存时继续展示缓存并标记 offline，而不是整页报错。
 * 远程设备路径（/_remote）同样读写缓存用于加速首屏，但请求失败时不做离线兜底：
 * 直接进入错误态并由页面弹出提示。
 */
export function useDirectoryListing(
  path: string,
  { queryKey, enabled = true }: UseDirectoryListingOptions = {},
) {
  const username = useAuthStore((state) => state.username)
  const scope = useMemo(() => cacheScope(username), [username])
  const remotePath = isRemotePath(path)
  const [cached, setCached] = useState<CachedEntry | null>(null)
  const [cacheChecked, setCacheChecked] = useState(false)
  const cachedRef = useRef<CachedEntry | null>(null)

  useEffect(() => {
    if (!enabled) return
    let alive = true
    cachedRef.current = null
    setCached(null)
    setCacheChecked(false)
    void getCachedListing(scope, path)
      .then((listing) => {
        if (!alive) return
        const entry = listing ? { scope, path, listing } : null
        cachedRef.current = entry
        setCached(entry)
      })
      .finally(() => {
        if (alive) setCacheChecked(true)
      })
    return () => {
      alive = false
    }
  }, [scope, path, enabled])

  const query = useQuery({
    queryKey: queryKey ?? ['dir', path],
    queryFn: async ({ signal }) => {
      const current = cachedRef.current
      const usable =
        current && current.scope === scope && current.path === path ? current.listing : null
      const listing = await listDirectory(
        path,
        signal,
        usable?.etag ? { ifNoneMatch: usable.etag, cachedListing: usable } : undefined,
      )
      if (!listing.serverOffline) void putCachedListing(scope, path, listing)
      return listing
    },
    enabled: enabled && cacheChecked,
    staleTime: 0,
    // 远程设备断连时立即暴露错误，不做自动重试，避免界面长时间停在旧内容/转圈。
    retry: remotePath ? false : 1,
  })

  const usableCached =
    cached && cached.scope === scope && cached.path === path ? cached.listing : null
  const fresh = query.data ?? null
  const freshIsOfflinePlaceholder = Boolean(fresh?.serverOffline)

  let data: DirectoryListing | null = null
  let fromCache = false
  let offline = false

  if (remotePath) {
    // 远程设备：缓存只用于加速首屏；请求失败直接进入错误态，不展示过期缓存。
    if (query.isError) {
      data = null
    } else if (fresh) {
      data = fresh
    } else if (usableCached) {
      data = usableCached
      fromCache = true
    }
  } else if (fresh && !freshIsOfflinePlaceholder) {
    data = fresh
    // 之前成功过但最近一次后台校验失败：继续展示旧数据并提示离线。
    if (query.isError) {
      fromCache = true
      offline = true
    }
  } else if (usableCached) {
    data = usableCached
    fromCache = true
    offline = Boolean(query.isError) || freshIsOfflinePlaceholder
  } else if (fresh) {
    // 安卓根目录离线兜底：没有缓存时仍返回「本机存储」入口。
    data = fresh
    offline = true
  }

  return {
    data,
    isLoading: data === null && query.isLoading,
    isError: data === null && query.isError,
    error: query.error,
    isFetching: query.isFetching,
    fromCache,
    offline,
    refetch: query.refetch,
  }
}
