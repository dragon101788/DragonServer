const TOKEN_KEY = 'dragon.token'
const LEGACY_TOKEN_KEY = 'token'

export interface TokenPayload {
  username: string
  exp: number
  [key: string]: unknown
}

export function parseJwt(token: string): TokenPayload | null {
  try {
    const part = token.split('.')[1]
    if (!part) return null
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=')
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as TokenPayload
    if (typeof payload.username !== 'string' || typeof payload.exp !== 'number') {
      return null
    }
    return payload
  } catch {
    return null
  }
}

function getCookie(name: string): string | null {
  const prefix = `${name}=`
  const item = document.cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
  return item ? decodeURIComponent(item.slice(prefix.length)) : null
}

export function getStoredToken(): string | null {
  return (
    localStorage.getItem(TOKEN_KEY) ||
    localStorage.getItem(LEGACY_TOKEN_KEY) ||
    getCookie('token')
  )
}

/**
 * 前端打包进 APK 时页面源是 https://localhost，云盘的图片/视频/下载属于跨站请求，
 * 需要把 JWT 同步到原生 CookieManager，使用云盘域名的 Cookie。
 */
export function syncNativeAuth(token: string | null): void {
  try {
    const bridge = window.DragonAndroid ?? window.dragonDesktop
    if (token) bridge?.syncAuthToken?.(token)
    else bridge?.clearAuthToken?.()
  } catch {
    /* 桥不可用时忽略（普通浏览器） */
  }
}

export function saveToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token)
  document.cookie = `token=${encodeURIComponent(token)}; path=/; SameSite=Lax`
  syncNativeAuth(token)
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY)
  localStorage.removeItem(LEGACY_TOKEN_KEY)
  document.cookie = 'token=; path=/; Max-Age=0; SameSite=Lax'
  syncNativeAuth(null)
}

export function loadPayload(): TokenPayload | null {
  const token = getStoredToken()
  if (!token) return null
  const payload = parseJwt(token)
  if (!payload || payload.exp * 1000 <= Date.now()) return null
  return payload
}
