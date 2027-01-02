import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { FeedImage, FeedPost } from '../../src/api/types'
import {
  authorKeysOf,
  buildBlockedAuthorIndex,
  canSaveWithLicense,
  createGovernanceOptions,
  governanceConditionKey,
  governanceHiddenReason,
  isAiMarked,
  isAuthorBlocked,
  isSaveBlocked,
  normalizeAuthorKey,
  resolveLicense
} from '../../src/lib/governance'
import {
  DownloadBlockedError,
  downloadBlockedReason,
  downloadImage,
  isDownloadBlocked
} from '../../src/lib/download'
import {
  buildPostGroups,
  createPostGroupMemo,
  useGalleryStore
} from '../../src/stores/gallery'
import { useSettingsStore } from '../../src/stores/settings'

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

function makeImage(n: number, postId = String(n), extra: Partial<FeedImage> = {}): FeedImage {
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
  return { ...image, ...extra }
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

describe('governance 纯函数：AI / 屏蔽作者 / 授权三态', () => {
  it('normalizeAuthorKey 去空白 + 小写，空值归一为空串', () => {
    expect(normalizeAuthorKey(' 白昼 泠泠 ')).toBe('白昼泠泠')
    expect(normalizeAuthorKey('Fox MAX')).toBe('foxmax')
    expect(normalizeAuthorKey(301188402)).toBe('301188402')
    expect(normalizeAuthorKey(null)).toBe('')
    expect(normalizeAuthorKey(undefined)).toBe('')
  })

  it('buildBlockedAuthorIndex 丢弃空串并归一化去重', () => {
    const index = buildBlockedAuthorIndex([' BaiLu ', 'bailu', '', '   ', 123, null])
    expect(Array.from(index).sort()).toEqual(['123', 'bailu'])
    expect(buildBlockedAuthorIndex(undefined).size).toBe(0)
  })

  it('isAiMarked 只认严格 is_ai === true：缺失 / null / 非布尔都不算 AI', () => {
    expect(isAiMarked({ is_ai: true })).toBe(true)
    expect(isAiMarked({ is_ai: false })).toBe(false)
    expect(isAiMarked({ is_ai: null })).toBe(false)
    expect(isAiMarked({})).toBe(false)
    expect(isAiMarked(null)).toBe(false)
    // 上游脏数据（字符串 'true'）也不算，宁漏杀不错杀
    expect(isAiMarked({ is_ai: 'true' as unknown as boolean })).toBe(false)
  })

  it('authorKeysOf 覆盖 author 昵称、author_info.nickname 与 uid 并去重', () => {
    const keys = authorKeysOf({
      author: '阿明',
      author_info: { nickname: ' 阿明 ', uid: 10086 }
    })
    expect(keys).toEqual(['阿明', '10086'])
    expect(authorKeysOf(null)).toEqual([])
  })

  it('isAuthorBlocked 同时比对 author / nickname / uid，去空白且大小写不敏感', () => {
    const index = buildBlockedAuthorIndex(['bailu', '  白昼 泠泠 ', '301188402'])
    expect(isAuthorBlocked({ author: 'BaiLu' }, index)).toBe(true)
    expect(isAuthorBlocked({ author: '白昼泠泠' }, index)).toBe(true)
    expect(isAuthorBlocked({ author: 'x', author_info: { nickname: 'BAI LU' } }, index)).toBe(true)
    expect(isAuthorBlocked({ author: 'x', author_info: { uid: 301188402 } }, index)).toBe(true)
    expect(isAuthorBlocked({ author: 'x', author_info: { uid: '301188402' } }, index)).toBe(true)
    expect(isAuthorBlocked({ author: '路人甲' }, index)).toBe(false)
    expect(isAuthorBlocked({ author: 'BaiLu' }, [])).toBe(false)
    expect(isAuthorBlocked({ author: 'BaiLu' }, ['bailu'])).toBe(true)
    // 只做精确匹配，不做包含 / 模糊匹配
    expect(isAuthorBlocked({ author: 'BaiLux' }, index)).toBe(false)
  })

  it('resolveLicense 三态：缺失=unknown、===1=restricted、其余数值=allowed', () => {
    expect(resolveLicense({})).toBe('unknown')
    expect(resolveLicense(null)).toBe('unknown')
    expect(resolveLicense({ copyright: null })).toBe('unknown')
    expect(resolveLicense({ copyright: {} })).toBe('unknown')
    expect(resolveLicense({ copyright: { republish_authorization: null } })).toBe('unknown')
    expect(resolveLicense({ copyright: { is_original: true } })).toBe('unknown')
    expect(resolveLicense({ copyright: { republish_authorization: 1 } })).toBe('restricted')
    expect(resolveLicense({ copyright: { republish_authorization: 0 } })).toBe('allowed')
    expect(resolveLicense({ copyright: { republish_authorization: 2 } })).toBe('allowed')
  })

  it('resolveLicense 多参数：帖子层有定论听帖子层，缺失再回落图片层', () => {
    const restricted = { copyright: { republish_authorization: 1 } }
    const allowed = { copyright: { republish_authorization: 0 } }
    const unknown = {}
    expect(resolveLicense(unknown, restricted)).toBe('restricted')
    expect(resolveLicense(unknown, allowed)).toBe('allowed')
    expect(resolveLicense(restricted, allowed)).toBe('restricted')
    expect(resolveLicense(allowed, restricted)).toBe('allowed')
    expect(resolveLicense(unknown, unknown)).toBe('unknown')
  })

  it('保存权限：只有 restricted 禁保存，unknown 与 allowed 都允许', () => {
    expect(canSaveWithLicense('allowed')).toBe(true)
    expect(canSaveWithLicense('unknown')).toBe(true)
    expect(canSaveWithLicense('restricted')).toBe(false)
    expect(isSaveBlocked({ copyright: { republish_authorization: 1 } })).toBe(true)
    expect(isSaveBlocked({ copyright: { republish_authorization: 2 } })).toBe(false)
    expect(isSaveBlocked({})).toBe(false)
  })

  it('governanceHiddenReason：屏蔽作者优先于 AI，字段缺失不隐藏', () => {
    const options = createGovernanceOptions(true, ['阿明'])
    expect(governanceHiddenReason({ author: '阿明' }, undefined, options)).toBe('author')
    expect(
      governanceHiddenReason({ author: '阿明', is_ai: true }, undefined, options)
    ).toBe('author')
    expect(governanceHiddenReason({ author: '别人', is_ai: true }, undefined, options)).toBe('ai')
    // 帖子层（post）命中同样隐藏
    expect(governanceHiddenReason({ author: '别人' }, { is_ai: true }, options)).toBe('ai')
    expect(governanceHiddenReason({ author: '别人' }, { author: '阿明' }, options)).toBe('author')
    // 缺失 / null 一律不隐藏
    expect(governanceHiddenReason({}, {}, options)).toBe('')
    expect(governanceHiddenReason({ is_ai: null }, { is_ai: null }, options)).toBe('')
    // 关掉 hideAi 后 AI 帖保留
    const off = createGovernanceOptions(false, [])
    expect(governanceHiddenReason({ is_ai: true }, undefined, off)).toBe('')
  })

  it('governanceConditionKey 随条件变化，且与屏蔽名单顺序无关', () => {
    const a = createGovernanceOptions(true, ['b', 'a'])
    const b = createGovernanceOptions(true, ['A', 'B', 'b'])
    const c = createGovernanceOptions(false, ['a', 'b'])
    const d = createGovernanceOptions(true, ['a'])
    expect(governanceConditionKey(a)).toBe(governanceConditionKey(b))
    expect(governanceConditionKey(a)).not.toBe(governanceConditionKey(c))
    expect(governanceConditionKey(a)).not.toBe(governanceConditionKey(d))
    expect(governanceConditionKey(createGovernanceOptions('yes', []))).toBe('ai:0|b:')
  })
})

describe('download 保存门禁（只有 restricted 禁用，unknown / allowed 照旧）', () => {
  let clicked: HTMLAnchorElement[]

  beforeEach(() => {
    vi.useFakeTimers()
    clicked = []
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this)
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('restricted：发请求前就拦下，不触发下载', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const gate = { copyright: { is_original: false, republish_authorization: 1 } }
    expect(isDownloadBlocked(gate)).toBe(true)
    expect(downloadBlockedReason(gate)).toContain('仅可浏览')
    await expect(
      downloadImage('https://img.example.com/1.jpg', 'miyoushe', gate)
    ).rejects.toBeInstanceOf(DownloadBlockedError)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(clicked).toHaveLength(0)
  })

  it('restricted 走中转源（skland）同样拦截，不生成 /api/download 链接', async () => {
    await expect(
      downloadImage('https://cdn.example.com/a.png', 'skland', { license: 'restricted' })
    ).rejects.toBeInstanceOf(DownloadBlockedError)
    expect(clicked).toHaveLength(0)
  })

  it('unknown（不传 gate / copyright 缺失或 null）一律允许，直连仍走 fetch → blob', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, blob: async () => new Blob(['x']) }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(downloadImage('https://img.example.com/1.jpg', 'miyoushe')).resolves.toBe('blob')
    await expect(
      downloadImage('https://img.example.com/2.jpg', 'miyoushe', { copyright: null })
    ).resolves.toBe('blob')
    await expect(
      downloadImage('https://img.example.com/3.jpg', 'miyoushe', { copyright: {} })
    ).resolves.toBe('blob')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(clicked).toHaveLength(3)
    expect(clicked[0].download).toBe('1.jpg')
  })

  it('allowed 与 unknown 的 skland 仍走 /api/download 中转（分流行为不改）', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      downloadImage('https://cdn.example.com/a.png', 'skland', {
        copyright: { republish_authorization: 0 }
      })
    ).resolves.toBe('relay')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(clicked[0].getAttribute('href')).toBe(
      '/api/download?url=' + encodeURIComponent('https://cdn.example.com/a.png')
    )
    expect(clicked[0].download).toBe('a.png')
  })
})

