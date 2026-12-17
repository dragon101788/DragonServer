import { apiFetch, apiJson } from './http'

export type DiskLogLevel = 'critical' | 'high' | 'medium' | 'low'

export interface DiskLogConfig {
  retention_days: Record<DiskLogLevel, number>
  record_downloads: boolean
}

export interface DiskLogEntry {
  id: number
  ts: number
  level: DiskLogLevel
  action: string
  result: 'ok' | 'failed'
  username: string
  source: string
  ip: string
  user_agent: string
  path: string
  real_path: string
  target_path: string
  is_dir: boolean
  size: number | null
  overwritten: boolean
  detail: Record<string, unknown>
}

export interface DiskLogFilters {
  from: number
  to: number
  username?: string
  level?: string
  action?: string
  result?: string
  keyword?: string
}

export interface DiskLogPage {
  items: DiskLogEntry[]
  next_cursor: string | null
  has_more: boolean
}

export interface DiskLogMeta {
  users: string[]
  actions: string[]
  levels: DiskLogLevel[]
  config: DiskLogConfig
}

function filterParams(filters: DiskLogFilters): URLSearchParams {
  const params = new URLSearchParams()
  params.set('from', String(filters.from))
  params.set('to', String(filters.to))
  for (const key of ['username', 'level', 'action', 'result', 'keyword'] as const) {
    const value = filters[key]
    if (value) params.set(key, value)
  }
  return params
}

export async function fetchDiskLogs(
  filters: DiskLogFilters,
  cursor?: string | null,
  limit = 50,
): Promise<DiskLogPage> {
  const params = filterParams(filters)
  params.set('limit', String(limit))
  if (cursor) params.set('cursor', cursor)
  return apiJson<DiskLogPage>(`/api/admin/server/disk-log?${params.toString()}`)
}

export async function fetchDiskLogMeta(): Promise<DiskLogMeta> {
  return apiJson<DiskLogMeta>('/api/admin/server/disk-log/meta')
}

export async function saveDiskLogConfig(config: DiskLogConfig): Promise<{ config: DiskLogConfig }> {
  return apiJson<{ config: DiskLogConfig }>('/api/admin/server/disk-log/config', {
    method: 'PUT',
    body: JSON.stringify(config),
  })
}

export async function downloadDiskLogCsv(filters: DiskLogFilters): Promise<void> {
  const params = filterParams(filters)
  const response = await apiFetch(
    `/api/admin/server/disk-log/export?${params.toString()}`,
    {},
    { timeoutMs: 5 * 60 * 1000 },
  )
  const blob = await response.blob()
  const disposition = response.headers.get('content-disposition') || ''
  const match = /filename="?([^";]+)"?/i.exec(disposition)
  const filename = match?.[1] || 'disk-ops.csv'
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
