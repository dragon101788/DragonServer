import { create } from 'zustand'
import { basename, dirname, getEntry, joinPath, putFile } from '../api/webdav'
import { queryClient } from '../queryClient'

export type UploadStatus = 'queued' | 'uploading' | 'done' | 'error' | 'canceled'

export interface UploadTask {
  id: string
  file: File
  destination: string
  path: string
  name: string
  progress: number
  status: UploadStatus
  error?: string
}

interface UploadState {
  tasks: UploadTask[]
  addFiles: (files: File[], destination: string) => Promise<void>
  start: (id: string) => void
  cancel: (id: string) => void
  retry: (id: string) => void
  remove: (id: string) => void
  clearFinished: () => void
  reset: () => void
}

const MAX_ACTIVE = 2
const controllers = new Map<string, AbortController>()
let sequence = 0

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

async function uniquePath(target: string): Promise<string> {
  const existing = await getEntry(target).catch(() => null)
  if (!existing) return target

  const directory = dirname(target)
  const name = basename(target)
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ''

  for (let index = 1; index < 1000; index += 1) {
    const candidate = joinPath(directory, `${stem} (${index})${extension}`)
    const hit = await getEntry(candidate).catch(() => null)
    if (!hit) return candidate
  }

  throw new Error('同名文件过多，无法自动重命名')
}

export const useUploadStore = create<UploadState>((set, get) => {
  const pump = () => {
    const state = get()
    const active = state.tasks.filter((task) => task.status === 'uploading').length
    if (active >= MAX_ACTIVE) return
    const next = state.tasks.find((task) => task.status === 'queued')
    if (!next) return
    state.start(next.id)
    pump()
  }

  return {
    tasks: [],

    addFiles: async (files, destination) => {
      const queued: UploadTask[] = []
      for (const file of files) {
        const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath
        const rawTarget = relative
          ? joinPath(destination, relative)
          : joinPath(destination, file.name)
        const path = await uniquePath(rawTarget)
        queued.push({
          id: nextId(),
          file,
          destination,
          path,
          name: file.name,
          progress: 0,
          status: 'queued',
        })
      }
      if (!queued.length) return
      set((state) => ({ tasks: [...state.tasks, ...queued] }))
      pump()
    },

    start: (id) => {
      const task = get().tasks.find((item) => item.id === id)
      if (!task || task.status !== 'queued') return

      const controller = new AbortController()
      controllers.set(id, controller)
      set((state) => ({
        tasks: state.tasks.map((item) =>
          item.id === id
            ? { ...item, status: 'uploading', progress: 0, error: undefined }
            : item,
        ),
      }))

      void putFile(
        task.path,
        task.file,
        (progress) => {
          set((state) => ({
            tasks: state.tasks.map((item) =>
              item.id === id ? { ...item, progress: progress.percent } : item,
            ),
          }))
        },
        controller.signal,
      )
        .then(() => {
          set((state) => ({
            tasks: state.tasks.map((item) =>
              item.id === id
                ? { ...item, status: 'done', progress: 100, error: undefined }
                : item,
            ),
          }))
          void queryClient.invalidateQueries({ queryKey: ['dir', task.destination] })
          void queryClient.invalidateQueries({ queryKey: ['dir', dirname(task.path)] })
          void queryClient.invalidateQueries({ queryKey: ['quota'] })
        })
        .catch((error: unknown) => {
          const canceled = isAbort(error)
          set((state) => ({
            tasks: state.tasks.map((item) =>
              item.id === id
                ? {
                    ...item,
                    status: canceled ? 'canceled' : 'error',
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
      set((state) => ({
        tasks: state.tasks.map((item) =>
          item.id === id
            ? { ...item, status: 'queued', progress: 0, error: undefined }
            : item,
        ),
      }))
      pump()
    },

    remove: (id) => {
      controllers.get(id)?.abort()
      controllers.delete(id)
      set((state) => ({ tasks: state.tasks.filter((item) => item.id !== id) }))
      pump()
    },

    clearFinished: () => {
      set((state) => ({
        tasks: state.tasks.filter(
          (task) => task.status === 'queued' || task.status === 'uploading',
        ),
      }))
    },

    // 切换账号时清空：任务里带着上一个用户的文件对象和目标路径。
    reset: () => {
      for (const controller of controllers.values()) controller.abort()
      controllers.clear()
      set({ tasks: [] })
    },
  }
})
