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

export interface CalendarJournal {
  id: number
  date: string
  title: string
  content: string
  mood: string
  created_at: number
  updated_at: number
}

export interface CalendarJournalInput {
  title?: string
  content?: string
  mood?: string
}

export interface CalendarJournalEventBody {
  action: 'created' | 'updated' | 'deleted'
  journal?: CalendarJournal
  date?: string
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
  listJournals: () =>
    apiJson<{ journals: CalendarJournal[] }>('/api/calendar/journals'),
  saveJournal: (date: string, input: CalendarJournalInput) =>
    apiJson<{ journal: CalendarJournal }>(
      `/api/calendar/journals/${encodeURIComponent(date)}`,
      { method: 'PUT', body: JSON.stringify(input) },
    ),
  removeJournal: (date: string) =>
    apiJson<{ ok: boolean }>(
      `/api/calendar/journals/${encodeURIComponent(date)}`,
      { method: 'DELETE' },
    ),
}
