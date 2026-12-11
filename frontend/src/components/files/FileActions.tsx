import { Button, Dropdown } from 'antd'
import type { MenuProps } from 'antd'
import { Copy, Download, Info, MoreHorizontal, MoveRight, Pencil, Trash2 } from 'lucide-react'
import type { Entry } from '../../api/types'
import { can } from '../../utils/permissions'

interface FileActionsProps {
  entry: Entry
  onDownload?: (entry: Entry) => void
  onRename?: (entry: Entry) => void
  onMove?: (entry: Entry) => void
  onCopy?: (entry: Entry) => void
  onDelete?: (entry: Entry) => void
  onProperties?: (entry: Entry) => void
  className?: string
}

export function FileActions({
  entry,
  onDownload,
  onRename,
  onMove,
  onCopy,
  onDelete,
  onProperties,
  className,
}: FileActionsProps) {
  const items: MenuProps['items'] = []

  if (entry.type === 'file' && can('download', entry)) {
    items.push({ key: 'download', icon: <Download size={14} />, label: '下载' })
  }
  if (can('delete', entry)) {
    items.push({ key: 'rename', icon: <Pencil size={14} />, label: '重命名' })
    items.push({ key: 'move', icon: <MoveRight size={14} />, label: '移动到…' })
  }
  if (can('download', entry)) {
    items.push({ key: 'copy', icon: <Copy size={14} />, label: '复制到…' })
  }
  if (items.length) items.push({ type: 'divider' })
  items.push({ key: 'properties', icon: <Info size={14} />, label: '属性' })
  if (can('delete', entry)) {
    items.push({ type: 'divider' })
    items.push({ key: 'delete', icon: <Trash2 size={14} />, label: '删除', danger: true })
  }

  if (!items.length) return null

  return (
    <Dropdown
      trigger={['click']}
      menu={{
        items,
        onClick: ({ key, domEvent }) => {
          domEvent.stopPropagation()
          if (key === 'download') onDownload?.(entry)
          if (key === 'rename') onRename?.(entry)
          if (key === 'move') onMove?.(entry)
          if (key === 'copy') onCopy?.(entry)
          if (key === 'delete') onDelete?.(entry)
          if (key === 'properties') onProperties?.(entry)
        },
      }}
    >
      <Button
        type="text"
        size="small"
        className={className}
        icon={<MoreHorizontal size={16} />}
        aria-label="更多操作"
        onClick={(event) => event.stopPropagation()}
      />
    </Dropdown>
  )
}
