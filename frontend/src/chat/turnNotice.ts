import { create } from 'zustand'

export interface TurnNoticeInput {
  conversationId: string
  conversationTitle: string
  /** 点击提示后的动作，由 ChatApp 注册（切回聊天视图并选中该对话）。 */
  onOpen: () => void
}

export interface TurnNotice extends TurnNoticeInput {
  id: number
}

interface TurnNoticeState {
  notice: TurnNotice | null
  show: (input: TurnNoticeInput) => number
  dismiss: (id?: number) => void
}

let nextNoticeId = 0

/**
 * AI 回合完成的全局可点击提示。
 * 独立于 Antd message：提示组件会按需挂到当前 fullscreen 元素内部，
 * 这样全屏看电影时也能看到并点击返回对话。
 */
export const useTurnNoticeStore = create<TurnNoticeState>((set, get) => ({
  notice: null,
  show: (input) => {
    const id = ++nextNoticeId
    set({ notice: { ...input, id } })
    return id
  },
  dismiss: (id) => {
    const current = get().notice
    if (!current) return
    if (id !== undefined && current.id !== id) return
    set({ notice: null })
  },
}))
