import { apiJson } from './http'
import {
  clearToken,
  getStoredToken,
  parseJwt,
  saveToken,
  type TokenPayload,
} from './token'

export interface LoginResult {
  token: string
  payload: TokenPayload
}

export async function login(username: string, password: string): Promise<LoginResult> {
  const data = await apiJson<{ access_token?: string }>('/api/verify', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  })

  if (!data.access_token) {
    throw new Error('登录失败：服务端没有返回 token')
  }

  const payload = parseJwt(data.access_token)
  if (!payload) {
    throw new Error('登录失败：token 无法解析')
  }

  saveToken(data.access_token)
  return { token: data.access_token, payload }
}

export async function fetchProfile(username: string): Promise<Record<string, unknown>> {
  return apiJson<Record<string, unknown>>(`/api/profile/${encodeURIComponent(username)}`)
}

export async function createShareToken(username: string, minutes: number): Promise<string> {
  const data = await apiJson<{ access_token?: string }>('/api/get-user-token', {
    method: 'POST',
    headers: { username },
    body: JSON.stringify({ username, expires: minutes }),
  })
  if (!data.access_token) {
    throw new Error('获取分享链接失败')
  }
  return data.access_token
}

function takeUrlToken(): string | null {
  const url = new URL(window.location.href)
  const token = url.searchParams.get('token')
  if (!token) return null
  url.searchParams.delete('token')
  window.history.replaceState(null, '', url.toString())
  return token
}

export function loadSession(): LoginResult | null {
  let urlToken: string | null = null
  try {
    urlToken = takeUrlToken()
  } catch {
    /* URL 解析失败时忽略 */
  }

  const token = urlToken || getStoredToken()
  if (!token) return null
  const payload = parseJwt(token)
  if (!payload || payload.exp * 1000 <= Date.now()) {
    clearToken()
    return null
  }

  // 兼容旧版只写入 localStorage 的 token：补写 cookie，缩略图/下载等 <img>/<a> 请求才能带上鉴权。
  // localStorage 不可用（隐私模式/配额满）时不能影响启动流程。
  try {
    saveToken(token)
  } catch {
    /* 仍可通过 Authorization 头访问 API */
  }
  return { token, payload }
}

export function logout(): void {
  clearToken()
}

export type { TokenPayload }
