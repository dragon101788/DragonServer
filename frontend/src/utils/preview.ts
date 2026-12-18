import { isDesktopLocalDevice, isDevicePath } from '../api/device'
import type { Entry } from '../api/types'

export type PreviewKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'markdown'
  | 'csv'
  | 'json'
  | 'text'
  | 'html'
  | 'archive'
  | 'none'

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico'])
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'm4v', 'flv', 'wmv', 'ogv'])
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'oga', 'flac', 'aac', 'm4a', 'opus', 'wma'])
const DOCX_EXTENSIONS = new Set(['docx', 'docm'])
const XLSX_EXTENSIONS = new Set(['xlsx', 'xlsm'])
const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown'])
const CSV_EXTENSIONS = new Set(['csv', 'tsv'])
const JSON_EXTENSIONS = new Set(['json', 'jsonc', 'jsonl', 'ndjson', 'geojson', 'ipynb'])
const ARCHIVE_EXTENSIONS = new Set(['zip', '7z'])
const TEXT_EXTENSIONS = new Set([
  'txt', 'log', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'vue', 'svelte',
  'css', 'scss', 'less', 'xml', 'yml', 'yaml', 'ini', 'conf', 'toml', 'properties',
  'py', 'java', 'kt', 'kts', 'c', 'cpp', 'cc', 'h', 'hpp', 'go', 'rs', 'swift',
  'sh', 'bat', 'ps1', 'sql', 'rb', 'php', 'cs', 'lua', 'dart', 'r', 'pl', 'pm',
  'gradle', 'cmake', 'tex', 'env', 'gitignore', 'dockerignore', 'editorconfig',
])

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.')
  return index > 0 ? name.slice(index + 1).toLowerCase() : ''
}

/** 只按文件名判断，供压缩包内条目（没有 WebDAV Entry）复用。 */
export function previewKindForName(name: string): PreviewKind {
  const extension = extensionOf(name)

  // 扩展名优先：.ts 的 MIME 常被识别成 video/mp2t，按 MIME 判断会误判为视频。
  if (extension === 'html' || extension === 'htm') return 'html'
  if (MARKDOWN_EXTENSIONS.has(extension)) return 'markdown'
  if (CSV_EXTENSIONS.has(extension)) return 'csv'
  if (JSON_EXTENSIONS.has(extension)) return 'json'
  if (extension === 'pdf') return 'pdf'
  if (DOCX_EXTENSIONS.has(extension)) return 'docx'
  if (XLSX_EXTENSIONS.has(extension)) return 'xlsx'
  if (IMAGE_EXTENSIONS.has(extension)) return 'image'
  if (VIDEO_EXTENSIONS.has(extension)) return 'video'
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio'
  if (ARCHIVE_EXTENSIONS.has(extension)) return 'archive'
  if (TEXT_EXTENSIONS.has(extension)) return 'text'
  return 'none'
}

export function previewKind(entry: Entry): PreviewKind {
  if (entry.type === 'directory') return 'none'
  const type = entry.contentType.toLowerCase()

  const byName = previewKindForName(entry.name)
  if (byName === 'archive') {
    // 压缩包浏览只支持云盘路径，手机本机存储交给系统应用。
    return isDevicePath(entry.path) ? 'none' : 'archive'
  }
  if (byName !== 'none') return byName

  // 没有扩展名或扩展名不认识时，退回服务器给的 MIME。
  if (type.includes('html')) return 'html'
  if (type.includes('markdown')) return 'markdown'
  if (type.includes('json')) return 'json'
  if (type.includes('csv')) return 'csv'
  if (type.startsWith('image/')) return 'image'
  if (type.startsWith('video/')) return 'video'
  if (type.startsWith('audio/')) return 'audio'
  if (type === 'application/pdf') return 'pdf'
  if (type.includes('wordprocessingml')) return 'docx'
  if (type.includes('spreadsheetml')) return 'xlsx'
  if (type.startsWith('text/')) return 'text'
  return 'none'
}

export function isLightboxMedia(entry: Entry): boolean {
  return previewKind(entry) === 'image'
}

export function isVideoPreview(entry: Entry): boolean {
  return previewKind(entry) === 'video'
}

export function isPreviewable(entry: Entry): boolean {
  return previewKind(entry) !== 'none'
}

/** 在线编辑的文本文件上限，与后端 /api/text 保持一致。 */
export const MAX_EDIT_BYTES = 2 * 1024 * 1024

/**
 * 是否允许在线编辑：所有能按文本预览的格式，外加按图片预览但实为文本的 SVG。
 * Android 本机路径不在此开放，仍走下载/上传流程；桌面端本机文件可直接编辑。
 */
export function isTextEditable(entry: Entry): boolean {
  if (entry.type !== 'file' || entry.size > MAX_EDIT_BYTES) return false
  if (entry.readonly) return false
  if (isDevicePath(entry.path) && !isDesktopLocalDevice()) return false
  const kind = previewKind(entry)
  if (kind === 'text' || kind === 'markdown' || kind === 'csv' || kind === 'json' ||
      kind === 'html') {
    return true
  }
  return extensionOf(entry.name) === 'svg'
}

export interface DecodedText {
  text: string
  encoding: string
}

/**
 * 文本解码：优先 UTF-8，失败后退回 GB18030（中文环境常见）。
 * 普通文件预览和压缩包内的文本条目共用。
 */
export function decodeBuffer(buffer: ArrayBuffer, forced: string | null = null): DecodedText {
  if (forced) {
    return { text: new TextDecoder(forced).decode(buffer), encoding: forced }
  }
  const bytes = new Uint8Array(buffer)
  if (bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return { text: new TextDecoder('utf-16le').decode(buffer), encoding: 'utf-16le' }
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      return { text: new TextDecoder('utf-16be').decode(buffer), encoding: 'utf-16be' }
    }
  }
  try {
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(buffer),
      encoding: 'utf-8',
    }
  } catch {
    // 中文环境里 GBK/GB18030 很常见，UTF-8 解码失败时优先按它处理。
    return { text: new TextDecoder('gb18030').decode(buffer), encoding: 'gb18030' }
  }
}

/** 预览器内部使用：根据扩展名猜高亮语言。 */
export function languageOf(name: string): string | null {
  const extension = extensionOf(name)
  if (!extension) return null
  const map: Record<string, string> = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript',
    json: 'json', jsonc: 'json', jsonl: 'json', ndjson: 'json', geojson: 'json', ipynb: 'json',
    html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml',
    css: 'css', scss: 'scss', less: 'less',
    py: 'python', java: 'java', kt: 'kotlin', kts: 'kotlin', swift: 'swift',
    c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp',
    go: 'go', rs: 'rust', rb: 'ruby', php: 'php', cs: 'csharp', lua: 'lua', dart: 'dart',
    sh: 'bash', bat: 'bash',
    sql: 'sql', yml: 'yaml', yaml: 'yaml', ini: 'ini', conf: 'ini', toml: 'ini', properties: 'ini',
    md: 'markdown', markdown: 'markdown', r: 'r', pl: 'perl', pm: 'perl',
    diff: 'diff', patch: 'diff',
  }
  return map[extension] ?? null
}
