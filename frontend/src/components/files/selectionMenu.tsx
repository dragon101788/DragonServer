import type { MenuProps } from 'antd'
import i18n from '../../i18n'
import { Archive, Copy, MoveRight, Scissors, Trash2 } from 'lucide-react'
import { isDevicePath } from '../../api/device'
import type { Entry } from '../../api/types'
import { can } from '../../utils/permissions'

export interface SelectionMenuHandlers {
  onCopy?: (entries: Entry[]) => void
  onCut?: (entries: Entry[]) => void
  onMove?: (entries: Entry[]) => void
  onCopyTo?: (entries: Entry[]) => void
  onCompress?: (entries: Entry[]) => void
  onDelete?: (entries: Entry[]) => void
}

/** 网格多选后的右键菜单：所有动作都作用于整个选区。 */
export function buildSelectionMenu(
  entries: Entry[],
  handlers: SelectionMenuHandlers,
): { items: NonNullable<MenuProps['items']>; onClick: NonNullable<MenuProps['onClick']> } {
  const items: NonNullable<MenuProps['items']> = [
    {
      key: 'summary',
      label: i18n.t('已选 {{count}} 项', { count: entries.length }),
      disabled: true,
    },
    { type: 'divider' },
  ]

  const allDownload = entries.length > 0 && entries.every((entry) => can('download', entry))
  const allDelete = entries.length > 0 && entries.every((entry) => can('delete', entry))
  const compressible =
    entries.length > 0
    && entries.every((entry) => !isDevicePath(entry.path) && can('download', entry))

  if (allDownload) {
    items.push({ key: 'clipboard-copy', icon: <Copy size={14} />, label: i18n.t('复制') })
  }
  if (allDelete) {
    items.push({ key: 'clipboard-cut', icon: <Scissors size={14} />, label: i18n.t('剪切') })
    items.push({ key: 'move', icon: <MoveRight size={14} />, label: i18n.t('移动到…') })
  }
  if (allDownload) {
    items.push({ key: 'copy-to', icon: <Copy size={14} />, label: i18n.t('复制到…') })
  }
  if (compressible) {
    items.push({
      key: 'compress',
      icon: <Archive size={14} />,
      label: i18n.t('压缩为 zip/7z…'),
    })
  }
  if (allDelete) {
    items.push({ type: 'divider' })
    items.push({
      key: 'delete',
      icon: <Trash2 size={14} />,
      label: i18n.t('删除'),
      danger: true,
    })
  }

  const onClick: NonNullable<MenuProps['onClick']> = ({ key, domEvent }) => {
    domEvent?.stopPropagation()
    switch (key) {
      case 'clipboard-copy':
        handlers.onCopy?.(entries)
        break
      case 'clipboard-cut':
        handlers.onCut?.(entries)
        break
      case 'move':
        handlers.onMove?.(entries)
        break
      case 'copy-to':
        handlers.onCopyTo?.(entries)
        break
      case 'compress':
        handlers.onCompress?.(entries)
        break
      case 'delete':
        handlers.onDelete?.(entries)
        break
      default:
        break
    }
  }

  return { items, onClick }
}
