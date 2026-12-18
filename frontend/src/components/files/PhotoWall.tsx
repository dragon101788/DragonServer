import { useMemo, type DragEvent, type Key, type MouseEvent } from 'react'
import { Folder } from 'lucide-react'
import type { Entry } from '../../api/types'
import { thumbUrl } from '../../api/webdav'
import { CLOUD_SOURCE_PATH, isDevicePath, isDeviceRoot } from '../../api/device'
import { thumbCacheKey } from '../../cache/contentCache'
import { useCachedBlobUrl } from '../../cache/useCachedBlobUrl'
import { useFilesStore } from '../../stores/files'
import { FileIcon } from '../common/FileIcon'
import { CachedImage } from '../common/CachedImage'
import { PullToRefreshIndicator } from './PullToRefreshIndicator'
import { PhotoWallCore } from './PhotoWallCore'

function isMedia(entry: Entry): boolean {
  return (
    entry.type === 'file' &&
    (entry.contentType.startsWith('image/') || entry.contentType.startsWith('video/'))
  )
}

function defaultRatio(entry: Entry): number {
  if (!isMedia(entry)) return 1
  return entry.contentType.startsWith('video/') ? 16 / 9 : 4 / 3
}

interface PhotoWallProps {
  entries: Entry[]
  activePath?: string | null
  selectMode: boolean
  selectedKeys: Key[]
  onToggleSelect: (entry: Entry) => void
  onOpen: (entry: Entry) => void
  /** 桌面端双击打开模式：单击只选中，双击打开。 */
  openOnDoubleClick?: boolean
  onActivate?: (entry: Entry) => void
  onLongPress: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLElement>) => void
  /** 顶部下拉刷新；返回 Promise 时指示器会等到刷新结束再收起。 */
  onRefresh?: () => Promise<unknown> | void
  /** 拖拽开始时调用；返回 'native' 表示已交给桌面客户端发起系统拖拽。 */
  onDragStartItems?: (items: Entry[], event: DragEvent<HTMLDivElement>) => 'native' | void
  isPointerDragItems?: (items: Entry[]) => boolean
  onPointerDragOut?: (items: Entry[]) => void
  onPointerDragOutCancel?: () => void
  onDropEntries?: (items: Entry[], folder: Entry, mode: 'move' | 'copy') => void
  onDropToPath?: (items: Entry[], targetPath: string, mode: 'move' | 'copy') => void
  onDropFiles?: (files: File[], folder: Entry | null, copy: boolean) => void
  canDropFiles?: (folder: Entry) => boolean
}

export function PhotoWall({
  entries,
  activePath,
  selectMode,
  selectedKeys,
  onToggleSelect,
  onOpen,
  openOnDoubleClick,
  onActivate,
  onLongPress,
  onContextMenu,
  onRefresh,
  onDragStartItems,
  isPointerDragItems,
  onPointerDragOut,
  onPointerDragOutCancel,
  onDropEntries,
  onDropToPath,
  onDropFiles,
  canDropFiles,
}: PhotoWallProps) {
  const gap = useFilesStore((state) => state.photoGap)
  const photoWidth = useFilesStore((state) => state.photoWidth)
  const setPhotoGap = useFilesStore((state) => state.setPhotoGap)
  const setPhotoWidth = useFilesStore((state) => state.setPhotoWidth)
  const selected = useMemo(() => new Set(selectedKeys.map(String)), [selectedKeys])

  // 「此电脑 / 本机存储 / 云盘」这类入口不是具体路径，不能用它生成缩略图地址。
  const canThumbnailEntry = (entry: Entry) =>
    !isDeviceRoot(entry.path) && entry.path !== CLOUD_SOURCE_PATH

  const cover =
    entries.find(
      (entry) => isMedia(entry) || (entry.type === 'directory' && canThumbnailEntry(entry)),
    ) ?? null
  const coverVersion = cover ? cover.modified || String(cover.size) : ''
  const coverFolder = cover?.type === 'directory'
  const rawCoverSrc = cover ? thumbUrl(cover.path, 128, coverVersion, coverFolder) : ''
  const cachedCoverSrc = useCachedBlobUrl(
    rawCoverSrc,
    cover ? thumbCacheKey(cover.path, 128, coverVersion, coverFolder) : '',
    { enabled: cover ? !isDevicePath(cover.path) : false },
  )
  const coverSrc =
    cachedCoverSrc === undefined ? '' : (cachedCoverSrc ?? rawCoverSrc)

  return (
    <PhotoWallCore
      items={entries}
      getKey={(entry) => entry.path}
      getName={(entry) => entry.name}
      getDefaultRatio={defaultRatio}
      canThumbnail={(entry) =>
        (entry.type === 'directory' || isMedia(entry)) && canThumbnailEntry(entry)
      }
      isFolder={(entry) => entry.type === 'directory'}
      renderThumbnail={(entry, { thumbSize, onMeasured, onError }) => {
        const folder = entry.type === 'directory'
        const version = entry.modified || String(entry.size)
        return (
          <CachedImage
            src={thumbUrl(entry.path, thumbSize, version, folder)}
            cacheKey={thumbCacheKey(entry.path, thumbSize, version, folder)}
            cacheable={!isDevicePath(entry.path)}
            alt=""
            loading="lazy"
            decoding="async"
            onLoad={(event) => {
              const image = event.currentTarget
              if (!image.naturalWidth || !image.naturalHeight) return
              const measured = image.naturalWidth / image.naturalHeight
              if (measured > 0.1 && measured < 10) onMeasured(measured, image)
            }}
            onError={onError}
          />
        )
      }}
      renderPlainIcon={(entry) =>
        entry.type === 'directory' ? (
          <Folder size={44} strokeWidth={1.5} />
        ) : (
          <FileIcon entry={entry} size={40} />
        )
      }
      coverSrc={coverSrc}
      activeKey={activePath}
      selectMode={selectMode}
      selectedKeys={selected}
      onToggleSelect={onToggleSelect}
      onOpen={onOpen}
      openOnDoubleClick={openOnDoubleClick}
      onActivate={onActivate}
      onLongPress={onLongPress}
      onContextMenu={onContextMenu}
      onRefresh={onRefresh}
      renderRefreshIndicator={({ pull, phase }) => (
        <PullToRefreshIndicator pull={pull} phase={phase} />
      )}
      onDragStartItems={onDragStartItems}
      isPointerDragItems={isPointerDragItems}
      onPointerDragOut={onPointerDragOut}
      onPointerDragOutCancel={onPointerDragOutCancel}
      onDropEntries={onDropEntries}
      onDropToPath={onDropToPath}
      onDropFiles={onDropFiles}
      canDropFiles={canDropFiles}
      toDragEntry={(entry) => entry}
      gap={gap}
      photoWidth={photoWidth}
      onGapChange={setPhotoGap}
      onPhotoWidthChange={setPhotoWidth}
      onResetSettings={() => {
        setPhotoWidth(190)
        setPhotoGap(0)
      }}
    />
  )
}