describe('分组记忆化感知过滤条件（conditionKey）与分组授权字段', () => {
  it('条件 key 不变复用旧对象；key 变化整体重建且不计 dropped', () => {
    const memo = createPostGroupMemo()
    const images = [makeImage(1, '100'), makeImage(2, '200')]
    const first = memo.build(images, {}, 'ai:1|b:')
    const same = memo.build(images, {}, 'ai:1|b:')
    expect(same[0]).toBe(first[0])
    expect(same[1]).toBe(first[1])
    expect(memo.stats).toMatchObject({ reused: 2, rebuilt: 0, dropped: 0 })
    const changed = memo.build(images, {}, 'ai:1|b:阿明')
    expect(changed[0]).not.toBe(first[0])
    expect(memo.stats).toMatchObject({ reused: 0, rebuilt: 2, dropped: 0 })
    // 新条件记忆继续有效
    const again = memo.build(images, {}, 'ai:1|b:阿明')
    expect(again[0]).toBe(changed[0])
    expect(memo.stats.reused).toBe(2)
  })

  it('PostGroup.license 取帖子层优先、图片层兜底，缺失 = unknown', () => {
    const imageRestricted = makeImage(1, '100', { copyright: { republish_authorization: 1 } })
    const onlyImage = buildPostGroups([imageRestricted], {})
    expect(onlyImage[0].license).toBe('restricted')

    const missing = buildPostGroups([makeImage(2, '200')], {})
    expect(missing[0].license).toBe('unknown')

    const postAllowed = buildPostGroups([imageRestricted], {
      '100': makePost('100', { copyright: { republish_authorization: 0 } })
    })
    expect(postAllowed[0].license).toBe('allowed')
  })
})

