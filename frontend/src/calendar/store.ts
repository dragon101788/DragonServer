import { create } from 'zustand'
import { calendarApi, type CalendarEventBody, type CalendarItem } from './api'

interface CalendarState {
  items: CalendarItem[]
  loading: boolean
  loaded: boolean
  refresh: () => Promise<void>
  applyEvent: (body: CalendarEventBody) => void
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

export const useCalendarStore = create<CalendarState>((set) => ({
  items: [],
  loading: false,
  loaded: false,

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
        return { items: state.items.filter((item) => item.id !== id) }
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
}))
