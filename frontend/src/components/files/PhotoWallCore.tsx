import {
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type TouchEvent,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Checkbox, Popover, Slider } from 'antd'
import { useTranslation } from 'react-i18next'
import { SlidersHorizontal } from 'lucide-react'
import type { Entry } from '../../api/types'
import { dirname } from '../../api/webdav'
import { usePointerDrag } from '../../hooks/usePointerDrag'
import { usePullToRefresh, type PullPhase } from '../../hooks/usePullToRefresh'
import {
  DRAG_ENTRIES_MIME,
  parseDragEntries,
  serializeDragEntries,
  setCurrentDragEntries,
} from '../../utils/dragDrop'
import { isSameOrInside } from '../../utils/paths'
import { isTouchContextMenu } from '../../utils/touch'
import './photoWall.css'

const DEFAULT_RATIO_STORAGE_KEY = 'dragon.photoRatios'
const ratioCaches = new Map<string, Map<string, number>>()
const ratioSaveTimers = new Map<string, number>()

function readRatioCache(storageKey: string): Map<string, number> {
  const existing = ratioCaches.get(storageKey)
  if (existing) return existing
  const cache = new Map<string, number>()
  try {
    const raw = localStorage.getItem(storageKey)
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      for (const [path, value] of Object.entries(parsed)) {
        if (typeof value === 'number' && value > 0.1 && value < 10) {
          cache.set(path, value)
        }
      }
    }
  } catch {
    /* localStorage 不可用时仅使用当前会话缓存 */
  }
  ratioCaches.set(storageKey, cache)
  return cache
}

function scheduleRatioSave(storageKey: string, cache: Map<string, number>): void {
  const previous = ratioSaveTimers.get(storageKey)
  if (previous !== undefined) window.clearTimeout(previous)
  const timer = window.setTimeout(() => {
    ratioSaveTimers.delete(storageKey)
    try {
      localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(cache)))
    } catch {
      /* 存储满/隐私模式时忽略 */
    }
  }, 800)
  ratioSaveTimers.set(storageKey, timer)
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

export interface PhotoWallRenderParams {
  thumbSize: number
  onMeasured: (ratio: number, element?: HTMLElement | null) => void
  onError: () => void
}

export interface PhotoWallCoreProps<T> {
  items: T[]
  getKey: (item: T) => string
  getName: (item: T) => string
  getDefaultRatio: (item: T) => number
  canThumbnail: (item: T) => boolean
  isFolder?: (item: T) => boolean
  renderThumbnail: (item: T, params: PhotoWallRenderParams) => ReactNode
  renderPlainIcon: (item: T) => ReactNode
  renderCardActions?: (item: T) => ReactNode
  coverSrc?: string
  activeKey?: string | null
  selectMode?: boolean
  showCheckbox?: boolean
  selectedKeys: ReadonlySet<string>
  onToggleSelect: (item: T) => void
  onOpen: (item: T) => void
  /** 桌面端双击打开模式：单击只选中，双击打开。 */
  openOnDoubleClick?: boolean
  onActivate?: (item: T) => void
  onLongPress?: (item: T) => void
  onContextMenu?: (item: T, event: MouseEvent<HTMLElement>) => void
  onRefresh?: () => Promise<unknown> | void
  renderRefreshIndicator?: (state: { pull: number; phase: PullPhase }) => ReactNode
  /** 拖拽开始时调用；返回 'native' 表示已交给桌面客户端发起系统拖拽。 */
  onDragStartItems?: (items: T[], event: DragEvent<HTMLDivElement>) => 'native' | void
  /** 桌面端指针拖拽判定：返回 true 的条目由指针拖拽接管（窗口内松手走站内放置）。 */
  isPointerDragItems?: (items: T[]) => boolean
  /** 指针移出窗口：交给桌面客户端下载并发起原生拖出。 */
  onPointerDragOut?: (items: T[]) => void
  /** 指针出窗后、准备完成前松手/取消：中断原生拖出下载。 */
  onPointerDragOutCancel?: () => void
  /** 应用内拖到文件夹：默认移动，按住 Ctrl/⌘ 复制。 */
  onDropEntries?: (items: T[], folder: T, mode: 'move' | 'copy') => void
  /** 指针拖到目录树节点：按目标路径移动/复制。 */
  onDropToPath?: (items: T[], targetPath: string, mode: 'move' | 'copy') => void
  /** 从系统拖入文件到文件夹。 */
  onDropFiles?: (files: File[], folder: T | null, copy: boolean) => void
  /** 外部文件是否允许放进该文件夹（默认允许）。 */
  canDropFiles?: (folder: T) => boolean
  /** 拖拽载荷需要完整 Entry（含 limits），供目录树校验权限。 */
  toDragEntry?: (item: T) => Entry
  gap: number
  photoWidth: number
  onGapChange: (value: number) => void
  onPhotoWidthChange: (value: number) => void
  onResetSettings?: () => void
  settingsTitle?: string
  settingsHint?: string
  ratioStorageKey?: string
  className?: string
}

