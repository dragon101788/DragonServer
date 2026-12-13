import type { MenuProps } from 'antd'
import i18n from '../../i18n'
import {
  Archive,
  Copy,
  Download,
  Eye,
  FileArchive,
  FolderOpen,
  Globe,
  Info,
  MoveRight,
  Pencil,
  Scissors,
  Share2,
  SquarePen,
  Trash2,
} from 'lucide-react'
import { archiveFormatOf } from '../../api/archive'
import { isDevicePath } from '../../api/device'
import type { Entry } from '../../api/types'
import { can } from '../../utils/permissions'
import { isTextEditable } from '../../utils/preview'

export interface FileMenuHandlers {
  onOpen?: (entry: Entry) => void
  onPreview?: (entry: Entry) => void
  onEdit?: (entry: Entry) => void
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
  onExtract?: (entry: Entry) => void
  onCompress?: (entries: Entry[]) => void
}

export function buildFileMenu(
  entry: Entry,
  handlers: FileMenuHandlers,
): { items: NonNullable<MenuProps['items']>; onClick: NonNullable<MenuProps['onClick']> } {
  const items: NonNullable<MenuProps['items']> = []

  if (entry.type === 'directory') {
    items.push({ key: 'open', icon: <FolderOpen size={14} />, label: i18n.t('打开') })
  } else {
    items.push({ key: 'preview', icon: <Eye size={14} />, label: i18n.t('预览') })
    if (isTextEditable(entry) && can('upload', entry)) {
      items.push({ key: 'edit', icon: <SquarePen size={14} />, label: i18n.t('编辑') })
    }
    if (can('download', entry)) {
      items.push({
        key: 'download',
        icon: <Download size={14} />,
        label: isDevicePath(entry.path) ? i18n.t('打开方式') : i18n.t('下载'),
      })
    }
    // 服务器端解压只支持云盘路径；手机本机文件不在此处理。
    if (archiveFormatOf(entry) && !isDevicePath(entry.path) && can('download', entry)) {
      items.push({ key: 'extract', icon: <FileArchive size={14} />, label: i18n.t('解压到当前文件夹…') })
    }
  }

  if (items.length) items.push({ type: 'divider' })
  if (can('delete', entry)) {
    items.push({ key: 'rename', icon: <Pencil size={14} />, label: i18n.t('重命名') })
    items.push({ key: 'move', icon: <MoveRight size={14} />, label: i18n.t('移动到…') })
  }
  if (can('download', entry)) {
    items.push({ key: 'clipboard-copy', icon: <Copy size={14} />, label: i18n.t('复制') })
  }
  if (can('delete', entry)) {
    items.push({ key: 'clipboard-cut', icon: <Scissors size={14} />, label: i18n.t('剪切') })
  }
  if (can('download', entry)) {
    items.push({ key: 'copy', icon: <Copy size={14} />, label: i18n.t('复制到…') })
  }
  if (can('download', entry) && !isDevicePath(entry.path)) {
    items.push({ key: 'compress', icon: <Archive size={14} />, label: i18n.t('压缩为 zip/7z…') })
  }
  if (can('share', entry)) {
    items.push({ key: 'share', icon: <Share2 size={14} />, label: i18n.t('分享') })
  }

  items.push({ type: 'divider' })
  if (entry.type === 'directory' && !isDevicePath(entry.path)) {
    items.push({ key: 'deploy', icon: <Globe size={14} />, label: i18n.t('部署为网站') })
  }
  items.push({ key: 'properties', icon: <Info size={14} />, label: i18n.t('属性') })

  if (can('delete', entry)) {
    items.push({ type: 'divider' })
    items.push({ key: 'delete', icon: <Trash2 size={14} />, label: i18n.t('删除'), danger: true })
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
      case 'edit':
        handlers.onEdit?.(entry)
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
      case 'extract':
        handlers.onExtract?.(entry)
        break
      case 'compress':
        handlers.onCompress?.([entry])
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
