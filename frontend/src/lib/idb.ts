/**
 * 收藏落浏览器：IndexedDB 库 `cosgallery`
 *   - 表 `favorites`：收藏记录（主键 = 图片 URL）
 *   - 表 `images`：图片 blob 尽力缓存（被浏览器驱逐后回落到远程 URL）
 *
 * 兼容护栏（30-features §5.1）：库名、`IDB_VERSION`、两张表与 `keyPath` 本轮一律不动；
 * 记录结构只允许「加可选字段」（IndexedDB 值无 schema，不需要升级版本）。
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
  /**
   * 作者头像原址（author_info.avatar，v3 新增，可选）：收藏页卡片用它渲染头像，
   * 缺失 / 非法时回退首字圆牌。老记录没有这个字段仍然合法 —— IDB 值无 schema，**不升 IDB 版本**。
   */
  author_avatar?: string
  game: string
  source: string
  /** 收藏时间（毫秒时间戳） */
  created_at: number
  width: number | null
  height: number | null
  /** 待导出标记（v2 新增，可选）：自上次导出后新增/改动；老记录缺失视为待导出 */
  dirty?: boolean
  /** 上次导出时间（毫秒时间戳，v2 新增，可选）：null / 缺失 = 从未导出 */
  exportedAt?: number | null
}

export interface CachedImageRecord {
  key: string
  blob: Blob
  saved_at: number
  size: number
}

export interface ImageStats {
  keys: string[]
  bytes: number
}

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前浏览器不支持 IndexedDB'))
      return
    }
    const request = indexedDB.open(IDB_NAME, IDB_VERSION)
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error('IndexedDB 打开超时或被其它连接阻塞'))
    }, 5000)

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
    request.onsuccess = () => {
      if (settled) {
        // 已超时 reject：把迟到的连接关掉，避免泄漏与后续 upgrade 阻塞
        try {
          request.result.close()
        } catch {
          /* 忽略 */
        }
        return
      }
      settled = true
      clearTimeout(timer)
      const db = request.result
      db.onversionchange = () => {
        db.close()
      }
      db.onclose = () => {
        if (dbPromise === pending) dbPromise = null
      }
      resolve(db)
    }
    request.onerror = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(request.error ?? new Error('IndexedDB 打开失败'))
    }
    request.onblocked = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error('IndexedDB 打开被其它标签页阻塞'))
    }
  })
  dbPromise = pending
  // 打开失败时重置缓存的 Promise，允许下次重试；onblocked/超时同理
  pending.catch(() => {
    if (dbPromise === pending) dbPromise = null
  })
  return pending
}

function requestToPromise<T>(request: IDBRequest<T>, storeName: string, write: boolean): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }
    if (!write) {
      request.onsuccess = () => done(() => resolve(request.result))
    }
    request.onerror = (event) => {
      // 阻止请求错误继续冒泡为未处理异常，但事务仍会 abort 触发 tx.onabort（已 settled 则忽略）
      event.stopPropagation()
      done(() => reject(request.error ?? new Error(`IndexedDB ${storeName} 请求失败`)))
    }
    request.transaction!.oncomplete = () => {
      if (write) done(() => resolve(undefined as unknown as T))
    }
    request.transaction!.onabort = () => {
      done(() => reject(request.transaction!.error ?? new Error('IndexedDB 事务中断')))
    }
    request.transaction!.onerror = () => {
      done(() => reject(request.transaction!.error ?? new Error('IndexedDB 事务失败')))
    }
  })
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDb()
  const tx = db.transaction(storeName, mode)
  return requestToPromise(run(tx.objectStore(storeName)), storeName, mode === 'readwrite')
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

/**
 * 批量写入收藏（单事务）：导出后批量落盘 dirty / exportedAt 用，
 * 避免逐条开事务；空数组直接返回。
 */
export async function putFavorites(records: FavoriteRecord[]): Promise<void> {
  if (!records.length) return
  const db = await openDb()
  const tx = db.transaction(STORE_FAVORITES, 'readwrite')
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中断'))
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'))
  })
  const store = tx.objectStore(STORE_FAVORITES)
  for (const record of records) store.put(record)
  await done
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

/** 用 openCursor 累加 size 与 key，避免一次性 getAll 构造全量 Blob 数组 */
export async function getImagesStats(): Promise<ImageStats> {
  const db = await openDb()
  const tx = db.transaction(STORE_IMAGES, 'readonly')
  const request = tx.objectStore(STORE_IMAGES).openCursor()
  return new Promise<ImageStats>((resolve, reject) => {
    const result: ImageStats = { keys: [], bytes: 0 }
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) {
        resolve(result)
        return
      }
      const value = cursor.value as Partial<CachedImageRecord>
      result.keys.push(String(cursor.key))
      result.bytes += Number(value?.size ?? value?.blob?.size ?? 0) || 0
      cursor.continue()
    }
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中断'))
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'))
  })
}

export async function clearImages(): Promise<void> {
  await withStore<undefined>(STORE_IMAGES, 'readwrite', (store) => store.clear())
}
