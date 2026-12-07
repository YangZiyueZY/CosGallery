/**
 * 收藏落浏览器：IndexedDB 库 `cosgallery`
 *   - 表 `favorites`：收藏记录（主键 = 图片 URL）
 *   - 表 `images`：图片 blob 尽力缓存（被浏览器驱逐后回落到远程 URL）
 */

export const IDB_NAME = 'cosgallery'
export const IDB_VERSION = 1
export const STORE_FAVORITES = 'favorites'
export const STORE_IMAGES = 'images'

export interface FavoriteRecord {
  /** 主键：图片 URL（同一张图只收藏一次） */
  key: string
  url: string
  provider: string
  post_id: string
  post_url: string
  title: string
  author: string
  game: string
  source: string
  /** 收藏时间（毫秒时间戳） */
  created_at: number
  width: number | null
  height: number | null
}

export interface CachedImageRecord {
  key: string
  blob: Blob
  saved_at: number
  size: number
}

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前浏览器不支持 IndexedDB'))
      return
    }
    const request = indexedDB.open(IDB_NAME, IDB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_FAVORITES)) {
        const store = db.createObjectStore(STORE_FAVORITES, { keyPath: 'key' })
        store.createIndex('created_at', 'created_at')
      }
      if (!db.objectStoreNames.contains(STORE_IMAGES)) {
        db.createObjectStore(STORE_IMAGES, { keyPath: 'key' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 打开失败'))
  })
  return dbPromise
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDb()
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(storeName, mode)
    const request = run(tx.objectStore(storeName))
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 请求失败'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中断'))
  })
}

/* ---------------- 收藏 ---------------- */

export async function listFavorites(): Promise<FavoriteRecord[]> {
  const rows = await withStore<FavoriteRecord[]>(STORE_FAVORITES, 'readonly', (store) =>
    store.getAll()
  )
  return rows.sort((a, b) => b.created_at - a.created_at)
}

export async function putFavorite(record: FavoriteRecord): Promise<void> {
  await withStore<IDBValidKey>(STORE_FAVORITES, 'readwrite', (store) => store.put(record))
}

export async function deleteFavorite(key: string): Promise<void> {
  await withStore<undefined>(STORE_FAVORITES, 'readwrite', (store) => store.delete(key))
}

export async function clearFavorites(): Promise<void> {
  await withStore<undefined>(STORE_FAVORITES, 'readwrite', (store) => store.clear())
}

/* ---------------- 图片缓存 ---------------- */

export async function putImage(key: string, blob: Blob): Promise<void> {
  const record: CachedImageRecord = { key, blob, saved_at: Date.now(), size: blob.size }
  await withStore<IDBValidKey>(STORE_IMAGES, 'readwrite', (store) => store.put(record))
}

export async function getImage(key: string): Promise<CachedImageRecord | undefined> {
  return withStore<CachedImageRecord | undefined>(STORE_IMAGES, 'readonly', (store) =>
    store.get(key)
  )
}

export async function deleteImage(key: string): Promise<void> {
  await withStore<undefined>(STORE_IMAGES, 'readwrite', (store) => store.delete(key))
}

export async function listImages(): Promise<CachedImageRecord[]> {
  return withStore<CachedImageRecord[]>(STORE_IMAGES, 'readonly', (store) => store.getAll())
}

export async function clearImages(): Promise<void> {
  await withStore<undefined>(STORE_IMAGES, 'readwrite', (store) => store.clear())
}
