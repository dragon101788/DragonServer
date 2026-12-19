import { useTranslation } from 'react-i18next'
import { Button, Progress } from 'antd'
import { RotateCcw, Trash2, X } from 'lucide-react'
import { useUploadStore } from '../../stores/uploads'
import { formatBytes } from '../../utils/format'
import { formatSpeed } from '../../utils/speed'

export function UploadPanel() {
  const { t } = useTranslation()
  const tasks = useUploadStore((state) => state.tasks)
  const cancel = useUploadStore((state) => state.cancel)
  const retry = useUploadStore((state) => state.retry)
  const remove = useUploadStore((state) => state.remove)
  const clearFinished = useUploadStore((state) => state.clearFinished)

  if (!tasks.length) return null

  const active = tasks.filter(
    (task) => task.status === 'uploading' || task.status === 'queued',
  ).length

  return (
    <div className="dragon-upload-panel" role="region" aria-label={t('上传队列')}>
      <div className="upload-head">
        <span>{t('上传队列')}{active ? ` · ${t('{{count}} 进行中', { count: active })}` : ''}</span>
        <Button
          size="small"
          type="text"
          title={t('从列表中移除已完成、失败和已取消的任务')}
          onClick={clearFinished}
        >
          {t('清除已结束任务')}
        </Button>
      </div>
      <div className="upload-list">
        {tasks.map((task) => (
          <div key={task.id} className={`upload-item ${task.status}`}>
            <div className="upload-item-top">
              <span className="upload-name" title={task.path}>
                {task.name}
              </span>
              <span className="upload-size">
                {task.status === 'uploading' && task.size > 0
                  ? `${formatBytes(task.loaded)} / ${formatBytes(task.size)}${
                      task.speed ? ` · ${formatSpeed(task.speed)}` : ''
                    }`
                  : formatBytes(task.size)}
              </span>
              {(task.status === 'uploading' || task.status === 'queued') && (
                <Button
                  size="small"
                  type="text"
                  icon={<X size={14} />}
                  aria-label={t('取消上传')}
                  onClick={() => cancel(task.id)}
                />
              )}
              {(task.status === 'error' || task.status === 'canceled') && (
                <Button
                  size="small"
                  type="text"
                  icon={<RotateCcw size={14} />}
                  aria-label={t('重试上传')}
                  onClick={() => retry(task.id)}
                />
              )}
              <Button
                size="small"
                type="text"
                icon={<Trash2 size={14} />}
                aria-label={t('移除任务')}
                onClick={() => remove(task.id)}
              />
            </div>
            <Progress
              percent={task.progress}
              size="small"
              showInfo={false}
              status={
                task.status === 'error'
                  ? 'exception'
                  : task.status === 'done'
                    ? 'success'
                    : task.status === 'canceled'
                      ? 'normal'
                      : 'active'
              }
            />
            {task.error && <div className="upload-error">{task.error}</div>}
            {task.status === 'uploading' && task.resumedFrom !== undefined && (
              <div className="upload-hint">{t('已从 {{percent}}% 继续上传', { percent: task.resumedFrom })}</div>
            )}
            {task.status === 'queued' && <div className="upload-hint">{t('等待中')}</div>}
            {task.status === 'canceled' && <div className="upload-hint">{t('已取消')}</div>}
          </div>
        ))}
      </div>
    </div>
  )
}
