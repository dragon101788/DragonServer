import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { HardDrive, Usb } from 'lucide-react'
import type { Entry } from '../../api/types'
import { formatBytes } from '../../utils/format'

interface LocalRootPanelProps {
  entries: Entry[]
  onOpen: (entry: Entry) => void
}

function capacityText(entry: Entry, t: TFunction): string {
  if (!entry.total) return ''
  const free = entry.free ?? 0
  return t('可用 {{free}} / 共 {{total}}', {
    free: formatBytes(free),
    total: formatBytes(entry.total),
  })
}

export function LocalRootPanel({ entries, onOpen }: LocalRootPanelProps) {
  const { t } = useTranslation()

  // 只展示本地磁盘，过滤掉映射的网络驱动器。
  const drives = entries.filter(
    (entry) => entry.localKind === 'drive' && entry.driveKind !== 'network',
  )

  const cardStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    padding: '12px 14px',
    border: '1px solid var(--dragon-border, rgba(128,128,128,.25))',
    borderRadius: 10,
    background: 'var(--dragon-surface, transparent)',
    cursor: 'pointer',
    textAlign: 'left',
    color: 'inherit',
    minWidth: 0,
  }

  const gridStyle: CSSProperties = {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
    gap: 10,
  }

  return (
    <div style={{ padding: '8px 4px 24px' }}>
      <div
        style={{
          margin: '18px 0 10px',
          color: 'var(--dragon-muted, #888)',
          fontSize: 13,
        }}
      >
        {t('磁盘')}
      </div>
      <div style={gridStyle}>
        {drives.map((entry) => {
          const total = entry.total || 0
          const free = entry.free || 0
          const used = Math.max(0, total - free)
          const percent = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0
          const KindIcon = entry.driveKind === 'removable' ? Usb : HardDrive
          return (
            <button
              key={entry.path}
              type="button"
              style={{ ...cardStyle, alignItems: 'flex-start', flexDirection: 'column', gap: 8 }}
              onClick={() => onOpen(entry)}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%' }}>
                <KindIcon size={22} />
                <span
                  style={{
                    flex: 1,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={entry.name}
                >
                  {entry.name}
                </span>
              </span>
              {total > 0 && (
                <>
                  <span
                    style={{
                      display: 'block',
                      width: '100%',
                      height: 5,
                      borderRadius: 3,
                      background: 'rgba(128,128,128,.22)',
                      overflow: 'hidden',
                    }}
                  >
                    <span
                      style={{
                        display: 'block',
                        width: `${percent}%`,
                        height: '100%',
                        background: percent > 90 ? '#e5484d' : 'var(--dragon-accent, #1677ff)',
                      }}
                    />
                  </span>
                  <span style={{ fontSize: 12, color: 'var(--dragon-muted, #888)' }}>
                    {capacityText(entry, t)}
                  </span>
                </>
              )}
            </button>
          )
        })}
        {!drives.length && (
          <div style={{ color: 'var(--dragon-muted, #888)' }}>{t('没有检测到磁盘')}</div>
        )}
      </div>
    </div>
  )
}
