import { create } from 'zustand'
import { login as loginRequest, loadSession, logout as logoutRequest } from '../api/account'
import { syncNativeAuth, type TokenPayload } from '../api/token'
import { queryClient } from '../queryClient'
import { setActiveCacheScope } from '../cache/dirCache'
import { useClipboardStore } from './clipboard'
import { useUploadStore } from './uploads'
import { useDownloadStore } from './downloads'
import { onWindowMessage, postWindowMessage } from '../utils/windowBus'

// 查询缓存按“路径”而不是“用户”做 key，切换账号时必须整体丢弃，
// 否则新用户会先看到上一个用户的目录树/配额等内容（staleTime 内还不会重新请求）。
// IndexedDB 里的目录清单/缩略图/小文件缓存键已带「服务器源|用户名」作用域，
// 各账号天然隔离，退出登录或切换账号时保留，避免隔天重登就把缩略图缓存清空。
function clearUserScopedCache() {
  void queryClient.cancelQueries()
  queryClient.clear()
  useUploadStore.getState().reset()
  useDownloadStore.getState().reset()
  useClipboardStore.getState().clear()
  try {
    // 兼容旧版键名，并清掉所有用户命名空间下的展开状态。
    const keys: string[] = []
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (key?.startsWith('dragon.treeExpanded')) keys.push(key)
    }
    for (const key of keys) localStorage.removeItem(key)
  } catch {
    /* 隐私模式/配额满时忽略 */
  }
}

interface AuthState {
  token: string | null
  username: string | null
  payload: TokenPayload | null
  ready: boolean
  hydrate: () => void
  login: (username: string, password: string) => Promise<void>
  logout: () => void
}

export const useAuthStore = create<AuthState>((set) => ({
  token: null,
  username: null,
  payload: null,
  ready: false,

  hydrate: () => {
    try {
      const session = loadSession()
      if (session?.token) syncNativeAuth(session.token)
      setActiveCacheScope(session?.payload.username ?? null)
      set({
        token: session?.token ?? null,
        username: session?.payload.username ?? null,
        payload: session?.payload ?? null,
        ready: true,
      })
    } catch (error) {
      // 本地存储/旧 token 异常时也要退出启动骨架，回到登录页，避免一直转圈。
      console.error('恢复登录态失败', error)
      set({ token: null, username: null, payload: null, ready: true })
    }
  },

  login: async (username, password) => {
    const result = await loginRequest(username, password)
    // 上一个账号的响应可能还在飞，先取消并清空，再写入新身份。
    clearUserScopedCache()
    setActiveCacheScope(result.payload.username)
    set({
      token: result.token,
      username: result.payload.username,
      payload: result.payload,
      ready: true,
    })
    // 多窗口：通知其它窗口同步登录态（它们从共享 localStorage 重新读取会话）。
    postWindowMessage({ type: 'auth' })
  },

  logout: () => {
    logoutRequest()
    clearUserScopedCache()
    setActiveCacheScope(null)
    set({ token: null, username: null, payload: null })
    postWindowMessage({ type: 'auth' })
  },
}))

if (typeof window !== 'undefined') {
  onWindowMessage((message) => {
    if (message.type !== 'auth') return
    const current = useAuthStore.getState()
    const session = loadSession()
    const nextToken = session?.token ?? null
    if (nextToken === current.token) return
    clearUserScopedCache()
    syncNativeAuth(nextToken)
    setActiveCacheScope(session?.payload.username ?? null)
    useAuthStore.setState({
      token: session?.token ?? null,
      username: session?.payload.username ?? null,
      payload: session?.payload ?? null,
      ready: true,
    })
  })
}
