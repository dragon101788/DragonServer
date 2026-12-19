import { apiJson, ensureApiBase } from './http'
import { getStoredToken } from './token'
import i18n from '../i18n'

export interface SupervisorHealth {
  type?: 'tcp' | 'http' | 'none'
  path?: string
  timeout?: number
  [key: string]: unknown
}

export interface SupervisorService {
  name: string
  display_name?: string
  running?: boolean
  healthy?: boolean | null
  port?: number | null
  url?: string
  pid?: number | null
  kind?: string
  path?: string
  args?: string
  command?: string | null
  argv?: string[] | null
  cwd?: string
  env?: Record<string, string>
  health?: SupervisorHealth
  startup_with_windows?: boolean
  started_at?: number | null
  exit_code?: number | null
  log_file?: string
}

export interface SupervisorProgram {
  name: string
  display_name?: string
  kind?: string
  path?: string
  args?: string
  command?: string
  argv?: string[] | null
  cwd?: string
  env?: Record<string, string>
  port?: number | null
  url?: string
  health?: SupervisorHealth
  startup_with_windows?: boolean
  log_file?: string
}

export interface SupervisorTaskState {
  running?: boolean
  last_run?: string
  last_result?: string
  last_exit_code?: number | null
  last_duration_sec?: number
  last_trigger?: string
  last_error?: string
  last_success?: string
  [key: string]: unknown
}

export interface SupervisorTaskSchedule {
  type: string
  hour: number
  minute: number
  weekday: number
  interval_sec: number
  cron: string
  at: string
  run_on_start: boolean
  startup_delay_sec: number
}

export interface SupervisorTask {
  id: string
  name: string
  enabled: boolean
  kind: 'python' | 'command'
  path: string
  args: string
  command: string
  argv: string[]
  cwd: string
  env: Record<string, string>
  timeout_sec: number
  schedule: SupervisorTaskSchedule
  running?: boolean
  state?: SupervisorTaskState
  next_run?: string | null
  schedule_text?: string
  log_file?: string
}

export type SupervisorProgramPayload = Record<string, unknown>
export type SupervisorTaskPayload = Record<string, unknown>

export interface SupervisorEvent {
  type: string
  [key: string]: unknown
}

const prefix = '/api/supervisor'

function encode(value: string): string {
  return encodeURIComponent(value)
}

export async function listServices(): Promise<SupervisorService[]> {
  const data = await apiJson<{ services?: SupervisorService[] }>(`${prefix}/services`)
  return data.services || []
}

export async function listPrograms(): Promise<SupervisorProgram[]> {
  const data = await apiJson<{ programs?: SupervisorProgram[] }>(`${prefix}/programs`)
  return data.programs || []
}

export async function getServiceLogs(name: string, lines = 500): Promise<string[]> {
  const data = await apiJson<{ lines?: string[] }>(
    `${prefix}/services/${encode(name)}/logs?lines=${Math.max(1, Math.min(2000, lines))}`,
  )
  return data.lines || []
}

export async function serviceAction(
  name: string,
  action: 'start' | 'stop' | 'restart',
): Promise<{ ok?: boolean }> {
  return apiJson(`${prefix}/services/${encode(name)}/action`, {
    method: 'POST',
    body: JSON.stringify({ action }),
  })
}

