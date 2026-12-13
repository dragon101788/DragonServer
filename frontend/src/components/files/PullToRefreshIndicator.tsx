import { RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { PULL_VISIBLE, type PullPhase } from '../../hooks/usePullToRefresh'

interface PullToRefreshIndicatorProps {
  pull: number
  phase: PullPhase
}

/** 滚动容器顶部露出的下拉刷新提示，固定在内容上方。 */
export function PullToRefreshIndicator({
  pull,
  phase,
}: PullToRefreshIndicatorProps) {
  const { t } = useTranslation()
  const refreshing = phase === 'refreshing'
  return (
    <div
      className={`dragon-m-pull${refreshing ? ' refreshing' : ''}`}
      style={{ transform: `translateY(${Math.max(0, pull - PULL_VISIBLE)}px)` }}
      role="status"
      aria-live="polite"
    >
      <RefreshCw
        size={16}
        className={refreshing ? 'dragon-m-pull-spin' : undefined}
        style={
          refreshing
            ? undefined
            : { transform: phase === 'ready' ? 'rotate(180deg)' : 'none' }
        }
      />
      <span>
        {refreshing ? t('正在刷新…') : phase === 'ready' ? t('松开刷新') : t('下拉刷新')}
      </span>
    </div>
  )
}
