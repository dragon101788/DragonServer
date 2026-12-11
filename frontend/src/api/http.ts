import { getStoredToken } from './token'

declare global {
  interface Window {
    __DRAGON_API_BASE__?: string
  }
}

export const API_BASE = window.__DRAGON_API_BASE__ || ''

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
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers,
      credentials: 'include',
      signal: init.signal ?? controller.signal,
    })

    if (!response.ok) {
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
        detailMessage || text || `请求失败（HTTP ${response.status}）`,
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
