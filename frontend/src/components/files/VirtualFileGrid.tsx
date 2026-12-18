import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type Key,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Checkbox } from 'antd'
import { useTranslation } from 'react-i18next'
import type { Entry } from '../../api/types'
import { dirname } from '../../api/webdav'
import { can } from '../../utils/permissions'
import { isSameOrInside } from '../../utils/paths'
import {
  DRAG_ENTRIES_MIME,
  resolveDragEntries,
  serializeDragEntries,
  setCurrentDragEntries,
} from '../../utils/dragDrop'
import { FileThumb } from '../common/FileThumb'
import { FolderThumb } from '../common/FolderThumb'
import { formatBytes, typeLabel } from '../../utils/format'

export interface DragDropHandlers {
  /** 拖拽开始时调用；返回 'native' 表示已交给桌面客户端发起系统拖拽。 */
  onDragStartItems?: (
    items: Entry[],
    event: DragEvent<HTMLDivElement>,
  ) => 'native' | void
  /** 桌面端指针拖拽判定：返回 true 的条目由指针拖拽接管（窗口内松手走站内放置）。 */
  isPointerDragItems?: (items: Entry[]) => boolean
  /** 指针移出窗口：交给桌面客户端下载并发起原生拖出（此时才开始走进度）。 */
  onPointerDragOut?: (items: Entry[]) => void
  /** 指针出窗后、准备完成前松手/取消：中断原生拖出下载。 */
  onPointerDragOutCancel?: () => void
  /** 应用内拖到文件夹：默认移动，按住 Ctrl/⌘ 复制。 */
  onDropEntries?: (items: Entry[], folder: Entry, mode: 'move' | 'copy') => void
  /** 指针拖到目录树节点：按目标路径移动/复制（目标由目录树节点校验过可写）。 */
  onDropToPath?: (items: Entry[], targetPath: string, mode: 'move' | 'copy') => void
  /** 从系统拖入文件到文件夹；folder 为空表示拖到当前目录。 */
  onDropFiles?: (files: File[], folder: Entry | null, copy: boolean) => void
}

interface VirtualFileGridProps extends DragDropHandlers {
  entries: Entry[]
  activePath?: string | null
  selectMode?: boolean
  selectedKeys: Key[]
  onToggleSelect: (entry: Entry) => void
  /** 框选时直接设置选中项（空白处拖拽，支持 Ctrl/⌘ 追加）。 */
  onSelectKeys?: (keys: Key[]) => void
  /** 空白处单击：清除选中并退出多选。 */
  onClearSelection?: () => void
  /** 单击只选中当前项（双击打开模式 / Shift 范围选择）。 */
  onActivate?: (entry: Entry) => void
  onRangeSelect?: (entry: Entry) => void
  /** 双击打开模式；false 时保持网页习惯的单击打开。 */
  openOnDoubleClick?: boolean
  onOpen: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLDivElement>) => void
  onColumnsChange?: (columns: number) => void
  renderActions: (entry: Entry) => ReactNode
}

interface CardProps {
  entry: Entry
  active: boolean
  selected: boolean
  selectMode: boolean
  openOnDoubleClick: boolean
  /** 由指针拖拽接管：关闭 HTML5 draggable，避免触发浏览器原生/系统拖拽。 */
  pointerDraggable: boolean
  onToggleSelect: (entry: Entry) => void
  onActivate: (entry: Entry) => void
  onRangeSelect: (entry: Entry) => void
  onOpen: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLDivElement>) => void
  onCardPointerDown: (entry: Entry, event: ReactPointerEvent<HTMLDivElement>) => void
  onDragStart: (entry: Entry, event: DragEvent<HTMLDivElement>) => void
  onDragOver: (entry: Entry, event: DragEvent<HTMLDivElement>) => void
  onDragLeave: (entry: Entry, event: DragEvent<HTMLDivElement>) => void
  onDrop: (entry: Entry, event: DragEvent<HTMLDivElement>) => void
  onDragEnd: () => void
  actions: ReactNode
}

const GAP = 10
const PAD = 10
const MIN_CARD = 132
const NAME_HEIGHT = 34

