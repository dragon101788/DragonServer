import { useState } from 'react'
import { isDeviceRoot } from '../../api/device'
import { thumbUrl } from '../../api/webdav'
import type { Entry } from '../../api/types'
import { FileIcon } from './FileIcon'

interface FileThumbProps {
  entry: Entry
  size?: number
  iconSize?: number
  className?: string
}

export function FileThumb({ entry, size = 256, iconSize, className }: FileThumbProps) {
  const [failedPath, setFailedPath] = useState<string | null>(null)
  const failed = failedPath === entry.path

  const canThumbnail =
    entry.type === 'directory' ||
    (entry.type === 'file' &&
      (entry.contentType.startsWith('image/') || entry.contentType.startsWith('video/')))

  if (!canThumbnail || failed || isDeviceRoot(entry.path)) {
    return <FileIcon entry={entry} size={iconSize ?? (size >= 128 ? 34 : 18)} />
  }

  return (
    <img
      className={className ?? 'dragon-thumb'}
      src={thumbUrl(
        entry.path,
        size,
        entry.modified || String(entry.size),
        entry.type === 'directory',
      )}
      alt=""
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailedPath(entry.path)}
    />
  )
}
