import { deviceBaseUrl, deviceRawUrl, isDevicePath, toNativePath } from './device'
import { getStoredToken } from './token'
import { joinPath, listDirectory, mkdir, remove, webdavUrl } from './webdav'

/**
 * 云盘 <-> 手机 的跨端传输。
 *
 * 两个后端都支持 Range，按 4MB 分块搬运，内存占用与文件大小无关。
 * 目录先递归建目录，再逐个文件传输；剪切会在全部成功后删除源。
 */

const CHUNK = 4 * 1024 * 1024

export interface TransferInput {
  source: string
  target: string
  mode: 'copy' | 'cut'
  type: 'file' | 'directory'
  size: number
}

export interface TransferProgress {
  /** 已传输字节数 */
  done: number
  /** 总字节数（未知时为 0） */
  total: number
  percent: number
}

interface FileTask {
  source: string
  target: string
  size: number
}

async function collect(
  source: string,
  target: string,
  signal: AbortSignal | undefined,
  dirs: string[],
  files: FileTask[],
): Promise<void> {
  if (signal?.aborted) throw new DOMException('传输已取消', 'AbortError')
  const listing = await listDirectory(source, signal)
  dirs.push(target)
  for (const entry of listing.entries) {
    const childTarget = joinPath(target, entry.name)
    if (entry.type === 'directory') {
      await collect(entry.path, childTarget, signal, dirs, files)
    } else {
      files.push({ source: entry.path, target: childTarget, size: entry.size })
    }
  }
}

function authHeaders(): Record<string, string> {
  const token = getStoredToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

async function fetchServerRange(
  source: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await fetch(webdavUrl(source), {
    headers: { ...authHeaders(), Range: `bytes=${start}-${end}` },
    signal,
  })
  if (response.status !== 206) {
    throw new Error(`服务器不支持分段传输（HTTP ${response.status}）`)
  }
  return response.blob()
}

async function fetchDeviceRange(
  source: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await fetch(deviceRawUrl(source), {
    headers: { Range: `bytes=${start}-${end}` },
    signal,
  })
  if (response.status !== 206) {
    throw new Error(`本机文件读取失败（HTTP ${response.status}）`)
  }
  return response.blob()
}

async function putServerChunk(
  target: string,
  blob: Blob,
  start: number,
  total: number,
  signal?: AbortSignal,
): Promise<void> {
  const headers: Record<string, string> = {
    ...authHeaders(),
    'Content-Type': 'application/octet-stream',
  }
  if (total > 0) {
    headers['Content-Range'] = `bytes ${start}-${start + blob.size - 1}/${total}`
  }
  const response = await fetch(webdavUrl(target), {
    method: 'PUT',
    headers,
    body: blob,
    signal,
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(text || `写入云盘失败（HTTP ${response.status}）`)
  }
}

async function putDeviceChunk(
  target: string,
  blob: Blob,
  start: number,
  signal?: AbortSignal,
): Promise<void> {
  const base = deviceBaseUrl()
  if (!base) throw new Error('本机存储不可用')
  const response = await fetch(
    `${base}/upload?path=${encodeURIComponent(toNativePath(target))}&offset=${start}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: blob,
      signal,
    },
  )
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(text || `写入手机失败（HTTP ${response.status}）`)
  }
}

async function copyFile(
  file: FileTask,
  onProgress: (loaded: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const toDevice = isDevicePath(file.target)
  if (file.size === 0) {
    if (toDevice) await putDeviceChunk(file.target, new Blob([]), 0, signal)
    else await putServerChunk(file.target, new Blob([]), 0, 0, signal)
    return
  }

  let loaded = 0
  for (let start = 0; start < file.size; start += CHUNK) {
    if (signal?.aborted) throw new DOMException('传输已取消', 'AbortError')
    const end = Math.min(start + CHUNK, file.size)
    if (toDevice) {
      const blob = await fetchServerRange(file.source, start, end - 1, signal)
      await putDeviceChunk(file.target, blob, start, signal)
    } else {
      const blob = await fetchDeviceRange(file.source, start, end - 1, signal)
      await putServerChunk(file.target, blob, start, file.size, signal)
    }
    loaded += end - start
    onProgress(loaded)
  }
}

/**
 * 传输单个文件或目录。target 必须是最终路径（调用方先用 uniquePath 处理重名）。
 */
export async function transferEntry(
  input: TransferInput,
  onProgress: (progress: TransferProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const dirs: string[] = []
  const files: FileTask[] = []

  if (input.type === 'directory') {
    await collect(input.source, input.target, signal, dirs, files)
  } else {
    files.push({ source: input.source, target: input.target, size: input.size })
  }

  const total = files.reduce((sum, file) => sum + file.size, 0)
  for (const dir of dirs) {
    if (signal?.aborted) throw new DOMException('传输已取消', 'AbortError')
    await mkdir(dir)
  }

  let done = 0
  for (const file of files) {
    if (signal?.aborted) throw new DOMException('传输已取消', 'AbortError')
    await copyFile(
      file,
      (loaded) => {
        const current = done + loaded
        onProgress({
          done: current,
          total,
          percent: total > 0 ? Math.min(99, Math.round((current / total) * 100)) : 0,
        })
      },
      signal,
    )
    done += file.size
  }

  onProgress({ done: total, total, percent: 100 })
  if (input.mode === 'cut') {
    await remove(input.source)
  }
}
