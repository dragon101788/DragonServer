import { apiJson } from './http'
import type { Entry } from './types'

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
  return name || '解压结果'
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
): Promise<ExtractResult> {
  return apiJson<ExtractResult>(
    '/api/archive/extract',
    {
      method: 'POST',
      body: JSON.stringify({ path, target, password: password || undefined, overwrite }),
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
    },
    { timeoutMs: ARCHIVE_TIMEOUT_MS },
  )
}
