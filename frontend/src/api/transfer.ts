import {
  deviceBaseUrl,
  deviceRawUrl,
  deviceMove,
  deviceReadChunk,
  deviceRemove,
  deviceWriteChunk,
  isDesktopLocalDevice,
  isDevicePath,
  toNativePath,
} from './device'
import { getStoredToken } from './token'
import { isRemotePath, remoteMove, remoteReadRange, remoteRemove, remoteWriteChunk } from './remote'
import { CHUNK_BYTES } from '../p2p/protocol'
import { joinPath, listDirectory, mkdir, remove, webdavUrl } from './webdav'
import i18n from '../i18n'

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
  if (signal?.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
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
    throw new Error(i18n.t('服务器不支持分段传输（HTTP {{status}}）', { status: response.status }))
  }
  return response.blob()
}

async function fetchDeviceRange(
  source: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Blob> {
  if (isDesktopLocalDevice()) {
    if (signal?.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
    const bytes = await deviceReadChunk(source, start, end - start + 1)
    const buffer = new ArrayBuffer(bytes.byteLength)
    new Uint8Array(buffer).set(bytes)
    return new Blob([buffer])
  }
  const response = await fetch(deviceRawUrl(source), {
    headers: { Range: `bytes=${start}-${end}` },
    signal,
  })
  if (response.status !== 206) {
    throw new Error(i18n.t('本机文件读取失败（HTTP {{status}}）', { status: response.status }))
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
    throw new Error(text || i18n.t('写入云盘失败（HTTP {{status}}）', { status: response.status }))
  }
}

async function putDeviceChunk(
  target: string,
  blob: Blob,
  start: number,
  signal?: AbortSignal,
): Promise<void> {
  if (isDesktopLocalDevice()) {
    if (signal?.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
    const bytes = new Uint8Array(await blob.arrayBuffer())
    await deviceWriteChunk(target, start, bytes)
    return
  }
  const base = deviceBaseUrl()
  if (!base) throw new Error(i18n.t('本机存储不可用'))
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
    throw new Error(text || i18n.t('写入手机失败（HTTP {{status}}）', { status: response.status }))
  }
}

async function fetchRange(
  source: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Blob> {
  if (isRemotePath(source)) {
    const expected = end - start + 1
    const bytes = await remoteReadRange(source, start, expected, signal)
    if (bytes.length !== expected) throw new Error(i18n.t('远程文件读取不完整'))
    const buffer = new ArrayBuffer(bytes.byteLength)
    new Uint8Array(buffer).set(bytes)
    return new Blob([buffer])
  }
  if (isDevicePath(source)) return fetchDeviceRange(source, start, end, signal)
  return fetchServerRange(source, start, end, signal)
}

async function putRemoteChunk(
  target: string,
  blob: Blob,
  start: number,
  signal?: AbortSignal,
): Promise<void> {
  if (blob.size === 0) {
    await remoteWriteChunk(target, start, new Uint8Array(0), signal)
    return
  }
  // 传输层按 4MB 搬运，隧道单次写入上限只有 512KB，这里再切片写入。
  for (let offset = 0; offset < blob.size; offset += CHUNK_BYTES) {
    if (signal?.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
    const end = Math.min(offset + CHUNK_BYTES, blob.size)
    const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer())
    await remoteWriteChunk(target, start + offset, bytes, signal)
  }
}

async function putChunk(
  target: string,
  blob: Blob,
  start: number,
  total: number,
  signal?: AbortSignal,
): Promise<void> {
  if (isRemotePath(target)) return putRemoteChunk(target, blob, start, signal)
  if (isDevicePath(target)) return putDeviceChunk(target, blob, start, signal)
  return putServerChunk(target, blob, start, total, signal)
}

async function copyFile(
  file: FileTask,
  onProgress: (loaded: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  // 写入 Windows 本机或远程设备时先写同目录临时文件，全部完成后再改名；取消或失败不留半成品。
  const atomicLocal = isDevicePath(file.target) && isDesktopLocalDevice()
  const atomicRemote = isRemotePath(file.target)
  const partPath = atomicLocal || atomicRemote
    ? `${file.target}.dragon-part-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    : file.target
  const writeTarget = partPath
  try {
    if (file.size === 0) {
      await putChunk(writeTarget, new Blob([]), 0, 0, signal)
    } else {
      let loaded = 0
      for (let start = 0; start < file.size; start += CHUNK) {
        if (signal?.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
        const end = Math.min(start + CHUNK, file.size)
        const blob = await fetchRange(file.source, start, end - 1, signal)
        await putChunk(writeTarget, blob, start, file.size, signal)
        loaded += end - start
        onProgress(loaded)
      }
    }
    if (atomicLocal) {
      await deviceMove(writeTarget, file.target)
    } else if (atomicRemote) {
      await remoteMove(writeTarget, file.target)
    }
  } catch (error) {
    if (atomicLocal) {
      await deviceRemove(writeTarget, true).catch(() => {})
    } else if (atomicRemote) {
      await remoteRemove(writeTarget, true).catch(() => {})
    }
    throw error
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
  const atomicDir =
    input.type === 'directory' && isDevicePath(input.target) && isDesktopLocalDevice()

  if (input.type === 'directory') {
    await collect(input.source, input.target, signal, dirs, files)
  } else {
    files.push({ source: input.source, target: input.target, size: input.size })
  }

  const total = files.reduce((sum, file) => sum + file.size, 0)
  let createdRoot = false
  try {
    for (const dir of dirs) {
      if (signal?.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
      await mkdir(dir)
      if (dir === input.target) createdRoot = true
    }

    let done = 0
    for (const file of files) {
      if (signal?.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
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
  } catch (error) {
    // 只有本次新建了目标目录才清理，避免误删已存在的目录。
    if (atomicDir && createdRoot) await deviceRemove(input.target, true).catch(() => {})
    throw error
  }

  onProgress({ done: total, total, percent: 100 })
  if (input.mode === 'cut') {
    await remove(input.source)
  }
}
