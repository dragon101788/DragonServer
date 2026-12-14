import { useEffect, useMemo, useState } from 'react'
import Lightbox from 'yet-another-react-lightbox'
import type { Slide } from 'yet-another-react-lightbox'
import Captions from 'yet-another-react-lightbox/plugins/captions'
import Counter from 'yet-another-react-lightbox/plugins/counter'
import Download from 'yet-another-react-lightbox/plugins/download'
import Fullscreen from 'yet-another-react-lightbox/plugins/fullscreen'
import Slideshow from 'yet-another-react-lightbox/plugins/slideshow'
import Thumbnails from 'yet-another-react-lightbox/plugins/thumbnails'
import Zoom from 'yet-another-react-lightbox/plugins/zoom'
import 'yet-another-react-lightbox/styles.css'
import 'yet-another-react-lightbox/plugins/captions.css'
import 'yet-another-react-lightbox/plugins/counter.css'
import 'yet-another-react-lightbox/plugins/thumbnails.css'
import type { Entry } from '../../api/types'
import { thumbUrl, webdavUrl } from '../../api/webdav'
import {
  canCachePreview,
  getCachedEntryBlob,
  warmEntryCache,
} from '../../cache/fileCache'
import { isLightboxMedia } from '../../utils/preview'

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

  const slides = useMemo<Slide[]>(
    () =>
      mediaEntries.map((item) => ({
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
    <Lightbox
      open
      close={onClose}
      index={index}
      slides={slides}
      plugins={[
        Captions,
        Counter,
        Download,
        Fullscreen,
        Slideshow,
        Thumbnails,
        Zoom,
      ]}
      carousel={{ imageFit: 'contain', padding: 0, spacing: 0 }}
      animation={{ fade: 180, swipe: 260 }}
      controller={{ closeOnBackdropClick: true }}
      captions={{ hidden: false, showToggle: false, descriptionTextAlign: 'center' }}
      thumbnails={{
        position: 'bottom',
        width: 72,
        height: 54,
        gap: 6,
        border: 2,
        borderRadius: 4,
        imageFit: 'cover',
        showToggle: true,
      }}
      slideshow={{ delay: 3500 }}
      zoom={{ maxZoomPixelRatio: 3, scrollToZoom: true }}
      labels={{
        Previous: '上一张',
        Next: '下一张',
        Close: '关闭',
        Download: '下载',
        Play: '播放',
        Pause: '暂停',
        'Enter Fullscreen': '全屏',
        'Exit Fullscreen': '退出全屏',
        'Zoom in': '放大',
        'Zoom out': '缩小',
        'Show thumbnails': '显示缩略图',
        'Hide thumbnails': '隐藏缩略图',
        'Photo gallery': '图片查看器',
      }}
      on={{
        view: ({ index: nextIndex }) => {
          const next = mediaEntries[nextIndex]
          if (next && next.path !== entry.path) onSelect(next)
        },
      }}
      className="dragon-lightbox"
    />
  )
}
