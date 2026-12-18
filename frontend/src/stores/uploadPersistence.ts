/**
 * 上传队列持久化：任务元数据存 localStorage，文件内容存 IndexedDB。
 * 刷新页面后可恢复待上传/失败/已取消任务的文件并继续上传。
 */

const DB_NAME = 'dragon-uploads'
const STORE_NAME = 'files'
const META_KEY = 'dragon.uploads.v1'
const DB_VERSION = 1

let dbPromise: Promise<IDBDatabase | null> | null = null

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null)
      return
    }
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME)
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return dbPromise
}

function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) {
          resolve(null)
          return
        }
        try {
          const tx = db.transaction(STORE_NAME, mode)
          const request = run(tx.objectStore(STORE_NAME))
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => resolve(null)
        } catch {
          resolve(null)
        }
      }),
  )
}

export async function putUploadFile(id: string, file: Blob): Promise<void> {
  await withStore('readwrite', (store) => store.put(file, id))
}

export async function getUploadFile(id: string): Promise<Blob | null> {
  const value = await withStore<Blob>('readonly', (store) => store.get(id))
  return value instanceof Blob ? value : null
}

export async function deleteUploadFile(id: string): Promise<void> {
  await withStore('readwrite', (store) => store.delete(id))
}

export async function clearUploadFiles(): Promise<void> {
  await withStore('readwrite', (store) => store.clear())
}

export interface PersistedUploadTask {
  id: string
  destination: string
  path: string
  name: string
  progress: number
  size: number
  type: string
  lastModified: number
  status: string
  error?: string
}

export function readUploadMeta(): PersistedUploadTask[] {
  try {
    const raw = localStorage.getItem(META_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as PersistedUploadTask[]) : []
  } catch {
    return []
  }
}

export function writeUploadMeta(tasks: PersistedUploadTask[]): void {
  try {
    localStorage.setItem(META_KEY, JSON.stringify(tasks))
  } catch {
    /* 隐私模式等不可用时仅本次会话保留 */
  }
}

export function clearUploadMeta(): void {
  try {
    localStorage.removeItem(META_KEY)
  } catch {
    /* 忽略 */
  }
}
