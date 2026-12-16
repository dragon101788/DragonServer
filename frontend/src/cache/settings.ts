import { useSyncExternalStore } from 'react'

/** 本地缓存设置：保存在当前设备（localStorage），所有页面共享同一份状态。 */

export const CACHE_PREFERENCES_KEY = 'dragon.cache.preferences.v1'

export interface CacheLimitOption {
  mb: number
  label: string
}

export const CACHE_LIMIT_OPTIONS: readonly CacheLimitOption[] = [
  { mb: 64, label: '64 MB' },
  { mb: 128, label: '128 MB' },
  { mb: 256, label: '256 MB' },
  { mb: 512, label: '512 MB' },
  { mb: 1024, label: '1 GB' },
  { mb: 2048, label: '2 GB' },
  { mb: 4096, label: '4 GB' },
  { mb: 8192, label: '8 GB' },
  { mb: 16384, label: '16 GB' },
  { mb: 32768, label: '32 GB' },
  { mb: 65536, label: '64 GB' },
]

export const DEFAULT_CACHE_LIMIT_MB = 512

export interface CacheFileLimitOption {
  mb: number
  label: string
}

/** 单个文件允许写入本地缓存的大小上限选项。 */
export const CACHE_FILE_LIMIT_OPTIONS: readonly CacheFileLimitOption[] = [
  { mb: 5, label: '5 MB' },
  { mb: 10, label: '10 MB' },
  { mb: 20, label: '20 MB' },
  { mb: 50, label: '50 MB' },
  { mb: 100, label: '100 MB' },
  { mb: 200, label: '200 MB' },
  { mb: 500, label: '500 MB' },
]

export const DEFAULT_MAX_FILE_MB = 50

/** 可配置是否缓存的小文件类型分组。 */
export type CacheFileType =
  | 'text'
  | 'docx'
  | 'xlsx'
  | 'pdf'
  | 'image'
  | 'audio'
  | 'video'
  | 'archive'

export const CACHE_FILE_TYPES: readonly CacheFileType[] = [
  'text',
  'docx',
  'xlsx',
  'pdf',
  'image',
  'audio',
  'video',
  'archive',
]

export const CACHE_FILE_TYPE_LABELS: Record<CacheFileType, string> = {
  text: '文本、代码与网页',
  docx: 'Word 文档',
  xlsx: 'Excel 表格',
  pdf: 'PDF 文档',
  image: '图片',
  audio: '音乐 / 音频',
  video: '视频',
  archive: '压缩包',
}

export interface CachePreferences {
  /** 总开关：是否启用本地缓存（目录清单 + 缩略图 + 小文件）。 */
  enabled: boolean
  /** 缩略图与小文件 Blob 缓存的总容量上限（MB）。 */
  limitMb: number
  /** 单个文件允许写入本地缓存的大小上限（MB），超过的不缓存。 */
  maxFileMb: number
  /** 是否缓存目录清单。 */
  cacheListings: boolean
  /** 是否缓存缩略图。 */
  cacheThumbnails: boolean
  /** 各类小文件预览内容是否缓存。 */
  fileTypes: Record<CacheFileType, boolean>
}

export interface CachePreferencesPatch {
  enabled?: boolean
  limitMb?: number
  maxFileMb?: number
  cacheListings?: boolean
  cacheThumbnails?: boolean
  fileTypes?: Partial<Record<CacheFileType, boolean>>
}

function defaultFileTypes(): Record<CacheFileType, boolean> {
  return {
    text: true,
    docx: true,
    xlsx: true,
    pdf: true,
    image: true,
    audio: true,
    video: true,
    archive: true,
  }
}

function sanitizeLimitMb(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 16 || parsed > 65536) {
    return DEFAULT_CACHE_LIMIT_MB
  }
  return Math.round(parsed)
}

function sanitizeMaxFileMb(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 2048) {
    return DEFAULT_MAX_FILE_MB
  }
  return Math.round(parsed)
}

