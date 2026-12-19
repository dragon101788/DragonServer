import { useTranslation } from 'react-i18next'
import { Button, Progress } from 'antd'
import { RotateCcw, Trash2, X } from 'lucide-react'
import { useDownloadStore } from '../../stores/downloads'
import { formatBytes } from '../../utils/format'
import { formatSpeed } from '../../utils/speed'

/** 文件下载队列：远程设备与云盘下载共用，显示进度/速度，支持取消、重试与续传。 */
export function RemoteDownloadPanel() {
  const { t } = useTranslation()
  const tasks = useDownloadStore((state) => state.tasks)
  const cancel = useDownloadStore((state) => state.cancel)
  const retry = useDownloadStore((state) => state.retry)
  const remove = useDownloadStore((state) => state.remove)
  const clearFinished = useDownloadStore((state) => state.clearFinished)

  if (!tasks.length) return null

  const active = tasks.filter(
    (task) => task.status === 'downloading' || task.status === 'queued',
  ).length

  return (
    <div className="dragon-upload-panel" role="region" aria-label={t('下载队列')}>
      <div className="upload-head">
        <span>{t('下载队列')}{active ? ` · ${t('{{count}} 进行中', { count: active })}` : ''}</span>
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
                {task.status === 'downloading' && task.total > 0
                  ? `${formatBytes(task.loaded)} / ${formatBytes(task.total)}${
                    task.speed ? ` · ${formatSpeed(task.speed)}` : ''
                  }`
                  : task.total > 0
                    ? formatBytes(task.total)
                    : ''}
              </span>
              {task.status === 'downloading' && (
                <Button
                  size="small"
                  type="text"
                  icon={<X size={14} />}
                  aria-label={t('取消下载')}
                  title={t('取消下载')}
                  onClick={() => cancel(task.id)}
                />
              )}
              {task.status === 'queued' && (
                <Button
                  size="small"
                  type="text"
                  icon={<X size={14} />}
                  aria-label={t('取消下载')}
                  title={t('取消下载')}
                  onClick={() => cancel(task.id)}
                />
              )}
              {(task.status === 'error' || task.status === 'canceled') && (
                <Button
                  size="small"
                  type="text"
                  icon={<RotateCcw size={14} />}
                  aria-label={t('重试下载')}
                  title={t('重试下载')}
                  onClick={() => retry(task.id)}
                />
              )}
              <Button
                size="small"
                type="text"
                icon={<Trash2 size={14} />}
                aria-label={t('移除任务')}
                title={t('移除任务')}
                onClick={() => remove(task.id)}
              />
            </div>
            <Progress
              percent={task.percent}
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
            {task.status === 'downloading' && task.resumedFrom !== undefined && (
              <div className="upload-hint">{t('已从 {{percent}}% 继续下载', { percent: task.resumedFrom })}</div>
            )}
            {task.status === 'queued' && <div className="upload-hint">{t('等待中')}</div>}
            {task.status === 'canceled' && <div className="upload-hint">{t('已取消')}</div>}
            {task.status === 'done' && task.location && (
              <div className="upload-hint">{t('已保存到 {{path}}', { path: task.location })}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
