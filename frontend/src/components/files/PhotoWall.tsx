import {
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type Key,
  type MouseEvent,
  type TouchEvent,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Checkbox, Popover, Slider } from 'antd'
import { Folder, SlidersHorizontal } from 'lucide-react'
import type { Entry } from '../../api/types'
import { thumbUrl } from '../../api/webdav'
import { isDevicePath } from '../../api/device'
import { thumbCacheKey } from '../../cache/contentCache'
import { useCachedBlobUrl } from '../../cache/useCachedBlobUrl'
import { useFilesStore } from '../../stores/files'
import { isTouchContextMenu } from '../../utils/touch'
import { FileIcon } from '../common/FileIcon'
import { CachedImage } from '../common/CachedImage'
import { usePullToRefresh } from '../../hooks/usePullToRefresh'
import { PullToRefreshIndicator } from './PullToRefreshIndicator'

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

interface WallLayout {
  columns: number
  columnWidth: number
}

/**
 * 照片较少时，用更少的列数把照片放大，尽量铺满首屏。
 * 代价 = 首屏空白面积 + 超出首屏的高度 × 屏宽：
 * 一屏滚动与一屏空白等价，避免为了填满而把两三张照片放成巨幅滚动页。
 */
function chooseGridLayout(
  ratios: number[],
  containerWidth: number,
  containerHeight: number,
  gap: number,
  maxColumns: number,
): WallLayout {
  const count = ratios.length
  if (count === 0 || containerWidth <= 0 || containerHeight <= 0) {
    return { columns: 1, columnWidth: Math.max(60, containerWidth) }
  }

  const limit = Math.max(1, Math.min(maxColumns, count))
  let bestColumns = limit
  let bestWidth = Math.max(60, (containerWidth - gap * (limit - 1)) / limit)
  let bestCost = Number.POSITIVE_INFINITY

  for (let columns = limit; columns >= 1; columns -= 1) {
    const width = (containerWidth - gap * (columns - 1)) / columns
    if (width <= 0) continue
    const lanes = new Array<number>(columns).fill(0)
    for (const ratio of ratios) {
      let lane = 0
      for (let index = 1; index < columns; index += 1) {
        if (lanes[index] < lanes[lane]) lane = index
      }
      lanes[lane] += width / Math.max(0.1, ratio)
    }

    let covered = 0
    let maxHeight = 0
    for (const laneHeight of lanes) {
      covered += width * Math.min(laneHeight, containerHeight)
      if (laneHeight > maxHeight) maxHeight = laneHeight
    }

    const blank = Math.max(0, containerWidth * containerHeight - covered)
    const overflow = Math.max(0, maxHeight - containerHeight)
    const cost = blank + overflow * containerWidth
    if (cost < bestCost - 1) {
      bestCost = cost
      bestColumns = columns
      bestWidth = width
    }
  }

  return { columns: bestColumns, columnWidth: Math.max(60, bestWidth) }
}

interface PhotoWallProps {
  entries: Entry[]
  activePath?: string | null
  selectMode: boolean
  selectedKeys: Key[]
  onToggleSelect: (entry: Entry) => void
  onOpen: (entry: Entry) => void
  onLongPress: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLElement>) => void
  /** 顶部下拉刷新；返回 Promise 时指示器会等到刷新结束再收起。 */
  onRefresh?: () => Promise<unknown> | void
}

interface PhotoCardProps {
  entry: Entry
  ratio: number
  thumbSize: number
  radius: number
  active: boolean
  selected: boolean
  selectMode: boolean
  onToggleSelect: (entry: Entry) => void
  onOpen: (entry: Entry) => void
  onLongPress: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLElement>) => void
  onMediaRatio: (entry: Entry, ratio: number, element: HTMLElement | null) => void
  /** 与下拉刷新共用：下拉松手后的短时间内忽略点击。 */
  suppressClickUntil: { current: number }
}

const LONG_PRESS_MS = 480

