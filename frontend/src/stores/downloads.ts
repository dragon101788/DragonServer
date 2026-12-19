import { create } from 'zustand'
import {
  canSaveBlobToDownloads,
  canSaveUrlToDownloads,
  saveRemoteToDownloads,
  saveUrlToDownloads,
} from '../api/androidDownload'
import { isRemotePath, remoteStream } from '../api/remote'
import { getStoredToken } from '../api/token'
import { webdavUrl } from '../api/webdav'
import { throttleP2P } from '../p2p/transferControl'
import type { Entry } from '../api/types'
import i18n from '../i18n'

export type DownloadStatus = 'queued' | 'downloading' | 'done' | 'error' | 'canceled'
export type DownloadKind = 'remote' | 'cloud'

export interface DownloadTask {
  id: string
  kind: DownloadKind
  path: string
  name: string
  loaded: number
  total: number
  percent: number
  /** 估算速度（字节/秒）。 */
  speed: number
  status: DownloadStatus
  /** 断点续传时的起始百分比（>0 时界面显示续传提示）。 */
  resumedFrom?: number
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
const STORAGE_KEY = 'dragon.downloads.v1'
const controllers = new Map<string, AbortController>()
const samples = new Map<string, { at: number; loaded: number }>()
/** 浏览器/桌面端远程下载的内存分片：网络中断后重试可从已下载偏移继续。 */
const partialBuffers = new Map<string, Uint8Array[]>()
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

/** 清理原生端该任务的下载分片/连接（Android 端）。 */
function discardNativePartial(task: DownloadTask): void {
  try {
    if (task.kind === 'cloud') window.DragonAndroid?.cancelUrlDownload?.(task.id)
    else window.DragonAndroid?.cancelBlobDownload?.(task.id)
  } catch {
    /* 原生桥不可用时忽略 */
  }
}

function loadPersistedTasks(): DownloadTask[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const tasks: DownloadTask[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const row = item as Partial<DownloadTask>
      if (typeof row.id !== 'string' || !row.id) continue
      if (typeof row.path !== 'string' || !row.path) continue
      if (typeof row.name !== 'string' || !row.name) continue
      const status: DownloadStatus =
        row.status === 'done' || row.status === 'canceled' || row.status === 'error'
          ? row.status
          : 'error'
      const interrupted = row.status === 'downloading' || row.status === 'queued'
      const total = Math.max(0, Number(row.total) || 0)
      const loaded = Math.max(0, Number(row.loaded) || 0)
      const kind: DownloadKind =
        row.kind === 'cloud' || row.kind === 'remote'
          ? row.kind
          : isRemotePath(row.path)
            ? 'remote'
            : 'cloud'
      tasks.push({
        id: row.id,
        kind,
        path: row.path,
        name: row.name,
        loaded: interrupted ? 0 : Math.min(loaded, total > 0 ? total : loaded),
        total,
        percent: interrupted
          ? 0
          : Math.max(0, Math.min(100, Math.round(Number(row.percent) || 0))),
        speed: 0,
        status,
        resumedFrom: undefined,
        location: typeof row.location === 'string' ? row.location : undefined,
        error: interrupted
          ? i18n.t('下载已中断，可点击重试')
          : typeof row.error === 'string'
            ? row.error
            : undefined,
      })
    }
    return tasks
  } catch {
    return []
  }
}

function persistTasks(tasks: DownloadTask[]): void {
  try {
    const rows = tasks.map((task) => ({
      id: task.id,
      kind: task.kind,
      path: task.path,
      name: task.name,
      loaded: task.loaded,
      total: task.total,
      percent: task.percent,
      speed: 0,
      status: task.status,
      location: task.location,
      error: task.error,
    }))
    localStorage.setItem(STORAGE_KEY, JSON.stringify(rows))
  } catch {
    /* 隐私模式等存储不可用时仅本次会话保留 */
  }
}

/** 把已收集的分片组装成 Blob 并触发浏览器保存。 */
function saveChunksAsFile(chunks: Uint8Array[], name: string): string {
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
  return i18n.t('浏览器下载目录')
}

/** 浏览器/桌面端远程下载：分块读取后落成 Blob 再触发保存；中断保留内存分片供续传。 */
async function downloadRemoteToBrowser(
  taskId: string,
  path: string,
  name: string,
  onProgress: (loaded: number, total: number) => void,
  signal: AbortSignal,
): Promise<string> {
  let chunks = partialBuffers.get(taskId)
  if (!chunks) {
    chunks = []
    partialBuffers.set(taskId, chunks)
  }
  const startOffset = chunks.reduce((sum, item) => sum + item.length, 0)
  await remoteStream(
    path,
    (bytes) => {
      chunks!.push(bytes)
    },
    { signal, onProgress, startOffset },
  )
  partialBuffers.delete(taskId)
  return saveChunksAsFile(chunks, name)
}

