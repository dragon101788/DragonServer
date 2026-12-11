import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { Entry } from '../../api/types'
import { FileThumb } from '../common/FileThumb'
import { formatBytes, typeLabel } from '../../utils/format'

interface VirtualFileGridProps {
  entries: Entry[]
  activePath?: string | null
  onOpen: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLDivElement>) => void
  renderActions: (entry: Entry) => ReactNode
}

interface CardProps {
  entry: Entry
  active: boolean
  onOpen: (entry: Entry) => void
  onContextMenu: (entry: Entry, event: MouseEvent<HTMLDivElement>) => void
  actions: ReactNode
}

function Card({ entry, active, onOpen, onContextMenu, actions }: CardProps) {
  return (
    <div
      className={`dragon-file-card clickable${active ? ' active' : ''}`}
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
      {actions}
      <FileThumb entry={entry} size={256} />
      <span className="card-name">{entry.name}</span>
      <span className="card-meta">
        <span>{typeLabel(entry)}</span>
        <span>{entry.type === 'directory' ? '' : formatBytes(entry.size)}</span>
      </span>
    </div>
  )
}

export function VirtualFileGrid({
  entries,
  activePath,
  onOpen,
  onContextMenu,
  renderActions,
}: VirtualFileGridProps) {
  const parentRef = useRef<HTMLDivElement>(null)
  const [columns, setColumns] = useState(2)

  useEffect(() => {
    const element = parentRef.current
    if (!element) return

    const observer = new ResizeObserver((records) => {
      const width = records[0]?.contentRect.width ?? element.clientWidth
      const gap = 12
      const minWidth = 150
      setColumns(Math.max(1, Math.floor((width + gap) / (minWidth + gap))))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const rowCount = Math.ceil(entries.length / columns)
  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 140,
    overscan: 4,
  })

  return (
    <div ref={parentRef} className="dragon-file-grid dragon-file-grid-virtual">
      <div style={{ height: virtualizer.getTotalSize(), width: '100%', position: 'relative' }}>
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
                transform: `translateY(${row.start}px)`,
                display: 'grid',
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                gap: 12,
                padding: '0 16px 12px',
              }}
            >
              {rowEntries.map((entry) => (
                <Card
                  key={entry.path}
                  entry={entry}
                  active={entry.path === activePath}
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
