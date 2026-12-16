export type PreviewKind =
  | 'image'
  | 'audio'
  | 'video'
  | 'pdf'
  | 'markdown'
  | 'csv'
  | 'json'
  | 'docx'
  | 'xlsx'
  | 'text'
  | null

export interface SharePermissions {
  preview: boolean
  download: boolean
  bundle: boolean
}

export interface ShareInfo {
  id: string
  kind: 'file' | 'dir'
  title: string
  name: string
  expires_at: number | null
  permissions: SharePermissions
  bundle_limits: { files: number; bytes: number }
  view_mode?: 'photos' | 'grid' | 'list' | 'theater'
  file?: {
    name: string
    path: string
    size: number
    mtime: number
    preview_kind: PreviewKind
  }
}

export interface ShareSubtitle {
  name: string
  path: string
  type: 'vtt' | 'srt' | 'ass'
  label: string
}

export interface ShareEntry {
  name: string
  path: string
  is_dir: boolean
  size: number
  mtime: number
  preview_kind?: PreviewKind
  subtitles?: ShareSubtitle[]
}

export class ApiFailure extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ApiFailure'
    this.status = status
    this.code = code
  }
}

export function parseErrorDetail(value: unknown): { code: string; message: string } {
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if (obj.detail && typeof obj.detail === 'object') {
      const detail = obj.detail as Record<string, unknown>
      return {
        code: typeof detail.code === 'string' ? detail.code : '',
        message: typeof detail.message === 'string' ? detail.message : '请求失败',
      }
    }
    if (typeof obj.detail === 'string') {
      return { code: '', message: obj.detail }
    }
  }
  return { code: '', message: '请求失败' }
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(url, {
      credentials: 'same-origin',
      ...init,
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers || {}),
      },
    })
  } catch (reason) {
    if (init?.signal?.aborted) throw reason
    throw new ApiFailure(0, 'network', '网络连接失败，请检查网络后重试')
  }
  if (!response.ok) {
    let detail: unknown = null
    try {
      const data = await response.json()
      detail = data?.detail ?? data
    } catch {
      detail = null
    }
    const { code, message } = parseErrorDetail({ detail })
    throw new ApiFailure(response.status, code, message)
  }
  return (await response.json()) as T
}

export async function fetchShareBytes(info: ShareInfo, path: string): Promise<ArrayBuffer> {
  let response: Response
  try {
    response = await fetch(fileUrl(info, path, 'preview'), { credentials: 'same-origin' })
  } catch {
    throw new Error('读取文件失败，请检查网络后重试')
  }
  if (!response.ok) {
    let detail: unknown = null
    try {
      detail = (await response.json())?.detail ?? null
    } catch {
      detail = null
    }
    const parsed = parseErrorDetail({ detail })
    throw new Error(parsed.message || '读取文件失败')
  }
  return response.arrayBuffer()
}

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return ''
  if (value < 1024) return `${value} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let number = value
  let unit = 'B'
  for (const next of units) {
    if (number < 1024) break
    number /= 1024
    unit = next
  }
  return `${number.toFixed(number >= 100 ? 0 : 1)} ${unit}`
}

export function formatDate(seconds: number): string {
  if (!seconds) return ''
  try {
    return new Date(seconds * 1000).toLocaleString()
  } catch {
    return ''
  }
}

export function formatExpiry(expiresAt: number | null): string {
  if (!expiresAt) return '永久有效'
  try {
    return `有效期至 ${new Date(expiresAt * 1000).toLocaleString()}`
  } catch {
    return '有效期有限'
  }
}

export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00'
  const total = Math.floor(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${pad(minutes)}:${pad(rest)}`
}

export function tokenFromLocation(): string {
  const segment = window.location.pathname.replace(/^\/+/, '').split('/')
  if (segment[0] !== 's' || !segment[1]) return ''
  try {
    return decodeURIComponent(segment[1])
  } catch {
    return ''
  }
}

export function fileUrl(info: ShareInfo, path: string, mode: 'preview' | 'download'): string {
  const params = new URLSearchParams({ path, mode })
  return `/api/share/${encodeURIComponent(info.id)}/file?${params.toString()}`
}

export function thumbUrlForPath(info: ShareInfo, path: string, size: number): string {
  const params = new URLSearchParams({ path, size: String(size) })
  return `/api/share/${encodeURIComponent(info.id)}/thumb?${params.toString()}`
}

export function thumbUrl(info: ShareInfo, entry: ShareEntry, size: number): string {
  return thumbUrlForPath(info, entry.path, size)
}

export function previewLabel(kind: PreviewKind): string {
  if (kind === 'image') return '图片'
  if (kind === 'audio') return '音乐'
  if (kind === 'video') return '视频'
  if (kind === 'pdf') return 'PDF'
  if (kind === 'markdown') return 'Markdown'
  if (kind === 'csv') return '表格'
  if (kind === 'json') return 'JSON'
  if (kind === 'docx') return 'Word 文档'
  if (kind === 'xlsx') return 'Excel 表格'
  if (kind === 'text') return '文本'
  return '文件'
}

export function isMediaEntry(entry: ShareEntry): boolean {
  return !entry.is_dir && (entry.preview_kind === 'video' || entry.preview_kind === 'audio')
}

export function isDocumentKind(kind: PreviewKind): boolean {
  return (
    kind === 'pdf' ||
    kind === 'markdown' ||
    kind === 'csv' ||
    kind === 'json' ||
    kind === 'docx' ||
    kind === 'xlsx' ||
    kind === 'text'
  )
}

export type SortField = 'name' | 'mtime' | 'size'
export type SortDir = 'asc' | 'desc'

export function sortEntries(
  entries: ShareEntry[],
  field: SortField,
  dir: SortDir,
): ShareEntry[] {
  const factor = dir === 'asc' ? 1 : -1
  return [...entries].sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1
    let result = 0
    if (field === 'name') {
      result = a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' })
    } else if (field === 'mtime') {
      result = a.mtime - b.mtime
    } else {
      result = a.size - b.size
    }
    if (result === 0) {
      result = a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' })
    }
    return result * factor
  })
}

/** 把相对地址解析成分享根目录内的路径；越出根目录时返回 null。 */
export function resolveShareRelative(baseFilePath: string, relative: string): string | null {
  let decoded = relative.split('#')[0].split('?')[0]
  try {
    decoded = decodeURIComponent(decoded)
  } catch {
    /* 保持原始字符串 */
  }
  const slash = baseFilePath.lastIndexOf('/')
  const baseDir = slash >= 0 ? baseFilePath.slice(0, slash) : ''
  const output = baseDir ? baseDir.split('/').filter(Boolean) : []
  for (const segment of decoded.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (!output.length) return null
      output.pop()
    } else {
      output.push(segment)
    }
  }
  return output.join('/')
}

/** 通用于分享页的失败处理：过期/失效转 fatal，其余返回提示文本。 */
export function failureMessage(
  reason: unknown,
  onFatal?: (kind: 'expired' | 'invalid') => void,
): string {
  if (reason instanceof ApiFailure) {
    if (reason.code === 'expired') {
      onFatal?.('expired')
      return ''
    }
    if (reason.code === 'invalid' || reason.code === 'session' || reason.status === 401) {
      onFatal?.('invalid')
      return ''
    }
    return reason.message
  }
  return reason instanceof Error ? reason.message : '加载失败'
}
