import i18n from '../i18n'
/**
 * Android 客户端下载落盘：通过原生桥把文件保存到系统 Download 目录。
 *
 * - 云盘文件：把带鉴权的直链交给原生流式下载，不占用 WebView 内存。
 * - 远程设备文件：数据只在 P2P 隧道里，由前端分块读取后经桥写入原生文件流。
 */

import { message } from 'antd'
import { bytesToBase64 } from '../p2p/protocol'
import { remoteStream } from './remote'

interface PendingUrlDownload {
  onProgress?: (percent: number) => void
  resolve: (location: string) => void
  reject: (error: Error) => void
}

const pendingUrl = new Map<string, PendingUrlDownload>()
/** 正在下载的远程任务取消句柄（requestId → 中止函数），供通知栏「取消」按钮回调。 */
const nativeCancelHandlers = new Map<string, () => void>()
/** 单次传给原生桥的原始字节上限（base64 后约 350KB）。 */
const BRIDGE_CHUNK_BYTES = 256 * 1024
let callbacksInstalled = false
let sequence = 0

function nextRequestId(): string {
  sequence += 1
  return `dl-${Date.now()}-${sequence}`
}

function installCallbacks(): void {
  if (callbacksInstalled) return
  callbacksInstalled = true
  window.__dragonDownloadProgress = (requestId, percent) => {
    const item = pendingUrl.get(requestId)
    if (!item) return
    const value = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)))
    item.onProgress?.(value)
  }
  window.__dragonDownloadResult = (requestId, ok, detail) => {
    const item = pendingUrl.get(requestId)
    if (!item) return
    pendingUrl.delete(requestId)
    if (ok) item.resolve(detail || '')
    else item.reject(new Error(detail || i18n.t('下载失败')))
  }
  window.__dragonDownloadCancel = (requestId) => {
    const handler = nativeCancelHandlers.get(requestId)
    if (handler) handler()
  }
}

export function canSaveUrlToDownloads(): boolean {
  return typeof window !== 'undefined' && typeof window.DragonAndroid?.saveUrlToDownloads === 'function'
}

export function canSaveBlobToDownloads(): boolean {
  if (typeof window === 'undefined') return false
  const bridge = window.DragonAndroid
  return (
    typeof bridge?.beginBlobDownload === 'function'
    && typeof bridge?.appendBlobDownload === 'function'
    && typeof bridge?.finishBlobDownload === 'function'
  )
}

export interface AndroidDownloadOptions {
  onProgress?: (percent: number) => void
  /** 精确字节进度（远程分块下载用）。 */
  onProgressBytes?: (loaded: number, total: number) => void
  signal?: AbortSignal
  /** 远程下载任务 id：同 id 重试时从原生缓存分片继续下载。 */
  resumeKey?: string
  /** 通知栏点击取消时回调（由调用方中止 AbortController）。 */
  onNativeCancel?: () => void
}

function notifyAndroidDownloadProgress(
  requestId: string,
  name: string,
  percent: number,
  cancellable = false,
): void {
  try {
    window.DragonAndroid?.showDownloadNotification?.(requestId, name, percent, cancellable)
  } catch {
    /* 通知失败不影响下载 */
  }
}

function notifyAndroidDownloadCancel(requestId: string): void {
  try {
    window.DragonAndroid?.cancelDownloadNotification?.(requestId)
  } catch {
    /* 通知失败不影响下载 */
  }
}

function notifyAndroidDownloadFinished(
  requestId: string,
  name: string,
  ok: boolean,
  detail: string,
): void {
  try {
    window.DragonAndroid?.finishDownloadNotification?.(requestId, name, ok, detail)
  } catch {
    /* 通知失败不影响下载 */
  }
}

