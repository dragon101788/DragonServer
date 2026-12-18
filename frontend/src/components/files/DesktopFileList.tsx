import {
  useEffect,
  useRef,
  type DragEvent,
  type Key,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useTranslation } from 'react-i18next'
import { Checkbox } from 'antd'
import { ArrowDown, ArrowUp } from 'lucide-react'
import type { Entry } from '../../api/types'
import type { SortKey } from '../../stores/files'
import { dirname } from '../../api/webdav'
import { usePointerDrag } from '../../hooks/usePointerDrag'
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
import { formatBytes, formatDate, typeLabel } from '../../utils/format'

interface DesktopFileListProps {
  entries: Entry[]
  activePath?: string | null
  selectMode: boolean
  selectedKeys: Key[]
  onSelectKeys: (keys: Key[]) => void
  /** Ctrl/⌘ 点选或勾选复选框：切换该项选中状态。 */
  onToggleSelect?: (entry: Entry) => void
  onActivate: (entry: Entry) => void
  onRangeSelect?: (entry: Entry) => void
  /** 双击打开模式；false 时保持网页习惯的单击打开。 */
  openOnDoubleClick?: boolean
  onOpen: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLElement>) => void
  renderActions: (entry: Entry) => ReactNode
  searchActive: boolean
  sortKey: SortKey
  sortAsc: boolean
  onSort: (key: SortKey) => void
  /** 拖拽开始时调用；返回 'native' 表示已交给桌面客户端发起系统拖拽。 */
  onDragStartItems?: (items: Entry[], event: DragEvent<HTMLDivElement>) => 'native' | void
  /** 桌面端指针拖拽判定：返回 true 的条目由指针拖拽接管（窗口内松手走站内放置）。 */
  isPointerDragItems?: (items: Entry[]) => boolean
  /** 指针移出窗口：交给桌面客户端下载并发起原生拖出。 */
  onPointerDragOut?: (items: Entry[]) => void
  /** 指针出窗后、准备完成前松手/取消：中断原生拖出下载。 */
  onPointerDragOutCancel?: () => void
  /** 应用内拖到文件夹：默认移动，按住 Ctrl/⌘ 复制。 */
  onDropEntries?: (items: Entry[], folder: Entry, mode: 'move' | 'copy') => void
  /** 指针拖到目录树节点：按目标路径移动/复制。 */
  onDropToPath?: (items: Entry[], targetPath: string, mode: 'move' | 'copy') => void
  /** 从系统拖入文件到文件夹。 */
  onDropFiles?: (files: File[], folder: Entry | null, copy: boolean) => void
}

const ROW_HEIGHT = 44
const ROW_SELECTOR = '.dragon-list-row'
const LIST_INTERACTIVE_SELECTOR =
  'button:not(.dragon-file-name), a, input, textarea, select, [role="menu"], .dragon-row-action, .dragon-card-check'

function SortHeader({
  label,
  sortKey,
  activeKey,
  asc,
  onSort,
}: {
  label: string
  sortKey: SortKey
  activeKey: SortKey
  asc: boolean
  onSort: (key: SortKey) => void
}) {
  const active = sortKey === activeKey
  return (
    <button
      type="button"
      className={`dragon-list-sort${active ? ' active' : ''}`}
      onClick={() => onSort(sortKey)}
    >
      {label}
      {active &&
        (asc ? <ArrowUp size={12} strokeWidth={2.4} /> : <ArrowDown size={12} strokeWidth={2.4} />)}
    </button>
  )
}

