import {
  useEffect,
  useRef,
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
}

const ROW_HEIGHT = 44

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
            return (
              <div
                key={item.key}
                className={`dragon-list-row${isSelected ? ' selected' : ''}${isActive ? ' active' : ''}`}
                style={{ transform: `translateY(${item.start}px)` }}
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
