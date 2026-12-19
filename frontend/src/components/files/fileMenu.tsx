import type { MenuProps } from 'antd'
import i18n from '../../i18n'
import {
  AppWindow,
  Archive,
  Check,
  Copy,
  Download,
  Eye,
  FileArchive,
  HardDrive,
  FolderOpen,
  Globe,
  Info,
  MessageCircle,
  MoveRight,
  Pencil,
  Scissors,
  Share2,
  SquarePen,
  Trash2,
} from 'lucide-react'
import { archiveFormatOf } from '../../api/archive'
import {
  deviceReveal,
  isDesktopLocalDevice,
  isDevicePath,
} from '../../api/device'
import type { Entry } from '../../api/types'
import type { DragonOpenWithApp } from '../../types/desktop'
import { can, canEditText } from '../../utils/permissions'
import { isDesktopOpenWithAvailable } from '../../utils/openWith'
import { isTextEditable } from '../../utils/preview'
import { canOpenMultiWindow } from '../../utils/childWindows'

export type OpenWithChoice =
  | { mode: 'preview' }
  | { mode: 'default' }
  | { mode: 'app'; appId: string; appName: string }
  | { mode: 'choose' }
  | { mode: 'forget' }

export interface FileMenuOpenWith {
  apps: DragonOpenWithApp[]
  preferred: string | null
}

export interface FileMenuOptions {
  openWith?: FileMenuOpenWith | null
}

export interface FileMenuHandlers {
  onOpen?: (entry: Entry) => void
  /** 桌面客户端：在新的独立文件夹窗口中打开目录。 */
  onOpenInNewWindow?: (entry: Entry) => void
  /** 桌面客户端：在该目录（工作目录）打开独立 AI 对话窗口。 */
  onOpenChatInNewWindow?: (entry: Entry) => void
  onPreview?: (entry: Entry) => void
  onOpenWith?: (entry: Entry, choice: OpenWithChoice) => void
  onEdit?: (entry: Entry) => void
  onDownload?: (entry: Entry) => void
  onSaveLocal?: (entry: Entry) => void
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

function buildOpenWithChildren(
  openWith: FileMenuOpenWith | null,
): NonNullable<MenuProps['items']> {
  const preferred = openWith?.preferred ?? null
  const apps = [...(openWith?.apps ?? [])]
  apps.sort((a, b) => {
    const aPreferred = preferred === a.id
    const bPreferred = preferred === b.id
    if (aPreferred !== bPreferred) return aPreferred ? -1 : 1
    if (Boolean(a.isDefault) !== Boolean(b.isDefault)) return a.isDefault ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-CN')
  })

  const children: NonNullable<MenuProps['items']> = [
    { key: 'open-with:preview', icon: <Eye size={14} />, label: i18n.t('客户端预览') },
    {
      key: 'open-with:default',
      icon: preferred === '__default__' ? <Check size={14} /> : <AppWindow size={14} />,
      label: i18n.t('系统默认应用'),
    },
  ]

  if (apps.length) {
    children.push({ type: 'divider' })
    for (const app of apps) {
      children.push({
        key: `open-with:app:${app.id}`,
        icon: preferred === app.id ? <Check size={14} /> : undefined,
        label: app.name,
      })
    }
  }

  children.push({ type: 'divider' })
  children.push({ key: 'open-with:choose', label: i18n.t('选择其他应用…') })
  if (preferred) {
    children.push({ key: 'open-with:forget', label: i18n.t('忘记此类型的打开方式') })
  }
  return children
}

export function buildFileMenu(
  entry: Entry,
  handlers: FileMenuHandlers,
  options?: FileMenuOptions,
): { items: NonNullable<MenuProps['items']>; onClick: NonNullable<MenuProps['onClick']> } {
  const items: NonNullable<MenuProps['items']> = []

  if (entry.type === 'directory') {
    items.push({ key: 'open', icon: <FolderOpen size={14} />, label: i18n.t('打开') })
    if (canOpenMultiWindow()) {
      items.push({
        key: 'open-new-window',
        icon: <AppWindow size={14} />,
        label: i18n.t('在新窗口打开'),
      })
      if (handlers.onOpenChatInNewWindow && !isDevicePath(entry.path)) {
        items.push({
          key: 'open-chat-window',
          icon: <MessageCircle size={14} />,
          label: i18n.t('打开UI对话'),
        })
      }
    }
  } else {
    items.push({ key: 'preview', icon: <Eye size={14} />, label: i18n.t('预览') })
    if (isTextEditable(entry) && canEditText(entry)) {
      items.push({ key: 'edit', icon: <SquarePen size={14} />, label: i18n.t('编辑') })
    }
    if (!isDevicePath(entry.path) && isDesktopOpenWithAvailable()) {
      items.push({
        key: 'open-with',
        icon: <AppWindow size={14} />,
        label: i18n.t('打开方式'),
        children: buildOpenWithChildren(options?.openWith ?? null),
      })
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

  // 桌面端：把云盘文件/文件夹流式保存到所选的 Windows 目录。
  if (isDesktopLocalDevice() && !isDevicePath(entry.path) && can('download', entry)) {
    items.push({ key: 'save-local', icon: <HardDrive size={14} />, label: i18n.t('保存到本机…') })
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
  if (isDesktopLocalDevice() && isDevicePath(entry.path)) {
    items.push({
      key: 'reveal',
      icon: <FolderOpen size={14} />,
      label: i18n.t('在资源管理器中显示'),
    })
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
      case 'open-new-window':
        handlers.onOpenInNewWindow?.(entry)
        break
      case 'open-chat-window':
        handlers.onOpenChatInNewWindow?.(entry)
        break
      case 'preview':
        handlers.onPreview?.(entry)
        break
      case 'open-with:preview':
        handlers.onOpenWith?.(entry, { mode: 'preview' })
        break
      case 'open-with:default':
        handlers.onOpenWith?.(entry, { mode: 'default' })
        break
      case 'open-with:choose':
        handlers.onOpenWith?.(entry, { mode: 'choose' })
        break
      case 'open-with:forget':
        handlers.onOpenWith?.(entry, { mode: 'forget' })
        break
      case 'edit':
        handlers.onEdit?.(entry)
        break
      case 'download':
        handlers.onDownload?.(entry)
        break
      case 'save-local':
        handlers.onSaveLocal?.(entry)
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
      case 'reveal':
        deviceReveal(entry.path)
        break
      case 'properties':
        handlers.onProperties?.(entry)
        break
      default:
        if (String(key).startsWith('open-with:app:')) {
          const appId = String(key).slice('open-with:app:'.length)
          const app = (options?.openWith?.apps ?? []).find((item) => item.id === appId)
          handlers.onOpenWith?.(entry, { mode: 'app', appId, appName: app?.name || appId })
        }
        break
    }
  }

  return { items, onClick }
}
