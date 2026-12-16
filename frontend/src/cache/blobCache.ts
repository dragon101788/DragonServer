import {
  CONTENT_BLOBS_STORE,
  CONTENT_META_STORE,
  openCacheDb,
} from './idb'
import { getCachePreferences } from './settings'

/**
 * 本地 Blob 缓存（索引键由调用方生成，内含服务器/账号作用域和文件版本）。
 * - Blob 与元数据分两个 store 保存，统计 / LRU 淘汰只需扫描很小的元数据。
 * - 每次写入后按最久未使用（lastAccessed）淘汰，直到不超过设置里的容量上限。
 * - 只在关闭本地缓存或手动清空时整体清空；退出登录/切换账号保留（键含账号作用域）。
 */

const RECORD_VERSION = 1

interface ContentMetaRecord {
  v: number
  size: number
  category: string
  /** 小文件缓存分组（text/docx/xlsx/pdf），缩略图为空。 */
  group?: string
  cachedAt: number
  lastAccessed: number
}

export interface ContentGroupUsage {
  bytes: number
  entries: number
}

export interface ContentCacheUsage {
  bytes: number
  entries: number
  thumbBytes: number
  thumbEntries: number
  fileBytes: number
  fileEntries: number
  /** 小文件缓存按分组（text/docx/xlsx/pdf/image/audio/video/archive）统计的占用。 */
  fileGroups: Record<string, ContentGroupUsage>
}

export interface ContentCacheClearFilter {
  category?: string
  group?: string
}

// 元数据内存索引，首次使时从 IndexedDB 全量加载；所有写操作串行执行避免竞争。
let metaIndex: Map<string, ContentMetaRecord> | null = null
let totalBytes = 0
let accessTick = 0
let mutationQueue: Promise<unknown> = Promise.resolve()

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = mutationQueue.then(task, task)
  mutationQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function nextTick(): number {
  const now = Date.now()
  accessTick = Math.max(now, accessTick + 1)
  return accessTick
}

function scanMeta(db: IDBDatabase): Promise<Map<string, ContentMetaRecord>> {
  const map = new Map<string, ContentMetaRecord>()
  return new Promise((resolve) => {
    try {
      if (!db.objectStoreNames.contains(CONTENT_META_STORE)) {
        resolve(map)
        return
      }
      const tx = db.transaction(CONTENT_META_STORE, 'readonly')
      const request = tx.objectStore(CONTENT_META_STORE).openCursor()
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return
        const value = cursor.value as ContentMetaRecord | null
        if (
          value &&
          typeof value === 'object' &&
          value.v === RECORD_VERSION &&
          typeof value.size === 'number' &&
          value.size > 0
        ) {
          map.set(String(cursor.key), value)
        }
        cursor.continue()
      }
      tx.oncomplete = () => resolve(map)
      tx.onerror = () => resolve(map)
      tx.onabort = () => resolve(map)
    } catch {
      resolve(map)
    }
  })
}

function sumMeta(map: Map<string, ContentMetaRecord>): number {
  let total = 0
  for (const meta of map.values()) total += meta.size
  return total
}

async function ensureIndex(db: IDBDatabase): Promise<Map<string, ContentMetaRecord>> {
  if (metaIndex) return metaIndex
  const map = await scanMeta(db)
  metaIndex = map
  totalBytes = sumMeta(map)
  return map
}

function writePair(
  db: IDBDatabase,
  key: string,
  blob: Blob,
  meta: ContentMetaRecord,
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(
        [CONTENT_BLOBS_STORE, CONTENT_META_STORE],
        'readwrite',
      )
      tx.objectStore(CONTENT_BLOBS_STORE).put(blob, key)
      tx.objectStore(CONTENT_META_STORE).put(meta, key)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
      tx.onabort = () => resolve(false)
    } catch {
      resolve(false)
    }
  })
}