export function DesktopFileList({
  entries,
  activePath,
  selectMode,
  selectedKeys,
  onSelectKeys,
  onToggleSelect,
  onActivate,
  onRangeSelect,
  openOnDoubleClick = false,
  onOpen,
  onContextMenu,
  renderActions,
  searchActive,
  sortKey,
  sortAsc,
  onSort,
  onDragStartItems,
  isPointerDragItems,
  onPointerDragOut,
  onPointerDragOutCancel,
  onDropEntries,
  onDropToPath,
  onDropFiles,
}: DesktopFileListProps) {
  const { t } = useTranslation()
  const parentRef = useRef<HTMLDivElement>(null)
  const selected = new Set(selectedKeys.map(String))
  const visibleSelected = entries.filter((entry) => selected.has(entry.path))
  const allSelected = entries.length > 0 && visibleSelected.length === entries.length
  const someSelected = visibleSelected.length > 0 && !allSelected

  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  })

  // 拖拽期间只改 DOM class，不触发 React 重渲染（与网格 / 照片墙一致）。
  const dragRef = useRef<Entry[] | null>(null)
  const dropCardRef = useRef<HTMLElement | null>(null)

  const clearDropTarget = () => {
    const row = dropCardRef.current
    if (!row) return
    row.classList.remove('drop-target')
    row.removeAttribute('data-drop-hint')
    dropCardRef.current = null
  }

  const markDropTarget = (row: HTMLElement, hint: string) => {
    if (dropCardRef.current && dropCardRef.current !== row) {
      dropCardRef.current.classList.remove('drop-target')
      dropCardRef.current.removeAttribute('data-drop-hint')
    }
    dropCardRef.current = row
    row.classList.add('drop-target')
    row.setAttribute('data-drop-hint', hint)
  }

  const clearDragSource = () => {
    parentRef.current
      ?.querySelectorAll<HTMLElement>(`${ROW_SELECTOR}.drag-source`)
      .forEach((row) => row.classList.remove('drag-source'))
  }

  const isBlockedDropTarget = (items: Entry[], targetPath: string) =>
    items.some(
      (item) =>
        item.path === targetPath
        || (item.type === 'directory' && isSameOrInside(targetPath, item.path))
        || dirname(item.path) === targetPath,
    )

  const handleDragStart = (entry: Entry, event: DragEvent<HTMLDivElement>) => {
    const items = selected.has(entry.path) ? visibleSelected : [entry]
    if (!items.length) return
    // 指针拖拽接管的条目不应进入 HTML5 拖拽（含行内缩略图触发的原生拖拽）。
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

    parentRef.current?.querySelectorAll<HTMLElement>(`${ROW_SELECTOR}[data-path]`).forEach((row) => {
      if (items.some((item) => item.path === row.dataset.path)) {
        row.classList.add('drag-source')
      }
    })

    const ghost = document.createElement('div')
    ghost.className = 'dragon-drag-ghost'
    ghost.textContent =
      items.length > 1 ? t('拖动 {{count}} 项', { count: items.length }) : entry.name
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
      if (isBlockedDropTarget(items, entry.path)) {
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
      const items = resolveDragEntries(event.dataTransfer.getData(DRAG_ENTRIES_MIME), entries)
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

  const { handlePointerDown } = usePointerDrag<Entry>({
    containerRef: parentRef,
    items: entries,
    selectedKeys: selected,
    getKey: (entry) => entry.path,
    getName: (entry) => entry.name,
    isFolder: (entry) => entry.type === 'directory',
    cardSelector: ROW_SELECTOR,
    interactiveSelector: LIST_INTERACTIVE_SELECTOR,
    isPointerDragItems,
    onPointerDragOut,
    onPointerDragOutCancel,
    onDropEntries,
    onDropToPath,
    hintMove: t('移动到这里'),
    hintCopy: t('复制到这里'),
    countLabel: (count) => t('拖动 {{count}} 项', { count }),
  })

  const toggleEntry = (entry: Entry, checked: boolean) => {
    if (onToggleSelect) {
      onToggleSelect(entry)
      return
    }
    if (checked) {
      onSelectKeys([...new Set([...selectedKeys.map(String), entry.path])])
    } else {
      onSelectKeys(selectedKeys.map(String).filter((key) => key !== entry.path))
    }
  }

  // 键盘/右键选择导致 activePath 变化时，把目标行滚入视口。
  useEffect(() => {
    if (!activePath) return
    const index = entries.findIndex((entry) => entry.path === activePath)
    if (index >= 0) virtualizer.scrollToIndex(index, { align: 'auto' })
  }, [activePath, entries, virtualizer])

  return (
    <div className={`dragon-list${searchActive ? ' searching' : ''}`}>
      <div className="dragon-list-head" role="row">
        <span className="dragon-list-check">
          {selectMode && (
            <Checkbox
              aria-label={t('全选')}
              checked={allSelected}
              indeterminate={someSelected}
              onChange={(event) => {
                if (event.target.checked) {
                  onSelectKeys(entries.map((entry) => entry.path))
                } else {
                  onSelectKeys([])
                }
              }}
            />
          )}
        </span>
        <span className="dragon-list-col-name">
          <SortHeader
            label={t('名称')}
            sortKey="name"
            activeKey={sortKey}
            asc={sortAsc}
            onSort={onSort}
          />
        </span>
        <span className="dragon-list-col-size">
          <SortHeader
            label={t('大小')}
            sortKey="size"
            activeKey={sortKey}
            asc={sortAsc}
            onSort={onSort}
          />
        </span>
        <span className="dragon-list-col-modified">
          <SortHeader
            label={t('修改时间')}
            sortKey="modified"
            activeKey={sortKey}
            asc={sortAsc}
            onSort={onSort}
          />
        </span>
        <span className="dragon-list-col-type">
          {searchActive ? t('位置') : t('类型')}
        </span>
        <span className="dragon-list-col-actions" />
      </div>

      <div ref={parentRef} className="dragon-list-body">
        <div
          style={{
            height: virtualizer.getTotalSize(),
            width: '100%',
            position: 'relative',
          }}
        >
          {virtualizer.getVirtualItems().map((item) => {
            const entry = entries[item.index]
            const isSelected = selected.has(entry.path)
            const isActive = entry.path === activePath
            const pointerDraggable = Boolean(
              isPointerDragItems?.(isSelected ? visibleSelected : [entry]),
            )
            return (
              <div
                key={item.key}
                className={`dragon-list-row${isSelected ? ' selected' : ''}${isActive ? ' active' : ''}`}
                style={{ transform: `translateY(${item.start}px)` }}
                draggable={!pointerDraggable}
                data-path={entry.path}
                onPointerDown={(event) => handlePointerDown(entry, event)}
                onDragStart={(event) => handleDragStart(entry, event)}
                onDragOver={(event) => handleDragOver(entry, event)}
                onDragLeave={(event) => handleDragLeave(entry, event)}
                onDrop={(event) => handleDrop(entry, event)}
                onDragEnd={handleDragEnd}
                onClick={(event) => {
                  if (event.shiftKey) {
                    event.preventDefault()
                    onRangeSelect?.(entry)
                    return
                  }
                  if (selectMode || event.ctrlKey || event.metaKey) {
                    toggleEntry(entry, !isSelected)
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
              >
                <span
                  className="dragon-list-check"
                  onDoubleClick={(event) => event.stopPropagation()}
                >
                  {selectMode && (
                    <Checkbox
                      aria-label={t('选择 {{name}}', { name: entry.name })}
                      checked={isSelected}
                      onChange={(event) => {
                        event.stopPropagation()
                        toggleEntry(entry, event.target.checked)
                      }}
                      onClick={(event) => event.stopPropagation()}
                    />
                  )}
                </span>
                <span className="dragon-list-col-name">
                  <button
                    type="button"
                    className="dragon-file-name"
                  >
                    <span className="dragon-list-thumb">
                      {entry.type === 'directory' ? (
                        <FolderThumb entry={entry} size={30} />
                      ) : (
                        <FileThumb
                          entry={entry}
                          size={128}
                          iconSize={17}
                          className="dragon-thumb-list"
                        />
                      )}
                    </span>
                    <span className="name-text">{entry.name}</span>
                  </button>
                </span>
                <span className="dragon-list-col-size">
                  {entry.type === 'directory' ? '—' : formatBytes(entry.size)}
                </span>
                <span className="dragon-list-col-modified">{formatDate(entry.modified)}</span>
                <span className="dragon-list-col-type" title={searchActive ? entry.path : undefined}>
                  {searchActive ? dirname(entry.path) : typeLabel(entry)}
                </span>
                <span
                  className="dragon-list-col-actions"
                  onClick={(event) => event.stopPropagation()}
                  onDoubleClick={(event) => event.stopPropagation()}
                >
                  {renderActions(entry)}
                </span>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