function Card({
  entry,
  active,
  selected,
  selectMode,
  openOnDoubleClick,
  pointerDraggable,
  onToggleSelect,
  onActivate,
  onRangeSelect,
  onOpen,
  onContextMenu,
  onCardPointerDown,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  actions,
}: CardProps) {
  const { t } = useTranslation()
  return (
    <div
      className={`dragon-file-card clickable${active ? ' active' : ''}${selected ? ' selected' : ''}`}
      role="button"
      tabIndex={0}
      draggable={!pointerDraggable}
      data-path={entry.path}
      onPointerDown={(event) => onCardPointerDown(entry, event)}
      onDragStart={(event) => onDragStart(entry, event)}
      onDragOver={(event) => onDragOver(entry, event)}
      onDragLeave={(event) => onDragLeave(entry, event)}
      onDrop={(event) => onDrop(entry, event)}
      onDragEnd={onDragEnd}
      onClick={(event) => {
        if (event.shiftKey) {
          event.preventDefault()
          onRangeSelect(entry)
          return
        }
        if (selectMode || event.ctrlKey || event.metaKey) {
          event.preventDefault()
          onToggleSelect(entry)
          return
        }
        if (openOnDoubleClick) onActivate(entry)
        else onOpen(entry)
      }}
      onDoubleClick={() => {
        if (!selectMode && openOnDoubleClick) onOpen(entry)
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        onContextMenu(entry, event)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          if (selectMode) onToggleSelect(entry)
          else onOpen(entry)
        }
      }}
    >
      <div className="dragon-card-visual">
        {selectMode && (
          <span
            className="dragon-card-check"
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <Checkbox
              aria-label={t('选择 {{name}}', { name: entry.name })}
              checked={selected}
              onChange={() => onToggleSelect(entry)}
            />
          </span>
        )}
        {entry.type === 'directory' ? (
          <FolderThumb entry={entry} className="dragon-card-folder" outlined />
        ) : (
          <FileThumb entry={entry} size={256} />
        )}
        <div className="dragon-card-meta">
          <span>{entry.type === 'directory' ? t('文件夹') : typeLabel(entry)}</span>
          <span>{entry.type === 'directory' ? '' : formatBytes(entry.size)}</span>
        </div>
        {actions}
      </div>
      <span className="dragon-card-name" title={entry.name}>
        {entry.name}
      </span>
    </div>
  )
}

