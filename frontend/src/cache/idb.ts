/**
 * 极简 IndexedDB 封装：客户端本地缓存（目录清单、缩略图 Blob 等）。
 * 隐私模式 / 配额满 / 浏览器不支持时所有操作静默降级为空，不影响正常功能。
 */

const DB_NAME = 'dragon-cache'
const DB_VERSION = 2

export const DIR_LISTINGS_STORE = 'dir-listings'
export const CONTENT_BLOBS_STORE = 'content-cache'
export const CONTENT_META_STORE = 'content-meta'

const ALL_STORES = [DIR_LISTINGS_STORE, CONTENT_BLOBS_STORE, CONTENT_META_STORE]

let databasePromise: Promise<IDBDatabase | null> | null = null

/** 打开缓存数据库；不可用时返回 null。 */
export function openCacheDb(): Promise<IDBDatabase | null> {
  if (databasePromise) return databasePromise
  if (typeof indexedDB === 'undefined') {
    databasePromise = Promise.resolve(null)
    return databasePromise
  }
  databasePromise = new Promise((resolve) => {
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION)
    } catch {
      resolve(null)
      return
    }
    request.onupgradeneeded = () => {
      const db = request.result
      for (const name of ALL_STORES) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name)
        }
      }
    }
    request.onsuccess = () => {
      const db = request.result
      // 其它标签页要升级数据库时主动让出，避免升级被阻塞。
      db.onversionchange = () => {
        db.close()
        databasePromise = null
      }
      resolve(db)
    }
    request.onerror = () => resolve(null)
    request.onblocked = () => resolve(null)
  })
  return databasePromise
}

export async function idbGet<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openCacheDb()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly')
      const request = tx.objectStore(storeName).get(key)
      request.onsuccess = () => resolve((request.result as T | undefined) ?? null)
      request.onerror = () => resolve(null)
      tx.onerror = () => resolve(null)
      tx.onabort = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

export async function idbSet(storeName: string, key: string, value: unknown): Promise<void> {
  const db = await openCacheDb()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite')
      tx.objectStore(storeName).put(value, key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

export async function idbDeleteMany(storeName: string, keys: string[]): Promise<void> {
  if (!keys.length) return
  const db = await openCacheDb()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite')
      const store = tx.objectStore(storeName)
      for (const key of keys) store.delete(key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

export async function idbClear(storeName: string): Promise<void> {
  const db = await openCacheDb()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite')
      tx.objectStore(storeName).clear()
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

/** 读取整个 store 的所有键值（用于统计 / 扫描元数据）。 */
export async function idbEntries<T>(
  storeName: string,
): Promise<Array<{ key: string; value: T }>> {
  const db = await openCacheDb()
  if (!db) return []
  return new Promise((resolve) => {
    const entries: Array<{ key: string; value: T }> = []
    try {
      const tx = db.transaction(storeName, 'readonly')
      const request = tx.objectStore(storeName).openCursor()
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return
        entries.push({ key: String(cursor.key), value: cursor.value as T })
        cursor.continue()
      }
      tx.oncomplete = () => resolve(entries)
      tx.onerror = () => resolve(entries)
      tx.onabort = () => resolve(entries)
    } catch {
      resolve([])
    }
  })
}
