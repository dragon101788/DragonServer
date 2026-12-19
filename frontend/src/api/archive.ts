import { apiFetch, apiJson } from './http'
import type { Entry } from './types'
import i18n from '../i18n'

export type ArchiveFormat = 'zip' | '7z'

const ARCHIVE_EXTENSIONS: Record<string, ArchiveFormat> = {
  zip: 'zip',
  '7z': '7z',
}

// 压缩/解压是服务器端的同步操作，大文件可能需要几分钟。
const ARCHIVE_TIMEOUT_MS = 30 * 60_000

export function archiveFormatOfName(name: string): ArchiveFormat | null {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return null
  return ARCHIVE_EXTENSIONS[name.slice(dot + 1).toLowerCase()] ?? null
}

export function archiveFormatOf(entry: Entry): ArchiveFormat | null {
  if (entry.type !== 'file') return null
  return archiveFormatOfName(entry.name)
}

export function stripArchiveExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  // 只去掉 zip/7z 后缀；普通文件夹名里的点（如 "my.folder"）要保留。
  if (dot > 0 && ARCHIVE_EXTENSIONS[name.slice(dot + 1).toLowerCase()]) {
    return name.slice(0, dot)
  }
  return name || i18n.t('解压结果')
}

export interface ExtractResult {
  path: string
  files: number
  bytes: number
  format: ArchiveFormat
}

export function extractArchive(
  path: string,
  target?: string,
  password?: string,
  overwrite = false,
  signal?: AbortSignal,
): Promise<ExtractResult> {
  return apiJson<ExtractResult>(
    '/api/archive/extract',
    {
      method: 'POST',
      body: JSON.stringify({ path, target, password: password || undefined, overwrite }),
      signal,
    },
    { timeoutMs: ARCHIVE_TIMEOUT_MS },
  )
}

export interface CompressResult {
  path: string
  bytes: number
  format: ArchiveFormat
}

export function compressEntries(
  sources: string[],
  destination: string,
  format: ArchiveFormat,
  password?: string,
  level?: number,
  signal?: AbortSignal,
): Promise<CompressResult> {
  return apiJson<CompressResult>(
    '/api/archive/compress',
    {
      method: 'POST',
      body: JSON.stringify({
        sources,
        destination,
        format,
        password: password || undefined,
        level,
      }),
      signal,
    },
    { timeoutMs: ARCHIVE_TIMEOUT_MS },
  )
}

export interface ArchiveEntryInfo {
  name: string
  size: number
  compressed: number | null
  modified: string
  is_dir: boolean
  encrypted: boolean
}

export interface ArchiveListing {
  format: ArchiveFormat
  entries: ArchiveEntryInfo[]
  file_count: number
  dir_count: number
  total_bytes: number
  encrypted: boolean
  truncated: boolean
  skipped?: number
}

// 浏览清单只读压缩包索引，超过 20 秒视为“无法加载”，引导用户下载。
const ARCHIVE_LIST_TIMEOUT_MS = 20_000
const ARCHIVE_MEMBER_TIMEOUT_MS = 120_000

export function listArchive(
  path: string,
  password?: string,
  signal?: AbortSignal,
): Promise<ArchiveListing> {
  return apiJson<ArchiveListing>(
    '/api/archive/list',
    {
      method: 'POST',
      body: JSON.stringify({ path, password: password || undefined }),
      signal,
    },
    { timeoutMs: ARCHIVE_LIST_TIMEOUT_MS },
  )
}

export interface ArchiveMember {
  blob: Blob
  contentType: string
}

export async function readArchiveMember(
  path: string,
  member: string,
  password?: string,
  signal?: AbortSignal,
): Promise<ArchiveMember> {
  const response = await apiFetch(
    '/api/archive/member',
    {
      method: 'POST',
      body: JSON.stringify({ path, member, password: password || undefined }),
      signal,
    },
    { timeoutMs: ARCHIVE_MEMBER_TIMEOUT_MS },
  )
  return {
    blob: await response.blob(),
    contentType: response.headers.get('content-type') || 'application/octet-stream',
  }
}

/** Blob 下载：浏览器/打包客户端都走 object URL，避免密码出现在下载 URL 上。 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
