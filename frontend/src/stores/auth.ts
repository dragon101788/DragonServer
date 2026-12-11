import { create } from 'zustand'
import { login as loginRequest, loadSession, logout as logoutRequest } from '../api/account'
import type { TokenPayload } from '../api/token'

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
    set({
      token: result.token,
      username: result.payload.username,
      payload: result.payload,
      ready: true,
    })
  },

  logout: () => {
    logoutRequest()
    set({ token: null, username: null, payload: null })
  },
}))
