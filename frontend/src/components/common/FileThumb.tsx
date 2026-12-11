import { useState } from 'react'
import { thumbUrl } from '../../api/webdav'
import type { Entry } from '../../api/types'
import { FileIcon } from './FileIcon'

interface FileThumbProps {
  entry: Entry
  size?: number
  className?: string
}

export function FileThumb({ entry, size = 256, className }: FileThumbProps) {
  const [failedPath, setFailedPath] = useState<string | null>(null)
  const failed = failedPath === entry.path

  const canThumbnail =
    entry.type === 'file' &&
    (entry.contentType.startsWith('image/') || entry.contentType.startsWith('video/'))

  if (!canThumbnail || failed) {
    return <FileIcon entry={entry} size={size >= 128 ? 34 : 18} />
  }

  return (
    <img
      className={className ?? 'dragon-thumb'}
      src={thumbUrl(entry.path, size)}
      alt=""
      loading="lazy"
      onError={() => setFailedPath(entry.path)}
    />
  )
}
