import { useTranslation } from 'react-i18next'
import Lightbox from 'yet-another-react-lightbox'
import type { Plugin, Slide } from 'yet-another-react-lightbox'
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
import './imageLightbox.css'

export interface ImageLightboxSlide {
  key: string
  src: string
  alt: string
  title: string
  thumbnail?: string
  download?: { url: string; filename: string }
}

interface ImageLightboxProps {
  slides: ImageLightboxSlide[]
  index: number
  onClose: () => void
  onIndexChange?: (index: number) => void
  /** 关闭时隐藏下载按钮；图片仍可通过右键另存，但界面不提供入口。 */
  allowDownload?: boolean
}

const BASE_PLUGINS: Plugin[] = [
  Captions,
  Counter,
  Fullscreen,
  Slideshow,
  Thumbnails,
  Zoom,
]

/**
 * 通用图片灯箱：主站和公开分享页共用同一套交互（左右切换、缩放、缩略图条、幻灯片）。
 * 调用方只负责提供图片地址、缩略图和是否允许下载。
 */
export function ImageLightbox({
  slides,
  index,
  onClose,
  onIndexChange,
  allowDownload = true,
}: ImageLightboxProps) {
  const { t } = useTranslation()
  const plugins = allowDownload ? [...BASE_PLUGINS, Download] : BASE_PLUGINS
  const readySlides: Slide[] = slides.map((item) => ({
    src: item.src,
    alt: item.alt,
    title: item.title,
    thumbnail: item.thumbnail,
    ...(allowDownload && item.download ? { download: item.download } : {}),
  }))

  return (
    <Lightbox
      open
      close={onClose}
      index={index}
      slides={readySlides}
      plugins={plugins}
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
        Previous: t('上一张'),
        Next: t('下一张'),
        Close: t('关闭'),
        Download: t('下载'),
        Play: t('播放'),
        Pause: t('暂停'),
        'Enter Fullscreen': t('全屏'),
        'Exit Fullscreen': t('退出全屏'),
        'Zoom in': t('放大'),
        'Zoom out': t('缩小'),
        'Show thumbnails': t('显示缩略图'),
        'Hide thumbnails': t('隐藏缩略图'),
        'Photo gallery': t('图片查看器'),
      }}
      on={{
        view: ({ index: nextIndex }) => {
          if (nextIndex !== index) onIndexChange?.(nextIndex)
        },
      }}
      className="dragon-lightbox"
    />
  )
}
