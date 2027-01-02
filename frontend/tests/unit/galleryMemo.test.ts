import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { FeedImage, FeedPost } from '../../src/api/types'
import {
  buildPostGroups,
  createPostGroupMemo,
  normalizeKeyword,
  normalizeTags
} from '../../src/stores/gallery'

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

function makeImage(n: number, postId = String(n), size: Partial<FeedImage> = {}): FeedImage {
  const image: FeedImage = {
    url: `https://img.example.com/${n}.jpg`,
    post_id: postId,
    post_url: `https://post.example.com/${postId}`,
    title: `t${n}`,
    author: 'a',
    provider: 'miyoushe',
    index: 1,
    total: 1
  }
  return { ...image, ...size }
}

function makePost(postId: string, extra: Partial<FeedPost> = {}): FeedPost {
  const post: FeedPost = {
    post_id: postId,
    provider: 'miyoushe',
    post_url: `https://post.example.com/${postId}`,
    title: `帖子 ${postId}`,
    author: 'a',
    created_at: 1000,
    cover: '',
    images: [],
    image_count: 1
  }
  return { ...post, ...extra }
}

describe('gallery 分组记忆（memo）', () => {
  it('图片追加时只重建受影响的分组，其余 PostGroup 复用旧对象', () => {
    const memo = createPostGroupMemo()
    const a1 = makeImage(1, '100')
    const a2 = makeImage(2, '100')
    const b1 = makeImage(3, '200')
    const first = memo.build([a1, a2, b1], {})
    expect(first).toHaveLength(2)
    expect(first[0].images.map((item) => item.url)).toEqual([a1.url, a2.url])
    expect(memo.stats).toMatchObject({ reused: 0, rebuilt: 2, dropped: 0 })

    const b2 = makeImage(4, '200')
    const next = memo.build([a1, a2, b1, b2], {})
    // 帖子 100 没变 → 完全同一个对象；帖子 200 多了图 → 重建
    expect(next[0]).toBe(first[0])
    expect(next[1]).not.toBe(first[1])
    expect(next[1].images).toHaveLength(2)
    expect(memo.stats).toMatchObject({ reused: 1, rebuilt: 1, dropped: 0 })
  })

  it('帖子元信息（tags / text / created_at）变化会重建该分组', () => {
    const memo = createPostGroupMemo()
    const images = [makeImage(1, '100')]
    const before = memo.build(images, {})
    expect(before[0].tags).toEqual([])
    expect(before[0].hasTags).toBe(false)
    expect(before[0].created_at).toBe(0)

    const post = makePost('100', { tags: ['#胡桃', '标签'], text: '正文', created_at: 123 })
    const after = memo.build(images, { '100': post })
    expect(after[0]).not.toBe(before[0])
    expect(after[0].tags).toEqual(['胡桃', '标签'])
    expect(after[0].hasTags).toBe(true)
    expect(after[0].text).toBe('正文')
    expect(after[0].created_at).toBe(123)
    expect(memo.stats).toMatchObject({ reused: 0, rebuilt: 1 })

    // 同一份 postMap 引用再来一次 → 直接复用
    const again = memo.build(images, { '100': post })
    expect(again[0]).toBe(after[0])
    expect(memo.stats.reused).toBe(1)
  })

  it('分组消失时丢掉记忆，记忆大小随当前页有界', () => {
    const memo = createPostGroupMemo()
    const a = makeImage(1, '100')
    const b = makeImage(2, '200')
    memo.build([a, b], {})
    const next = memo.build([b], {})
    expect(next).toHaveLength(1)
    expect(memo.stats.dropped).toBe(1)
    expect(memo.stats.reused).toBe(1)
    // 被丢掉的 key 再回来必须重建；一直还在记忆里的 b 继续复用
    const back = memo.build([a, b], {})
    expect(back[0].post_id).toBe('100')
    expect(back[1]).toBe(next[0])
    expect(memo.stats).toMatchObject({ reused: 1, rebuilt: 1, dropped: 0 })
  })

  it('buildPostGroups 是纯函数：每次新建对象、不共享内部状态', () => {
    const images = [makeImage(1, '100'), makeImage(2, '100')]
    const first = buildPostGroups(images, {})
    const second = buildPostGroups(images, {})
    expect(first).not.toBe(second)
    expect(first[0]).not.toBe(second[0])
    expect(first[0]).toMatchObject({ key: '100', post_id: '100', imageCount: 2 })
  })

  it('缺 post_id 时用图片 URL 作分组 key，并派生出卡高估算字段', () => {
    const images = [
      makeImage(1, '', { width: 800, height: 1000 }),
      makeImage(2, '200', { width: 0, height: 0 })
    ]
    const groups = buildPostGroups(images, {})
    expect(groups).toHaveLength(2)
    expect(groups[0].key).toBe(`u:${images[0].url}`)
    expect(groups[0].aspect).toBe(0.8)
    expect(groups[1].aspect).toBeNull()
    expect(groups[1].imageCount).toBe(1)
  })

  it('normalizeKeyword / normalizeTags 归一化语义不变', () => {
    expect(normalizeKeyword('  #胡桃  往生堂 ')).toBe('胡桃 往生堂')
    expect(normalizeKeyword('＃芙宁娜')).toBe('芙宁娜')
    expect(normalizeTags(['#胡桃', '胡桃', 123, '', '  #芙宁娜 '])).toEqual(['胡桃', '芙宁娜'])
    expect(normalizeTags(undefined)).toEqual([])
  })
})

