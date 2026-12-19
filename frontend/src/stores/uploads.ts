import { create } from 'zustand'
import {
  notifyAndroidUploadCancel,
  notifyAndroidUploadFinished,
  notifyAndroidUploadProgress,
} from '../api/androidUpload'
import { dirname, joinPath, putFile } from '../api/webdav'
import { queryClient } from '../queryClient'
import { invalidateDirs } from '../cache/dirInvalidation'
import { uniquePath } from '../utils/paths'
import { createSpeedMeter } from '../utils/speed'
import { getUploadConcurrency, subscribeTransferSettings } from '../p2p/transferControl'
import {
  clearUploadFiles,
  clearUploadMeta,
  deleteUploadFile,
  getUploadFile,
  putUploadFile,
  readUploadMeta,
  writeUploadMeta,
  type PersistedUploadTask,
} from './uploadPersistence'
import i18n from '../i18n'

export type UploadStatus = 'queued' | 'uploading' | 'done' | 'error' | 'canceled'

export interface UploadTask {
  id: string
  file: File
  destination: string
  path: string
  name: string
  size: number
  type: string
  lastModified: number
  progress: number
  /** 已上传字节数。 */
  loaded: number
  /** 估算速度（字节/秒）。 */
  speed: number
  status: UploadStatus
  error?: string
  /** 断点续传时的起始百分比（>0 时界面显示续传提示）。 */
  resumedFrom?: number
}

interface UploadState {
  tasks: UploadTask[]
  addFiles: (files: File[], destination: string, overwrite?: boolean) => Promise<void>
  start: (id: string) => void
  cancel: (id: string) => void
  retry: (id: string) => void
  remove: (id: string) => void
  clearFinished: () => void
  /** 传输设置变化后唤醒队列（例如调高并发数、刷新页面恢复任务后）。 */
  wake: () => void
  reset: () => void
}

const controllers = new Map<string, AbortController>()
let sequence = 0
let uploadsReady: Promise<void> = Promise.resolve()