function PhotoCard({
  entry,
  ratio,
  thumbSize,
  radius,
  active,
  selected,
  selectMode,
  onToggleSelect,
  onOpen,
  onLongPress,
  onContextMenu,
  onMediaRatio,
  suppressClickUntil,
}: PhotoCardProps) {
  const [failed, setFailed] = useState(false)
  const folder = entry.type === 'directory'
  const canThumbnail = (folder || isMedia(entry)) && !failed
  const longPressTimer = useRef<number | null>(null)
  const touchStartPoint = useRef<{ x: number; y: number } | null>(null)
  const touchActive = useRef(false)

  const clearLongPress = () => {
    if (longPressTimer.current !== null) {
      window.clearTimeout(longPressTimer.current)
      longPressTimer.current = null
    }
  }

  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0]
    if (!touch) return
    clearLongPress()
    touchActive.current = true
    touchStartPoint.current = { x: touch.clientX, y: touch.clientY }
    longPressTimer.current = window.setTimeout(() => {
      suppressClickUntil.current = Date.now() + 500
      onLongPress(entry)
    }, LONG_PRESS_MS)
  }

  const onTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0]
    const start = touchStartPoint.current
    if (!touch || !start) return
    if (Math.abs(touch.clientX - start.x) > 10 || Math.abs(touch.clientY - start.y) > 10) {
      clearLongPress()
    }
  }

  const endTouch = () => {
    touchActive.current = false
    clearLongPress()
  }

  return (
    <div
      className={`dragon-photo-card${active ? ' active' : ''}${selected ? ' selected' : ''}${folder ? ' folder' : ''}${!canThumbnail ? ' plain' : ''}`}
      style={{ aspectRatio: ratio, borderRadius: radius }}
      role="button"
      tabIndex={0}
      onClick={(event) => {
        if (Date.now() < suppressClickUntil.current) return
        if (event.ctrlKey || event.metaKey) {
          onToggleSelect(entry)
          return
        }
        if (selectMode) onToggleSelect(entry)
        else onOpen(entry)
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        // 触摸长按已经由定时器处理，这里只拦截原生菜单。
        if (touchActive.current || isTouchContextMenu(event)) return
        onContextMenu(entry, event)
      }}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={endTouch}
      onTouchCancel={endTouch}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          if (selectMode) onToggleSelect(entry)
          else onOpen(entry)
        }
      }}
    >
      {canThumbnail ? (
        <CachedImage
          src={thumbUrl(
            entry.path,
            thumbSize,
            entry.modified || String(entry.size),
            folder,
          )}
          cacheKey={thumbCacheKey(
            entry.path,
            thumbSize,
            entry.modified || String(entry.size),
            folder,
          )}
          cacheable={!isDevicePath(entry.path)}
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
      {selectMode && (
        <span className="dragon-photo-check" onClick={(event) => event.stopPropagation()}>
          <Checkbox
            aria-label={`选择 ${entry.name}`}
            checked={selected}
            onChange={() => onToggleSelect(entry)}
          />
        </span>
      )}
    </div>
  )
}

