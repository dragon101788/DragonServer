import { useEffect, useState } from 'react'
import { Folder } from 'lucide-react'
import {
  CLOUD_SOURCE_PATH,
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

interface FolderThumbProps {
  entry: Entry
  /** 固定宽度（高度按文件夹比例 1.25:1）；不传则由 CSS 撑满容器。 */
  size?: number
  className?: string
  /** 在文件夹轮廓上描边。与 CSS 遮罩使用同一条路径。 */
  outlined?: boolean
}

// 与 index.css 中 --folder-mask 的 SVG 路径保持一致。
const FOLDER_PATH =
  'M6 16c0-5.5 4.5-10 10-10h22.5c3.2 0 6.2 1.5 8.1 4l3.4 4.3H84c5.5 0 10 4.5 10 10V66c0 5.5-4.5 10-10 10H16c-5.5 0-10-4.5-10-10V16z'

/**
 * 文件夹缩略图：用文件夹轮廓遮罩裁剪缩略图，目录和文件一眼可分。
 * 遮罩定义在 index.css 的 .dragon-folder-thumb 上。
 */
export function FolderThumb({
  entry,
  size,
  className = '',
  outlined = false,
}: FolderThumbProps) {
  const remote = isRemotePath(entry.path)
  const remoteStreamReady = useRemoteStreamReady()
  const [failed, setFailed] = useState(false)
  const thumbSize = size && size <= 64 ? 128 : 512
  const version = entry.modified || String(entry.size)
  // 必须在计算缩略图地址前排除「此电脑 / 本机存储 / 云盘」入口：
  // 这些入口不是具体路径，thumbUrl → winToNative 会抛错击穿整个界面。
  const isRootEntry = isDeviceRoot(entry.path) || entry.path === CLOUD_SOURCE_PATH
  const remoteFallback = useRemoteThumb({
    enabled: remote && !remoteStreamReady && !isRootEntry,
    path: entry.path,
    size: thumbSize,
    version,
    folder: true,
  })
  const src = isRootEntry ? '' : thumbUrl(entry.path, thumbSize, version, true)
  const cacheKey = isRootEntry ? '' : thumbCacheKey(entry.path, thumbSize, version, true)

  // 目录内容变化（版本号变化）后重新尝试，而不是一直停留在失败态。
  useEffect(() => {
    setFailed(false)
  }, [src])

  // 「此电脑」/「本机存储」/SD 卡等设备根入口用设备图标，不能去取本机缩略图
  // （DEVICE_ROOT 不是具体路径，转成原生路径会抛错，直接击穿整个界面）。
  // Windows 本机普通文件夹走和云盘/网络位置一致的文件夹轮廓缩略图（内容为系统文件夹图标）。
  if (isRootEntry) {
    return <FileIcon entry={entry} size={size ? Math.max(16, size * 0.52) : undefined} />
  }

  // 远程设备没有流式通道时，直接经隧道按需请求缩略图，失败回退文件夹图标。
  if (remote && !remoteStreamReady) {
    if (remoteFallback.failed) {
      return (
        <span
          className={`dragon-folder-fallback ${className}`}
          style={size ? { width: size, height: size * 0.8 } : undefined}
        >
          <Folder size={size ? Math.max(14, size * 0.52) : undefined} strokeWidth={1.7} />
        </span>
      )
    }
    const remoteContent = (
      <>
        <img
          ref={remoteFallback.imgRef}
          src={remoteFallback.url || undefined}
          alt=""
          decoding="async"
          draggable={false}
        />
        <span className="dragon-folder-thumb-sheen" aria-hidden />
      </>
    )
    if (!outlined) {
      return (
        <span
          className={`dragon-folder-thumb ${className}`}
          style={size ? { width: size, height: size * 0.8 } : undefined}
        >
          {remoteContent}
        </span>
      )
    }
    return (
      <span
        className={`dragon-folder-frame ${className}`}
        style={size ? { width: size, height: size * 0.8 } : undefined}
      >
        <span className="dragon-folder-thumb">{remoteContent}</span>
        <svg
          className="dragon-folder-outline"
          viewBox="0 0 100 80"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <path d={FOLDER_PATH} />
        </svg>
      </span>
    )
  }

  if (!src) {
    return <FileIcon entry={entry} size={size ? Math.max(16, size * 0.52) : undefined} />
  }

  if (failed) {
    return (
      <span
        className={`dragon-folder-fallback ${className}`}
        style={size ? { width: size, height: size * 0.8 } : undefined}
      >
        <Folder size={size ? Math.max(14, size * 0.52) : undefined} strokeWidth={1.7} />
      </span>
    )
  }

  const content = (
    <>
      <CachedImage
        src={src}
        cacheKey={cacheKey}
        cacheable={!isDevicePath(entry.path)}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => setFailed(true)}
      />
      <span className="dragon-folder-thumb-sheen" aria-hidden />
    </>
  )

  if (!outlined) {
    return (
      <span
        className={`dragon-folder-thumb ${className}`}
        style={size ? { width: size, height: size * 0.8 } : undefined}
      >
        {content}
      </span>
    )
  }

  return (
    <span
      className={`dragon-folder-frame ${className}`}
      style={size ? { width: size, height: size * 0.8 } : undefined}
    >
      <span className="dragon-folder-thumb">{content}</span>
      <svg
        className="dragon-folder-outline"
        viewBox="0 0 100 80"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <path d={FOLDER_PATH} />
      </svg>
    </span>
  )
}