function nextId(): string {
  sequence += 1
  return `upload-${Date.now()}-${sequence}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

function placeholderFile(name: string, type: string): File {
  try {
    return new File([], name, { type })
  } catch {
    return new Blob([], { type }) as File
  }
}

function toPersisted(task: UploadTask): PersistedUploadTask {
  return {
    id: task.id,
    destination: task.destination,
    path: task.path,
    name: task.name,
    progress: task.progress,
    size: task.size,
    type: task.type,
    lastModified: task.lastModified,
    status: task.status,
    error: task.error,
  }
}

export const useUploadStore = create<UploadState>((set, get) => {
  const pump = () => {
    const state = get()
    const active = state.tasks.filter((task) => task.status === 'uploading').length
    if (active >= getUploadConcurrency()) return
    const next = state.tasks.find((task) => task.status === 'queued')
    if (!next) return
    state.start(next.id)
    pump()
  }

  return {
    tasks: [],

    addFiles: async (files, destination, overwrite = false) => {
      await uploadsReady
      const queued: UploadTask[] = []
      for (const file of files) {
        const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath
        const rawTarget = relative
          ? joinPath(destination, relative)
          : joinPath(destination, file.name)
        const path = overwrite ? rawTarget : await uniquePath(rawTarget)
        queued.push({
          id: nextId(),
          file,
          destination,
          path,
          name: file.name,
          size: file.size,
          type: file.type || '',
          lastModified: file.lastModified || Date.now(),
          progress: 0,
          loaded: 0,
          speed: 0,
          status: 'queued',
        })
      }
      if (!queued.length) return
      // 先写入 IndexedDB 再入队，刷新页面后仍能恢复文件继续上传。
      await Promise.allSettled(queued.map((task) => putUploadFile(task.id, task.file)))
      set((state) => ({ tasks: [...state.tasks, ...queued] }))
      pump()
    },

    start: (id) => {
      const task = get().tasks.find((item) => item.id === id)
      if (!task || task.status !== 'queued') return

      const controller = new AbortController()
      controllers.set(id, controller)
      const speedMeter = createSpeedMeter()
      let lastNativePercent = 0
      notifyAndroidUploadProgress(id, task.name, 0, true)
      set((state) => ({
        tasks: state.tasks.map((item) =>
          item.id === id
            ? {
                ...item,
                status: 'uploading',
                progress: 0,
                loaded: 0,
                speed: 0,
                error: undefined,
                resumedFrom: undefined,
              }
            : item,
        ),
      }))

      void putFile(
        task.path,
        task.file,
        (progress) => {
          const safePercent = Math.max(0, Math.min(99, Math.round(progress.percent)))
          if (safePercent !== lastNativePercent) {
            lastNativePercent = safePercent
            notifyAndroidUploadProgress(id, task.name, safePercent, true)
          }
          const loaded = Math.max(
            0,
            Math.min(
              task.size,
              Number.isFinite(progress.loaded)
                ? progress.loaded
                : (task.size * progress.percent) / 100,
            ),
          )
          const speed = speedMeter.update(loaded)
          set((state) => ({
            tasks: state.tasks.map((item) =>
              item.id === id
                ? {
                    ...item,
                    progress: progress.percent,
                    loaded,
                    speed,
                    resumedFrom:
                      progress.resumed && progress.percent > 0
                        ? progress.percent
                        : item.resumedFrom,
                  }
                : item,
            ),
          }))
        },
        controller.signal,
      )
        .then(() => {
          set((state) => ({
            tasks: state.tasks.map((item) =>
              item.id === id
                ? {
                    ...item,
                    status: 'done',
                    progress: 100,
                    loaded: task.size,
                    speed: 0,
                    error: undefined,
                  }
                : item,
            ),
          }))
          const folder = dirname(task.path)
          notifyAndroidUploadFinished(id, task.name, true, i18n.t('已上传到 {{folder}}', { folder }), folder)
          // 已上传完成，释放 IndexedDB 中保存的文件内容。
          void deleteUploadFile(id)
          invalidateDirs([task.destination, dirname(task.path)])
          void queryClient.invalidateQueries({ queryKey: ['quota'] })
        })
        .catch((error: unknown) => {
          const canceled = isAbort(error)
          if (canceled) {
            notifyAndroidUploadCancel(id)
          } else {
            notifyAndroidUploadFinished(
              id,
              task.name,
              false,
              errorMessage(error),
              dirname(task.path),
            )
          }
          set((state) => ({
            tasks: state.tasks.map((item) =>
              item.id === id
                ? {
                    ...item,
                    status: canceled ? 'canceled' : 'error',
                    speed: 0,
                    error: canceled ? undefined : errorMessage(error),
                  }
                : item,
            ),
          }))
        })
        .finally(() => {
          controllers.delete(id)
          pump()
        })
    },

    cancel: (id) => {
      const task = get().tasks.find((item) => item.id === id)
      if (!task) return
      notifyAndroidUploadCancel(id)
      if (task.status === 'uploading') {
        controllers.get(id)?.abort()
      } else if (task.status === 'queued') {
        set((state) => ({
          tasks: state.tasks.map((item) =>
            item.id === id ? { ...item, status: 'canceled' } : item,
          ),
        }))
      }
    },

    retry: (id) => {
      notifyAndroidUploadCancel(id)
      set((state) => ({
        tasks: state.tasks.map((item) =>
          item.id === id
            ? { ...item, status: 'queued', progress: 0, loaded: 0, speed: 0, error: undefined }
            : item,
        ),
      }))
      pump()
    },

    remove: (id) => {
      notifyAndroidUploadCancel(id)
      controllers.get(id)?.abort()
      controllers.delete(id)
      void deleteUploadFile(id)
      set((state) => ({ tasks: state.tasks.filter((item) => item.id !== id) }))
      pump()
    },

    clearFinished: () => {
      const removed = get().tasks.filter(
        (task) => task.status !== 'queued' && task.status !== 'uploading',
      )
      for (const task of removed) {
        notifyAndroidUploadCancel(task.id)
        void deleteUploadFile(task.id)
      }
      set((state) => ({
        tasks: state.tasks.filter(
          (task) => task.status === 'queued' || task.status === 'uploading',
        ),
      }))
    },

    wake: () => {
      pump()
    },

    // 切换账号时清空：任务里带着上一个用户的文件对象和目标路径。
    reset: () => {
      for (const task of get().tasks) notifyAndroidUploadCancel(task.id)
      for (const controller of controllers.values()) controller.abort()
      controllers.clear()
      set({ tasks: [] })
      clearUploadMeta()
      void clearUploadFiles()
    },
  }
})

if (typeof window !== 'undefined') {
  // 通知栏上传进度上的「取消」按钮：原生层回调这里中止对应任务。
  window.__dragonUploadCancel = (requestId) => {
    useUploadStore.getState().cancel(requestId)
  }
}

// 从 IndexedDB + localStorage 恢复上传队列。
uploadsReady = (async () => {
  const meta = readUploadMeta()
  if (!meta.length) return
  const restored: UploadTask[] = []
  for (const row of meta) {
    if (!row || typeof row.id !== 'string' || !row.id) continue
    if (typeof row.path !== 'string' || !row.path || typeof row.name !== 'string') continue
    const status = row.status as UploadStatus
    if (status === 'uploading') notifyAndroidUploadCancel(row.id)
    const size = Math.max(0, Number(row.size) || 0)
    const type = String(row.type || '')
    const lastModified = Number(row.lastModified) || Date.now()
    if (status === 'done') {
      restored.push({
        id: row.id,
        file: placeholderFile(row.name, type),
        destination: row.destination || '/',
        path: row.path,
        name: row.name,
        size,
        type,
        lastModified,
        progress: 100,
        loaded: size,
        speed: 0,
        status: 'done',
      })
      continue
    }
    const blob = await getUploadFile(row.id)
    if (!blob) continue
    const file = new File([blob], row.name, { type, lastModified })
    const nextStatus: UploadStatus =
      status === 'uploading' || status === 'queued' || status === 'error' || status === 'canceled'
        ? status === 'uploading'
          ? 'queued'
          : status
        : 'queued'
    const restoredSize = size || file.size
    restored.push({
      id: row.id,
      file,
      destination: row.destination || '/',
      path: row.path,
      name: row.name,
      size: restoredSize,
      type,
      lastModified,
      progress: nextStatus === 'queued' ? 0 : Math.max(0, Math.min(100, Number(row.progress) || 0)),
      loaded: nextStatus === 'queued' ? 0 : Math.round((restoredSize * (Number(row.progress) || 0)) / 100),
      speed: 0,
      status: nextStatus,
      error: typeof row.error === 'string' ? row.error : undefined,
    })
  }
  if (restored.length) {
    useUploadStore.setState({ tasks: restored })
    useUploadStore.getState().wake()
  } else {
    writeUploadMeta([])
  }
})()

useUploadStore.subscribe((state) => {
  writeUploadMeta(state.tasks.map(toPersisted))
})

subscribeTransferSettings(() => {
  useUploadStore.getState().wake()
})