/** 云盘文件（浏览器端）：fetch 流式读取，支持限速、进度、取消与断点续传。 */
async function downloadCloudToBrowser(
  taskId: string,
  path: string,
  name: string,
  knownSize: number,
  onProgress: (loaded: number, total: number) => void,
  signal: AbortSignal,
): Promise<string> {
  let chunks = partialBuffers.get(taskId)
  if (!chunks) {
    chunks = []
    partialBuffers.set(taskId, chunks)
  }
  let startOffset = chunks.reduce((sum, item) => sum + item.length, 0)
  const headers: Record<string, string> = {}
  const token = getStoredToken()
  if (token) headers.Authorization = `Bearer ${token}`
  if (startOffset > 0) headers.Range = `bytes=${startOffset}-`
  const response = await fetch(webdavUrl(path), { headers, signal })
  if (!response.ok) throw new Error(i18n.t('下载失败（HTTP {{status}}）', { status: response.status }))
  if (startOffset > 0 && response.status !== 206) {
    // 服务器不支持 Range，无法从断点续传，只能从头开始。
    chunks = []
    partialBuffers.set(taskId, chunks)
    startOffset = 0
  }
  const contentLength = Number(response.headers.get('content-length') || 0)
  const total =
    response.status === 206 ? startOffset + contentLength : contentLength || knownSize
  onProgress(startOffset, total)
  if (response.body) {
    const reader = response.body.getReader()
    let loaded = startOffset
    for (;;) {
      if (signal.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
      const { done, value } = await reader.read()
      if (done) break
      if (!value || !value.length) continue
      await throttleP2P(value.length, signal)
      chunks.push(value)
      loaded += value.length
      onProgress(loaded, total)
    }
  } else {
    const buffer = new Uint8Array(await response.arrayBuffer())
    chunks.push(buffer)
    onProgress(startOffset + buffer.length, total)
  }
  partialBuffers.delete(taskId)
  return saveChunksAsFile(chunks, name)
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
    samples.set(id, { at: Date.now(), loaded: task.loaded })
    updateTask(id, { status: 'downloading', speed: 0, error: undefined })

    const onProgress = (loaded: number, total: number) => {
      const now = Date.now()
      const sample = samples.get(id) || { at: now, loaded: 0 }
      const current = get().tasks.find((item) => item.id === id)
      let speed = current?.speed ?? 0
      const elapsed = now - sample.at
      if (elapsed >= 250) {
        speed = Math.max(0, Math.round(((loaded - sample.loaded) / elapsed) * 1000))
        samples.set(id, { at: now, loaded })
      }
      updateTask(id, {
        loaded,
        total: total || current?.total || 0,
        percent: total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0,
        speed,
      })
    }

    const run = async (): Promise<string> => {
      if (task.kind === 'cloud') {
        if (canSaveUrlToDownloads()) {
          const location = await saveUrlToDownloads(webdavUrl(task.path), task.name, '', {
            resumeKey: task.id,
            onNativeCancel: () => get().cancel(id),
            onProgress: (percent) => {
              const current = get().tasks.find((item) => item.id === id)
              const total = current?.total || 0
              const loaded = total > 0 ? Math.round((total * percent) / 100) : percent
              onProgress(loaded, total)
            },
          })
          return location || `Download/${task.name}`
        }
        return downloadCloudToBrowser(
          id,
          task.path,
          task.name,
          task.total,
          onProgress,
          controller.signal,
        )
      }
      if (canSaveBlobToDownloads()) {
        await saveRemoteToDownloads(task.path, task.name, {
          signal: controller.signal,
          resumeKey: task.id,
          onProgressBytes: onProgress,
          onNativeCancel: () => get().cancel(id),
        })
        return `Download/${task.name}`
      }
      return downloadRemoteToBrowser(id, task.path, task.name, onProgress, controller.signal)
    }

    void run()
      .then((location) => {
        const current = get().tasks.find((item) => item.id === id)
        if (!current || current.status !== 'downloading') return
        partialBuffers.delete(id)
        updateTask(id, {
          status: 'done',
          loaded: current.total || current.loaded,
          percent: 100,
          speed: 0,
          resumedFrom: undefined,
          location,
        })
      })
      .catch((error: unknown) => {
        const current = get().tasks.find((item) => item.id === id)
        if (!current) return
        if (isAbort(error) || controller.signal.aborted) {
          partialBuffers.delete(id)
          discardNativePartial(task)
          updateTask(id, {
            status: 'canceled',
            speed: 0,
            loaded: 0,
            percent: 0,
            resumedFrom: undefined,
          })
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
    tasks: loadPersistedTasks(),

    add: (entry) => {
      const id = nextId()
      const total = Math.max(0, Number(entry.size) || 0)
      const kind: DownloadKind = isRemotePath(entry.path) ? 'remote' : 'cloud'
      set((state) => ({
        tasks: [
          ...state.tasks,
          {
            id,
            kind,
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
        discardNativePartial(task)
      } else if (task.status === 'queued') {
        updateTask(id, { status: 'canceled', speed: 0 })
      }
    },

    retry: (id) => {
      const task = get().tasks.find((item) => item.id === id)
      if (!task) return
      const resumedFrom =
        task.total > 0 && task.loaded > 0 && task.loaded < task.total
          ? Math.min(99, Math.round((task.loaded / task.total) * 100))
          : undefined
      updateTask(id, {
        status: 'queued',
        speed: 0,
        error: undefined,
        location: undefined,
        resumedFrom,
      })
      pump()
    },

    remove: (id) => {
      const task = get().tasks.find((item) => item.id === id)
      controllers.get(id)?.abort()
      controllers.delete(id)
      samples.delete(id)
      partialBuffers.delete(id)
      if (task) discardNativePartial(task)
      set((state) => ({ tasks: state.tasks.filter((item) => item.id !== id) }))
      pump()
    },

    clearFinished: () => {
      for (const task of get().tasks) {
        if (task.status === 'error' || task.status === 'canceled') {
          partialBuffers.delete(task.id)
          discardNativePartial(task)
        }
      }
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
      partialBuffers.clear()
      set({ tasks: [] })
      try {
        localStorage.removeItem(STORAGE_KEY)
      } catch {
        /* 忽略 */
      }
    },
  }
})

useDownloadStore.subscribe((state) => {
  persistTasks(state.tasks)
})
