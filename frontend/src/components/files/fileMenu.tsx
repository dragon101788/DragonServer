import type { MenuProps } from 'antd'
import {
  Copy,
  Download,
  Eye,
  FolderOpen,
  Globe,
  Info,
  MoveRight,
  Pencil,
  Scissors,
  Share2,
  Trash2,
} from 'lucide-react'
import { isDevicePath } from '../../api/device'
import type { Entry } from '../../api/types'
import { can } from '../../utils/permissions'

export interface FileMenuHandlers {
  onOpen?: (entry: Entry) => void
  onPreview?: (entry: Entry) => void
  onDownload?: (entry: Entry) => void
  onRename?: (entry: Entry) => void
  onMove?: (entry: Entry) => void
  onCopy?: (entry: Entry) => void
  onCopyToClipboard?: (entry: Entry) => void
  onCut?: (entry: Entry) => void
  onShare?: (entry: Entry) => void
  onDelete?: (entry: Entry) => void
  onProperties?: (entry: Entry) => void
  onDeploy?: (entry: Entry) => void
}

export function buildFileMenu(
  entry: Entry,
  handlers: FileMenuHandlers,
): { items: NonNullable<MenuProps['items']>; onClick: NonNullable<MenuProps['onClick']> } {
  const items: NonNullable<MenuProps['items']> = []

  if (entry.type === 'directory') {
    items.push({ key: 'open', icon: <FolderOpen size={14} />, label: '打开' })
  } else {
    items.push({ key: 'preview', icon: <Eye size={14} />, label: '预览' })
    if (can('download', entry)) {
      items.push({
        key: 'download',
        icon: <Download size={14} />,
        label: isDevicePath(entry.path) ? '打开方式' : '下载',
      })
    }
  }

  if (items.length) items.push({ type: 'divider' })
  if (can('delete', entry)) {
    items.push({ key: 'rename', icon: <Pencil size={14} />, label: '重命名' })
    items.push({ key: 'move', icon: <MoveRight size={14} />, label: '移动到…' })
  }
  if (can('download', entry)) {
    items.push({ key: 'clipboard-copy', icon: <Copy size={14} />, label: '复制' })
  }
  if (can('delete', entry)) {
    items.push({ key: 'clipboard-cut', icon: <Scissors size={14} />, label: '剪切' })
  }
  if (can('download', entry)) {
    items.push({ key: 'copy', icon: <Copy size={14} />, label: '复制到…' })
  }
  if (can('share', entry)) {
    items.push({ key: 'share', icon: <Share2 size={14} />, label: '分享' })
  }

  items.push({ type: 'divider' })
  if (entry.type === 'directory' && !isDevicePath(entry.path)) {
    items.push({ key: 'deploy', icon: <Globe size={14} />, label: '部署为网站' })
  }
  items.push({ key: 'properties', icon: <Info size={14} />, label: '属性' })

  if (can('delete', entry)) {
    items.push({ type: 'divider' })
    items.push({ key: 'delete', icon: <Trash2 size={14} />, label: '删除', danger: true })
  }

  const onClick: NonNullable<MenuProps['onClick']> = ({ key, domEvent }) => {
    domEvent?.stopPropagation()
    switch (key) {
      case 'open':
        handlers.onOpen?.(entry)
        break
      case 'preview':
        handlers.onPreview?.(entry)
        break
      case 'download':
        handlers.onDownload?.(entry)
        break
      case 'rename':
        handlers.onRename?.(entry)
        break
      case 'move':
        handlers.onMove?.(entry)
        break
      case 'copy':
        handlers.onCopy?.(entry)
        break
      case 'clipboard-copy':
        handlers.onCopyToClipboard?.(entry)
        break
      case 'clipboard-cut':
        handlers.onCut?.(entry)
        break
      case 'share':
        handlers.onShare?.(entry)
        break
      case 'delete':
        handlers.onDelete?.(entry)
        break
      case 'deploy':
        handlers.onDeploy?.(entry)
        break
      case 'properties':
        handlers.onProperties?.(entry)
        break
      default:
        break
    }
  }

  return { items, onClick }
}
