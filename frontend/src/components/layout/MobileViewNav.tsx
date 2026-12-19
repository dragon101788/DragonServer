import { useTranslation } from 'react-i18next'
import { Bell, Images, LayoutGrid, List, MessageCircle } from 'lucide-react'
import type { ViewMode } from '../../stores/files'
import { FILE_VIEW_ORDER } from './viewMeta'

interface MobileViewNavProps {
  /** 当前处于文件视图（list/grid/photos）、AI 对话还是消息中心。 */
  viewMode: ViewMode
  /** 文件视图最近一次的布局，从对话/消息切回文件时恢复。 */
  fileView: ViewMode
  onChange: (mode: ViewMode) => void
  /** 未登录时隐藏 AI 对话，只保留文件。 */
  showChat?: boolean
  /** 是否显示消息中心入口。 */
  showInbox?: boolean
  /** 消息中心未读数量。 */
  inboxUnread?: number
}

/** 移动端底部模块导航：文件 / AI 对话 / 消息；在文件页再次点击「文件」切换布局。 */
export function MobileViewNav({
  viewMode,
  fileView,
  onChange,
  showChat = true,
  showInbox = true,
  inboxUnread = 0,
}: MobileViewNavProps) {
  const { t } = useTranslation()
  const inChat = viewMode === 'chat'
  const inInbox = viewMode === 'inbox'
  const inModule = inChat || inInbox
  const backToFiles = fileView === 'list' || fileView === 'grid' || fileView === 'photos'
    ? fileView
    : 'grid'
  const nextFileView = (): ViewMode => {
    const index = FILE_VIEW_ORDER.indexOf(viewMode)
    return FILE_VIEW_ORDER[(index + 1) % FILE_VIEW_ORDER.length]
  }
  const activeFileView = inModule ? backToFiles : viewMode
  const fileIcon = activeFileView === 'list'
    ? <List size={18} />
    : activeFileView === 'photos'
      ? <Images size={18} />
      : <LayoutGrid size={18} />
  const items = [
    {
      key: 'files',
      label: t('文件'),
      icon: fileIcon,
      active: !inModule,
      ariaCurrent: !inModule ? ('page' as const) : undefined,
      onClick: () => {
        onChange(inModule ? backToFiles : nextFileView())
      },
    },
    ...(showChat
      ? [
          {
            key: 'chat',
            label: t('AI 对话'),
            icon: <MessageCircle size={18} />,
            active: inChat,
            ariaCurrent: inChat ? ('page' as const) : undefined,
            onClick: () => onChange('chat'),
          },
        ]
      : []),
    ...(showInbox
      ? [
          {
            key: 'inbox',
            label: t('消息'),
            icon: <Bell size={18} />,
            active: inInbox,
            badge: inboxUnread,
            ariaCurrent: inInbox ? ('page' as const) : undefined,
            onClick: () => onChange('inbox'),
          },
        ]
      : []),
  ]
  return (
    <nav className="dragon-mobile-nav" aria-label={t('切换视图')}>
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          className={item.active ? 'active' : ''}
          aria-label={item.label}
          aria-current={item.ariaCurrent}
          onClick={item.onClick}
        >
          {item.icon}
          <span>{item.label}</span>
          {item.badge && item.badge > 0 ? (
            <em className="dragon-mobile-nav-badge">{item.badge > 99 ? '99+' : item.badge}</em>
          ) : null}
        </button>
      ))}
    </nav>
  )
}
