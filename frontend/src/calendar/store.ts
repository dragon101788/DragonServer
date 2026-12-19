import { create } from 'zustand'
import { calendarApi, type CalendarEventBody, type CalendarItem } from './api'

interface CalendarState {
  items: CalendarItem[]
  loading: boolean
  loaded: boolean
  focusItemId: number | null
  focusSeq: number
  pendingCalendarOpen: boolean
  refresh: () => Promise<void>
  applyEvent: (body: CalendarEventBody) => void
  setFocusItem: (itemId: number | null) => void
  consumePendingCalendarOpen: () => boolean
}

/** 按开始时间排序；没有时间的待办排最后。 */
export function sortCalendarItems(items: CalendarItem[]): CalendarItem[] {
  return [...items].sort((a, b) => {
    const aTime = a.start_at ?? Number.MAX_SAFE_INTEGER
    const bTime = b.start_at ?? Number.MAX_SAFE_INTEGER
    if (aTime !== bTime) return aTime - bTime
    return a.created_at - b.created_at
  })
}

export const useCalendarStore = create<CalendarState>((set, get) => ({
  items: [],
  loading: false,
  loaded: false,
  focusItemId: null,
  focusSeq: 0,
  pendingCalendarOpen: false,

  refresh: async () => {
    set({ loading: true })
    try {
      const result = await calendarApi.list()
      set({
        items: sortCalendarItems(result.items || []),
        loading: false,
        loaded: true,
      })
    } catch {
      set({ loading: false })
    }
  },

  applyEvent: (body) => {
    if (!body) return
    set((state) => {
      if (body.action === 'deleted') {
        const id = body.item_id ?? body.item?.id
        if (id == null) return state
        return {
          items: state.items.filter((item) => item.id !== id),
          focusItemId: state.focusItemId === id ? null : state.focusItemId,
        }
      }
      const item = body.item
      if (!item || !item.id) return state
      const exists = state.items.some((entry) => entry.id === item.id)
      const next = exists
        ? state.items.map((entry) => (entry.id === item.id ? item : entry))
        : [...state.items, item]
      return { items: sortCalendarItems(next) }
    })
  },

  setFocusItem: (itemId) => set({ focusItemId: itemId }),

  consumePendingCalendarOpen: (): boolean => {
    const pending = get().pendingCalendarOpen
    if (pending) set({ pendingCalendarOpen: false })
    return pending
  },
}))

/** 通知点击 / 外部跳转：打开日历面板并定位到指定条目。 */
export function openCalendarPanel(itemId?: number | null) {
  try {
    useCalendarStore.setState((state) => ({
      focusItemId: itemId ?? null,
      focusSeq: state.focusSeq + 1,
      pendingCalendarOpen: true,
    }))
    window.dispatchEvent(
      new CustomEvent('dragon:open-calendar', { detail: { itemId: itemId ?? null } }),
    )
  } catch {
    /* 忽略 */
  }
}
