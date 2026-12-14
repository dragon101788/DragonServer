import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CheckCircle2,
  ChevronRight,
  Clock,
  Loader2,
  Square,
  XCircle,
} from 'lucide-react'
import type { BackgroundTask } from './types'

export function isBackgroundTaskActive(task?: BackgroundTask | null): boolean {
  const status = String(task?.status || '').toLowerCase()
  return status === 'running' || status === 'pending' || status === 'paused'
}

export function isBackgroundTaskTerminal(task?: BackgroundTask | null): boolean {
  return !isBackgroundTaskActive(task)
}

function statusLabel(status: string, t: (key: string) => string): string {
  const normalized = String(status || '').toLowerCase()
  if (normalized === 'running' || normalized === 'pending' || normalized === 'paused') {
    return t('运行中')
  }
  if (normalized === 'completed') return t('已完成')
  if (normalized === 'failed') return t('失败')
  if (normalized === 'stopped' || normalized === 'killed') return t('已停止')
  if (normalized === 'interrupted') return t('已中断')
  return status || t('状态')
}

export default memo(function BackgroundTaskCard({
  task,
  onStop,
}: {
  task: BackgroundTask
  onStop?: (taskId: string) => void
}) {
  const { t } = useTranslation()
  const status = String(task.status || '').toLowerCase()
  const active = isBackgroundTaskActive(task)
  const failed = status === 'failed'
  const stopped = status === 'stopped' || status === 'killed' || status === 'interrupted'
  const usage = task.usage || {}
  const durationMs =
    Number(usage.duration_ms) ||
    (task.started_at && task.finished_at
      ? Math.max(0, Number(task.finished_at) - Number(task.started_at))
      : 0)
  const tokens = Number(usage.total_tokens) || 0
  const toolUses = Number(usage.tool_uses) || 0
  const title = task.description || task.tool_use_id || task.task_id

  return (
    <details
      className={`dragon-tool dragon-bg-task${failed ? ' is-error' : ''}${
        stopped ? ' is-stopped' : ''
      }`}
    >
      <summary>
        <ChevronRight size={15} className="dragon-tool-chevron" />
        {active ? (
          <Loader2 size={15} className="dragon-spin" />
        ) : failed ? (
          <XCircle size={15} />
        ) : (
          <CheckCircle2 size={15} />
        )}
        <Clock size={14} />
        <span className="dragon-bg-task-title" title={title}>
          {title || t('后台任务')}
        </span>
        {active && onStop && (
          <button
            type="button"
            className="dragon-bg-task-stop"
            title={t('停止后台任务')}
            aria-label={t('停止后台任务')}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              onStop(task.task_id)
            }}
          >
            <Square size={11} />
            <span>{t('停止')}</span>
          </button>
        )}
        <span className="dragon-tool-state">{statusLabel(status, t)}</span>
      </summary>
      <div className="dragon-tool-body">
        <div className="dragon-bg-task-meta">
          {task.task_id && <span>ID: {task.task_id}</span>}
          {durationMs > 0 && (
            <span>{t('耗时 {{seconds}} 秒', { seconds: (durationMs / 1000).toFixed(1) })}</span>
          )}
          {tokens > 0 && <span>{t('{{count}} tokens', { count: tokens })}</span>}
          {toolUses > 0 && <span>{t('工具调用 {{count}} 次', { count: toolUses })}</span>}
          {task.last_tool_name && <span>{task.last_tool_name}</span>}
        </div>
        {task.summary && (
          <>
            <div className="dragon-tool-label">{t('任务摘要')}</div>
            <pre>{task.summary}</pre>
          </>
        )}
        {task.output_file && (
          <>
            <div className="dragon-tool-label">{t('输出文件')}</div>
            <div className="dragon-tool-file">{task.output_file}</div>
          </>
        )}
        {!task.summary && !task.output_file && (
          <div className="dragon-bg-task-empty">
            {active ? t('后台任务运行中，完成后会自动通知并继续处理。') : t('暂无更多输出信息')}
          </div>
        )}
      </div>
    </details>
  )
})
