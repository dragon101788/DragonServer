import { useEffect, useRef, useState } from 'react'
import { loadRemoteThumbUrl } from '../../cache/remoteThumb'

interface RemoteThumbOptions {
  enabled: boolean
  path: string
  size: number
  version: string
  folder: boolean
}

/**
 * 没有 Service Worker / 桌面 remoteStream 通道时，直接经 P2P 请求缩略图，
 * 仅在图片接近视口时懒加载，失败时交给调用方回退普通图标。
 */
export function useRemoteThumb({
  enabled,
  path,
  size,
  version,
  folder,
}: RemoteThumbOptions): {
  imgRef: React.RefObject<HTMLImageElement | null>
  url: string
  failed: boolean
  loaded: boolean
} {
  const imgRef = useRef<HTMLImageElement | null>(null)
  const [url, setUrl] = useState('')
  const [failed, setFailed] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [visible, setVisible] = useState(!enabled)

  useEffect(() => {
    setUrl('')
    setFailed(false)
    setLoaded(false)
    setVisible(!enabled)
  }, [enabled, path, size, version, folder])

  useEffect(() => {
    if (!enabled || visible) return
    const element = imgRef.current
    if (!element || typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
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
  }, [enabled, visible, path])

  useEffect(() => {
    if (!enabled || !visible) return
    let cancelled = false
    void loadRemoteThumbUrl(path, size, version, folder).then(
      (nextUrl) => {
        if (!cancelled) setUrl(nextUrl)
      },
      () => {
        if (!cancelled) setFailed(true)
      },
    )
    return () => {
      cancelled = true
    }
  }, [enabled, visible, path, size, version, folder])

  return { imgRef, url, failed, loaded }
}
