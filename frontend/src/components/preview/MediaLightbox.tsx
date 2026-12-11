import { useMemo } from 'react'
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
import { isLightboxMedia } from '../../utils/preview'

interface MediaLightboxProps {
  entry: Entry
  entries: Entry[]
  onClose: () => void
  onSelect: (entry: Entry) => void
}

export function MediaLightbox({ entry, entries, onClose, onSelect }: MediaLightboxProps) {
  const mediaEntries = useMemo(() => {
    const list = entries.filter(isLightboxMedia)
    if (!list.some((item) => item.path === entry.path)) {
      list.unshift(entry)
    }
    return list
  }, [entries, entry])

  const index = Math.max(
    0,
    mediaEntries.findIndex((item) => item.path === entry.path),
  )

  const slides = useMemo<Slide[]>(
    () =>
      mediaEntries.map((item) => ({
        src: webdavUrl(item.path),
        alt: item.name,
        title: item.name,
        thumbnail: thumbUrl(item.path, 256, item.modified || String(item.size)),
        download: { url: webdavUrl(item.path), filename: item.name },
      })),
    [mediaEntries],
  )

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
