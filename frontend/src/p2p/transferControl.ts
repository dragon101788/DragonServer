import i18n from '../i18n'
/**
 * P2P 传输控制：全局限速（令牌/排队）与上传并发数设置。
 * 设置保存在 localStorage，供设备互联面板与传输层共享。
 */

export const RATE_LIMIT_KEY = 'dragon.p2p.rateLimitKB'
export const UPLOAD_CONCURRENCY_KEY = 'dragon.p2p.uploadConcurrency'
export const DEFAULT_UPLOAD_CONCURRENCY = 2
export const MAX_UPLOAD_CONCURRENCY = 6

type Listener = () => void
const listeners = new Set<Listener>()

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      /* 监听器异常不影响设置读取 */
    }
  }
}

function readStorage(key: string): string {
  try {
    return localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* 隐私模式等存储不可用时仅本次会话生效 */
  }
}

/** 传输限速（KB/s），0 表示不限速。 */
export function getP2PRateLimitKB(): number {
  const raw = Number(readStorage(RATE_LIMIT_KEY))
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return Math.min(1024 * 1024, Math.round(raw))
}

export function setP2PRateLimitKB(value: number): void {
  const next = Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  writeStorage(RATE_LIMIT_KEY, String(next))
  notify()
}

export function getUploadConcurrency(): number {
  const raw = Number(readStorage(UPLOAD_CONCURRENCY_KEY))
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_UPLOAD_CONCURRENCY
  return Math.min(MAX_UPLOAD_CONCURRENCY, Math.max(1, Math.round(raw)))
}

export function setUploadConcurrency(value: number): void {
  const raw = Number.isFinite(value) ? Math.round(value) : DEFAULT_UPLOAD_CONCURRENCY
  const next = Math.min(MAX_UPLOAD_CONCURRENCY, Math.max(1, raw))
  writeStorage(UPLOAD_CONCURRENCY_KEY, String(next))
  notify()
}

export function subscribeTransferSettings(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function abortError(): DOMException {
  return new DOMException(i18n.t('传输已取消'), 'AbortError')
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

let throttleChain: Promise<void> = Promise.resolve()

/**
 * 按全局限速等待本次传输占用的时间片。多个并发传输按 FIFO 共享同一带宽上限，
 * 修改限速设置后对后续分块立即生效；signal 中止时抛出 AbortError。
 */
export async function throttleP2P(bytes: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw abortError()
  const kb = getP2PRateLimitKB()
  if (kb <= 0 || bytes <= 0) return
  const duration = (bytes / (kb * 1024)) * 1000
  const previous = throttleChain
  let release!: () => void
  throttleChain = new Promise<void>((resolve) => {
    release = resolve
  })
  try {
    await previous
    if (signal?.aborted) throw abortError()
    await sleepAbortable(duration, signal)
  } finally {
    release()
  }
}
