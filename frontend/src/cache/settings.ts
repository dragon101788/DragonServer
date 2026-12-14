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
]

export const DEFAULT_CACHE_LIMIT_MB = 512

export interface CachePreferences {
  /** 是否启用本地缓存（目录清单 + 缩略图）。 */
  enabled: boolean
  /** 缩略图等 Blob 缓存的容量上限（MB）。 */
  limitMb: number
}

function sanitizeLimitMb(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 16 || parsed > 8192) {
    return DEFAULT_CACHE_LIMIT_MB
  }
  return Math.round(parsed)
}

function loadPreferences(): CachePreferences {
  const fallback: CachePreferences = { enabled: true, limitMb: DEFAULT_CACHE_LIMIT_MB }
  try {
    if (typeof window === 'undefined') return fallback
    const raw = window.localStorage.getItem(CACHE_PREFERENCES_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<CachePreferences> | null
    if (!parsed || typeof parsed !== 'object') return fallback
    return {
      enabled: parsed.enabled !== false,
      limitMb: sanitizeLimitMb(parsed.limitMb),
    }
  } catch {
    return fallback
  }
}

let current: CachePreferences = loadPreferences()
const listeners = new Set<() => void>()

export function getCachePreferences(): CachePreferences {
  return current
}

export function setCachePreferences(patch: Partial<CachePreferences>): CachePreferences {
  const next: CachePreferences = {
    enabled: patch.enabled === undefined ? current.enabled : Boolean(patch.enabled),
    limitMb:
      patch.limitMb === undefined ? current.limitMb : sanitizeLimitMb(patch.limitMb),
  }
  if (next.enabled === current.enabled && next.limitMb === current.limitMb) {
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
