import { create } from 'zustand'
import { canSaveBlobToDownloads, saveRemoteToDownloads } from '../api/androidDownload'
import { remoteStream } from '../api/remote'
import type { Entry } from '../api/types'

export type DownloadStatus = 'queued' | 'downloading' | 'done' | 'error' | 'canceled'

export interface DownloadTask {
  id: string
  path: string
  name: string
  loaded: number
  total: number
  percent: number
  /** 估算速度（字节/秒）。 */
  speed: number
  status: DownloadStatus
  location?: string
  error?: string
}

interface DownloadState {
  tasks: DownloadTask[]
  add: (entry: Pick<Entry, 'path' | 'name' | 'size'>) => void
  cancel: (id: string) => void
  retry: (id: string) => void
  remove: (id: string) => void
  clearFinished: () => void
  wake: () => void
  reset: () => void
}

const MAX_ACTIVE_DOWNLOADS = 2
const controllers = new Map<string, AbortController>()
const samples = new Map<string, { at: number; loaded: number }>()
let sequence = 0

function nextId(): string {
  sequence += 1
  return `download-${Date.now()}-${sequence}`
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 浏览器/桌面端远程下载：分块读取后落成 Blob 再触发保存。 */
async function downloadRemoteToBrowser(
  path: string,
  name: string,
  onProgress: (loaded: number, total: number) => void,
  signal: AbortSignal,
): Promise<string> {
  const chunks: Uint8Array[] = []
  await remoteStream(
    path,
    (bytes) => {
      chunks.push(bytes)
    },
    { signal, onProgress },
  )
  const total = chunks.reduce((sum, item) => sum + item.length, 0)
  const merged = new Uint8Array(total)
  let cursor = 0
  for (const chunk of chunks) {
    merged.set(chunk, cursor)
    cursor += chunk.length
  }
  const blob = new Blob([merged], { type: 'application/octet-stream' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
  return '浏览器下载目录'
}

export const useDownloadStore = create<DownloadState>((set, get) => {
  const updateTask = (id: string, patch: Partial<DownloadTask>) => {
    set((state) => ({
      tasks: state.tasks.map((task) => (task.id === id ? { ...task, ...patch } : task)),
    }))
  }

  const start = (id: string) => {
    const task = get().tasks.find((item) => item.id === id)
    if (!task || task.status !== 'queued') return

    const controller = new AbortController()
    controllers.set(id, controller)
    samples.set(id, { at: Date.now(), loaded: 0 })
    updateTask(id, { status: 'downloading', loaded: 0, percent: 0, speed: 0, error: undefined })

    const onProgress = (loaded: number, total: number) => {
      const now = Date.now()
      const sample = samples.get(id) || { at: now, loaded: 0 }
      let speed = get().tasks.find((item) => item.id === id)?.speed ?? 0
      const elapsed = now - sample.at
      if (elapsed >= 250) {
        speed = Math.max(0, Math.round(((loaded - sample.loaded) / elapsed) * 1000))
        samples.set(id, { at: now, loaded })
      }
      updateTask(id, {
        loaded,
        total: total || get().tasks.find((item) => item.id === id)?.total || 0,
        percent: total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0,
        speed,
      })
    }

    const run = async (): Promise<string> => {
      if (canSaveBlobToDownloads()) {
        await saveRemoteToDownloads(task.path, task.name, {
          signal: controller.signal,
          onProgressBytes: onProgress,
        })
        return `Download/${task.name}`
      }
      return downloadRemoteToBrowser(task.path, task.name, onProgress, controller.signal)
    }

    void run()
      .then((location) => {
        const current = get().tasks.find((item) => item.id === id)
        if (!current || current.status !== 'downloading') return
        updateTask(id, {
          status: 'done',
          loaded: current.total || current.loaded,
          percent: 100,
          speed: 0,
          location,
        })
      })
      .catch((error: unknown) => {
        const current = get().tasks.find((item) => item.id === id)
        if (!current) return
        if (isAbort(error) || controller.signal.aborted) {
          updateTask(id, { status: 'canceled', speed: 0 })
          return
        }
        updateTask(id, { status: 'error', speed: 0, error: errorMessage(error) })
      })
      .finally(() => {
        controllers.delete(id)
        samples.delete(id)
        pump()
      })
  }

  const pump = () => {
    const state = get()
    const active = state.tasks.filter((task) => task.status === 'downloading').length
    if (active >= MAX_ACTIVE_DOWNLOADS) return
    const next = state.tasks.find((task) => task.status === 'queued')
    if (!next) return
    start(next.id)
    pump()
  }

  return {
    tasks: [],

    add: (entry) => {
      const id = nextId()
      const total = Math.max(0, Number(entry.size) || 0)
      set((state) => ({
        tasks: [
          ...state.tasks,
          {
            id,
            path: entry.path,
            name: entry.name,
            loaded: 0,
            total,
            percent: 0,
            speed: 0,
            status: 'queued',
          },
        ],
      }))
      pump()
    },

    cancel: (id) => {
      const task = get().tasks.find((item) => item.id === id)
      if (!task) return
      if (task.status === 'downloading') {
        controllers.get(id)?.abort()
      } else if (task.status === 'queued') {
        updateTask(id, { status: 'canceled' })
      }
    },

    retry: (id) => {
      updateTask(id, {
        status: 'queued',
        loaded: 0,
        percent: 0,
        speed: 0,
        error: undefined,
        location: undefined,
      })
      pump()
    },

    remove: (id) => {
      controllers.get(id)?.abort()
      controllers.delete(id)
      samples.delete(id)
      set((state) => ({ tasks: state.tasks.filter((task) => task.id !== id) }))
      pump()
    },

    clearFinished: () => {
      set((state) => ({
        tasks: state.tasks.filter(
          (task) => task.status === 'queued' || task.status === 'downloading',
        ),
      }))
    },

    wake: () => {
      pump()
    },

    reset: () => {
      for (const controller of controllers.values()) controller.abort()
      controllers.clear()
      samples.clear()
      set({ tasks: [] })
    },
  }
})
