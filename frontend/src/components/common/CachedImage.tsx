import { useEffect, useRef, useState, type ImgHTMLAttributes } from 'react'
import { loadThumbBlob } from '../../cache/contentCache'
import { useCachePreferences } from '../../cache/settings'

export interface CachedImageProps extends ImgHTMLAttributes<HTMLImageElement> {
  src: string
  cacheKey: string
  /** 安卓本机路径等不该进缩略图缓存时传 false。 */
  cacheable?: boolean
}

interface ResolvedImage {
  key: string
  url: string
}

/**
 * 缩略图组件：启用本地缓存时优先从 IndexedDB 读取 Blob 并复用 object URL，
 * 未命中时下载并写入缓存；缓存关闭 / 不可用 / 请求失败时回退到原始 URL。
 * 保留 loading="lazy" 语义：进入视口附近才发起缓存读取或下载。
 */
export function CachedImage({
  src,
  cacheKey,
  cacheable = true,
  loading,
  ...rest
}: CachedImageProps) {
  const preferences = useCachePreferences()
  const active =
    cacheable && preferences.enabled && Boolean(src) && Boolean(cacheKey)
  const lazy = loading === 'lazy'
  const imgRef = useRef<HTMLImageElement>(null)
  const [visible, setVisible] = useState(!lazy || typeof IntersectionObserver === 'undefined')
  const [resolved, setResolved] = useState<ResolvedImage | null>(null)
  const [directKey, setDirectKey] = useState('')
  const currentKey = active ? `${cacheKey}\u0000${src}` : ''
  const shouldLoad = !lazy || visible

  useEffect(() => {
    if (!active || !lazy || visible) return
    const element = imgRef.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (records) => {
        if (records.some((record) => record.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: '300px' },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [active, lazy, visible])

  useEffect(() => {
    if (!active || !shouldLoad) return
    let cancelled = false
    let objectUrl: string | null = null
    void (async () => {
      try {
        const blob = await loadThumbBlob(src, cacheKey)
        if (cancelled) return
        if (!blob) {
          setDirectKey(currentKey)
          return
        }
        objectUrl = URL.createObjectURL(blob)
        setResolved({ key: currentKey, url: objectUrl })
      } catch {
        if (!cancelled) setDirectKey(currentKey)
      }
    })()
    return () => {
      cancelled = true
      if (objectUrl) {
        const revoked = objectUrl
        objectUrl = null
        URL.revokeObjectURL(revoked)
        setResolved((current) => (current?.url === revoked ? null : current))
      }
    }
  }, [active, shouldLoad, src, cacheKey, currentKey])

  let displaySrc: string | undefined
  if (!active) {
    displaySrc = src
  } else if (!shouldLoad) {
    displaySrc = undefined
  } else if (directKey === currentKey) {
    displaySrc = src
  } else if (resolved && resolved.key === currentKey) {
    displaySrc = resolved.url
  } else {
    displaySrc = undefined
  }

  return <img {...rest} ref={imgRef} src={displaySrc} loading={loading} />
}
