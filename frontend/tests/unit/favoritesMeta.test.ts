import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import 'fake-indexeddb/auto'
import {
  FAVORITES_META_KEY,
  defaultFavoritesMeta,
  isFavoriteRecord,
  migrateFavoritesMeta,
  parseFavoritesMeta,
  serializeFavoritesMeta,
  useFavoritesStore
} from '../../src/stores/favorites'

/** 老记录形状（12 字段，无 dirty / exportedAt） */
const validRaw = {
  key: 'https://img.example.com/1.jpg',
  url: 'https://img.example.com/1.jpg',
  provider: 'miyoushe',
  post_id: '100',
  post_url: 'https://www.miyoushe.com/post/100',
  title: '标题',
  author: '作者',
  game: '原神',
  source: 'hot',
  created_at: 1700000000000,
  width: 1200,
  height: 800
}

/** 最小老记录（10 字段，width / height 也缺） */
const minimalRaw = {
  key: 'https://img.example.com/9.jpg',
  url: 'https://img.example.com/9.jpg',
  provider: 'miyoushe',
  post_id: '9',
  post_url: '',
  title: '最小',
  author: '',
  game: '',
  source: '',
  created_at: 1700000001000
}

function inputOf(url: string) {
  return {
    url,
    provider: 'miyoushe',
    post_id: '1',
    post_url: 'https://www.miyoushe.com/post/1',
    title: 't',
    author: 'a',
    game: '原神',
    source: 'hot'
  }
}

