import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'

const fakeIdb = (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB

async function freshIdb() {
  vi.resetModules()
  return import('../../src/lib/idb')
}

describe('idb', () => {
  beforeEach(() => {
    ;(globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = fakeIdb
  })

  afterEach(() => {
    ;(globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = fakeIdb
  })

  it('写入在事务完成后 resolve，读取正常返回，stats 用游标累加', async () => {
    const idb = await freshIdb()
    await idb.putFavorite({
      key: 'https://a.example/1.jpg',
      url: 'https://a.example/1.jpg',
      provider: 'miyoushe',
      post_id: '1',
      post_url: '',
      title: 't',
      author: 'a',
      game: 'g',
      source: 'hot',
      created_at: Date.now(),
      width: null,
      height: null
    })
    expect((await idb.listFavorites()).length).toBe(1)
    await idb.putImage('https://a.example/1.jpg', new Blob(['abc']))
    await idb.putImage('k2', new Blob(['12345']))
    const stats = await idb.getImagesStats()
    expect(stats.keys.sort()).toEqual(['https://a.example/1.jpg', 'k2'].sort())
    expect(stats.bytes).toBe(8)
    await expect(idb.getImage('https://a.example/1.jpg')).resolves.toBeTruthy()
  })

  it('写入失败通过 reject 报告（不重复 resolve）', async () => {
    const idb = await freshIdb()
    // 缺主键 key 触发 DataError
    await expect(idb.putFavorite({ url: 'https://a.example/nokey' } as never)).rejects.toThrow()
  })

  it('openDb 失败后清空缓存 Promise 并允许重试', async () => {
    const failingOpen = {
      open: () => {
        const req = {
          result: null,
          error: new DOMException('boom', 'UnknownError'),
          onupgradeneeded: null as null | (() => void),
          onsuccess: null as null | (() => void),
          onerror: null as null | ((e?: unknown) => void),
          onblocked: null as null | (() => void)
        }
        setTimeout(() => req.onerror?.(new Event('error')), 0)
        return req
      }
    } as unknown as IDBFactory
    ;(globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = failingOpen
    const idb = await freshIdb()
    await expect(idb.listFavorites()).rejects.toThrow('boom')
    // 恢复真正的 fake-indexeddb，下一次调用必须重新 open 成功
    ;(globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = fakeIdb
    await expect(idb.listFavorites()).resolves.toBeInstanceOf(Array)
  })

  it('request.onblocked 时报错 reject 并清空 dbPromise', async () => {
    const blockedOpen = {
      open: () => {
        const req = {
          result: null,
          error: null,
          onupgradeneeded: null as null | (() => void),
          onsuccess: null as null | (() => void),
          onerror: null as null | ((e?: unknown) => void),
          onblocked: null as null | (() => void)
        }
        setTimeout(() => req.onblocked?.(), 0)
        return req
      }
    } as unknown as IDBFactory
    ;(globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = blockedOpen
    const idb = await freshIdb()
    await expect(idb.listFavorites()).rejects.toThrow('阻塞')
    ;(globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = fakeIdb
    await expect(idb.listFavorites()).resolves.toBeInstanceOf(Array)
  })
})