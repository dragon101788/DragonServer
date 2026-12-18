import {
  useEffect,
  useRef,
  useState,
  type Key,
  type MouseEvent,
  type TouchEvent,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useTranslation } from 'react-i18next'
import { Checkbox } from 'antd'
import type { Entry } from '../../api/types'
import { FileThumb } from '../common/FileThumb'
import { FolderThumb } from '../common/FolderThumb'
import { isTouchContextMenu } from '../../utils/touch'
import { usePullToRefresh } from '../../hooks/usePullToRefresh'
import { PullToRefreshIndicator } from './PullToRefreshIndicator'

interface MobileFileGridProps {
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
}

const GAP = 8
const PAD = 8
const MIN_CARD = 104
const NAME_HEIGHT = 32
const LONG_PRESS_MS = 480

function Card({
  entry,
  active,
  selected,
  selectMode,
  onToggleSelect,
  onOpen,
  openOnDoubleClick,
  onActivate,
  onLongPress,
  onContextMenu,
  suppressClickUntil,
}: {
  entry: Entry
  active: boolean
  selected: boolean
  selectMode: boolean
  onToggleSelect: (entry: Entry) => void
  onOpen: (entry: Entry) => void
  openOnDoubleClick?: boolean
  onActivate?: (entry: Entry) => void
  onLongPress: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLElement>) => void
  /** 与下拉刷新共用：下拉松手后的短时间内忽略点击。 */
  suppressClickUntil: { current: number }
}) {
  const { t } = useTranslation()
  const timer = useRef<number | null>(null)
  const startPoint = useRef<{ x: number; y: number } | null>(null)
  const touchActive = useRef(false)

  const clear = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }

  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0]
    if (!touch) return
    clear()
    touchActive.current = true
    startPoint.current = { x: touch.clientX, y: touch.clientY }
    timer.current = window.setTimeout(() => {
      suppressClickUntil.current = Date.now() + 500
      onLongPress(entry)
    }, LONG_PRESS_MS)
  }

  const onTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0]
    const start = startPoint.current
    if (!touch || !start) return
    if (Math.abs(touch.clientX - start.x) > 10 || Math.abs(touch.clientY - start.y) > 10) {
      clear()
    }
  }

  return (
    <div
      className={`dragon-m-grid-card${active ? ' active' : ''}${selected ? ' selected' : ''}`}
      role="button"
      tabIndex={0}
      onClick={(event) => {
        if (Date.now() < suppressClickUntil.current) return
        if (event.ctrlKey || event.metaKey) {
          onToggleSelect(entry)
          return
        }
        if (selectMode) onToggleSelect(entry)
        else if (openOnDoubleClick) onActivate?.(entry)
        else onOpen(entry)
      }}
      onDoubleClick={() => {
        if (!selectMode && openOnDoubleClick) onOpen(entry)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          if (selectMode) onToggleSelect(entry)
          else onOpen(entry)
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        // 触摸长按已经由上面的定时器处理，这里只拦截原生菜单。
        if (touchActive.current || isTouchContextMenu(event)) return
        onContextMenu(entry, event)
      }}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={() => {
        touchActive.current = false
        clear()
      }}
      onTouchCancel={() => {
        touchActive.current = false
        clear()
      }}
    >
      <div className="dragon-m-grid-visual">
        {entry.type === 'directory' ? (
          <FolderThumb entry={entry} className="dragon-m-grid-folder" />
        ) : (
          <FileThumb entry={entry} size={256} />
        )}
        {selectMode && (
          <span className="dragon-m-grid-check" onClick={(event) => event.stopPropagation()}>
            <Checkbox
              aria-label={t('选择 {{name}}', { name: entry.name })}
              checked={selected}
              onChange={() => onToggleSelect(entry)}
            />
          </span>
        )}
      </div>
      <span className="dragon-m-grid-name" title={entry.name}>
        {entry.name}
      </span>
    </div>
  )
}

export function MobileFileGrid({
  entries,
  activePath,
  selectMode,
  selectedKeys,
  onToggleSelect,
  onOpen,
  openOnDoubleClick = false,
  onActivate,
  onLongPress,
  onContextMenu,
  onRefresh,
}: MobileFileGridProps) {
  const parentRef = useRef<HTMLDivElement>(null)
  const [metrics, setMetrics] = useState({ columns: 3, cardWidth: 110 })
  const selected = new Set(selectedKeys.map(String))
  const suppressClickUntil = useRef(0)
  const { pull, dragging, phase } = usePullToRefresh(parentRef, onRefresh, {
    suppressClickUntil,
  })

  useEffect(() => {
    const element = parentRef.current
    if (!element) return
    const observer = new ResizeObserver((records) => {
      const width = records[0]?.contentRect.width ?? element.clientWidth
      const columns = Math.max(
        2,
        Math.min(4, Math.floor((width - PAD * 2 + GAP) / (MIN_CARD + GAP))),
      )
      const cardWidth = Math.max(
        80,
        (width - PAD * 2 - GAP * (columns - 1)) / Math.max(columns, 1),
      )
      setMetrics({ columns, cardWidth })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const { columns, cardWidth } = metrics
  const cardHeight = Math.round(cardWidth + NAME_HEIGHT)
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

  return (
    <div
      ref={parentRef}
      className="dragon-m-grid"
      data-pulling={dragging ? 'true' : undefined}
    >
      {onRefresh && <PullToRefreshIndicator pull={pull} phase={phase} />}
      <div
        className="dragon-pull-body"
        style={{
          height: virtualizer.getTotalSize() + PAD * 2,
          transform: pull ? `translateY(${pull}px)` : undefined,
        }}
      >
        {virtualizer.getVirtualItems().map((row) => {
          const start = row.index * columns
          const rowEntries = entries.slice(start, start + columns)
          return (
            <div
              key={row.key}
              className="dragon-m-grid-row"
              style={{
                height: cardHeight,
                transform: `translateY(${row.start + PAD}px)`,
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              }}
            >
              {rowEntries.map((entry) => (
                <Card
                  key={entry.path}
                  entry={entry}
                  active={entry.path === activePath}
                  selected={selected.has(entry.path)}
                  selectMode={selectMode}
                  onToggleSelect={onToggleSelect}
                  onOpen={onOpen}
                  openOnDoubleClick={openOnDoubleClick}
                  onActivate={onActivate}
                  onLongPress={onLongPress}
                  onContextMenu={onContextMenu}
                  suppressClickUntil={suppressClickUntil}
                />
              ))}
            </div>
          )
        })}
      </div>
    </div>
  )
}