/** 原生 URL 流式下载到 Download 目录；成功返回保存位置（如 Download/xxx）。 */
export function saveUrlToDownloads(
  url: string,
  fileName: string,
  mime = '',
  options: AndroidDownloadOptions = {},
): Promise<string> {
  const bridge = window.DragonAndroid
  if (!bridge?.saveUrlToDownloads) {
    return Promise.reject(new Error(i18n.t('当前客户端版本不支持保存下载')))
  }
  if (options.signal?.aborted) {
    return Promise.reject(new DOMException(i18n.t('下载已取消'), 'AbortError'))
  }
  installCallbacks()
  const requestId = options.resumeKey || nextRequestId()
  if (options.onNativeCancel) nativeCancelHandlers.set(requestId, options.onNativeCancel)
  const onAbort = () => {
    try {
      bridge.cancelUrlDownload?.(requestId)
    } catch {
      /* 忽略 */
    }
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const cleanup = () => {
    nativeCancelHandlers.delete(requestId)
    options.signal?.removeEventListener('abort', onAbort)
  }
  return new Promise<string>((resolve, reject) => {
    pendingUrl.set(requestId, {
      onProgress: (percent) => {
        options.onProgress?.(percent)
        notifyAndroidDownloadProgress(requestId, fileName, percent, true)
      },
      resolve: (location) => {
        cleanup()
        notifyAndroidDownloadFinished(requestId, fileName, true, location || `Download/${fileName}`)
        resolve(location)
      },
      reject: (error) => {
        cleanup()
        if (options.signal?.aborted) notifyAndroidDownloadCancel(requestId)
        else notifyAndroidDownloadFinished(requestId, fileName, false, error.message || i18n.t('下载失败'))
        reject(error)
      },
    })
    notifyAndroidDownloadProgress(requestId, fileName, 0, true)
    let started = false
    try {
      started = bridge.saveUrlToDownloads!(requestId, url, fileName, mime)
    } catch (error) {
      pendingUrl.delete(requestId)
      cleanup()
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    if (!started) {
      pendingUrl.delete(requestId)
      cleanup()
      reject(new Error(i18n.t('无法开始下载')))
    }
  })
}

/** 远程/隧道文件分块写入原生文件流，保存到 Download 目录。 */
export async function saveRemoteToDownloads(
  virtualPath: string,
  fileName: string,
  options: AndroidDownloadOptions = {},
): Promise<void> {
  const bridge = window.DragonAndroid
  if (!bridge?.beginBlobDownload || !bridge.appendBlobDownload || !bridge.finishBlobDownload) {
    throw new Error(i18n.t('当前客户端版本不支持保存下载'))
  }
  const requestId = options.resumeKey || nextRequestId()
  const resumableFn = bridge.beginBlobDownloadResumable
  const resumable = typeof resumableFn === 'function'
  let startOffset = 0
  if (resumableFn) {
    const offset = resumableFn.call(bridge, requestId, fileName, '')
    if (!Number.isFinite(offset) || offset < 0) {
      throw new Error(i18n.t('无法在 Download 目录创建文件'))
    }
    startOffset = Math.floor(offset)
  } else if (!bridge.beginBlobDownload(requestId, fileName, '')) {
    throw new Error(i18n.t('无法在 Download 目录创建文件'))
  }
  installCallbacks()
  if (options.onNativeCancel) nativeCancelHandlers.set(requestId, options.onNativeCancel)
  let finished = false
  let aborted = false
  let lastPercent = -1
  const report = (loaded: number, total: number) => {
    options.onProgressBytes?.(loaded, total)
    if (total > 0) {
      const percent = Math.min(100, Math.round((loaded / total) * 100))
      if (percent !== lastPercent) {
        lastPercent = percent
        options.onProgress?.(percent)
        notifyAndroidDownloadProgress(requestId, fileName, percent, true)
      }
    }
  }
  report(startOffset, 0)
  try {
    await remoteStream(
      virtualPath,
      (bytes) => {
        if (bytes.length === 0) return
        // 隧道单块 512KB，base64 后约 700KB；再切小一些，避免 JS 桥单次传参过大。
        for (let offset = 0; offset < bytes.length; offset += BRIDGE_CHUNK_BYTES) {
          if (options.signal?.aborted) throw new DOMException(i18n.t('传输已取消'), 'AbortError')
          const slice = bytes.subarray(offset, Math.min(offset + BRIDGE_CHUNK_BYTES, bytes.length))
          if (!window.DragonAndroid?.appendBlobDownload?.(requestId, bytesToBase64(slice))) {
            throw new Error(i18n.t('写入下载文件失败'))
          }
        }
      },
      {
        signal: options.signal,
        startOffset,
        onProgress: (loaded, total) => report(loaded, total),
      },
    )
    if (!bridge.finishBlobDownload(requestId)) {
      throw new Error(i18n.t('保存下载文件失败'))
    }
    finished = true
    lastPercent = 100
    options.onProgress?.(100)
    notifyAndroidDownloadFinished(requestId, fileName, true, `Download/${fileName}`)
  } catch (error) {
    aborted =
      options.signal?.aborted === true ||
      (error instanceof DOMException && error.name === 'AbortError')
    if (aborted) notifyAndroidDownloadCancel(requestId)
    else {
      notifyAndroidDownloadFinished(
        requestId,
        fileName,
        false,
        error instanceof Error ? error.message : i18n.t('下载失败'),
      )
    }
    throw error
  } finally {
    nativeCancelHandlers.delete(requestId)
    if (!finished) {
      try {
        if (aborted) bridge.cancelBlobDownload?.(requestId)
        else if (resumable) bridge.pauseBlobDownload?.(requestId)
        else bridge.cancelBlobDownload?.(requestId)
      } catch {
        /* 取消失败不影响错误提示 */
      }
    }
  }
}

/** 下载任务统一提示：开始显示进度，完成后替换为成功/失败提示。 */
export async function androidDownloadToDisk(
  name: string,
  task: (onProgress: (percent: number) => void) => Promise<unknown>,
): Promise<void> {
  const key = `dragon-download-${nextRequestId()}`
  let lastPercent = -1
  const showProgress = (percent: number) => {
    if (percent === lastPercent) return
    lastPercent = percent
    message.open({
      key,
      type: 'loading',
      content: i18n.t('正在下载到 Download：{{name}}（{{percent}}%）', { name, percent }),
      duration: 0,
    })
  }
  showProgress(0)
  try {
    await task(showProgress)
    message.open({ key, type: 'success', content: i18n.t('已保存到 Download：{{name}}', { name }), duration: 3 })
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    message.open({ key, type: 'error', content: i18n.t('下载失败：{{error}}', { error: text }), duration: 4 })
  }
}
