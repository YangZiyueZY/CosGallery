import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import 'fake-indexeddb/auto'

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

describe('favorites store 校验与并发安全', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, blob: async () => new Blob() })))
    const idb = await import('../../src/lib/idb')
    await idb.clearFavorites()
    await idb.clearImages()
  })

  it('importJson 拒绝 javascript: post_url / url 与非字符串字段', async () => {
    const { useFavoritesStore, isFavoriteRecord } = await import('../../src/stores/favorites')
    const store = useFavoritesStore()
    const payload = {
      items: [
        validRaw,
        { ...validRaw, url: 'https://img.example.com/2.jpg', key: 'https://img.example.com/2.jpg', post_url: 'javascript:alert(1)' },
        { ...validRaw, url: 'javascript:alert(3)', key: 'javascript:alert(3)' },
        { ...validRaw, url: 'https://img.example.com/4.jpg', key: 'https://img.example.com/4.jpg', title: 123 },
        { ...validRaw, url: 'https://img.example.com/5.jpg', key: 'https://img.example.com/5.jpg', post_url: 'data:text/html,x' },
        { ...validRaw, url: 'https://img.example.com/6.jpg', key: 'https://img.example.com/6.jpg', created_at: NaN }
      ]
    }
    const result = await store.importJson(JSON.stringify(payload))
    expect(result).toEqual({ added: 1, skipped: 0, invalid: 5 })
    expect(store.items.length).toBe(1)
    expect(store.items[0].post_url).toBe('https://www.miyoushe.com/post/100')
    expect(isFavoriteRecord(validRaw)).toBe(true)
    expect(isFavoriteRecord({ ...validRaw, post_url: 'javascript:1' })).toBe(false)
  })

  it('post_url 为空字符串时合法', async () => {
    const { useFavoritesStore } = await import('../../src/stores/favorites')
    const store = useFavoritesStore()
    const result = await store.importJson(JSON.stringify([{ ...validRaw, post_url: '' }]))
    expect(result.added).toBe(1)
    expect(store.items[0].post_url).toBe('')
  })

  it('add 拒绝非法 URL 且同 URL 并发去重（pendingUrls）', async () => {
    const { useFavoritesStore } = await import('../../src/stores/favorites')
    const store = useFavoritesStore()
    const input = {
      url: 'https://img.example.com/dup.jpg',
      provider: 'miyoushe',
      post_id: '1',
      post_url: '',
      title: 'x',
      author: '',
      game: '',
      source: ''
    }
    const results = await Promise.all([store.add(input), store.add(input), store.add(input)])
    expect(results.filter(Boolean).length).toBe(1)
    expect(store.items.filter((i) => i.url === input.url).length).toBe(1)
    await expect(store.add({ ...input, url: 'javascript:alert(1)' })).resolves.toBe(false)
  })

  it('weibo 收藏缓存与展示都强制 /api/image?stream=1（防盗链 + 无 ACAO）', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, blob: async () => new Blob() }))
    vi.stubGlobal('fetch', fetchMock)
    const { useFavoritesStore } = await import('../../src/stores/favorites')
    const store = useFavoritesStore()
    const weiboUrl = 'https://wx1.sinaimg.cn/large/006APoFYly1g.jpg'
    await store.add({
      url: weiboUrl,
      provider: 'weibo',
      post_id: '5000000001',
      post_url: 'https://weibo.com/1/RyBUSs7VB',
      title: 't',
      author: 'a',
      game: '原神',
      source: 'hot'
    })
    const cached = String(fetchMock.mock.calls[0]?.[0] ?? '')
    expect(cached).toContain('/api/image')
    expect(cached).toContain('stream=1')
    // 收藏缩略图缓存与网格同档：/mw1024/（见 lib/thumb.ts 的 WEIBO_GRID_SIZE）
    expect(cached).toContain(encodeURIComponent('https://wx1.sinaimg.cn/mw1024/006APoFYly1g.jpg'))
    const shown = store.displayUrl(weiboUrl, 'weibo', 'direct')
    expect(shown).toContain('/api/image')
    expect(shown).toContain('stream=1')
  })

  it('bilibili 收藏缓存与展示走直连缩略图 @640w.webp（hdslb 有 ACAO，不强制 stream=1）', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, blob: async () => new Blob() }))
    vi.stubGlobal('fetch', fetchMock)
    const { useFavoritesStore } = await import('../../src/stores/favorites')
    const store = useFavoritesStore()
    const biliUrl = 'https://i0.hdslb.com/bfs/new_dyn/abc.jpg'
    const biliThumb = biliUrl + '@640w.webp'
    await store.add({
      url: biliUrl,
      provider: 'bilibili',
      post_id: '345678901',
      post_url: 'https://www.bilibili.com/read/cv345678901',
      title: 't',
      author: 'a',
      game: '原神',
      source: 'hot'
    })
    const cached = String(fetchMock.mock.calls[0]?.[0] ?? '')
    expect(cached).toBe(biliThumb)
    expect(cached).not.toContain('/api/image')
    expect(store.displayUrl(biliUrl, 'bilibili', 'direct')).toBe(biliThumb)
    // proxy 模式下也只是 /api/image 默认 302，不加 stream=1
    const proxied = store.displayUrl(biliUrl, 'bilibili', 'proxy')
    expect(proxied).toContain('/api/image')
    expect(proxied).not.toContain('stream=1')
    expect(proxied).toContain(encodeURIComponent(biliThumb))
  })

  it('并发 load / importJson 串行执行不互相覆盖或丢记录', async () => {
    const { useFavoritesStore } = await import('../../src/stores/favorites')
    const store = useFavoritesStore()
    const a = store.importJson(JSON.stringify([{ ...validRaw, key: 'https://a.example/1.jpg', url: 'https://a.example/1.jpg' }]))
    const b = store.importJson(JSON.stringify([{ ...validRaw, key: 'https://b.example/2.jpg', url: 'https://b.example/2.jpg' }]))
    await Promise.all([a, b, store.load()])
    await store.load()
    expect(store.items.length).toBe(2)
  })
})
