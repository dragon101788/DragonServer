import { useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { App as AntdApp, Button, Input, Modal } from 'antd'
import { useTranslation } from 'react-i18next'
import {
  Cloud,
  HardDrive,
  Network,
  Plus,
  Trash2,
  Usb,
} from 'lucide-react'
import {
  addLocalNetworkLocation,
  removeLocalNetworkLocation,
} from '../../api/device'
import type { Entry } from '../../api/types'
import { formatBytes } from '../../utils/format'

interface LocalRootPanelProps {
  entries: Entry[]
  onOpen: (entry: Entry) => void
  onRefresh: () => void
}

const QUICK_ICON: Record<string, string> = {
  桌面: '🖥️',
  文档: '📄',
  下载: '⬇️',
  图片: '🖼️',
  音乐: '🎵',
  视频: '🎬',
}

function capacityText(entry: Entry): string {
  if (!entry.total) return ''
  const free = entry.free ?? 0
  return `可用 ${formatBytes(free)} / 共 ${formatBytes(entry.total)}`
}

export function LocalRootPanel({ entries, onOpen, onRefresh }: LocalRootPanelProps) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const [addOpen, setAddOpen] = useState(false)
  const [networkPath, setNetworkPath] = useState('')
  const [networkLabel, setNetworkLabel] = useState('')
  const [saving, setSaving] = useState(false)

  const quick = entries.filter((entry) => entry.localKind === 'quick')
  const drives = entries.filter((entry) => entry.localKind === 'drive')
  const network = entries.filter((entry) => entry.localKind === 'network')
  const others = entries.filter(
    (entry) => !entry.localKind && entry.path !== '/',
  )

  const submitNetwork = async () => {
    const value = networkPath.trim()
    if (!/^\\\\[^\\]+\\[^\\]+/.test(value)) {
      message.warning(t('请输入网络共享路径，例如 \\\\nas\\share'))
      return
    }
    setSaving(true)
    try {
      await addLocalNetworkLocation(value, networkLabel.trim())
      setAddOpen(false)
      setNetworkPath('')
      setNetworkLabel('')
      onRefresh()
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('添加失败'))
    } finally {
      setSaving(false)
    }
  }

  const removeNetwork = async (entry: Entry) => {
    try {
      const raw = entry.path.replace(/^.*?\/UNC\//, '\\\\').replace(/\//g, '\\')
      await removeLocalNetworkLocation(raw)
      onRefresh()
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('移除失败'))
    }
  }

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

  const sectionTitle = (title: string, action?: ReactNode) => (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        margin: '18px 0 10px',
        color: 'var(--dragon-muted, #888)',
        fontSize: 13,
      }}
    >
      <span>{title}</span>
      {action}
    </div>
  )

  const gridStyle: CSSProperties = {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
    gap: 10,
  }

  return (
    <div style={{ padding: '8px 4px 24px' }}>
      {sectionTitle(t('常用文件夹'))}
      <div style={gridStyle}>
        {[...others, ...quick].map((entry) => (
          <button
            key={entry.path}
            type="button"
            style={cardStyle}
            onClick={() => onOpen(entry)}
          >
            {entry.localKind === 'quick' ? (
              <span aria-hidden style={{ fontSize: 18 }}>
                {QUICK_ICON[entry.name] || '📁'}
              </span>
            ) : (
              <Cloud size={20} />
            )}
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {entry.name}
            </span>
          </button>
        ))}
        {!quick.length && !others.length && (
          <div style={{ color: 'var(--dragon-muted, #888)' }}>{t('没有常用文件夹')}</div>
        )}
      </div>

      {sectionTitle(t('磁盘'))}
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
              {total > 0 ? (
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
                    {capacityText(entry)}
                  </span>
                </>
              ) : (
                <span style={{ fontSize: 12, color: 'var(--dragon-muted, #888)' }}>
                  {entry.driveKind === 'network' ? t('网络驱动器') : ''}
                </span>
              )}
            </button>
          )
        })}
        {!drives.length && (
          <div style={{ color: 'var(--dragon-muted, #888)' }}>{t('没有检测到磁盘')}</div>
        )}
      </div>

      {sectionTitle(
        t('网络位置'),
        <Button
          size="small"
          type="text"
          icon={<Plus size={14} />}
          onClick={() => setAddOpen(true)}
        >
          {t('添加')}
        </Button>,
      )}
      <div style={gridStyle}>
        {network.map((entry) => (
          <div key={entry.path} style={{ ...cardStyle, cursor: 'default' }}>
            <button
              type="button"
              onClick={() => onOpen(entry)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                flex: 1,
                minWidth: 0,
                border: 0,
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                textAlign: 'left',
              }}
            >
              <Network size={20} />
              <span
                style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                title={entry.path}
              >
                {entry.name}
              </span>
            </button>
            <button
              type="button"
              aria-label={t('移除网络位置')}
              title={t('移除网络位置')}
              onClick={() => void removeNetwork(entry)}
              style={{
                border: 0,
                background: 'transparent',
                color: 'var(--dragon-muted, #888)',
                cursor: 'pointer',
                padding: 4,
              }}
            >
              <Trash2 size={15} />
            </button>
          </div>
        ))}
        {!network.length && (
          <div style={{ color: 'var(--dragon-muted, #888)', fontSize: 13 }}>
            {t('可添加 NAS 等共享目录，例如 \\\\nas\\share')}
          </div>
        )}
      </div>

      <Modal
        open={addOpen}
        title={t('添加网络位置')}
        okText={t('添加')}
        cancelText={t('取消')}
        confirmLoading={saving}
        onOk={() => void submitNetwork()}
        onCancel={() => setAddOpen(false)}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <Input
            value={networkPath}
            onChange={(event) => setNetworkPath(event.target.value)}
            placeholder={'\\\\nas\\share'}
            autoFocus
            onPressEnter={() => void submitNetwork()}
          />
          <Input
            value={networkLabel}
            onChange={(event) => setNetworkLabel(event.target.value)}
            placeholder={t('显示名称（可选）')}
          />
        </div>
      </Modal>
    </div>
  )
}
