import { useEffect, useMemo, useState } from 'react'
import type { Entry } from '../../api/types'
import { thumbUrl, webdavUrl } from '../../api/webdav'
import {
  canCachePreview,
  getCachedEntryBlob,
  warmEntryCache,
} from '../../cache/fileCache'
import { isLightboxMedia } from '../../utils/preview'
import { ImageLightbox, type ImageLightboxSlide } from './ImageLightbox'

interface MediaLightboxProps {
  entry: Entry
  entries: Entry[]
  onClose: () => void
  onSelect: (entry: Entry) => void
}

function entryCacheKey(item: Entry): string {
  return `${item.path}|${item.modified}|${item.size}`
}

export function MediaLightbox({ entry, entries, onClose, onSelect }: MediaLightboxProps) {
  const mediaEntries = useMemo(() => {
    const list = entries.filter(isLightboxMedia)
    if (!list.some((item) => item.path === entry.path)) {
      list.unshift(entry)
    }
    return list
  }, [entries, entry])

  const entriesKey = useMemo(
    () => mediaEntries.map(entryCacheKey).join('\n'),
    [mediaEntries],
  )
  const [cacheState, setCacheState] = useState<{
    key: string
    urls: Record<string, string>
  }>({ key: '', urls: {} })

  // 一次性检查当前目录图片是否已有本地缓存；命中则直接用 blob URL，避免断网/重复下载。
  useEffect(() => {
    let cancelled = false
    const createdUrls: string[] = []
    void (async () => {
      const found: Record<string, string> = {}
      await Promise.all(
        mediaEntries.map(async (item) => {
          if (!canCachePreview(item, 'image')) return
          const blob = await getCachedEntryBlob(item, 'image')
          if (!blob || cancelled) return
          const url = URL.createObjectURL(blob)
          if (cancelled) {
            URL.revokeObjectURL(url)
            return
          }
          createdUrls.push(url)
          found[entryCacheKey(item)] = url
        }),
      )
      if (!cancelled) setCacheState({ key: entriesKey, urls: found })
    })()
    return () => {
      cancelled = true
      for (const url of createdUrls) URL.revokeObjectURL(url)
    }
    // mediaEntries 由 entriesKey 派生
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [entriesKey])

  const ready = cacheState.key === entriesKey
  const index = Math.max(
    0,
    mediaEntries.findIndex((item) => item.path === entry.path),
  )

  // 当前查看的图片未命中缓存时，后台预热一份；下次打开可离线/秒开。
  useEffect(() => {
    if (!ready) return
    const current = mediaEntries.find((item) => item.path === entry.path) ?? mediaEntries[index]
    if (!current) return
    if (!cacheState.urls[entryCacheKey(current)]) {
      void warmEntryCache(current, 'image')
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, entriesKey, entry.path, index, cacheState])

  const slides = useMemo<ImageLightboxSlide[]>(
    () =>
      mediaEntries.map((item) => ({
        key: entryCacheKey(item),
        src: cacheState.urls[entryCacheKey(item)] ?? webdavUrl(item.path),
        alt: item.name,
        title: item.name,
        thumbnail: thumbUrl(item.path, 256, item.modified || String(item.size)),
        download: { url: webdavUrl(item.path), filename: item.name },
      })),
    [mediaEntries, cacheState],
  )

  if (!ready) {
    return (
      <div
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 9999,
          background: 'rgba(0, 0, 0, 0.85)',
        }}
      />
    )
  }

  return (
    <ImageLightbox
      slides={slides}
      index={index}
      onClose={onClose}
      allowDownload
      onIndexChange={(nextIndex) => {
        const next = mediaEntries[nextIndex]
        if (next && next.path !== entry.path) onSelect(next)
      }}
    />
  )
}
