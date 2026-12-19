import { getStoredToken } from './token'
import i18n from '../i18n'

declare global {
  interface Window {
    __DRAGON_API_BASE__?: string
    __DRAGON_PUBLIC_URL__?: string
  }
}

function bridgeString(method: 'getApiBaseUrl' | 'getPublicUrl'): string | undefined {
  try {
    const bridge = window.DragonAndroid ?? window.dragonDesktop
    const value = bridge?.[method]?.()
    return typeof value === 'string' && value ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * 安卓客户端把前端打包在 APK 里（https://localhost），云盘 API 在另一个源：
 * 由原生桥提供 API 根地址。浏览器/DragonClient 走同源，保持空字符串。
 *
 * 模块初始化时原生桥可能还没注入，这里做成惰性解析；安卓端读取很快就稳定。
 */
let apiBaseValue = window.__DRAGON_API_BASE__ ?? ''

export function ensureApiBase(): string {
  if (!apiBaseValue) {
    apiBaseValue = bridgeString('getApiBaseUrl') ?? ''
  }
  return apiBaseValue
}

/** 配置的云盘站点地址，用于分享链接等需要对外展示的 URL。 */
export function publicBaseUrl(): string {
  return (
    window.__DRAGON_PUBLIC_URL__ ??
    bridgeString('getPublicUrl') ??
    `${window.location.origin}/files/`
  )
}

/** 云盘所在的源：打包模式下是配置的服务器，同源模式下是当前页面。 */
export function serverOrigin(): string {
  return ensureApiBase() || window.location.origin
}

/** 是否运行在“前端打包进 APK”的客户端。 */
export function isBundledApp(): boolean {
  return Boolean(ensureApiBase())
}

export class ApiError extends Error {
  status: number
  detail: unknown

  constructor(status: number, message: string, detail?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError
}

export interface ApiFetchOptions {
  timeoutMs?: number
}

export async function apiFetch(
  path: string,
  init: RequestInit = {},
  options: ApiFetchOptions = {},
): Promise<Response> {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000)
  // 调用方（react-query 等）传入的 signal 也要接进来，否则超时 controller 永远不会中止请求。
  const external = init.signal
  if (external) {
    if (external.aborted) controller.abort()
    else external.addEventListener('abort', () => controller.abort(), { once: true })
  }

  const headers = new Headers(init.headers)
  const token = getStoredToken()
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  if (
    init.body != null &&
    !(init.body instanceof FormData) &&
    !headers.has('Content-Type')
  ) {
    headers.set('Content-Type', 'application/json')
  }

  try {
    const response = await fetch(`${ensureApiBase()}${path}`, {
      ...init,
      headers,
      credentials: 'include',
      signal: controller.signal,
    })

    if (!response.ok) {
      // 条件请求命中（ETag 未变化）返回 304，交由调用方复用本地缓存。
      if (response.status === 304) return response
      const text = await response.text().catch(() => '')
      let detail: unknown = text
      try {
        detail = text ? JSON.parse(text) : undefined
      } catch {
        /* 保留纯文本错误 */
      }
      const detailMessage =
        detail && typeof detail === 'object' && 'detail' in detail
          ? String((detail as { detail: unknown }).detail)
          : ''
      throw new ApiError(
        response.status,
        detailMessage || text || i18n.t('请求失败（HTTP {{status}}）', { status: response.status }),
        detail,
      )
    }

    return response
  } finally {
    window.clearTimeout(timeout)
  }
}

export async function apiJson<T>(
  path: string,
  init: RequestInit = {},
  options?: ApiFetchOptions,
): Promise<T> {
  const response = await apiFetch(path, init, options)
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}
