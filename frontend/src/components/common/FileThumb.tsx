import { useState } from 'react'
import {
  deviceThumbUrl,
  isDesktopLocalDevice,
  isDevicePath,
  isDeviceRoot,
} from '../../api/device'
import { thumbUrl } from '../../api/webdav'
import { isRemotePath } from '../../api/remote'
import { useRemoteStreamReady } from '../../api/remoteStream'
import { thumbCacheKey } from '../../cache/contentCache'
import type { Entry } from '../../api/types'
import { FileIcon } from './FileIcon'
import { CachedImage } from './CachedImage'
import { useRemoteThumb } from './useRemoteThumb'

function RemoteFileThumb({
  entry,
  size,
  iconSize,
  className,
}: {
  entry: FileThumbProps['entry']
  size: number
  iconSize?: number
  className?: string
}) {
  const version = entry.modified || String(entry.size)
  const folder = entry.type === 'directory'
  const thumb = useRemoteThumb({
    enabled: true,
    path: entry.path,
    size,
    version,
    folder,
  })
  const [imgFailed, setImgFailed] = useState(false)
  if (thumb.failed || imgFailed) {
    return <FileIcon entry={entry} size={iconSize ?? (size >= 128 ? 34 : 18)} />
  }
  return (
    <img
      ref={thumb.imgRef}
      className={className ?? 'dragon-thumb'}
      src={thumb.url || undefined}
      alt=""
      decoding="async"
      draggable={false}
      onError={() => setImgFailed(true)}
    />
  )
}

interface FileThumbProps {
  entry: Entry
  size?: number
  iconSize?: number
  className?: string
}

export function FileThumb({ entry, size = 256, iconSize, className }: FileThumbProps) {
  const remoteStreamReady = useRemoteStreamReady()
  const [failedPath, setFailedPath] = useState<string | null>(null)
  const [localIconOnly, setLocalIconOnly] = useState(false)
  const failed = failedPath === entry.path

  // Windows 本机文件使用系统文件类型图标，和资源管理器保持一致。
  if (
    isDesktopLocalDevice() &&
    isDevicePath(entry.path) &&
    entry.type === 'file' &&
    !failed
  ) {
    return (
      <img
        className={`${className ?? 'dragon-thumb'}${localIconOnly && !className ? ' dragon-thumb-icon' : ''}`}
        src={deviceThumbUrl(entry.path, size, entry.modified)}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        onLoad={(event) => {
          // 系统只给了 32px 类型图标（不是真实缩略图）时按图标样式居中显示，
          // 别把它铺满整张卡片放大成马赛克。
          const image = event.currentTarget
          setLocalIconOnly(image.naturalWidth > 0 && image.naturalWidth <= 48)
        }}
        onError={() => setFailedPath(entry.path)}
      />
    )
  }

  const remote = isRemotePath(entry.path)
  const remoteTypeThumbnail =
    entry.type === 'directory' ||
    (entry.type === 'file' &&
      (entry.contentType.startsWith('image/') || entry.contentType.startsWith('video/')))
  // 没有 Service Worker/桌面流式通道时，直接经隧道按需请求缩略图（Android/旧环境兜底）。
  if (remote && !remoteStreamReady && remoteTypeThumbnail && !failed && !isDeviceRoot(entry.path)) {
    return <RemoteFileThumb key={entry.path} entry={entry} size={size} iconSize={iconSize} className={className} />
  }
  const canThumbnail = (!remote || remoteStreamReady) && remoteTypeThumbnail

  if (!canThumbnail || failed || isDeviceRoot(entry.path)) {
    return <FileIcon entry={entry} size={iconSize ?? (size >= 128 ? 34 : 18)} />
  }

  const version = entry.modified || String(entry.size)
  const folder = entry.type === 'directory'
  return (
    <CachedImage
      className={className ?? 'dragon-thumb'}
      src={thumbUrl(entry.path, size, version, folder)}
      cacheKey={thumbCacheKey(entry.path, size, version, folder)}
      cacheable={!isDevicePath(entry.path)}
      alt=""
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailedPath(entry.path)}
    />
  )
}
