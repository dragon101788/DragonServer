import {
  useEffect,
  useReducer,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Popover, Slider } from 'antd'
import { Folder, SlidersHorizontal } from 'lucide-react'
import type { Entry } from '../../api/types'
import { thumbUrl } from '../../api/webdav'
import { useFilesStore } from '../../stores/files'
import { FileIcon } from '../common/FileIcon'

const RATIO_STORAGE_KEY = 'dragon.photoRatios'
const ratioCache = new Map<string, number>()
let saveTimer: number | undefined

try {
  const raw = localStorage.getItem(RATIO_STORAGE_KEY)
  if (raw) {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    for (const [path, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && value > 0.1 && value < 10) {
        ratioCache.set(path, value)
      }
    }
  }
} catch {
  /* localStorage 不可用时仅使用当前会话缓存 */
}

function scheduleSave(): void {
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(
        RATIO_STORAGE_KEY,
        JSON.stringify(Object.fromEntries(ratioCache)),
      )
    } catch {
      /* 存储满/隐私模式时忽略 */
    }
  }, 800)
}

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

function ratioFor(entry: Entry): number {
  return ratioCache.get(entry.path) ?? defaultRatio(entry)
}

function rememberRatio(path: string, ratio: number): void {
  ratioCache.set(path, ratio)
  scheduleSave()
}

interface PhotoWallProps {
  entries: Entry[]
  activePath?: string | null
  onOpen: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLElement>) => void
  renderActions: (entry: Entry) => ReactNode
}

interface PhotoCardProps {
  entry: Entry
  ratio: number
  thumbSize: number
  radius: number
  active: boolean
  onOpen: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLElement>) => void
  onMediaRatio: (entry: Entry, ratio: number, element: HTMLElement | null) => void
  actions: ReactNode
}

function PhotoCard({
  entry,
  ratio,
  thumbSize,
  radius,
  active,
  onOpen,
  onContextMenu,
  onMediaRatio,
  actions,
}: PhotoCardProps) {
  const [failed, setFailed] = useState(false)
  const folder = entry.type === 'directory'
  const canThumbnail = (folder || isMedia(entry)) && !failed

  return (
    <div
      className={`dragon-photo-card${active ? ' active' : ''}${folder ? ' folder' : ''}${!canThumbnail ? ' plain' : ''}`}
      style={{ aspectRatio: ratio, borderRadius: radius }}
      role="button"
      tabIndex={0}
      onClick={() => onOpen(entry)}
      onContextMenu={(event) => {
        event.preventDefault()
        onContextMenu(entry, event)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen(entry)
        }
      }}
    >
      {canThumbnail ? (
        <img
          src={thumbUrl(
            entry.path,
            thumbSize,
            entry.modified || String(entry.size),
            folder,
          )}
          alt=""
          loading="lazy"
          decoding="async"
          onLoad={(event) => {
            const image = event.currentTarget
            if (!image.naturalWidth || !image.naturalHeight) return
            const measured = image.naturalWidth / image.naturalHeight
            if (measured > 0.1 && measured < 10) {
              onMediaRatio(entry, measured, image.closest('[data-index]'))
            }
          }}
          onError={() => setFailed(true)}
        />
      ) : (
        <div className={`dragon-photo-plain${folder ? ' folder' : ''}`}>
          {folder ? <Folder size={44} strokeWidth={1.5} /> : <FileIcon entry={entry} size={40} />}
          <span className="dragon-photo-plain-name">{entry.name}</span>
        </div>
      )}
      {canThumbnail && (
        <div className="dragon-photo-overlay">
          <span>{entry.name}</span>
        </div>
      )}
      {actions}
    </div>
  )
}