export async function addProgram(payload: SupervisorProgramPayload): Promise<unknown> {
  return apiJson(`${prefix}/programs`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function updateProgram(
  name: string,
  payload: SupervisorProgramPayload,
): Promise<unknown> {
  return apiJson(`${prefix}/programs/${encode(name)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export async function removeProgram(name: string): Promise<unknown> {
  return apiJson(`${prefix}/programs/${encode(name)}`, { method: 'DELETE' })
}

export async function listTasks(): Promise<SupervisorTask[]> {
  const data = await apiJson<{ tasks?: SupervisorTask[] }>(`${prefix}/tasks`)
  return data.tasks || []
}

export async function getTaskLogs(id: string, lines = 500): Promise<string[]> {
  const data = await apiJson<{ lines?: string[] }>(
    `${prefix}/tasks/${encode(id)}/logs?lines=${Math.max(1, Math.min(2000, lines))}`,
  )
  return data.lines || []
}

export async function addTask(payload: SupervisorTaskPayload): Promise<SupervisorTask> {
  return apiJson(`${prefix}/tasks`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function updateTask(
  id: string,
  payload: SupervisorTaskPayload,
): Promise<SupervisorTask> {
  return apiJson(`${prefix}/tasks/${encode(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export async function removeTask(id: string): Promise<unknown> {
  return apiJson(`${prefix}/tasks/${encode(id)}`, { method: 'DELETE' })
}

export async function runTask(id: string): Promise<{ started?: boolean }> {
  return apiJson(`${prefix}/tasks/${encode(id)}/run`, { method: 'POST' })
}

export async function stopTask(id: string): Promise<{ stopped?: boolean }> {
  return apiJson(`${prefix}/tasks/${encode(id)}/stop`, { method: 'POST' })
}

function parseSseChunk(chunk: string): SupervisorEvent | null {
  const data = chunk
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')
  if (!data) return null
  try {
    return JSON.parse(data) as SupervisorEvent
  } catch {
    return null
  }
}

/**
 * 通过 fetch 读取 SSE；使用 Authorization 头，兼容打包客户端和主站同源访问。
 * 调用方通过 AbortSignal 停止，断开后由调用方决定是否重连。
 */
export async function streamSupervisorEvents(
  onEvent: (event: SupervisorEvent) => void,
  signal: AbortSignal,
  onOpen?: () => void,
): Promise<void> {
  const token = getStoredToken()
  const headers = new Headers({ Accept: 'text/event-stream' })
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const response = await fetch(`${ensureApiBase()}${prefix}/events/stream`, {
    method: 'GET',
    headers,
    credentials: 'include',
    cache: 'no-store',
    signal,
  })
  if (!response.ok || !response.body) {
    throw new Error(i18n.t('实时事件连接失败：HTTP {{status}}', { status: response.status }))
  }
  onOpen?.()

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const chunk = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const event = parseSseChunk(chunk)
        if (event) onEvent(event)
        boundary = buffer.indexOf('\n\n')
      }
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* ignore */
    }
  }
}

// ---------- 服务器性能监控 ----------

export interface MonitorPoint {
  t: number
  cpu: number | null
  mem: number | null
  memTotal: number | null
  memPct: number | null
  diskRead: number | null
  diskWrite: number | null
  netSent: number | null
  netRecv: number | null
  req: number | null
}

export interface MonitorPeak {
  ts: number
  value: number
  pct?: number
}

export interface MonitorSample {
  ts: number
  cpu: number
  mem: number
  memTotal: number
  memPct: number
  diskRead: number
  diskWrite: number
  diskUsed: number
  diskTotal: number
  netSent: number
  netRecv: number
}

export interface MonitorStats {
  from: number
  to: number
  bucket: number
  generatedAt: number
  series: { bucket: number; points: MonitorPoint[] }
  peaks: {
    cpu: MonitorPeak | null
    mem: MonitorPeak | null
    diskRead: MonitorPeak | null
    diskWrite: MonitorPeak | null
    netSent: MonitorPeak | null
    netRecv: MonitorPeak | null
    requests: MonitorPeak | null
    topRequestMinutes: { ts: number; count: number }[]
  }
  current: {
    reqPerMin: number
    staleSec?: number
    sample: MonitorSample | null
  }
}

export type MonitorMetricKey =
  | 'requests'
  | 'cpu'
  | 'mem'
  | 'disk'
  | 'netRecv'
  | 'netSent'

export interface MonitorProfile {
  days: number
  dates: string[]
  from: number
  to: number
  generatedAt: number
  metrics: Record<
    MonitorMetricKey,
    {
      unit: string
      cells: (number | null)[][]
      peak: { date: string; hour: number; value: number } | null
    }
  >
}

export async function getMonitorStats(from: number, to: number): Promise<MonitorStats> {
  const query = `?from=${Math.round(from)}&to=${Math.round(to)}`
  return apiJson<MonitorStats>(`${prefix}/monitor/stats${query}`)
}

export async function getMonitorProfile(days = 7): Promise<MonitorProfile> {
  return apiJson<MonitorProfile>(`${prefix}/monitor/profile?days=${days}`)
}
