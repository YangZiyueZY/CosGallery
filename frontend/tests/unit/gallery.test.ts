import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const fetchFeedMock = vi.fn()
const fetchMetaMock = vi.fn()

vi.mock('@/api', () => ({
  fetchFeed: (...args: unknown[]) => fetchFeedMock(...args),
  fetchMeta: (...args: unknown[]) => fetchMetaMock(...args)
}))

const META = {
  app: 'cosgallery',
  version: '1',
  api_version: '1',
  limits: { max_count: 100, default_count: 20 },
  providers: [
    {
      id: 'miyoushe',
      name: '米游社',
      games: [
        {
          id: 'bh3',
          name: '崩坏3',
          aliases: [],
          sources: [
            { id: 'hot', label: '热门' },
            { id: 'search', label: '搜索' }
          ]
        }
      ]
    }
  ]
}

function makeImage(n: number) {
  return {
    url: `https://img.example.com/${n}.jpg`,
    post_id: String(n),
    post_url: 'https://post.example.com/' + n,
    title: 't' + n,
    author: 'a',
    provider: 'miyoushe',
    index: 1,
    total: 1
  }
}

describe('gallery store 分页快照与错误隔离', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    window.localStorage.clear()
    fetchFeedMock.mockReset()
    fetchMetaMock.mockReset()
    fetchMetaMock.mockResolvedValue(META)
  })

  it('ensureMeta 单飞去重且只在未初始化时应用默认选择', async () => {
    const { useGalleryStore } = await import('../../src/stores/gallery')
    const store = useGalleryStore()
    const p1 = store.ensureMeta()
    const p2 = store.ensureMeta()
    await Promise.all([p1, p2])
    expect(fetchMetaMock).toHaveBeenCalledTimes(1)
    expect(store.providerId).toBe('miyoushe')
    expect(store.gameId).toBe('bh3')
    expect(store.sourceId).toBe('hot')
  })

  it('非搜索源强制不带 keyword，loadMore 只使用 lastQuery 快照', async () => {
    const { useGalleryStore } = await import('../../src/stores/gallery')
    const store = useGalleryStore()
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1)],
      posts: [],
      next_cursor: 'cur-1',
      has_more: true,
      fetched_at: 't',
      cache: 'hit'
    })
    store.keyword = 'should-not-send'
    await store.reload()
    expect(fetchFeedMock.mock.calls[0][0].keyword).toBe('')

    // 模拟用户在输入框输入但未提交（直接改 store.keyword）
    store.keyword = 'unsent-typing'
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(2)],
      posts: [],
      next_cursor: null,
      has_more: false,
      fetched_at: 't',
      cache: 'miss'
    })
    await store.loadMore()
    expect(fetchFeedMock.mock.calls[1][0]).toMatchObject({
      keyword: '',
      cursor: 'cur-1',
      provider: 'miyoushe'
    })
    expect(fetchFeedMock.mock.calls[1][1]).toBeInstanceOf(AbortSignal)
  })

  it('搜索源 loadMore 使用首屏关键词快照而非实时输入', async () => {
    const { useGalleryStore } = await import('../../src/stores/gallery')
    const store = useGalleryStore()
    await store.ensureMeta()
    store.sourceId = 'search'
    store.keyword = '胡桃'
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1)],
      posts: [],
      next_cursor: 'c1',
      has_more: true,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.reload()
    store.keyword = '芙宁娜'
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(2)],
      posts: [],
      next_cursor: null,
      has_more: false,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.loadMore()
    expect(fetchFeedMock.mock.calls[1][0].keyword).toBe('胡桃')
  })

  it('loadMore 失败只写 loadMoreError，保留 images 且不清空 error', async () => {
    const { useGalleryStore } = await import('../../src/stores/gallery')
    const store = useGalleryStore()
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1)],
      posts: [],
      next_cursor: 'c1',
      has_more: true,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.reload()
    fetchFeedMock.mockRejectedValueOnce(new Error('分页网络失败'))
    await store.loadMore()
    expect(store.loadMoreError).toContain('分页网络失败')
    expect(store.error).toBe('')
    expect(store.images.length).toBe(1)
    expect(store.loadingMore).toBe(false)
  })

  it('reload 与 dispose 会中止在途 loadMore 请求', async () => {
    const { useGalleryStore } = await import('../../src/stores/gallery')
    const store = useGalleryStore()
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1)],
      posts: [],
      next_cursor: 'c1',
      has_more: true,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.reload()
    let capturedSignal: AbortSignal | undefined
    fetchFeedMock.mockImplementationOnce((_q: unknown, signal?: AbortSignal) => {
      capturedSignal = signal
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'))
        })
      })
    })
    const p = store.loadMore()
    expect(capturedSignal).toBeDefined()
    await store.reload()
    await p
    expect(capturedSignal?.aborted).toBe(true)
    store.dispose()
  })
})