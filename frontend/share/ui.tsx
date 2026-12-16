import { useEffect, useState } from 'react'
import {
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileImage,
  FileText,
  FileVideo,
  Folder,
  LoaderCircle,
} from 'lucide-react'
import { thumbUrlForPath, type ShareEntry, type ShareInfo } from './api'

export function EntryIcon({
  entry,
  small = false,
}: {
  entry: Pick<ShareEntry, 'name' | 'is_dir' | 'preview_kind'>
  small?: boolean
}) {
  const size = small ? 16 : 20
  if (entry.is_dir) return <Folder size={size} />
  if (entry.preview_kind === 'image') return <FileImage size={size} />
  if (entry.preview_kind === 'audio') return <FileAudio size={size} />
  if (entry.preview_kind === 'video') return <FileVideo size={size} />
  if (
    entry.preview_kind === 'pdf' ||
    entry.preview_kind === 'text' ||
    entry.preview_kind === 'markdown' ||
    entry.preview_kind === 'csv' ||
    entry.preview_kind === 'json' ||
    entry.preview_kind === 'docx' ||
    entry.preview_kind === 'xlsx'
  ) {
    return <FileText size={size} />
  }
  if (/\.(zip|7z|rar|tar|gz)$/i.test(entry.name)) return <FileArchive size={size} />
  return <FileIcon size={size} />
}

export function canThumbnail(info: ShareInfo, entry: ShareEntry): boolean {
  return (
    !entry.is_dir &&
    info.permissions.preview &&
    (entry.preview_kind === 'image' || entry.preview_kind === 'video')
  )
}

/** 网格 / 照片墙 / 影音列表共用的懒加载缩略图：骨架占位 + 失败回退图标。 */
export function ShareThumb({
  info,
  entry,
  size,
}: {
  info: ShareInfo
  entry: ShareEntry
  size: number
}) {
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1
  const requestSize = Math.min(1024, Math.max(64, Math.round(size * dpr)))

  useEffect(() => {
    setLoaded(false)
    setFailed(false)
  }, [entry.path, requestSize])

  if (!canThumbnail(info, entry) || failed) {
    return <EntryIcon entry={entry} small={false} />
  }

  return (
    <span className={`thumb-shell${loaded ? ' is-loaded' : ''}`}>
      {!loaded && <span className="thumb-skeleton" aria-hidden="true" />}
      <img
        src={thumbUrlForPath(info, entry.path, requestSize)}
        alt=""
        loading="lazy"
        decoding="async"
        className={loaded ? 'is-loaded' : ''}
        onLoad={() => setLoaded(true)}
        onError={() => {
          setFailed(true)
          setLoaded(false)
        }}
      />
    </span>
  )
}

export function Loading({ label = '正在加载…' }: { label?: string }) {
  return (
    <div className="loading-box">
      <LoaderCircle className="spin" size={24} />
      <span>{label}</span>
    </div>
  )
}