describe('favorites 版本化与 dirty 标记', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, blob: async () => new Blob() })))
    window.localStorage.clear()
    const idb = await import('../../src/lib/idb')
    await idb.clearFavorites()
    await idb.clearImages()
  })

  it('旧版导出 JSON（无 version / 缺 dirty 与 exportedAt）可导入并被标为待导出', async () => {
    const store = useFavoritesStore()
    const legacy = {
      app: 'cosgallery',
      version: 1,
      exported_at: '2026-01-01T00:00:00.000Z',
      count: 2,
      items: [validRaw, minimalRaw]
    }
    const result = await store.importJson(JSON.stringify(legacy))
    expect(result).toEqual({ added: 2, skipped: 0, invalid: 0 })
    expect(store.items.length).toBe(2)
    for (const item of store.items) {
      expect(item.dirty).toBe(true)
      expect(item.exportedAt).toBeNull()
    }
    // 缺 width / height 的老记录 → 归一化为 null，不丢记录
    const small = store.items.find((item) => item.key === minimalRaw.key)!
    expect(small.width).toBeNull()
    expect(small.height).toBeNull()
    expect(store.dirty).toBe(true)
    expect(store.pendingCount).toBe(2)

    // 无名版本号（只有 items）与裸数组同样接受
    const bare = { items: [{ ...validRaw, key: 'https://img.example.com/2.jpg', url: 'https://img.example.com/2.jpg' }] }
    expect((await store.importJson(JSON.stringify(bare))).added).toBe(1)
    const arr = [{ ...validRaw, key: 'https://img.example.com/3.jpg', url: 'https://img.example.com/3.jpg' }]
    expect((await store.importJson(JSON.stringify(arr))).added).toBe(1)
    expect(store.items.length).toBe(4)
  })

  it('新字段不放松安全边界：javascript: 链接 / 非字符串字段 / 非法 dirty 仍被拒绝', async () => {
    const store = useFavoritesStore()
    const payload = {
      items: [
        validRaw,
        { ...validRaw, url: 'javascript:alert(1)', key: 'javascript:alert(1)' },
        { ...validRaw, url: 'https://img.example.com/2.jpg', key: 'https://img.example.com/2.jpg', post_url: 'javascript:alert(2)' },
        { ...validRaw, url: 'https://img.example.com/3.jpg', key: 'https://img.example.com/3.jpg', title: 123 },
        { ...validRaw, url: 'https://img.example.com/4.jpg', key: 'https://img.example.com/4.jpg', dirty: 'yes' },
        { ...validRaw, url: 'https://img.example.com/5.jpg', key: 'https://img.example.com/5.jpg', exportedAt: 'x' },
        { ...validRaw, url: 'https://img.example.com/6.jpg', key: 'https://img.example.com/6.jpg', created_at: NaN }
      ]
    }
    const result = await store.importJson(JSON.stringify(payload))
    expect(result).toEqual({ added: 1, skipped: 0, invalid: 6 })
    expect(store.items.length).toBe(1)
    // 合法的新字段通过白名单
    expect(isFavoriteRecord({ ...validRaw, dirty: true, exportedAt: 1700000000000 })).toBe(true)
    expect(isFavoriteRecord({ ...validRaw, dirty: false, exportedAt: null })).toBe(true)
    // 类型不对一律拒绝
    expect(isFavoriteRecord({ ...validRaw, dirty: 'yes' })).toBe(false)
    expect(isFavoriteRecord({ ...validRaw, exportedAt: 'x' })).toBe(false)
    expect(isFavoriteRecord({ ...validRaw, exportedAt: Number.POSITIVE_INFINITY })).toBe(false)
  })

  it('dirty 流转：add → 导出 → 落盘 → 删除 → 清空', async () => {
    const store = useFavoritesStore()
    await store.add(inputOf('https://img.example.com/a.jpg'))
    expect(store.items[0].dirty).toBe(true)
    expect(store.items[0].exportedAt).toBeNull()
    expect(store.dirty).toBe(true)
    expect(store.pendingCount).toBe(1)
    expect(store.lastExportedAt).toBe(0)
    expect(store.statusText).toContain('从未导出')
    expect(store.statusText).toContain('1 条待导出')

    // 导出：payload 带 version 与时间戳，落盘（内存 + 元信息）同步推进
    const payload = JSON.parse(store.exportJson())
    expect(payload.app).toBe('cosgallery')
    expect(payload.version).toBe(1)
    expect(typeof payload.exported_at).toBe('string')
    expect(Number.isNaN(Date.parse(payload.exported_at))).toBe(false)
    expect(payload.count).toBe(1)
    expect(payload.items[0].dirty).toBe(false)
    expect(payload.items[0].exportedAt).toBeGreaterThan(0)
    expect(store.dirty).toBe(false)
    expect(store.pendingCount).toBe(0)
    expect(store.lastExportedAt).toBeGreaterThan(0)
    expect(store.lastExportedCount).toBe(1)
    expect(store.statusText).toContain('上次导出')
    expect(store.statusText).not.toContain('待导出')

    // 元信息独立存在 cosgallery:favorites-meta:v1，不污染 settings 键
    expect(window.localStorage.getItem('cosgallery:settings')).toBeNull()
    const meta = JSON.parse(String(window.localStorage.getItem(FAVORITES_META_KEY)))
    expect(meta).toEqual({ v: 1, dirty: false, lastExportedAt: store.lastExportedAt, lastExportedCount: 1 })

    // load 走串行队列，会排在批量落盘之后：导出的 dirty=false 已经持久化
    await store.load()
    expect(store.items[0].dirty).toBe(false)
    expect(store.items[0].exportedAt).toBe(store.lastExportedAt)
    expect(store.dirty).toBe(false)

    // 再新增一条 → 重新变脏
    await store.add(inputOf('https://img.example.com/b.jpg'))
    expect(store.dirty).toBe(true)
    expect(store.pendingCount).toBe(1)
    // 删除这条（记录级标记看不到的变更）→ 仍算待导出
    await store.remove('https://img.example.com/b.jpg')
    expect(store.items.length).toBe(1)
    expect(store.pendingCount).toBe(0)
    expect(store.dirty).toBe(true)
    expect(store.statusText).toContain('有未导出的变更')
    // 清空后没有可导出的内容 → dirty 回落 false
    await store.clear()
    expect(store.dirty).toBe(false)
    expect(store.pendingCount).toBe(0)
  })

  it('元信息迁移：缺版本号 / 坏 JSON / 类型不对都回落默认值', () => {
    expect(parseFavoritesMeta(null)).toEqual(defaultFavoritesMeta())
    expect(parseFavoritesMeta('{不是 JSON')).toEqual(defaultFavoritesMeta())
    expect(parseFavoritesMeta('[]')).toEqual(defaultFavoritesMeta())
    // 无版本号 → 视为 v1，字段照收
    expect(parseFavoritesMeta(JSON.stringify({ dirty: true, lastExportedAt: 1700000000000 }))).toEqual({
      v: 1,
      dirty: true,
      lastExportedAt: 1700000000000,
      lastExportedCount: 0
    })
    // 下划线旧写法兼容
    expect(parseFavoritesMeta(JSON.stringify({ dirty: 'yes', last_exported_at: 1700, last_exported_count: 3 }))).toEqual({
      v: 1,
      dirty: false,
      lastExportedAt: 1700,
      lastExportedCount: 3
    })
    expect(migrateFavoritesMeta(null)).toEqual(defaultFavoritesMeta())
    expect(migrateFavoritesMeta('x')).toEqual(defaultFavoritesMeta())
    // 序列化带版本号，且非法数值被截断为 0
    expect(JSON.parse(serializeFavoritesMeta({ v: 1, dirty: true, lastExportedAt: -1, lastExportedCount: Number.NaN }))).toEqual({
      v: 1,
      dirty: true,
      lastExportedAt: 0,
      lastExportedCount: 0
    })
  })

  it('老用户升级：本地已有收藏但无元信息键 → 视为从未导出、待导出', async () => {
    const idb = await import('../../src/lib/idb')
    await idb.putFavorite(validRaw as never)
    const store = useFavoritesStore()
    await store.load()
    expect(store.items.length).toBe(1)
    expect(store.items[0].dirty).toBe(true)
    expect(store.items[0].exportedAt).toBeNull()
    expect(store.lastExportedAt).toBe(0)
    expect(store.dirty).toBe(true)
    expect(store.pendingCount).toBe(1)
    expect(store.statusText).toBe('仅本地 · 从未导出 · 1 条待导出')
    // 老记录读出来仍按原字段展示
    expect(store.items[0].title).toBe('标题')
    expect(store.items[0].width).toBe(1200)
  })
})

