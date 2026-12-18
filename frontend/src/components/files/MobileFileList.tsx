import { useRef, type Key, type MouseEvent, type TouchEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useTranslation } from 'react-i18next'
import { Checkbox } from 'antd'
import { ChevronRight } from 'lucide-react'
import type { Entry } from '../../api/types'
import { FileThumb } from '../common/FileThumb'
import { FolderThumb } from '../common/FolderThumb'
import { formatBytes } from '../../utils/format'
import { isTouchContextMenu } from '../../utils/touch'
import { usePullToRefresh } from '../../hooks/usePullToRefresh'
import { PullToRefreshIndicator } from './PullToRefreshIndicator'

interface MobileFileListProps {
  entries: Entry[]
  selectedKeys: Key[]
  selectMode: boolean
  onSelectKeys: (keys: Key[]) => void
  onOpen: (entry: Entry) => void
  /** 桌面端双击打开模式：单击只选中，双击打开。 */
  openOnDoubleClick?: boolean
  onActivate?: (entry: Entry) => void
  onLongPress: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLElement>) => void
  /** 顶部下拉刷新；返回 Promise 时指示器会等到刷新结束再收起。 */
  onRefresh?: () => Promise<unknown> | void
}

const ROW_HEIGHT = 58
const LONG_PRESS_MS = 480

function shortDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

export function MobileFileList({
  entries,
  selectedKeys,
  selectMode,
  onSelectKeys,
  onOpen,
  openOnDoubleClick = false,
  onActivate,
  onLongPress,
  onContextMenu,
  onRefresh,
}: MobileFileListProps) {
  const { t } = useTranslation()
  const parentRef = useRef<HTMLDivElement>(null)
  const selected = new Set(selectedKeys.map(String))
  const longPress = useRef<{
    timer: number
    entry: Entry
    x: number
    y: number
  } | null>(null)
  const suppressClickUntil = useRef(0)
  const { pull, dragging, phase } = usePullToRefresh(parentRef, onRefresh, {
    suppressClickUntil,
  })

  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
  })

  const clearLongPress = () => {
    if (longPress.current) {
      window.clearTimeout(longPress.current.timer)
      longPress.current = null
    }
  }

  const onRowTouchStart = (entry: Entry, event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0]
    if (!touch) return
    clearLongPress()
    longPress.current = {
      timer: window.setTimeout(() => {
        if (!longPress.current) return
        suppressClickUntil.current = Date.now() + 500
        onLongPress(entry)
      }, LONG_PRESS_MS),
      entry,
      x: touch.clientX,
      y: touch.clientY,
    }
  }

  const onRowTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0]
    const current = longPress.current
    if (!touch || !current) return
    if (Math.abs(touch.clientX - current.x) > 10 || Math.abs(touch.clientY - current.y) > 10) {
      clearLongPress()
    }
  }

  const handleClick = (entry: Entry, event: MouseEvent<HTMLDivElement>) => {
    if (Date.now() < suppressClickUntil.current) return
    if (selectMode || event.ctrlKey || event.metaKey) {
      if (selected.has(entry.path)) {
        onSelectKeys(selectedKeys.map(String).filter((key) => key !== entry.path))
      } else {
        onSelectKeys([...new Set([...selectedKeys.map(String), entry.path])])
      }
      return
    }
    if (openOnDoubleClick) onActivate?.(entry)
    else onOpen(entry)
  }

  return (
    <div
      ref={parentRef}
      className="dragon-m-list"
      data-pulling={dragging ? 'true' : undefined}
    >
      {onRefresh && <PullToRefreshIndicator pull={pull} phase={phase} />}
      <div
        className="dragon-pull-body"
        style={{
          height: virtualizer.getTotalSize(),
          transform: pull ? `translateY(${pull}px)` : undefined,
        }}
      >
        {virtualizer.getVirtualItems().map((item) => {
          const entry = entries[item.index]
          const isSelected = selected.has(entry.path)
          return (
            <div
              key={item.key}
              className={`dragon-m-list-row${isSelected ? ' selected' : ''}`}
              style={{ transform: `translateY(${item.start}px)` }}
              onClick={(event) => handleClick(entry, event)}
              onDoubleClick={() => {
                if (!selectMode && openOnDoubleClick) onOpen(entry)
              }}
              onTouchStart={(event) => onRowTouchStart(entry, event)}
              onTouchMove={onRowTouchMove}
              onTouchEnd={clearLongPress}
              onTouchCancel={clearLongPress}
              onContextMenu={(event) => {
                event.preventDefault()
                // 触摸长按已经由上面的定时器处理，这里只拦截原生菜单。
                if (longPress.current || isTouchContextMenu(event)) return
                onContextMenu(entry, event)
              }}
            >
              {selectMode && (
                <span className="dragon-m-check" onClick={(event) => event.stopPropagation()}>
                  <Checkbox
                    aria-label={t('选择 {{name}}', { name: entry.name })}
                    checked={isSelected}
                    onChange={(event) => {
                      if (event.target.checked) {
                        onSelectKeys([...new Set([...selectedKeys.map(String), entry.path])])
                      } else {
                        onSelectKeys(selectedKeys.map(String).filter((key) => key !== entry.path))
                      }
                    }}
                  />
                </span>
              )}
              <span className="dragon-m-thumb">
                {entry.type === 'directory' ? (
                  <FolderThumb entry={entry} size={40} />
                ) : (
                  <FileThumb
                    entry={entry}
                    size={128}
                    iconSize={19}
                    className="dragon-thumb-mobile"
                  />
                )}
              </span>
              <span className="dragon-m-info">
                <span className="dragon-m-name">{entry.name}</span>
                <span className="dragon-m-meta">
                  {entry.type === 'directory'
                    ? t('文件夹')
                    : `${formatBytes(entry.size)} · ${shortDate(entry.modified)}`}
                </span>
              </span>
              {!selectMode && <ChevronRight size={16} className="dragon-m-chevron" />}
            </div>
          )
        })}
      </div>
    </div>
  )
}