describe('gallery store 治理过滤：内存过滤 + 游标分页不受影响', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    window.localStorage.clear()
    fetchFeedMock.mockReset()
    fetchMetaMock.mockReset()
    fetchMetaMock.mockResolvedValue(META)
  })

  it('默认 hideAi=true：隐藏 is_ai===true（图片层或帖子层），缺失 / null 保留', async () => {
    const store = useGalleryStore()
    const settings = useSettingsStore()
    expect(settings.hideAi).toBe(true)
    fetchFeedMock.mockResolvedValueOnce({
      images: [
        makeImage(1, 'ai-image', { is_ai: true }),
        makeImage(2, 'ok-image', { is_ai: false }),
        makeImage(3, 'unknown-image'),
        makeImage(4, 'ai-post')
      ],
      posts: [
        makePost('ai-post', { is_ai: true }),
        makePost('ok-image', { is_ai: false }),
        makePost('unknown-image', { is_ai: null })
      ],
      next_cursor: null,
      has_more: false,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.reload()
    expect(store.images.map((image) => image.url)).toEqual([
      'https://img.example.com/2.jpg',
      'https://img.example.com/3.jpg'
    ])
    expect(store.groups.map((group) => group.key)).toEqual(['ok-image', 'unknown-image'])
    expect(store.filteredAiCount).toBe(2)
    expect(store.filteredAuthorCount).toBe(0)
    expect(store.governanceFilterActive).toBe(true)
    expect(store.frameCount).toBe(2)
    expect(store.postCount).toBe(2)
  })

  it('关掉 hideAi 后同一份内存数据立即恢复显示，不重新请求', async () => {
    const store = useGalleryStore()
    const settings = useSettingsStore()
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1, '100', { is_ai: true }), makeImage(2, '200')],
      posts: [],
      next_cursor: null,
      has_more: false,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.reload()
    expect(store.images).toHaveLength(1)
    settings.save({ hideAi: false })
    expect(store.images.map((image) => image.url)).toEqual([
      'https://img.example.com/1.jpg',
      'https://img.example.com/2.jpg'
    ])
    expect(store.filteredAiCount).toBe(0)
    expect(store.governanceFilterActive).toBe(false)
    expect(fetchFeedMock).toHaveBeenCalledTimes(1)
  })

  it('blockedAuthors 命中 author 昵称 / author_info.nickname / uid（图片层或帖子层）即隐藏', async () => {
    const store = useGalleryStore()
    const settings = useSettingsStore()
    settings.save({ hideAi: false, blockedAuthors: ['BaiLu', ' 白昼 泠泠 ', '301188402'] })
    fetchFeedMock.mockResolvedValueOnce({
      images: [
        makeImage(1, 'p1', { author: 'bailu' }),
        makeImage(2, 'p2', { author: '白昼泠泠' }),
        makeImage(3, 'p3', { author: 'x', author_info: { nickname: 'BAILU' } }),
        makeImage(4, 'p4', { author: 'x', author_info: { uid: 301188402 } }),
        makeImage(5, 'p5', { author: '别人' }),
        makeImage(6, 'p6', { author: '别人' })
      ],
      posts: [makePost('p6', { author: '白昼 泠泠' })],
      next_cursor: null,
      has_more: false,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.reload()
    expect(store.images.map((image) => image.url)).toEqual([
      'https://img.example.com/5.jpg'
    ])
    expect(store.filteredAuthorCount).toBe(5)
    expect(store.filteredAiCount).toBe(0)
    expect(store.postCount).toBe(1)
  })

  it('切换屏蔽名单：groups 立即重建（记忆感知条件变化），0 请求', async () => {
    const store = useGalleryStore()
    const settings = useSettingsStore()
    settings.save({ hideAi: false })
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1, '100', { author: '阿明' }), makeImage(2, '200', { author: '路人' })],
      posts: [],
      next_cursor: null,
      has_more: false,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.reload()
    const before = store.groups
    expect(before).toHaveLength(2)

    settings.save({ blockedAuthors: ['阿明'] })
    const after = store.groups
    expect(after.map((group) => group.key)).toEqual(['200'])
    // 剩下那条在条件变化后按新条件重建（旧记忆整体作废）
    expect(after[0]).not.toBe(before[1])
    expect(fetchFeedMock).toHaveBeenCalledTimes(1)

    settings.save({ blockedAuthors: [] })
    expect(store.groups.map((group) => group.key)).toEqual(['100', '200'])
    expect(fetchFeedMock).toHaveBeenCalledTimes(1)
  })

  it('整页被过滤时不推进游标：has_more 保留，loadMore 用服务端游标继续', async () => {
    const store = useGalleryStore()
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1, 'p1', { is_ai: true }), makeImage(2, 'p2', { is_ai: true })],
      posts: [],
      next_cursor: 'c1',
      has_more: true,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.reload()
    expect(store.images).toHaveLength(0)
    expect(store.hasMore).toBe(true)
    expect(store.cursor).toBe('c1')

    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1, 'p1', { is_ai: true }), makeImage(3, 'p3')],
      posts: [],
      next_cursor: 'c2',
      has_more: true,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.loadMore()
    expect(fetchFeedMock.mock.calls[1][0]).toMatchObject({ cursor: 'c1' })
    expect(store.images.map((image) => image.url)).toEqual(['https://img.example.com/3.jpg'])
    expect(store.cursor).toBe('c2')
    expect(store.hasMore).toBe(true)

    // 第三页：只有被过滤条目 → has_more 变 false，可见列表仍只有 p3
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(4, 'p4', { is_ai: true })],
      posts: [],
      next_cursor: null,
      has_more: false,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.loadMore()
    expect(fetchFeedMock.mock.calls[2][0]).toMatchObject({ cursor: 'c2' })
    expect(store.images.map((image) => image.url)).toEqual(['https://img.example.com/3.jpg'])
    expect(store.hasMore).toBe(false)
    expect(store.filteredAiCount).toBe(3)
  })

  it('被过滤条目照样参与跨页 URL 去重（不会被重复计入可见列表）', async () => {
    const store = useGalleryStore()
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1, 'p1', { is_ai: true }), makeImage(2, 'p2')],
      posts: [],
      next_cursor: 'c1',
      has_more: true,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.reload()
    fetchFeedMock.mockResolvedValueOnce({
      images: [makeImage(1, 'p1', { is_ai: true }), makeImage(2, 'p2'), makeImage(3, 'p3')],
      posts: [],
      next_cursor: null,
      has_more: false,
      fetched_at: 't',
      cache: 'hit'
    })
    await store.loadMore()
    expect(store.images.map((image) => image.url)).toEqual([
      'https://img.example.com/2.jpg',
      'https://img.example.com/3.jpg'
    ])
  })
})