const AVATAR = 'https://bbs-static.miyoushe.com/communityweb/avatar/avatar40002.png'

describe('收藏记录 author_avatar（R3：旧记录兼容 / 新字段写入 / 不放松安全边界）', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, blob: async () => new Blob() })))
    window.localStorage.clear()
    const idb = await import('../../src/lib/idb')
    await idb.clearFavorites()
    await idb.clearImages()
  })

  it('旧记录缺 author_avatar 仍合法，IDB 库名 / 版本不动，读出来也不凭空多出这个键', async () => {
    const idb = await import('../../src/lib/idb')
    // 只加可选字段 → 不能升 IDB 版本（老浏览器里的库结构原样保留）
    expect(idb.IDB_NAME).toBe('cosgallery')
    expect(idb.IDB_VERSION).toBe(1)
    expect(isFavoriteRecord(validRaw)).toBe(true)
    expect(isFavoriteRecord({ ...validRaw, author_avatar: undefined })).toBe(true)
    expect(isFavoriteRecord({ ...validRaw, author_avatar: null })).toBe(true)
    await idb.putFavorite(validRaw as never)
    const store = useFavoritesStore()
    await store.load()
    expect(store.items.length).toBe(1)
    expect('author_avatar' in store.items[0]).toBe(false)
  })

  it('新字段写入：add / 导出 / 落盘重读 / 导入往返都保留合法头像；空串不写键', async () => {
    const store = useFavoritesStore()
    await store.add({ ...inputOf('https://img.example.com/av.jpg'), author_avatar: AVATAR })
    expect(store.items[0].author_avatar).toBe(AVATAR)

    const payload = JSON.parse(store.exportJson())
    expect(payload.items[0].author_avatar).toBe(AVATAR)

    await store.load()
    expect(store.items[0].author_avatar).toBe(AVATAR)

    const imported = await store.importJson(
      JSON.stringify([
        {
          ...validRaw,
          key: 'https://img.example.com/2.jpg',
          url: 'https://img.example.com/2.jpg',
          author_avatar: AVATAR
        }
      ])
    )
    expect(imported).toEqual({ added: 1, skipped: 0, invalid: 0 })
    expect(store.items.find((item) => item.key === 'https://img.example.com/2.jpg')?.author_avatar).toBe(AVATAR)

    await store.add({ ...inputOf('https://img.example.com/no.jpg'), author_avatar: '' })
    const noAvatar = store.items.find((item) => item.key === 'https://img.example.com/no.jpg')!
    expect('author_avatar' in noAvatar).toBe(false)
  })

  it('不放松安全边界：非法头像不进库，类型不对的导入整条判无效', async () => {
    const store = useFavoritesStore()
    await store.add({ ...inputOf('https://img.example.com/j.jpg'), author_avatar: 'javascript:alert(1)' })
    const record = store.items.find((item) => item.key === 'https://img.example.com/j.jpg')!
    expect('author_avatar' in record).toBe(false)

    expect(isFavoriteRecord({ ...validRaw, author_avatar: 'javascript:alert(1)' })).toBe(false)
    expect(isFavoriteRecord({ ...validRaw, author_avatar: 'data:image/png;base64,AAAA' })).toBe(false)
    expect(isFavoriteRecord({ ...validRaw, author_avatar: 123 })).toBe(false)
    expect(isFavoriteRecord({ ...validRaw, author_avatar: { url: AVATAR } })).toBe(false)
    expect(isFavoriteRecord({ ...validRaw, author_avatar: AVATAR })).toBe(true)

    const result = await store.importJson(
      JSON.stringify({
        items: [
          {
            ...validRaw,
            key: 'https://img.example.com/bad1.jpg',
            url: 'https://img.example.com/bad1.jpg',
            author_avatar: 'javascript:alert(1)'
          },
          {
            ...validRaw,
            key: 'https://img.example.com/bad2.jpg',
            url: 'https://img.example.com/bad2.jpg',
            author_avatar: { url: AVATAR }
          },
          {
            ...validRaw,
            key: 'https://img.example.com/ok.jpg',
            url: 'https://img.example.com/ok.jpg',
            author_avatar: AVATAR
          }
        ]
      })
    )
    expect(result).toEqual({ added: 1, skipped: 0, invalid: 2 })
    expect(store.items.some((item) => item.key === 'https://img.example.com/ok.jpg' && item.author_avatar === AVATAR)).toBe(true)
    expect(store.items.some((item) => item.key === 'https://img.example.com/bad1.jpg')).toBe(false)
  })
})
