import { apiJson } from '../api/http'

export type CalendarItemKind = 'event' | 'todo'

export interface CalendarItem {
  id: number
  kind: CalendarItemKind
  title: string
  notes: string
  location: string
  start_at: number | null
  end_at: number | null
  all_day: boolean
  remind_at: number | null
  reminded_at: number | null
  status: 'open' | 'done'
  color: string
  repeat_interval_min: number
  repeat_rule: '' | 'daily' | 'weekly' | 'monthly'
  repeat_until: number | null
  remind_offset_ms: number | null
  created_at: number
  updated_at: number
}

export interface CalendarItemInput {
  kind: CalendarItemKind
  title: string
  notes?: string
  location?: string
  start_at?: number | null
  end_at?: number | null
  all_day?: boolean
  remind_at?: number | null
  status?: 'open' | 'done'
  color?: string
  repeat_interval_min?: number | null
  repeat_rule?: '' | 'daily' | 'weekly' | 'monthly' | null
  repeat_until?: number | null
}

export interface CalendarEventBody {
  action: 'created' | 'updated' | 'deleted'
  item?: CalendarItem
  item_id?: number
}

export const calendarApi = {
  list: () => apiJson<{ items: CalendarItem[] }>('/api/calendar/items'),
  create: (input: CalendarItemInput) =>
    apiJson<{ item: CalendarItem }>('/api/calendar/items', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  update: (id: number, input: Partial<CalendarItemInput>) =>
    apiJson<{ item: CalendarItem }>(`/api/calendar/items/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  remove: (id: number) =>
    apiJson<{ ok: boolean }>(`/api/calendar/items/${id}`, { method: 'DELETE' }),
  snooze: (id: number, minutes: number) =>
    apiJson<{ item: CalendarItem }>(`/api/calendar/items/${id}/snooze`, {
      method: 'POST',
      body: JSON.stringify({ minutes }),
    }),
}
