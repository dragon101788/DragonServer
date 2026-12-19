import { Button, Progress } from 'antd'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { formatBytes } from '../../utils/format'
import { formatSpeed } from '../../utils/speed'

export interface BackgroundTask {
  id: string
  title: string
  name: string
  percent: number
  /** 已传输 / 总字节数（数据来源提供时显示大小与速度）。 */
  loaded?: number
  total?: number
  /** 估算速度（字节/秒）。 */
  speed?: number
}

function sizeText(task: BackgroundTask): string {
  if (
    typeof task.loaded === 'number'
    && typeof task.total === 'number'
    && task.total > 0
  ) {
    const speed = task.speed ? ` · ${formatSpeed(task.speed)}` : ''
    return `${formatBytes(Math.min(task.loaded, task.total))} / ${formatBytes(task.total)}${speed}`
  }
  return `${Math.round(task.percent)}%`
}

interface BackgroundTaskPanelProps {
  tasks: BackgroundTask[]
  onCancel: (id: string) => void
}

export function BackgroundTaskPanel({ tasks, onCancel }: BackgroundTaskPanelProps) {
  const { t } = useTranslation()
  if (!tasks.length) return null

  return (
    <div
      className="dragon-background-task-panel"
      role="region"
      aria-label={t('后台任务')}
    >
      <div className="upload-head">
        <span>
          {t('后台任务')} · {tasks.length} {t('进行中')}
        </span>
      </div>
      <div className="upload-list">
        {tasks.map((task) => (
          <div key={task.id} className="upload-item uploading">
            <div className="upload-item-top">
              <span className="upload-name" title={task.name || task.title}>
                {task.name || task.title}
              </span>
              <span className="upload-size">{sizeText(task)}</span>
              <Button
                size="small"
                type="text"
                icon={<X size={14} />}
                aria-label={t('取消')}
                title={t('取消')}
                onClick={() => onCancel(task.id)}
              />
            </div>
            <div className="upload-hint" title={task.title}>
              {task.title}
            </div>
            <Progress
              percent={task.percent}
              size="small"
              showInfo={false}
              status="active"
            />
          </div>
        ))}
      </div>
    </div>
  )
}
