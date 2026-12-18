import { Button, Progress } from 'antd'
import { RotateCcw, Trash2, X } from 'lucide-react'
import { useDownloadStore } from '../../stores/downloads'
import { formatBytes } from '../../utils/format'

function speedText(bytesPerSecond: number): string {
  if (!bytesPerSecond || bytesPerSecond <= 0) return ''
  return `${formatBytes(bytesPerSecond)}/s`
}

/** 文件下载队列：远程设备与云盘下载共用，显示进度/速度，支持取消、重试与续传。 */
export function RemoteDownloadPanel() {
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
    <div className="dragon-upload-panel" role="region" aria-label="下载队列">
      <div className="upload-head">
        <span>下载队列{active ? ` · ${active} 进行中` : ''}</span>
        <Button
          size="small"
          type="text"
          title="从列表中移除已完成、失败和已取消的任务"
          onClick={clearFinished}
        >
          清除已结束任务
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
                    task.speed ? ` · ${speedText(task.speed)}` : ''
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
                  aria-label="取消下载"
                  title="取消下载"
                  onClick={() => cancel(task.id)}
                />
              )}
              {task.status === 'queued' && (
                <Button
                  size="small"
                  type="text"
                  icon={<X size={14} />}
                  aria-label="取消下载"
                  title="取消下载"
                  onClick={() => cancel(task.id)}
                />
              )}
              {(task.status === 'error' || task.status === 'canceled') && (
                <Button
                  size="small"
                  type="text"
                  icon={<RotateCcw size={14} />}
                  aria-label="重试下载"
                  title="重试下载"
                  onClick={() => retry(task.id)}
                />
              )}
              <Button
                size="small"
                type="text"
                icon={<Trash2 size={14} />}
                aria-label="移除任务"
                title="移除任务"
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
              <div className="upload-hint">已从 {task.resumedFrom}% 继续下载</div>
            )}
            {task.status === 'queued' && <div className="upload-hint">等待中</div>}
            {task.status === 'canceled' && <div className="upload-hint">已取消</div>}
            {task.status === 'done' && task.location && (
              <div className="upload-hint">已保存到 {task.location}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
