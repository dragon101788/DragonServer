import { useTranslation } from 'react-i18next'
import { Folder, MessageCircle } from 'lucide-react'
import type { ViewMode } from '../../stores/files'

interface MobileViewNavProps {
  /** 当前处于文件视图（list/grid/photos）还是 AI 对话。 */
  viewMode: ViewMode
  /** 文件视图最近一次的布局，从对话切回文件时恢复。 */
  fileView: ViewMode
  onChange: (mode: ViewMode) => void
  /** 未登录时隐藏 AI 对话，只保留文件。 */
  showChat?: boolean
}

/** 移动端底部模块导航：文件 / AI 对话；文件布局在顶部栏切换。 */
export function MobileViewNav({
  viewMode,
  fileView,
  onChange,
  showChat = true,
}: MobileViewNavProps) {
  const { t } = useTranslation()
  const inChat = viewMode === 'chat'
  const backToFiles = fileView === 'list' || fileView === 'grid' || fileView === 'photos'
    ? fileView
    : 'grid'
  const items = [
    {
      key: 'files',
      label: t('文件'),
      icon: <Folder size={18} />,
      active: !inChat,
      ariaCurrent: !inChat ? ('page' as const) : undefined,
      onClick: () => {
        if (!inChat) return
        onChange(backToFiles)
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
        </button>
      ))}
    </nav>
  )
}