export function VirtualFileGrid({
  entries,
  activePath,
  selectMode = false,
  selectedKeys,
  onToggleSelect,
  onSelectKeys,
  onClearSelection,
  onActivate,
  onRangeSelect,
  openOnDoubleClick = false,
  onOpen,
  onContextMenu,
  onColumnsChange,
  onDragStartItems,
  isPointerDragItems,
  onPointerDragOut,
  onPointerDragOutCancel,
  onDropEntries,
  onDropToPath,
  onDropFiles,
  renderActions,
}: VirtualFileGridProps) {
  const { t } = useTranslation()
  const parentRef = useRef<HTMLDivElement>(null)
  const [metrics, setMetrics] = useState({ columns: 3, cardWidth: 140 })
  const selected = new Set(selectedKeys.map(String))
  const selectedItems = entries.filter((item) => selected.has(item.path))
  // 拖拽期间只改 DOM class，不触发 React 重渲染：重渲染可能在拖拽途中换掉
  // 光标下的卡片节点，导致 drop 收不到。
  const dragRef = useRef<Entry[] | null>(null)
  const dropCardRef = useRef<HTMLElement | null>(null)
  const marqueeStopRef = useRef<(() => void) | null>(null)
  const pointerDragStopRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    const element = parentRef.current
    if (!element) return

    const observer = new ResizeObserver((records) => {
      const width = records[0]?.contentRect.width ?? element.clientWidth
      const columns = Math.max(1, Math.floor((width - PAD * 2 + GAP) / (MIN_CARD + GAP)))
      const cardWidth = Math.max(
        90,
        (width - PAD * 2 - GAP * (columns - 1)) / Math.max(columns, 1),
      )
      setMetrics({ columns, cardWidth })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const { columns, cardWidth } = metrics
  const cardHeight = Math.round(cardWidth * 0.75 + NAME_HEIGHT)
  const rowCount = Math.ceil(entries.length / columns)

  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => parentRef.current,
    estimateSize: () => cardHeight + GAP,
    overscan: 4,
  })

  useEffect(() => {
    virtualizer.measure()
  }, [cardHeight, columns, virtualizer])

  // 把列数上报给 FilesView，供方向键在网格里按行/列移动。
  useEffect(() => {
    onColumnsChange?.(columns)
  }, [columns, onColumnsChange])

  // 键盘/右键选择导致 activePath 变化时，把目标行滚入视口。
  useEffect(() => {
    if (!activePath) return
    const index = entries.findIndex((entry) => entry.path === activePath)
    if (index < 0) return
    virtualizer.scrollToIndex(Math.floor(index / Math.max(columns, 1)), { align: 'auto' })
  }, [activePath, columns, entries, virtualizer])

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
      ?.querySelectorAll('.dragon-file-card.drag-source')
      .forEach((card) => card.classList.remove('drag-source'))
  }

  const handleDragStart = (entry: Entry, event: DragEvent<HTMLDivElement>) => {
    const items = selected.has(entry.path)
      ? entries.filter((item) => selected.has(item.path))
      : [entry]
    if (!items.length) return
    // 指针拖拽接管的条目不应进入 HTML5 拖拽（含卡片内 img 触发的原生拖拽）。
    if (isPointerDragItems?.(items)) {
      event.preventDefault()
      return
    }

    if (onDragStartItems?.(items, event) === 'native') {
      clearDragSource()
      clearDropTarget()
      dragRef.current = null
      setCurrentDragEntries(null)
      return
    }

    dragRef.current = items
    setCurrentDragEntries(items)
    event.dataTransfer.effectAllowed = 'copyMove'
    event.dataTransfer.setData(DRAG_ENTRIES_MIME, serializeDragEntries(items))
    event.dataTransfer.setData('text/plain', items.map((item) => item.name).join('\n'))

    parentRef.current?.querySelectorAll<HTMLElement>('.dragon-file-card').forEach((card) => {
      if (items.some((item) => item.path === card.dataset.path)) {
        card.classList.add('drag-source')
      }
    })

    // 自定义拖拽缩略图：多选时显示数量，单选显示文件名。
    const ghost = document.createElement('div')
    ghost.className = 'dragon-drag-ghost'
    ghost.textContent =
      items.length > 1
        ? t('拖动 {{count}} 项', { count: items.length })
        : entry.name
    document.body.appendChild(ghost)
    try {
      event.dataTransfer.setDragImage(ghost, 18, 18)
    } catch {
      /* 个别环境不支持自定义拖拽图 */
    }
    window.setTimeout(() => ghost.remove(), 0)
  }

  const handleDragOver = (entry: Entry, event: DragEvent<HTMLDivElement>) => {
    const types = Array.from(event.dataTransfer.types)
    const internal = types.includes(DRAG_ENTRIES_MIME)
    const external = types.includes('Files')
    const items = internal ? dragRef.current : null

    if (internal) {
      if (!items?.length || entry.type !== 'directory') return
      const blocked = items.some(
        (item) =>
          item.path === entry.path
          || (item.type === 'directory' && isSameOrInside(entry.path, item.path))
          || dirname(item.path) === entry.path,
      )
      if (blocked) {
        if (dropCardRef.current === event.currentTarget) clearDropTarget()
        event.dataTransfer.dropEffect = 'none'
        return
      }
    } else if (external) {
      if (entry.type !== 'directory' || !can('upload', entry)) return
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

  const handleDragLeave = (_entry: Entry, event: DragEvent<HTMLDivElement>) => {
    const related = event.relatedTarget
    if (related instanceof Node && event.currentTarget.contains(related)) return
    if (dropCardRef.current === event.currentTarget) clearDropTarget()
  }

  const handleDrop = (entry: Entry, event: DragEvent<HTMLDivElement>) => {
    const types = Array.from(event.dataTransfer.types)
    const internal = types.includes(DRAG_ENTRIES_MIME)
    event.preventDefault()
    event.stopPropagation()
    clearDropTarget()
    clearDragSource()

    if (internal) {
      // dataTransfer 里只放了 path/name/type/size；用当前列表的完整 Entry
      // 补回 limits/readonly，权限判断才不会拿到 undefined。
      const items = resolveDragEntries(
        event.dataTransfer.getData(DRAG_ENTRIES_MIME),
        entries,
      )
      dragRef.current = null
      setCurrentDragEntries(null)
      if (items.length && entry.type === 'directory') {
        onDropEntries?.(items, entry, event.ctrlKey || event.metaKey ? 'copy' : 'move')
      }
      return
    }

    const files = Array.from(event.dataTransfer.files)
    dragRef.current = null
    if (files.length && entry.type === 'directory') {
      onDropFiles?.(files, entry, event.ctrlKey || event.metaKey)
    }
  }

  const handleDragEnd = () => {
    dragRef.current = null
    setCurrentDragEntries(null)
    clearDragSource()
    clearDropTarget()
  }

  const isBlockedDropTarget = (items: Entry[], targetPath: string) =>
    items.some(
      (item) =>
        item.path === targetPath
        || (item.type === 'directory' && isSameOrInside(targetPath, item.path))
        || dirname(item.path) === targetPath,
    )

  // 桌面端云盘文件的指针拖拽：窗口内松手走站内移动/复制（不下载、不弹进度条）；
  // 指针移出窗口才交给原生拖出（下载 + 进度条 + 系统拖拽）。
  const handleCardPointerDown = (
    entry: Entry,
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (!isPointerDragItems || event.pointerType !== 'mouse' || event.button !== 0) return
    const target = event.target
    if (
      target instanceof Element
      && target.closest('button, a, input, textarea, select, [role="menu"], .dragon-card-check')
    ) {
      return
    }
    const items = selected.has(entry.path)
      ? entries.filter((item) => selected.has(item.path))
      : [entry]
    if (!items.length || !isPointerDragItems(items)) return

    pointerDragStopRef.current?.()

    const startX = event.clientX
    const startY = event.clientY
    const pointerId = event.pointerId
    let active = false
    let committedOut = false
    let ghost: HTMLDivElement | null = null
    let captureContainer: HTMLElement | null = null
    let dropEl: HTMLElement | null = null
    let dropEntry: Entry | null = null
    let dropPath = ''

    const clearTarget = () => {
      if (dropEl || dropCardRef.current) clearDropTarget()
      dropEl = null
      dropEntry = null
      dropPath = ''
    }

    const resolveTarget = (
      x: number,
      y: number,
    ): { el: HTMLElement; entry: Entry | null; path: string } | null => {
      const hit = document.elementFromPoint(x, y)
      if (!(hit instanceof Element)) return null
      const card = hit.closest<HTMLElement>('.dragon-file-card')
      if (card) {
        const path = card.dataset.path || ''
        const folder = entries.find((item) => item.path === path)
        if (!folder || folder.type !== 'directory') return null
        if (isBlockedDropTarget(items, folder.path)) return null
        return { el: card, entry: folder, path: folder.path }
      }
      const row = hit.closest<HTMLElement>('.dragon-tree-row[data-drop-path]')
      if (row) {
        if (row.dataset.dropAllowed !== '1') return null
        const path = row.dataset.dropPath || ''
        if (!path || isBlockedDropTarget(items, path)) return null
        return { el: row, entry: null, path }
      }
      return null
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onBlur)
      try {
        if (captureContainer?.hasPointerCapture?.(pointerId)) {
          captureContainer.releasePointerCapture(pointerId)
        }
      } catch {
        /* 已经释放 */
      }
      captureContainer = null
      if (ghost) {
        ghost.remove()
        ghost = null
      }
      clearDropTarget()
      clearDragSource()
      document.body.classList.remove('dragon-pointer-dragging')
      if (pointerDragStopRef.current === cleanup) pointerDragStopRef.current = null
    }

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      const x = moveEvent.clientX
      const y = moveEvent.clientY
      if (!active) {
        if (Math.hypot(x - startX, y - startY) < 5) return
        active = true
        const container = parentRef.current
        if (container) {
          try {
            // 捕获指针，指针移出窗口后仍能收到 move/up。
            container.setPointerCapture(pointerId)
            captureContainer = container
          } catch {
            /* 个别环境不支持指针捕获 */
          }
        }
        parentRef.current
          ?.querySelectorAll<HTMLElement>('.dragon-file-card')
          .forEach((card) => {
            if (items.some((item) => item.path === card.dataset.path)) {
              card.classList.add('drag-source')
            }
          })
        ghost = document.createElement('div')
        ghost.className = 'dragon-drag-ghost dragon-drag-ghost-pointer'
        ghost.textContent =
          items.length > 1 ? t('拖动 {{count}} 项', { count: items.length }) : entry.name
        document.body.appendChild(ghost)
        document.body.classList.add('dragon-pointer-dragging')
      }

      const inside =
        x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight
      if (!inside) {
        if (committedOut) return
        committedOut = true
        if (ghost) {
          ghost.remove()
          ghost = null
        }
        clearDropTarget()
        clearDragSource()
        dropEl = null
        dropEntry = null
        dropPath = ''
        document.body.classList.remove('dragon-pointer-dragging')
        onPointerDragOut?.(items)
        return
      }
      if (committedOut) return

      if (ghost) {
        ghost.style.left = `${x}px`
        ghost.style.top = `${y}px`
      }
      const hit = resolveTarget(x, y)
      if (!hit) {
        clearTarget()
        return
      }
      const copy = moveEvent.ctrlKey || moveEvent.metaKey
      dropEl = hit.el
      dropEntry = hit.entry
      dropPath = hit.path
      markDropTarget(hit.el, copy ? t('复制到这里') : t('移动到这里'))
    }

    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return
      if (committedOut) {
        cleanup()
        onPointerDragOutCancel?.()
        return
      }
      if (!active) {
        cleanup()
        return
      }
      const copy = upEvent.ctrlKey || upEvent.metaKey
      const targetEl = dropEl
      const targetEntry = dropEntry
      const targetPath = dropPath
      cleanup()
      if (!targetEl || !targetPath) return
      if (targetEntry) {
        onDropEntries?.(items, targetEntry, copy ? 'copy' : 'move')
      } else {
        onDropToPath?.(items, targetPath, copy ? 'copy' : 'move')
      }
    }

    const onCancel = () => {
      const wasOut = committedOut
      cleanup()
      if (wasOut) onPointerDragOutCancel?.()
    }

    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== 'Escape') return
      keyEvent.preventDefault()
      onCancel()
    }

    const onBlur = () => {
      onCancel()
    }

    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onBlur)
    pointerDragStopRef.current = cleanup
  }

  const fallbackSelect = (entry: Entry) => {
    onSelectKeys?.([entry.path])
  }

  // 空白处按住左键拖出选框：与资源管理器一致，选中的是矩形碰到的卡片。
  // Ctrl/⌘ 追加到已有选择；空白处单击清除选择。
  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!onSelectKeys || event.pointerType !== 'mouse' || event.button !== 0) return
    const container = parentRef.current
    if (!container) return
    const target = event.target
    if (
      target instanceof Element
      && target.closest('.dragon-file-card, button, a, input, textarea, [role="menu"]')
    ) {
      return
    }
    const bounds = container.getBoundingClientRect()
    // 点在滚动条上不开始框选。
    if (event.clientX > bounds.left + container.clientWidth) return

    marqueeStopRef.current?.()
    event.preventDefault()
    try {
      // 在窗口外松手也能收到 pointerup，避免选框卡住。
      container.setPointerCapture(event.pointerId)
    } catch {
      /* 个别环境不支持指针捕获 */
    }

    const startX = event.clientX
    const startY = event.clientY
    let pointerX = startX
    let pointerY = startY
    const additive = event.ctrlKey || event.metaKey
    const base = new Set(selectedKeys.map(String))
    let dragging = false
    let box: HTMLDivElement | null = null
    let raf = 0
    let lastApplied = [...base].sort().join('\n')

    const apply = () => {
      if (!dragging) return
      const left = Math.min(startX, pointerX)
      const right = Math.max(startX, pointerX)
      const top = Math.min(startY, pointerY)
      const bottom = Math.max(startY, pointerY)
      if (box) {
        box.style.left = `${left}px`
        box.style.top = `${top}px`
        box.style.width = `${right - left}px`
        box.style.height = `${bottom - top}px`
      }

      const hits = new Set<string>()
      container.querySelectorAll<HTMLElement>('.dragon-file-card').forEach((card) => {
        const cardRect = card.getBoundingClientRect()
        if (
          cardRect.right <= left
          || cardRect.left >= right
          || cardRect.bottom <= top
          || cardRect.top >= bottom
        ) {
          return
        }
        if (card.dataset.path) hits.add(card.dataset.path)
      })

      const next = additive ? new Set([...base, ...hits]) : hits
      const signature = [...next].sort().join('\n')
      if (signature === lastApplied) return
      lastApplied = signature
      onSelectKeys([...next])
    }

    const scrollTick = () => {
      raf = 0
      if (!dragging) return
      const rect = container.getBoundingClientRect()
      const edge = Math.min(48, Math.max(16, rect.height / 5))
      let delta = 0
      if (pointerY < rect.top + edge) {
        delta = -Math.min(24, Math.ceil((rect.top + edge - pointerY) / 4))
      } else if (pointerY > rect.bottom - edge) {
        delta = Math.min(24, Math.ceil((pointerY - (rect.bottom - edge)) / 4))
      }
      if (!delta) return
      const before = container.scrollTop
      container.scrollTop += delta
      // 已经到顶/底时不要再排队，避免鼠标按住不动时空转。
      if (container.scrollTop === before) return
      apply()
      raf = requestAnimationFrame(scrollTick)
    }

    const scheduleScroll = () => {
      if (!raf) raf = requestAnimationFrame(scrollTick)
    }

    const onMove = (moveEvent: PointerEvent) => {
      pointerX = moveEvent.clientX
      pointerY = moveEvent.clientY
      if (!dragging) {
        if (Math.hypot(pointerX - startX, pointerY - startY) < 4) return
        dragging = true
        box = document.createElement('div')
        box.className = 'dragon-marquee-box'
        document.body.appendChild(box)
        document.body.classList.add('dragon-marquee-active')
      }
      apply()
      scheduleScroll()
    }

    const onScroll = () => {
      if (dragging) apply()
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      window.removeEventListener('blur', onCancel)
      container.removeEventListener('scroll', onScroll)
      try {
        container.releasePointerCapture(event.pointerId)
      } catch {
        /* 已经释放 */
      }
      if (raf) cancelAnimationFrame(raf)
      raf = 0
      box?.remove()
      box = null
      document.body.classList.remove('dragon-marquee-active')
      if (marqueeStopRef.current === cleanup) marqueeStopRef.current = null
    }

    const onUp = () => {
      if (dragging) {
        apply()
        // 框选没框到任何东西：连同多选模式一起退出。
        if (!additive && lastApplied === '') onClearSelection?.()
      } else if (!additive) {
        onClearSelection?.()
      }
      cleanup()
    }

    const onCancel = () => {
      cleanup()
    }

    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    window.addEventListener('blur', onCancel)
    container.addEventListener('scroll', onScroll, { passive: true })
    marqueeStopRef.current = cleanup
  }

  useEffect(
    () => () => {
      marqueeStopRef.current?.()
      pointerDragStopRef.current?.()
    },
    [],
  )

  return (
    <div
      ref={parentRef}
      className="dragon-file-grid dragon-file-grid-virtual"
      onPointerDown={handlePointerDown}
    >
      <div
        style={{
          height: virtualizer.getTotalSize() + PAD * 2,
          width: '100%',
          position: 'relative',
        }}
      >
        {virtualizer.getVirtualItems().map((row) => {
          const start = row.index * columns
          const rowEntries = entries.slice(start, start + columns)
          return (
            <div
              key={row.key}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                height: cardHeight,
                transform: `translateY(${row.start + PAD}px)`,
                display: 'grid',
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                gap: GAP,
                padding: `0 ${PAD}px`,
              }}
            >
              {rowEntries.map((entry) => (
                <Card
                  key={entry.path}
                  entry={entry}
                  active={entry.path === activePath}
                  selected={selected.has(entry.path)}
                  selectMode={selectMode}
                  openOnDoubleClick={openOnDoubleClick}
                  pointerDraggable={Boolean(
                    isPointerDragItems?.(
                      selected.has(entry.path) ? selectedItems : [entry],
                    ),
                  )}
                  onToggleSelect={onToggleSelect}
                  onActivate={onActivate ?? fallbackSelect}
                  onRangeSelect={onRangeSelect ?? fallbackSelect}
                  onOpen={onOpen}
                  onContextMenu={onContextMenu}
                  onCardPointerDown={handleCardPointerDown}
                  onDragStart={handleDragStart}
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  onDragEnd={handleDragEnd}
                  actions={renderActions(entry)}
                />
              ))}
            </div>
          )
        })}
      </div>
    </div>
  )
}
