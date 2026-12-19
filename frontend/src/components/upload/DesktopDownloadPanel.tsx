import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button, Progress } from 'antd'
import { X } from 'lucide-react'
import type { DragonDesktopDownloadTask } from '../../types/desktop'
import { formatBytes } from '../../utils/format'
import { createSpeedMeter, formatSpeed, type SpeedMeter } from '../../utils/speed'

/** 桌面客户端主窗口下载（云盘文件、聊天附件）的右下角进度条，可取消。 */
export function DesktopDownloadPanel() {
  const { t } = useTranslation()
  const [tasks, setTasks] = useState<DragonDesktopDownloadTask[]>([])
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({})
  const [speeds, setSpeeds] = useState<Record<string, number>>({})
  const speedMetersRef = useRef(new Map<string, SpeedMeter>())

  const applyTask = useCallback((task: DragonDesktopDownloadTask) => {
    if (!task || typeof task.id !== 'string') return
    let speed = 0
    if (task.state === 'downloading') {
      let meter = speedMetersRef.current.get(task.id)
      if (!meter) {
        meter = createSpeedMeter()
        speedMetersRef.current.set(task.id, meter)
      }
      speed = meter.update(task.received)
    } else {
      speedMetersRef.current.delete(task.id)
    }
    setSpeeds((previous) => (previous[task.id] === speed ? previous : { ...previous, [task.id]: speed }))
    setTasks((previous) => {
      const index = previous.findIndex((item) => item.id === task.id)
      if (index < 0) return [...previous, task]
      const next = previous.slice()
      next[index] = task
      return next
    })
  }, [])

  useEffect(() => {
    const bridge = window.dragonDesktop
    if (typeof bridge?.onDownloadTask !== 'function') return
    let disposed = false
    bridge.onDownloadTask(applyTask)
    void bridge
      .listDownloads?.()
      .then((list) => {
        if (disposed || !Array.isArray(list)) return
        for (const task of list) applyTask(task)
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      bridge.offDownloadTask?.()
    }
  }, [applyTask])

  if (!tasks.length) return null

  const isActive = (task: DragonDesktopDownloadTask) =>
    task.state === 'downloading' || task.state === 'interrupted'
  const active = tasks.filter(isActive).length

  const runAction = async (
    task: DragonDesktopDownloadTask,
    action: 'open' | 'folder',
  ) => {
    const bridge = window.dragonDesktop
    const handler =
      action === 'open' ? bridge?.openDownload : bridge?.showDownloadInFolder
    if (typeof handler !== 'function') return
    try {
      const result = await handler(task.id)
      if (result?.ok) {
        setActionErrors((previous) => {
          if (!(task.id in previous)) return previous
          const next = { ...previous }
          delete next[task.id]
          return next
        })
        return
      }
      setActionErrors((previous) => ({
        ...previous,
        [task.id]: result?.error || t('打开失败'),
      }))
    } catch (error) {
      setActionErrors((previous) => ({
        ...previous,
        [task.id]: error instanceof Error ? error.message : t('打开失败'),
      }))
    }
  }

  return (
    <div className="dragon-upload-panel" role="region" aria-label={t('下载队列')}>
      <div className="upload-head">
        <span>{t('下载队列')}{active ? ` · ${t('{{count}} 进行中', { count: active })}` : ''}</span>
        <Button
          size="small"
          type="text"
          icon={<X size={14} />}
          aria-label={t('关闭下载队列（不删除文件）')}
          title={t('关闭（不删除已下载的文件）')}
          onClick={() => setTasks((list) => list.filter(isActive))}
        />
      </div>
      <div className="upload-list">
        {tasks.map((task) => (
          <div key={task.id} className={`upload-item ${task.state}`}>
            <div className="upload-item-top">
              <span className="upload-name" title={task.savePath || task.name}>
                {task.name}
              </span>
              <span className="upload-size">
                {isActive(task) && task.total > 0
                  ? `${formatBytes(task.received)} / ${formatBytes(task.total)}${
                      task.state === 'downloading' && speeds[task.id]
                        ? ` · ${formatSpeed(speeds[task.id])}`
                        : ''
                    }`
                  : formatBytes(task.total || task.received)}
              </span>
              {isActive(task) ? (
                <Button
                  size="small"
                  type="text"
                  icon={<X size={14} />}
                  aria-label={t('取消下载')}
                  title={t('取消下载')}
                  onClick={() => window.dragonDesktop?.cancelDownload?.(task.id)}
                />
              ) : (
                <Button
                  size="small"
                  type="text"
                  icon={<X size={14} />}
                  aria-label={t('从列表移除（不删除文件）')}
                  title={t('从列表移除（不删除文件）')}
                  onClick={() =>
                    setTasks((list) => list.filter((item) => item.id !== task.id))
                  }
                />
              )}
            </div>
            <Progress
              percent={task.percent}
              size="small"
              showInfo={false}
              status={
                task.state === 'error'
                  ? 'exception'
                  : task.state === 'done'
                    ? 'success'
                    : task.state === 'canceled'
                      ? 'normal'
                      : 'active'
              }
            />
            {task.state === 'done' && (
              <div className="upload-done-row">
                <span
                  className="upload-hint upload-done-path"
                  title={task.savePath || undefined}
                >
                  {t('已保存到 {{path}}', { path: task.savePath || t('「下载」目录') })}
                </span>
                <span className="upload-done-actions">
                  <Button
                    size="small"
                    type="link"
                    onClick={() => void runAction(task, 'open')}
                  >
                    {t('打开')}
                  </Button>
                  <Button
                    size="small"
                    type="link"
                    onClick={() => void runAction(task, 'folder')}
                  >
                    {t('打开文件夹')}
                  </Button>
                </span>
              </div>
            )}
            {task.state === 'canceled' && <div className="upload-hint">{t('已取消')}</div>}
            {task.state === 'error' && <div className="upload-error">{t('下载失败')}</div>}
            {task.state === 'interrupted' && (
              <div className="upload-hint">{t('连接中断，正在重试…')}</div>
            )}
            {actionErrors[task.id] && (
              <div className="upload-error">{actionErrors[task.id]}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
