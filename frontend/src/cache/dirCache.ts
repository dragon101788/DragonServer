import { isDevicePath } from '../api/device'
import { serverOrigin } from '../api/http'
import type { DirectoryListing } from '../api/types'
import {
  DIR_LISTINGS_STORE,
  idbClear,
  idbDeleteMany,
  idbEntries,
  idbGet,
  idbSet,
} from './idb'
import { getCachePreferences } from './settings'

/**
 * 目录清单持久化缓存（IndexedDB）。
 * - 缓存只是服务端目录的镜像：打开目录时先展示缓存，再后台校验替换。
 * - key 带缓存版本、服务器源、用户名和路径，多账号 / 换服务器互不串数据。
 * - 安卓本机路径不缓存；远程设备目录照常缓存以加快再次打开速度；
 *   离线兜底的合成清单（serverOffline）不写入缓存。
 */

const CACHE_VERSION = 1
const KEY_PREFIX = 'dir'

interface CachedListingRecord {
  v: number
  entries: DirectoryListing['entries']
  self: DirectoryListing['self']
  quota: DirectoryListing['quota']
  /** 服务端返回的目录版本号（ETag），下次后台校验带 If-None-Match。 */
  etag?: string
  cachedAt: number
}

// 当前登录用户对应的缓存作用域。由 auth store 在登录/恢复/退出时同步更新，
// 避免 dirCache 反向 import auth 造成循环依赖。
let activeScope = ''

function buildScope(username: string | null | undefined): string {
  return `${serverOrigin()}|${username || ''}`
}

export function cacheScope(username: string | null | undefined): string {
  return buildScope(username)
}

export function setActiveCacheScope(username: string | null | undefined): void {
  activeScope = buildScope(username)
}

export function currentCacheScope(): string {
  return activeScope || buildScope(null)
}

function cacheKey(scope: string, path: string): string {
  return `${KEY_PREFIX}|${CACHE_VERSION}|${scope}|${path}`
}

export async function getCachedListing(
  scope: string,
  path: string,
): Promise<DirectoryListing | null> {
  if (!scope || isDevicePath(path)) return null
  const preferences = getCachePreferences()
  if (!preferences.enabled || !preferences.cacheListings) return null
  try {
    const record = await idbGet<CachedListingRecord>(DIR_LISTINGS_STORE, cacheKey(scope, path))
    if (!record || record.v !== CACHE_VERSION || !Array.isArray(record.entries)) return null
    return {
      entries: record.entries,
      self: record.self ?? null,
      quota: record.quota ?? null,
      etag: typeof record.etag === 'string' && record.etag ? record.etag : undefined,
    }
  } catch {
    return null
  }
}

export async function putCachedListing(
  scope: string,
  path: string,
  listing: DirectoryListing,
): Promise<void> {
  if (!scope || isDevicePath(path) || listing.serverOffline) return
  const preferences = getCachePreferences()
  if (!preferences.enabled || !preferences.cacheListings) return
  const record: CachedListingRecord = {
    v: CACHE_VERSION,
    entries: listing.entries,
    self: listing.self,
    quota: listing.quota,
    ...(listing.etag ? { etag: listing.etag } : {}),
    cachedAt: Date.now(),
  }
  await idbSet(DIR_LISTINGS_STORE, cacheKey(scope, path), record)
}

export async function dropCachedListings(scope: string, paths: string[]): Promise<void> {
  if (!scope) return
  const keys = paths
    .filter((path) => path && !isDevicePath(path))
    .map((path) => cacheKey(scope, path))
  await idbDeleteMany(DIR_LISTINGS_STORE, Array.from(new Set(keys)))
}

export async function clearDirCache(): Promise<void> {
  await idbClear(DIR_LISTINGS_STORE)
}

/** 统计目录缓存条目数与内容体积（序列化后的近似字节数）。 */
export async function getDirCacheStats(): Promise<{ entries: number; bytes: number }> {
  const records = await idbEntries<CachedListingRecord>(DIR_LISTINGS_STORE)
  let bytes = 0
  for (const { value } of records) {
    try {
      bytes += new TextEncoder().encode(JSON.stringify(value)).length
    } catch {
      /* 跳过无法序列化的脏数据 */
    }
  }
  return { entries: records.length, bytes }
}
