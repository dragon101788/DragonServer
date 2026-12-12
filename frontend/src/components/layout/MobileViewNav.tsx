import type { ViewMode } from '../../stores/files'
import { VIEW_META, VIEW_ORDER } from './viewMeta'

interface MobileViewNavProps {
  viewMode: ViewMode
  onChange: (mode: ViewMode) => void
}

/** 移动端底部视图导航：列表 / 网格 / 照片墙 / AI 对话。 */
export function MobileViewNav({ viewMode, onChange }: MobileViewNavProps) {
  return (
    <nav className="dragon-mobile-nav" aria-label="切换视图">
      {VIEW_ORDER.map((mode) => {
        const meta = VIEW_META[mode]
        const active = mode === viewMode
        return (
          <button
            key={mode}
            type="button"
            className={active ? 'active' : ''}
            aria-label={meta.label}
            aria-current={active ? 'page' : undefined}
            onClick={() => onChange(mode)}
          >
            {meta.icon}
            <span>{meta.label}</span>
          </button>
        )
      })}
    </nav>
  )
}