export function PhotoWall({
  entries,
  activePath,
  selectMode,
  selectedKeys,
  onToggleSelect,
  onOpen,
  onLongPress,
  onContextMenu,
  onRefresh,
}: PhotoWallProps) {
  const parentRef = useRef<HTMLDivElement>(null)
  const selected = new Set(selectedKeys.map(String))
  const suppressClickUntil = useRef(0)
  const { pull, dragging, phase } = usePullToRefresh(parentRef, onRefresh, {
    suppressClickUntil,
  })
  const [containerWidth, setContainerWidth] = useState(0)
  const [containerHeight, setContainerHeight] = useState(0)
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
      const rect = records[0]?.contentRect
      setContainerWidth(rect?.width ?? element.clientWidth)
      setContainerHeight(rect?.height ?? element.clientHeight)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const gapValue = Math.max(0, Math.min(12, gap))
  const targetWidth = Math.max(100, Math.min(420, photoWidth))
  const maxColumns = Math.max(
    1,
    Math.floor(
      (Math.max(containerWidth, targetWidth) + gapValue) / (targetWidth + gapValue),
    ),
  )

  const singleEntry = entries.length === 1 ? entries[0] : null
  const singleRatio = singleEntry ? Math.max(0.1, ratioFor(singleEntry)) : 0
  const singleWidth =
    singleEntry && containerWidth > 0 && containerHeight > 0
      ? Math.max(
          60,
          Math.min(
            containerWidth,
            (containerHeight - gapValue * 2) * singleRatio,
          ),
        )
      : 0

  const layout = useMemo(() => {
    if (entries.length === 0) {
      return { columns: 1, columnWidth: Math.max(60, containerWidth) }
    }
    if (entries.length === 1) {
      return {
        columns: 1,
        columnWidth: singleWidth || Math.max(60, containerWidth),
      }
    }
    return chooseGridLayout(
      entries.map((entry) => ratioFor(entry)),
      containerWidth,
      containerHeight,
      gapValue,
      maxColumns,
    )
    // ratioFor 读取的缓存不参与依赖：列数只在目录/尺寸/设置变化时重算，
    // 避免图片加载完成后布局突然重排；单张照片尺寸在下方单独响应测量结果。
  }, [entries, containerWidth, containerHeight, gapValue, maxColumns, singleWidth])

  const { columns, columnWidth } = layout
  const horizontalOffset =
    entries.length === 1
      ? Math.max(gapValue, (containerWidth - columnWidth) / 2)
      : gapValue
  const thumbSize = columnWidth >= 200 ? 512 : 256
  const radius = gapValue === 0 ? 2 : 6

  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (index) =>
      columnWidth / Math.max(0.1, ratioFor(entries[index])),
    lanes: columns,
    laneAssignmentMode: 'measured',
    gap: gapValue,
    overscan: 3,
    getItemKey: (index) => entries[index].path,
  })

  const contentHeight = virtualizer.getTotalSize()
  const verticalOffset =
    containerHeight > 0 && contentHeight + gapValue * 2 < containerHeight
      ? Math.round((containerHeight - contentHeight - gapValue * 2) / 2)
      : 0
  const innerHeight = Math.max(containerHeight, contentHeight + gapValue * 2)

  const cover =
    entries.find((entry) => isMedia(entry) || entry.type === 'directory') ?? null
  const coverVersion = cover ? cover.modified || String(cover.size) : ''
  const coverFolder = cover?.type === 'directory'
  const rawCoverSrc = cover ? thumbUrl(cover.path, 128, coverVersion, coverFolder) : ''
  const cachedCoverSrc = useCachedBlobUrl(
    rawCoverSrc,
    cover ? thumbCacheKey(cover.path, 128, coverVersion, coverFolder) : '',
    { enabled: Boolean(cover) && !isDevicePath(cover?.path) },
  )
  const coverSrc =
    cachedCoverSrc === undefined ? '' : (cachedCoverSrc ?? rawCoverSrc)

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
      <div className="dragon-photo-settings-hint">照片较少时会自动放大并铺满屏幕</div>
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
      {coverSrc && (
        <div
          className="dragon-photo-backdrop"
          style={{ backgroundImage: `url("${coverSrc}")` }}
          aria-hidden="true"
        />
      )}
      <div
        ref={parentRef}
        className="dragon-photo-wall"
        data-pulling={dragging ? 'true' : undefined}
      >
        {onRefresh && <PullToRefreshIndicator pull={pull} phase={phase} />}
        <div
          className="dragon-pull-body"
          style={{
            height: innerHeight,
            transform: pull ? `translateY(${pull}px)` : undefined,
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
                  transform: `translate3d(${horizontalOffset + item.lane * (columnWidth + gapValue)}px, ${item.start + gapValue + verticalOffset}px, 0)`,
                }}
              >
                <PhotoCard
                  entry={entry}
                  ratio={ratioFor(entry)}
                  thumbSize={thumbSize}
                  radius={radius}
                  active={entry.path === activePath}
                  selected={selected.has(entry.path)}
                  selectMode={selectMode}
                  onToggleSelect={onToggleSelect}
                  onOpen={onOpen}
                  onLongPress={onLongPress}
                  onContextMenu={onContextMenu}
                  onMediaRatio={handleMediaRatio}
                  suppressClickUntil={suppressClickUntil}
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