interface PhotoCardProps<T> extends Pick<
  PhotoWallCoreProps<T>,
  | 'getKey'
  | 'getName'
  | 'getDefaultRatio'
  | 'canThumbnail'
  | 'isFolder'
  | 'renderThumbnail'
  | 'renderPlainIcon'
  | 'renderCardActions'
  | 'selectMode'
  | 'showCheckbox'
  | 'onToggleSelect'
  | 'onOpen'
  | 'openOnDoubleClick'
  | 'onActivate'
  | 'onLongPress'
  | 'onContextMenu'
> {
  item: T
  ratio: number
  thumbSize: number
  radius: number
  active: boolean
  selected: boolean
  /** 由指针拖拽接管：关闭 HTML5 draggable，避免触发浏览器原生/系统拖拽。 */
  pointerDraggable: boolean
  onMediaRatio: (item: T, ratio: number, element: HTMLElement | null) => void
  /** 与下拉刷新共用：下拉松手后的短时间内忽略点击。 */
  suppressClickUntil: { current: number }
  onCardPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void
  onCardDragStart: (event: DragEvent<HTMLDivElement>) => void
  onCardDragOver: (event: DragEvent<HTMLDivElement>) => void
  onCardDragLeave: (event: DragEvent<HTMLDivElement>) => void
  onCardDrop: (event: DragEvent<HTMLDivElement>) => void
  onCardDragEnd: () => void
}

const LONG_PRESS_MS = 480
const CARD_SELECTOR = '.dragon-photo-card'