export function PhotoWall({
  entries,
  activePath,
  onOpen,
  onContextMenu,
  renderActions,
}: PhotoWallProps) {
  const parentRef = useRef<HTMLDivElement>(null)
  const [containerWidth, setContainerWidth] = useState(0)
  const [, forceRender] = useReducer((value: number) => value + 1, 0)
  const frameRef = useRef<number | null>(null)
  const gap = useFilesStore((state) => state.photoGap)
  const photoWidth = useFilesStore((state) => state.photoWidth)
  const setPhotoGap = useFilesStore((state) => state.setPhotoGap)
  const setPhotoWidth = useFilesStore((state) => state.setPhotoWidth)

  useEffect(() => {
    const element = parentRef.current
    if (!element) return
    const observer = new ResizeObserver((records) => {
      setContainerWidth(records[0]?.contentRect.width ?? element.clientWidth)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const gapValue = Math.max(0, Math.min(12, gap))
  const targetWidth = Math.max(100, Math.min(420, photoWidth))
  const columns = Math.max(
    1,
    Math.floor((Math.max(containerWidth, targetWidth) + gapValue) / (targetWidth + gapValue)),
  )
  const columnWidth = Math.max(
    60,
    (containerWidth - gapValue * (columns - 1)) / Math.max(columns, 1),
  )
  const thumbSize = columnWidth >= 200 ? 512 : 256
  const radius = gapValue === 0 ? 2 : 6

  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (index) => columnWidth / ratioFor(entries[index]),
    lanes: columns,
    laneAssignmentMode: 'measured',
    gap: gapValue,
    overscan: 3,
    getItemKey: (index) => entries[index].path,
  })

  useEffect(() => {
    virtualizer.measure()
  }, [columnWidth, columns, gapValue, virtualizer])

  useEffect(() => {
    return () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
    }
  }, [])

  const handleMediaRatio = (
    entry: Entry,
    ratio: number,
    element: HTMLElement | null,
  ) => {
    const cached = ratioCache.get(entry.path)
    if (cached && Math.abs(cached - ratio) < 0.02) return
    rememberRatio(entry.path, ratio)
    if (element) virtualizer.measureElement(element)
    if (frameRef.current === null) {
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null
        forceRender()
      })
    }
  }

  const settings = (
    <div className="dragon-photo-settings">
      <div className="dragon-photo-settings-title">照片墙</div>
      <label className="dragon-photo-setting">
        <span>
          列宽 <em>{targetWidth}px</em>
        </span>
        <Slider
          min={100}
          max={400}
          step={10}
          value={targetWidth}
          onChange={(value) => setPhotoWidth(value)}
          tooltip={{ formatter: (value) => `${value}px` }}
        />
      </label>
      <label className="dragon-photo-setting">
        <span>
          间距 <em>{gapValue}px</em>
        </span>
        <Slider
          min={0}
          max={8}
          step={1}
          value={gapValue}
          onChange={(value) => setPhotoGap(value)}
        />
      </label>
      <button
        type="button"
        className="dragon-photo-reset"
        onClick={() => {
          setPhotoWidth(190)
          setPhotoGap(0)
        }}
      >
        恢复默认
      </button>
    </div>
  )

  return (
    <div className="dragon-photo-host">
      <div ref={parentRef} className="dragon-photo-wall">
        <div
          style={{
            height: virtualizer.getTotalSize() + gapValue * 2,
            position: 'relative',
          }}
        >
          {virtualizer.getVirtualItems().map((item) => {
            const entry = entries[item.index]
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: columnWidth,
                  transform: `translate3d(${gapValue + item.lane * (columnWidth + gapValue)}px, ${item.start + gapValue}px, 0)`,
                }}
              >
                <PhotoCard
                  entry={entry}
                  ratio={ratioFor(entry)}
                  thumbSize={thumbSize}
                  radius={radius}
                  active={entry.path === activePath}
                  onOpen={onOpen}
                  onContextMenu={onContextMenu}
                  onMediaRatio={handleMediaRatio}
                  actions={renderActions(entry)}
                />
              </div>
            )
          })}
        </div>
      </div>

      <Popover
        content={settings}
        trigger="click"
        placement="bottomRight"
        arrow={false}
      >
        <button type="button" className="dragon-photo-settings-btn" aria-label="照片墙设置">
          <SlidersHorizontal size={16} />
        </button>
      </Popover>
    </div>
  )
}
