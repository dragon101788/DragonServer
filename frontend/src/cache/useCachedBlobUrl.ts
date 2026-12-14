import { useEffect, useState } from 'react'
import { loadThumbBlob } from './contentCache'
import { useCachePreferences } from './settings'

interface BlobUrlState {
  key: string
  status: 'ready' | 'failed'
  url?: string
}

/**
 * 把缓存的缩略图 Blob 转成 object URL。
 * - 返回 string：缓存 Blob 已就绪；
 * - 返回 undefined：缓存可用但仍在加载（调用方不要回退原始 URL，避免重复请求）；
 * - 返回 null：未启用缓存 / 读取失败，调用方应回退到原始网络地址。
 */
export function useCachedBlobUrl(
  src: string,
  cacheKey: string,
  options: { enabled?: boolean } = {},
): string | null | undefined {
  const preferences = useCachePreferences()
  const cacheable =
    (options.enabled ?? true) &&
    preferences.enabled &&
    Boolean(src) &&
    Boolean(cacheKey)
  const [state, setState] = useState<BlobUrlState | null>(null)

  useEffect(() => {
    if (!cacheable) return
    let cancelled = false
    let objectUrl: string | null = null
    void (async () => {
      try {
        const blob = await loadThumbBlob(src, cacheKey)
        if (cancelled) return
        if (!blob) {
          setState({ key: cacheKey, status: 'failed' })
          return
        }
        objectUrl = URL.createObjectURL(blob)
        setState({ key: cacheKey, status: 'ready', url: objectUrl })
      } catch {
        if (!cancelled) setState({ key: cacheKey, status: 'failed' })
      }
    })()
    return () => {
      cancelled = true
      if (objectUrl) {
        const revoked = objectUrl
        objectUrl = null
        URL.revokeObjectURL(revoked)
        setState((current) => (current?.url === revoked ? null : current))
      }
    }
  }, [cacheable, src, cacheKey])

  if (!cacheable) return null
  if (!state || state.key !== cacheKey) return undefined
  if (state.status === 'failed') return null
  return state.url ?? undefined
}
