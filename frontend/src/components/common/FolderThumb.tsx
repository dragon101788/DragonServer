import { useState } from 'react'
import { Folder } from 'lucide-react'
import { thumbUrl } from '../../api/webdav'
import type { Entry } from '../../api/types'

interface FolderThumbProps {
  entry: Entry
  /** 固定宽度（高度按文件夹比例 1.25:1）；不传则由 CSS 撑满容器。 */
  size?: number
  className?: string
}

/**
 * 文件夹缩略图：用文件夹轮廓遮罩裁剪缩略图，目录和文件一眼可分。
 * 遮罩定义在 index.css 的 .dragon-folder-thumb 上。
 */
export function FolderThumb({ entry, size, className = '' }: FolderThumbProps) {
  const [failed, setFailed] = useState(false)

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

  return (
    <span
      className={`dragon-folder-thumb ${className}`}
      style={size ? { width: size, height: size * 0.8 } : undefined}
    >
      <img
        src={thumbUrl(
          entry.path,
          size && size <= 64 ? 128 : 512,
          entry.modified || String(entry.size),
          true,
        )}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => setFailed(true)}
      />
      <span className="dragon-folder-thumb-sheen" aria-hidden />
    </span>
  )
}
