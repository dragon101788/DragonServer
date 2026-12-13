import { useTranslation } from 'react-i18next'
import type { ViewMode } from '../../stores/files'
import { VIEW_META, VIEW_ORDER } from './viewMeta'

interface MobileViewNavProps {
  viewMode: ViewMode
  onChange: (mode: ViewMode) => void
  /** 未登录时隐藏 AI 对话，只保留列表 / 网格 / 照片墙。 */
  showChat?: boolean
}

/** 移动端底部视图导航：列表 / 网格 / 照片墙 / AI 对话。 */
export function MobileViewNav({ viewMode, onChange, showChat = true }: MobileViewNavProps) {
  const { t } = useTranslation()
  const modes = showChat ? VIEW_ORDER : VIEW_ORDER.filter((mode) => mode !== 'chat')
  return (
    <nav className="dragon-mobile-nav" aria-label={t('切换视图')}>
      {modes.map((mode) => {
        const meta = VIEW_META[mode]
        const active = mode === viewMode
        const label = t(meta.label)
        return (
          <button
            key={mode}
            type="button"
            className={active ? 'active' : ''}
            aria-label={label}
            aria-current={active ? 'page' : undefined}
            onClick={() => onChange(mode)}
          >
            {meta.icon}
            <span>{label}</span>
          </button>
        )
      })}
    </nav>
  )
}