function sanitizeFileTypes(value: unknown): Record<CacheFileType, boolean> {
  const result = defaultFileTypes()
  if (!value || typeof value !== 'object') return result
  const record = value as Partial<Record<CacheFileType, unknown>>
  for (const key of CACHE_FILE_TYPES) {
    if (typeof record[key] === 'boolean') result[key] = record[key] as boolean
  }
  return result
}

function defaultPreferences(): CachePreferences {
  return {
    enabled: true,
    limitMb: DEFAULT_CACHE_LIMIT_MB,
    maxFileMb: DEFAULT_MAX_FILE_MB,
    cacheListings: true,
    cacheThumbnails: true,
    fileTypes: defaultFileTypes(),
  }
}

function loadPreferences(): CachePreferences {
  const fallback = defaultPreferences()
  try {
    if (typeof window === 'undefined') return fallback
    const raw = window.localStorage.getItem(CACHE_PREFERENCES_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<CachePreferences> | null
    if (!parsed || typeof parsed !== 'object') return fallback
    return {
      enabled: parsed.enabled !== false,
      limitMb: sanitizeLimitMb(parsed.limitMb),
      maxFileMb: sanitizeMaxFileMb(parsed.maxFileMb),
      cacheListings: parsed.cacheListings !== false,
      cacheThumbnails: parsed.cacheThumbnails !== false,
      fileTypes: sanitizeFileTypes(parsed.fileTypes),
    }
  } catch {
    return fallback
  }
}

function sameFileTypes(
  a: Record<CacheFileType, boolean>,
  b: Record<CacheFileType, boolean>,
): boolean {
  return CACHE_FILE_TYPES.every((key) => a[key] === b[key])
}

let current: CachePreferences = loadPreferences()
const listeners = new Set<() => void>()

export function getCachePreferences(): CachePreferences {
  return current
}

export function setCachePreferences(patch: CachePreferencesPatch): CachePreferences {
  const fileTypes = patch.fileTypes
    ? { ...current.fileTypes, ...patch.fileTypes }
    : current.fileTypes
  const next: CachePreferences = {
    enabled: patch.enabled === undefined ? current.enabled : Boolean(patch.enabled),
    limitMb:
      patch.limitMb === undefined ? current.limitMb : sanitizeLimitMb(patch.limitMb),
    maxFileMb:
      patch.maxFileMb === undefined ? current.maxFileMb : sanitizeMaxFileMb(patch.maxFileMb),
    cacheListings:
      patch.cacheListings === undefined ? current.cacheListings : Boolean(patch.cacheListings),
    cacheThumbnails:
      patch.cacheThumbnails === undefined
        ? current.cacheThumbnails
        : Boolean(patch.cacheThumbnails),
    fileTypes,
  }
  if (
    next.enabled === current.enabled &&
    next.limitMb === current.limitMb &&
    next.maxFileMb === current.maxFileMb &&
    next.cacheListings === current.cacheListings &&
    next.cacheThumbnails === current.cacheThumbnails &&
    sameFileTypes(next.fileTypes, current.fileTypes)
  ) {
    return current
  }
  current = next
  try {
    window.localStorage.setItem(CACHE_PREFERENCES_KEY, JSON.stringify(next))
  } catch {
    /* 隐私模式 / 配额满时仅内存生效 */
  }
  for (const listener of listeners) listener()
  return current
}

export function subscribeCachePreferences(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useCachePreferences(): CachePreferences {
  return useSyncExternalStore(
    subscribeCachePreferences,
    getCachePreferences,
    getCachePreferences,
  )
}

/** 某一类小文件当前是否允许写入/读取本地缓存。 */
export function isFileTypeCacheEnabled(
  preferences: CachePreferences,
  group: CacheFileType,
): boolean {
  return preferences.enabled && preferences.fileTypes[group] !== false
}
