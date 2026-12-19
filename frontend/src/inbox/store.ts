import { create } from 'zustand'
import type { InboxThread } from './api'
import { inboxApi } from './api'

interface InboxState {
  threads: InboxThread[]
  unreadCount: number
  pendingCount: number
  activeThreadId: string | null
  loading: boolean
  pendingOpen: boolean
  refresh: () => Promise<void>
  applyThread: (thread: InboxThread) => void
  applyEvent: (body: {
    thread_id?: string
    thread?: InboxThread | null
  }) => void
  selectThread: (threadId: string | null) => void
  consumePendingOpen: () => boolean
}

function summarize(threads: InboxThread[]) {
  let unread = 0
  let pending = 0
  for (const thread of threads) {
    unread += Number(thread.unread_count || 0)
    pending += Number(thread.pending_count || 0)
  }
  return { unreadCount: unread, pendingCount: pending }
}

function mergeThread(threads: InboxThread[], thread: InboxThread): InboxThread[] {
  let found = false
  const next = threads.map((item) => {
    if (item.id !== thread.id) return item
    found = true
    return thread
  })
  if (!found) next.unshift(thread)
  next.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))
  return next
}

export const useInboxStore = create<InboxState>((set, get) => ({
  threads: [],
  unreadCount: 0,
  pendingCount: 0,
  activeThreadId: null,
  loading: false,
  pendingOpen: false,

  refresh: async () => {
    set({ loading: true })
    try {
      const result = await inboxApi.threads()
      const threads = result.threads || []
      const counts = summarize(threads)
      set({
        threads,
        unreadCount: counts.unreadCount,
        pendingCount: counts.pendingCount,
        loading: false,
      })
    } catch {
      set({ loading: false })
    }
  },

  applyThread: (thread) => {
    set((state) => {
      const threads = mergeThread(state.threads, thread)
      return { threads, ...summarize(threads) }
    })
  },

  applyEvent: (body) => {
    const thread = body?.thread
    if (!thread || !thread.id) return
    set((state) => {
      const threads = mergeThread(state.threads, thread)
      return { threads, ...summarize(threads) }
    })
  },

  selectThread: (threadId) => set({ activeThreadId: threadId }),

  consumePendingOpen: (): boolean => {
    const pending = get().pendingOpen
    if (pending) set({ pendingOpen: false })
    return pending
  },
}))

/** 通知点击 / 原生跳转时广播给文件视图切换到消息页。 */
export function openInboxThread(threadId?: string | null) {
  try {
    useInboxStore.setState({
      activeThreadId: threadId || null,
      pendingOpen: true,
    })
    window.dispatchEvent(
      new CustomEvent('dragon:open-inbox', { detail: { threadId: threadId || null } }),
    )
  } catch {
    /* 忽略 */
  }
}
