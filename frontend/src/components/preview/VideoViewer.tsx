import { useEffect, useMemo, useRef } from 'react'
import Artplayer from 'artplayer'
import { X } from 'lucide-react'
import type { Entry } from '../../api/types'
import { thumbUrl, webdavUrl } from '../../api/webdav'

interface VideoViewerProps {
  entry: Entry
  entries: Entry[]
  onClose: () => void
}

interface SubtitleTrack {
  path: string
  url: string
  type: 'vtt' | 'srt' | 'ass'
  label: string
}

const SUBTITLE_EXTENSIONS = ['vtt', 'srt', 'ass'] as const

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.')
  return index > 0 ? name.slice(index + 1).toLowerCase() : ''
}

function stemOf(name: string): string {
  const index = name.lastIndexOf('.')
  return index > 0 ? name.slice(0, index) : name
}

export function VideoViewer({ entry, entries, onClose }: VideoViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null)

  const subtitleTracks = useMemo<SubtitleTrack[]>(() => {
    const stem = stemOf(entry.name)
    return entries
      .filter((item) => {
        if (item.type !== 'file') return false
        const extension = extensionOf(item.name)
        if (!SUBTITLE_EXTENSIONS.includes(extension as (typeof SUBTITLE_EXTENSIONS)[number])) {
          return false
        }
        return item.name === `${stem}.${extension}` || item.name.startsWith(`${stem}.`)
      })
      .map((item) => {
        const extension = extensionOf(item.name) as SubtitleTrack['type']
        const suffix = item.name.slice(stem.length + 1).replace(/\.(vtt|srt|ass)$/i, '')
        return {
          path: item.path,
          url: webdavUrl(item.path),
          type: extension,
          label: suffix || '字幕',
        }
      })
      .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'))
  }, [entries, entry.name])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const firstSubtitle = subtitleTracks[0]
    const art = new Artplayer({
      container,
      url: webdavUrl(entry.path),
      poster: thumbUrl(entry.path, 512, entry.modified || String(entry.size)),
      theme: '#165DFF',
      lang: 'zh-cn',
      volume: 0.8,
      autoplay: true,
      playsInline: true,
      autoSize: false,
      autoMini: true,
      setting: true,
      playbackRate: true,
      aspectRatio: true,
      flip: true,
      hotkey: true,
      pip: true,
      mutex: true,
      backdrop: true,
      fullscreen: true,
      fullscreenWeb: true,
      miniProgressBar: true,
      autoPlayback: true,
      airplay: true,
      subtitleOffset: true,
      gesture: true,
      fastForward: true,
      autoOrientation: true,
      lock: true,
      screenshot: false,
      contextmenu: [],
      ...(firstSubtitle
        ? {
            subtitle: {
              url: firstSubtitle.url,
              type: firstSubtitle.type,
              name: firstSubtitle.label,
              encoding: 'utf-8',
              style: {
                color: '#fff',
                fontSize: '22px',
                textShadow: '0 2px 4px rgba(0, 0, 0, .85)',
              },
            },
          }
        : {}),
    })

    if (subtitleTracks.length > 1) {
      art.setting.add({
        name: 'dragon-subtitle',
        html: '字幕',
        selector: subtitleTracks.map((track, index) => ({
          html: track.label,
          default: index === 0,
          onClick: () => {
            void art.subtitle.init({
              url: track.url,
              type: track.type,
              name: track.label,
            })
          },
        })),
      })
    }

    art.hotkey.add('Escape', () => {
      if (!document.fullscreenElement) onClose()
    })

    return () => {
      art.destroy(false)
    }
  }, [entry, onClose, subtitleTracks])

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.fullscreenElement) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [onClose])

  return (
    <div className="dragon-video-viewer" role="dialog" aria-modal="true" aria-label={entry.name}>
      <div className="dragon-video-header">
        <span className="dragon-video-title" title={entry.path}>
          {entry.name}
        </span>
        <button
          type="button"
          className="dragon-video-close"
          aria-label="关闭"
          onClick={onClose}
        >
          <X size={20} />
        </button>
      </div>
      <div className="dragon-video-player" ref={containerRef} />
    </div>
  )
}