function writeMeta(db: IDBDatabase, key: string, meta: ContentMetaRecord): Promise<void> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(CONTENT_META_STORE, 'readwrite')
      tx.objectStore(CONTENT_META_STORE).put(meta, key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

function deleteKeys(db: IDBDatabase, keys: string[]): Promise<void> {
  if (!keys.length) return Promise.resolve()
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(
        [CONTENT_BLOBS_STORE, CONTENT_META_STORE],
        'readwrite',
      )
      const blobs = tx.objectStore(CONTENT_BLOBS_STORE)
      const meta = tx.objectStore(CONTENT_META_STORE)
      for (const key of keys) {
        blobs.delete(key)
        meta.delete(key)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

async function evictLocked(
  db: IDBDatabase,
  index: Map<string, ContentMetaRecord>,
  limitBytes: number,
): Promise<void> {
  if (totalBytes <= limitBytes) return
  const candidates = Array.from(index.entries()).sort((a, b) => {
    const diff = a[1].lastAccessed - b[1].lastAccessed
    if (diff !== 0) return diff
    return a[0].localeCompare(b[0])
  })
  const victims: string[] = []
  let remaining = totalBytes
  for (const [key, meta] of candidates) {
    if (remaining <= limitBytes) break
    victims.push(key)
    remaining -= meta.size
  }
  if (!victims.length) return
  await deleteKeys(db, victims)
  for (const key of victims) {
    const meta = index.get(key)
    if (!meta) continue
    totalBytes -= meta.size
    index.delete(key)
  }
}

function touchContentKey(key: string): Promise<void> {
  return enqueue(async () => {
    if (!getCachePreferences().enabled) return
    const db = await openCacheDb()
    if (!db) return
    const index = await ensureIndex(db)
    const meta = index.get(key)
    if (!meta) return
    const updated = { ...meta, lastAccessed: nextTick() }
    index.set(key, updated)
    await writeMeta(db, key, updated)
  })
}

/** 读取缓存的 Blob；未命中返回 null。命中时刷新 LRU 访问时间。 */
export async function readContentBlob(key: string): Promise<Blob | null> {
  if (!key || !getCachePreferences().enabled) return null
  const db = await openCacheDb()
  if (!db) return null
  const result = await new Promise<{
    meta: ContentMetaRecord | null
    blob: Blob | null
  }>((resolve) => {
    try {
      const tx = db.transaction(
        [CONTENT_META_STORE, CONTENT_BLOBS_STORE],
        'readonly',
      )
      const metaRequest = tx.objectStore(CONTENT_META_STORE).get(key)
      const blobRequest = tx.objectStore(CONTENT_BLOBS_STORE).get(key)
      tx.oncomplete = () =>
        resolve({
          meta: (metaRequest.result as ContentMetaRecord | undefined) ?? null,
          blob: (blobRequest.result as Blob | undefined) ?? null,
        })
      tx.onerror = () => resolve({ meta: null, blob: null })
      tx.onabort = () => resolve({ meta: null, blob: null })
    } catch {
      resolve({ meta: null, blob: null })
    }
  })
  if (!result.meta || result.meta.v !== RECORD_VERSION) return null
  if (!(result.blob instanceof Blob) || result.blob.size === 0) return null
  // 命中读取的顺序要早于后续写入，保证 LRU 淘汰顺序正确；不阻塞图片显示。
  void touchContentKey(key).catch(() => {})
  return result.blob
}

/** 写入 Blob 并按容量上限淘汰最久未使用的条目。 */
export async function writeContentBlob(
  key: string,
  blob: Blob,
  category = 'thumb',
  group?: string,
): Promise<void> {
  if (!key || !(blob instanceof Blob) || blob.size === 0) return
  if (!getCachePreferences().enabled) return
  const preLimitBytes = getCachePreferences().limitMb * 1024 * 1024
  // 单条就超过上限时不缓存，避免把已有缓存全部挤掉仍然存不下。
  if (blob.size > preLimitBytes) return
  await enqueue(async () => {
    const preferences = getCachePreferences()
    if (!preferences.enabled) return
    const limitBytes = preferences.limitMb * 1024 * 1024
    if (blob.size > limitBytes) return
    const db = await openCacheDb()
    if (!db) return
    const index = await ensureIndex(db)
    const record: ContentMetaRecord = {
      v: RECORD_VERSION,
      size: blob.size,
      category,
      ...(group ? { group } : {}),
      cachedAt: Date.now(),
      lastAccessed: nextTick(),
    }
    const saved = await writePair(db, key, blob, record)
    if (!saved) return
    const previous = index.get(key)
    if (previous) totalBytes -= previous.size
    index.set(key, record)
    totalBytes += record.size
    await evictLocked(db, index, limitBytes)
  })
}

/** 按当前容量上限立即淘汰（调低上限后调用）。 */
export async function enforceContentCacheLimit(): Promise<void> {
  await enqueue(async () => {
    const preferences = getCachePreferences()
    if (!preferences.enabled) return
    const db = await openCacheDb()
    if (!db) return
    const index = await ensureIndex(db)
    await evictLocked(db, index, preferences.limitMb * 1024 * 1024)
  })
}

/** 统计当前 Blob 缓存占用（以元数据为准，直接扫描 IndexedDB）。 */
export async function getContentCacheUsage(): Promise<ContentCacheUsage> {
  return enqueue(async () => {
    const db = await openCacheDb()
    const usage: ContentCacheUsage = {
      bytes: 0,
      entries: 0,
      thumbBytes: 0,
      thumbEntries: 0,
      fileBytes: 0,
      fileEntries: 0,
      fileGroups: {},
    }
    if (!db) return usage
    const map = await scanMeta(db)
    metaIndex = map
    totalBytes = sumMeta(map)
    usage.bytes = totalBytes
    usage.entries = map.size
    for (const meta of map.values()) {
      if (meta.category === 'thumb') {
        usage.thumbBytes += meta.size
        usage.thumbEntries += 1
      } else {
        usage.fileBytes += meta.size
        usage.fileEntries += 1
        const group = meta.group || 'text'
        const bucket =
          usage.fileGroups[group] ??
          (usage.fileGroups[group] = { bytes: 0, entries: 0 })
        bucket.bytes += meta.size
        bucket.entries += 1
      }
    }
    return usage
  })
}

function matchesClearFilter(meta: ContentMetaRecord, filter: ContentCacheClearFilter): boolean {
  if (filter.category !== undefined && meta.category !== filter.category) return false
  if (filter.group !== undefined && meta.group !== filter.group) return false
  return true
}

/** 清空 Blob 缓存；不传 filter 时清空全部（关闭缓存、手动清空）。 */
export async function clearContentCache(filter?: ContentCacheClearFilter): Promise<void> {
  await enqueue(async () => {
    const db = await openCacheDb()
    if (!filter) {
      metaIndex = new Map()
      totalBytes = 0
      if (!db) return
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(
            [CONTENT_BLOBS_STORE, CONTENT_META_STORE],
            'readwrite',
          )
          tx.objectStore(CONTENT_BLOBS_STORE).clear()
          tx.objectStore(CONTENT_META_STORE).clear()
          tx.oncomplete = () => resolve()
          tx.onerror = () => resolve()
          tx.onabort = () => resolve()
        } catch {
          resolve()
        }
      })
      return
    }
    if (!db) return
    const index = await ensureIndex(db)
    const victims: string[] = []
    for (const [key, meta] of index.entries()) {
      if (matchesClearFilter(meta, filter)) victims.push(key)
    }
    if (!victims.length) return
    await deleteKeys(db, victims)
    for (const key of victims) {
      const meta = index.get(key)
      if (!meta) continue
      totalBytes -= meta.size
      index.delete(key)
    }
  })
}
