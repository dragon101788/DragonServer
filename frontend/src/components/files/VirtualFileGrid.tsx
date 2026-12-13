import {
  useEffect,
  useRef,
  useState,
  type Key,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useTranslation } from 'react-i18next'
import { Checkbox } from 'antd'
import type { Entry } from '../../api/types'
import { FileThumb } from '../common/FileThumb'
import { FolderThumb } from '../common/FolderThumb'
import { formatBytes, typeLabel } from '../../utils/format'

interface VirtualFileGridProps {
  entries: Entry[]
  activePath?: string | null
  selectMode: boolean
  selectedKeys: Key[]
  onToggleSelect: (entry: Entry) => void
  onOpen: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLDivElement>) => void
  renderActions: (entry: Entry) => ReactNode
}

interface CardProps {
  entry: Entry
  active: boolean
  selected: boolean
  selectMode: boolean
  onToggleSelect: (entry: Entry) => void
  onOpen: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLDivElement>) => void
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
  onToggleSelect,
  onOpen,
  onContextMenu,
  actions,
}: CardProps) {
  const { t } = useTranslation()
  const activate = () => {
    if (selectMode) onToggleSelect(entry)
    else onOpen(entry)
  }
  return (
    <div
      className={`dragon-file-card clickable${active ? ' active' : ''}${selected ? ' selected' : ''}`}
      role="button"
      tabIndex={0}
      onClick={(event) => {
        if (event.ctrlKey || event.metaKey) {
          event.preventDefault()
          onToggleSelect(entry)
          return
        }
        activate()
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        onContextMenu(entry, event)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          activate()
        }
      }}
    >
      <div className="dragon-card-visual">
        {entry.type === 'directory' ? (
          <FolderThumb entry={entry} className="dragon-card-folder" outlined />
        ) : (
          <FileThumb entry={entry} size={256} />
        )}
        {selectMode && (
          <span className="dragon-card-check" onClick={(event) => event.stopPropagation()}>
            <Checkbox
              aria-label={t('选择 {{name}}', { name: entry.name })}
              checked={selected}
              onChange={() => onToggleSelect(entry)}
            />
          </span>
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
  selectMode,
  selectedKeys,
  onToggleSelect,
  onOpen,
  onContextMenu,
  renderActions,
}: VirtualFileGridProps) {
  const parentRef = useRef<HTMLDivElement>(null)
  const [metrics, setMetrics] = useState({ columns: 3, cardWidth: 140 })
  const selected = new Set(selectedKeys.map(String))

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

  return (
    <div ref={parentRef} className="dragon-file-grid dragon-file-grid-virtual">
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
                  onToggleSelect={onToggleSelect}
                  onOpen={onOpen}
                  onContextMenu={onContextMenu}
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