describe('gallery store 分组结果不整体重建', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    window.localStorage.clear()
    fetchFeedMock.mockReset()
    fetchMetaMock.mockReset()
    fetchMetaMock.mockResolvedValue(META)
  })

  it('loadMore 追加图片后，已有帖子的 PostGroup 引用保持不变', async () => {
    const { useGalleryStore } = await import('../../src/stores/gallery')
    const store = useGalleryStore()
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1, '100'), makeImage(2, '100'), makeImage(3, '200')],
      posts: [],
      next_cursor: 'c1',
      has_more: true,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.reload()
    const before = store.groups
    expect(before).toHaveLength(2)

    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(4, '200')],
      posts: [],
      next_cursor: null,
      has_more: false,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.loadMore()
    const after = store.groups
    expect(after).not.toBe(before)
    expect(after).toHaveLength(2)
    // 帖子 100 没变 → 同一个 PostGroup 对象（PostCard 的 :group prop 不变 → 不重渲染）
    expect(after[0]).toBe(before[0])
    expect(after[1]).not.toBe(before[1])
    expect(after[1].images).toHaveLength(2)
    expect(store.postCount).toBe(2)
    expect(store.frameCount).toBe(4)
  })

  it('与列表无关的状态变化不会让 groups 重新计算', async () => {
    const { useGalleryStore } = await import('../../src/stores/gallery')
    const store = useGalleryStore()
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1, '100')],
      posts: [],
      next_cursor: null,
      has_more: false,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.reload()
    const first = store.groups
    store.keyword = '只敲不提交'
    expect(store.groups).toBe(first)
    expect(store.keyword).toBe('只敲不提交')
  })

  it('reload 的 refresh 选项透传给 fetchFeed（默认不带）', async () => {
    const { useGalleryStore } = await import('../../src/stores/gallery')
    const store = useGalleryStore()
    const empty = {
      images: [],
      posts: [],
      next_cursor: null,
      has_more: false,
      fetched_at: 't',
      cache: 'miss'
    }
    fetchFeedMock.mockResolvedValueOnce(empty)
    await store.reload()
    expect(fetchFeedMock.mock.calls[0][0].refresh).toBeUndefined()

    fetchFeedMock.mockResolvedValueOnce(empty)
    await store.reload({ refresh: true })
    expect(fetchFeedMock.mock.calls[1][0]).toMatchObject({ refresh: true })
  })

  it('loadMore 跨页去重仍按 URL 唯一（增量 URL 集合不重建）', async () => {
    const { useGalleryStore } = await import('../../src/stores/gallery')
    const store = useGalleryStore()
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1, '100'), makeImage(2, '100')],
      posts: [],
      next_cursor: 'c1',
      has_more: true,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.reload()
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(2, '100'), makeImage(3, '300')],
      posts: [],
      next_cursor: 'c2',
      has_more: true,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.loadMore()
    expect(store.images.map((image) => image.url)).toEqual([
      'https://img.example.com/1.jpg',
      'https://img.example.com/2.jpg',
      'https://img.example.com/3.jpg'
    ])
    expect(store.groups.map((group) => group.key)).toEqual(['100', '300'])
  })
})