function PhotoCard<T>({
  item,
  ratio,
  thumbSize,
  radius,
  active,
  selected,
  getKey,
  getName,
  canThumbnail,
  isFolder,
  renderThumbnail,
  renderPlainIcon,
  renderCardActions,
  selectMode,
  showCheckbox,
  onToggleSelect,
  onOpen,
  openOnDoubleClick,
  onActivate,
  onLongPress,
  onContextMenu,
  onMediaRatio,
  suppressClickUntil,
  pointerDraggable,
  onCardPointerDown,
  onCardDragStart,
  onCardDragOver,
  onCardDragLeave,
  onCardDrop,
  onCardDragEnd,
}: PhotoCardProps<T>) {
  const { t } = useTranslation()
  const [failed, setFailed] = useState(false)
  const folder = Boolean(isFolder?.(item))
  const key = getKey(item)
  const name = getName(item)
  const canThumb = canThumbnail(item) && !failed
  const longPressTimer = useRef<number | null>(null)
  const touchStartPoint = useRef<{ x: number; y: number } | null>(null)
  const touchActive = useRef(false)

  useEffect(() => {
    setFailed(false)
  }, [key])

  const clearLongPress = () => {
    if (longPressTimer.current !== null) {
      window.clearTimeout(longPressTimer.current)
      longPressTimer.current = null
    }
  }

  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    if (!onLongPress) return
    const touch = event.touches[0]
    if (!touch) return
    clearLongPress()
    touchActive.current = true
    touchStartPoint.current = { x: touch.clientX, y: touch.clientY }
    longPressTimer.current = window.setTimeout(() => {
      suppressClickUntil.current = Date.now() + 500
      onLongPress(item)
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

  const actions = renderCardActions?.(item)

  return (
    <div
      className={`dragon-photo-card${active ? ' active' : ''}${selected ? ' selected' : ''}${folder ? ' folder' : ''}${!canThumb ? ' plain' : ''}`}
      style={{ aspectRatio: ratio, borderRadius: radius }}
      role="button"
      tabIndex={0}
      draggable={!pointerDraggable}
      data-path={key}
      onPointerDown={onCardPointerDown}
      onDragStart={onCardDragStart}
      onDragOver={onCardDragOver}
      onDragLeave={onCardDragLeave}
      onDrop={onCardDrop}
      onDragEnd={onCardDragEnd}
      onClick={(event) => {
        if (Date.now() < suppressClickUntil.current) return
        if (event.ctrlKey || event.metaKey) {
          onToggleSelect(item)
          return
        }
        if (selectMode) onToggleSelect(item)
        else if (openOnDoubleClick) onActivate?.(item)
        else onOpen(item)
      }}
      onDoubleClick={() => {
        if (!selectMode && openOnDoubleClick) onOpen(item)
      }}
      onContextMenu={(event) => {
        if (!onContextMenu) return
        event.preventDefault()
        // 触摸长按已经由定时器处理，这里只拦截原生菜单。
        if (touchActive.current || isTouchContextMenu(event)) return
        onContextMenu(item, event)
      }}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={endTouch}
      onTouchCancel={endTouch}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          if (selectMode) onToggleSelect(item)
          else onOpen(item)
        }
      }}
    >
      {canThumb ? (
        renderThumbnail(item, {
          thumbSize,
          onMeasured: (measured, element) => {
            if (measured > 0.1 && measured < 10) {
              onMediaRatio(item, measured, element?.closest<HTMLElement>('[data-index]') ?? null)
            }
          },
          onError: () => setFailed(true),
        })
      ) : (
        <div className={`dragon-photo-plain${folder ? ' folder' : ''}`}>
          {renderPlainIcon(item)}
          <span className="dragon-photo-plain-name">{name}</span>
        </div>
      )}
      {canThumb && (
        <div className="dragon-photo-overlay">
          <span>{name}</span>
        </div>
      )}
      {actions && (
        <div className="dragon-photo-actions" onClick={(event) => event.stopPropagation()}>
          {actions}
        </div>
      )}
      {(selectMode || showCheckbox) && (
        <span className="dragon-photo-check" onClick={(event) => event.stopPropagation()}>
          <Checkbox
            aria-label={t('选择 {{name}}', { name })}
            checked={selected}
            onChange={() => onToggleSelect(item)}
          />
        </span>
      )}
    </div>
  )
}

export function PhotoWallCore<T>(props: PhotoWallCoreProps<T>) {
  const {
    items,
    getKey,
    getName,
    getDefaultRatio,
    canThumbnail,
    isFolder,
    renderThumbnail,
    renderPlainIcon,
    renderCardActions,
    coverSrc,
    activeKey,
    selectMode = false,
    showCheckbox = false,
    selectedKeys,
    onToggleSelect,
    onOpen,
    openOnDoubleClick = false,
    onActivate,
    onLongPress,
    onContextMenu,
    onRefresh,
    renderRefreshIndicator,
    onDragStartItems,
    isPointerDragItems,
    onPointerDragOut,
    onPointerDragOutCancel,
    onDropEntries,
    onDropToPath,
    onDropFiles,
    canDropFiles,
    toDragEntry,
    gap,
    photoWidth,
    onGapChange,
    onPhotoWidthChange,
    onResetSettings,
    settingsTitle,
    settingsHint,
    ratioStorageKey = DEFAULT_RATIO_STORAGE_KEY,
    className,
  } = props
  const { t } = useTranslation()
  const settingsTitleText = settingsTitle ?? t('照片墙')
  const settingsHintText = settingsHint ?? t('照片较少时会自动放大并铺满屏幕')
  const parentRef = useRef<HTMLDivElement>(null)
  const suppressClickUntil = useRef(0)
  const { pull, dragging, phase } = usePullToRefresh(parentRef, onRefresh, {
    suppressClickUntil,
  })
  // 拖拽期间只改 DOM class，不触发 React 重渲染（与网格一致）。
  const dragRef = useRef<T[] | null>(null)
  const dropCardRef = useRef<HTMLElement | null>(null)

  const clearDropTarget = () => {
    const card = dropCardRef.current
    if (!card) return
    card.classList.remove('drop-target')
    card.removeAttribute('data-drop-hint')
    dropCardRef.current = null
  }

  const markDropTarget = (card: HTMLElement, hint: string) => {
    if (dropCardRef.current && dropCardRef.current !== card) {
      dropCardRef.current.classList.remove('drop-target')
      dropCardRef.current.removeAttribute('data-drop-hint')
    }
    dropCardRef.current = card
    card.classList.add('drop-target')
    card.setAttribute('data-drop-hint', hint)
  }

  const clearDragSource = () => {
    parentRef.current
      ?.querySelectorAll<HTMLElement>(`${CARD_SELECTOR}.drag-source`)
      .forEach((card) => card.classList.remove('drag-source'))
  }

  const selectedDragItems = (item: T): T[] => {
    const key = getKey(item)
    return selectedKeys.has(key)
      ? items.filter((entry) => selectedKeys.has(getKey(entry)))
      : [item]
  }

  const isBlockedDropTarget = (dragItems: T[], targetPath: string) =>
    dragItems.some((entry) => {
      const itemPath = getKey(entry)
      return (
        itemPath === targetPath
        || (Boolean(isFolder?.(entry)) && isSameOrInside(targetPath, itemPath))
        || dirname(itemPath) === targetPath
      )
    })

  const asDragEntry = (item: T): Entry =>
    toDragEntry?.(item) ?? {
      path: getKey(item),
      name: getName(item),
      type: isFolder?.(item) ? 'directory' : 'file',
      readonly: false,
      contentType: '',
      size: 0,
      created: '',
      modified: '',
      limits: [],
    }

  const handleCardDragStart = (item: T, event: DragEvent<HTMLDivElement>) => {
    const dragItems = selectedDragItems(item)
    if (!dragItems.length) return
    if (isPointerDragItems?.(dragItems)) {
      event.preventDefault()
      return
    }
    if (onDragStartItems?.(dragItems, event) === 'native') {
      clearDragSource()
      clearDropTarget()
      dragRef.current = null
      setCurrentDragEntries(null)
      return
    }
    dragRef.current = dragItems
    const entries = dragItems.map(asDragEntry)
    setCurrentDragEntries(entries)
    event.dataTransfer.effectAllowed = 'copyMove'
    event.dataTransfer.setData(DRAG_ENTRIES_MIME, serializeDragEntries(entries))
    event.dataTransfer.setData('text/plain', dragItems.map((entry) => getName(entry)).join('\n'))

    parentRef.current?.querySelectorAll<HTMLElement>(`${CARD_SELECTOR}[data-path]`).forEach((card) => {
      if (dragItems.some((entry) => getKey(entry) === card.dataset.path)) {
        card.classList.add('drag-source')
      }
    })

    const ghost = document.createElement('div')
    ghost.className = 'dragon-drag-ghost'
    ghost.textContent =
      dragItems.length > 1
        ? t('拖动 {{count}} 项', { count: dragItems.length })
        : getName(item)
    document.body.appendChild(ghost)
    try {
      event.dataTransfer.setDragImage(ghost, 18, 18)
    } catch {
      /* 个别环境不支持自定义拖拽图 */
    }
    window.setTimeout(() => ghost.remove(), 0)
  }

  const handleCardDragOver = (item: T, event: DragEvent<HTMLDivElement>) => {
    const types = Array.from(event.dataTransfer.types)
    const internal = types.includes(DRAG_ENTRIES_MIME)
    const external = types.includes('Files')
    const dragItems = internal ? dragRef.current : null

    if (internal) {
      if (!dragItems?.length || !isFolder?.(item)) return
      if (isBlockedDropTarget(dragItems, getKey(item))) {
        if (dropCardRef.current === event.currentTarget) clearDropTarget()
        event.dataTransfer.dropEffect = 'none'
        return
      }
    } else if (external) {
      if (!isFolder?.(item) || (canDropFiles && !canDropFiles(item))) return
    } else {
      return
    }

    event.preventDefault()
    event.stopPropagation()
    const copy = event.ctrlKey || event.metaKey
    event.dataTransfer.dropEffect = internal ? (copy ? 'copy' : 'move') : 'copy'
    markDropTarget(
      event.currentTarget,
      internal
        ? copy
          ? t('复制到这里')
          : t('移动到这里')
        : t('上传到这里'),
    )
  }

  const handleCardDragLeave = (_item: T, event: DragEvent<HTMLDivElement>) => {
    const related = event.relatedTarget
    if (related instanceof Node && event.currentTarget.contains(related)) return
    if (dropCardRef.current === event.currentTarget) clearDropTarget()
  }

  const handleCardDrop = (item: T, event: DragEvent<HTMLDivElement>) => {
    const types = Array.from(event.dataTransfer.types)
    const internal = types.includes(DRAG_ENTRIES_MIME)
    event.preventDefault()
    event.stopPropagation()
    clearDropTarget()
    clearDragSource()

    if (internal) {
      const raw = event.dataTransfer.getData(DRAG_ENTRIES_MIME)
      const picked = parseDragEntries(raw)
        .map((payload) => items.find((entry) => getKey(entry) === payload.path))
        .filter((entry): entry is T => Boolean(entry))
      dragRef.current = null
      setCurrentDragEntries(null)
      if (picked.length && isFolder?.(item)) {
        onDropEntries?.(picked, item, event.ctrlKey || event.metaKey ? 'copy' : 'move')
      }
      return
    }

    const files = Array.from(event.dataTransfer.files)
    dragRef.current = null
    if (files.length && isFolder?.(item)) {
      onDropFiles?.(files, item, event.ctrlKey || event.metaKey)
    }
  }

  const handleCardDragEnd = () => {
    dragRef.current = null
    setCurrentDragEntries(null)
    clearDragSource()
    clearDropTarget()
  }

  const { handlePointerDown: handleCardPointerDown } = usePointerDrag<T>({
    containerRef: parentRef,
    items,
    selectedKeys,
    getKey,
    getName,
    isFolder: (item) => Boolean(isFolder?.(item)),
    cardSelector: CARD_SELECTOR,
    isPointerDragItems,
    onPointerDragOut,
    onPointerDragOutCancel,
    onDropEntries,
    onDropToPath,
    hintMove: t('移动到这里'),
    hintCopy: t('复制到这里'),
    countLabel: (count) => t('拖动 {{count}} 项', { count }),
  })
  const [containerWidth, setContainerWidth] = useState(0)
  const [containerHeight, setContainerHeight] = useState(0)
  const [, forceRender] = useReducer((value: number) => value + 1, 0)
  const frameRef = useRef<number | null>(null)

  const ratioCache = readRatioCache(ratioStorageKey)
  const ratioFor = (item: T): number => {
    const key = getKey(item)
    return ratioCache.get(key) ?? getDefaultRatio(item)
  }
  const rememberRatio = (item: T, ratio: number) => {
    const key = getKey(item)
    const previous = ratioCache.get(key)
    if (previous !== undefined && Math.abs(previous - ratio) < 0.02) return false
    ratioCache.set(key, ratio)
    scheduleRatioSave(ratioStorageKey, ratioCache)
    return true
  }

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

  const singleEntry = items.length === 1 ? items[0] : null
  const singleRatio = singleEntry ? Math.max(0.1, ratioFor(singleEntry)) : 0
  const singleWidth =
    singleEntry && containerWidth > 0 && containerHeight > 0
      ? Math.max(
          60,
          Math.min(containerWidth, (containerHeight - gapValue * 2) * singleRatio),
        )
      : 0

  const layout = useMemo(() => {
    if (items.length === 0) {
      return { columns: 1, columnWidth: Math.max(60, containerWidth) }
    }
    if (items.length === 1) {
      return {
        columns: 1,
        columnWidth: singleWidth || Math.max(60, containerWidth),
      }
    }
    return chooseGridLayout(
      items.map((item) => ratioFor(item)),
      containerWidth,
      containerHeight,
      gapValue,
      maxColumns,
    )
    // ratioFor 读取的缓存不参与依赖：列数只在目录/尺寸/设置变化时重算，
    // 避免图片加载完成后布局突然重排；单张照片尺寸在下方单独响应测量结果。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, containerWidth, containerHeight, gapValue, maxColumns, singleWidth, ratioStorageKey])

  const { columns, columnWidth } = layout
  const horizontalOffset =
    items.length === 1
      ? Math.max(gapValue, (containerWidth - columnWidth) / 2)
      : gapValue
  const thumbSize = columnWidth >= 200 ? 512 : 256
  const radius = gapValue === 0 ? 2 : 6

  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (index) =>
      columnWidth / Math.max(0.1, ratioFor(items[index])),
    lanes: columns,
    laneAssignmentMode: 'measured',
    gap: gapValue,
    overscan: 3,
    getItemKey: (index) => getKey(items[index]),
  })

  const contentHeight = virtualizer.getTotalSize()
  const verticalOffset =
    containerHeight > 0 && contentHeight + gapValue * 2 < containerHeight
      ? Math.round((containerHeight - contentHeight - gapValue * 2) / 2)
      : 0
  const innerHeight = Math.max(containerHeight, contentHeight + gapValue * 2)

  useEffect(() => {
    virtualizer.measure()
  }, [columnWidth, columns, gapValue, items, virtualizer])

  useEffect(() => {
    return () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
    }
  }, [])

  const handleMediaRatio = (item: T, ratio: number, element: HTMLElement | null) => {
    if (!rememberRatio(item, ratio)) return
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
      <div className="dragon-photo-settings-title">{settingsTitleText}</div>
      <div className="dragon-photo-settings-hint">{settingsHintText}</div>
      <label className="dragon-photo-setting">
        <span>
          {t('列宽')} <em>{targetWidth}px</em>
        </span>
        <Slider
          min={100}
          max={400}
          step={10}
          value={targetWidth}
          onChange={(value) => onPhotoWidthChange(value)}
          tooltip={{ formatter: (value) => `${value}px` }}
        />
      </label>
      <label className="dragon-photo-setting">
        <span>
          {t('间距')} <em>{gapValue}px</em>
        </span>
        <Slider
          min={0}
          max={8}
          step={1}
          value={gapValue}
          onChange={(value) => onGapChange(value)}
        />
      </label>
      <button
        type="button"
        className="dragon-photo-reset"
        onClick={() => {
          if (onResetSettings) {
            onResetSettings()
          } else {
            onPhotoWidthChange(190)
            onGapChange(0)
          }
        }}
      >
        {t('恢复默认')}
      </button>
    </div>
  )

  return (
    <div className={`dragon-photo-host${className ? ` ${className}` : ''}`}>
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
        {onRefresh && renderRefreshIndicator?.({ pull, phase })}
        <div
          className="dragon-pull-body"
          style={{
            height: innerHeight,
            transform: pull ? `translateY(${pull}px)` : undefined,
          }}
        >
          {virtualizer.getVirtualItems().map((virtualItem) => {
            const item = items[virtualItem.index]
            const key = getKey(item)
            return (
              <div
                key={virtualItem.key}
                data-index={virtualItem.index}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: columnWidth,
                  transform: `translate3d(${horizontalOffset + virtualItem.lane * (columnWidth + gapValue)}px, ${virtualItem.start + gapValue + verticalOffset}px, 0)`,
                }}
              >
                <PhotoCard
                  item={item}
                  ratio={ratioFor(item)}
                  thumbSize={thumbSize}
                  radius={radius}
                  active={key === activeKey}
                  selected={selectedKeys.has(key)}
                  pointerDraggable={Boolean(
                    isPointerDragItems?.(selectedDragItems(item)),
                  )}
                  getKey={getKey}
                  getName={getName}
                  getDefaultRatio={getDefaultRatio}
                  canThumbnail={canThumbnail}
                  isFolder={isFolder}
                  renderThumbnail={renderThumbnail}
                  renderPlainIcon={renderPlainIcon}
                  renderCardActions={renderCardActions}
                  selectMode={selectMode}
                  showCheckbox={showCheckbox}
                  onToggleSelect={onToggleSelect}
                  onOpen={onOpen}
                  openOnDoubleClick={openOnDoubleClick}
                  onActivate={onActivate}
                  onLongPress={onLongPress}
                  onContextMenu={onContextMenu}
                  onMediaRatio={handleMediaRatio}
                  suppressClickUntil={suppressClickUntil}
                  onCardPointerDown={(event) => handleCardPointerDown(item, event)}
                  onCardDragStart={(event) => handleCardDragStart(item, event)}
                  onCardDragOver={(event) => handleCardDragOver(item, event)}
                  onCardDragLeave={(event) => handleCardDragLeave(item, event)}
                  onCardDrop={(event) => handleCardDrop(item, event)}
                  onCardDragEnd={handleCardDragEnd}
                />
              </div>
            )
          })}
        </div>
      </div>

      <Popover content={settings} trigger="click" placement="bottomRight" arrow={false}>
        <button type="button" className="dragon-photo-settings-btn" aria-label={t('照片墙设置')}>
          <SlidersHorizontal size={16} />
        </button>
      </Popover>
    </div>
  )
}
