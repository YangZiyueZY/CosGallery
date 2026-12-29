import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { fetchFeed, fetchMeta } from '@/api'
import type { FeedImage, FeedPost, MetaResponse } from '@/api'
import { ApiError } from '@/api/client'
import { useSettingsStore } from './settings'

export interface PostGroup {
  key: string
  post_id: string
  post_url: string
  title: string
  author: string
  created_at: number
  provider: string
  images: FeedImage[]
  /** 帖子标签；feed/detail 没给就是空数组 */
  tags: string[]
  /** 帖子正文纯文本；没给就是空串（服务端筛选依据之一，前端只透传、不展示） */
  text: string
}

/** 首屏成功发起查询的快照：loadMore 只能按这份快照翻页，不能读实时输入框 */
export interface GalleryQuerySnapshot {
  providerId: string
  game: string
  source: string
  keyword: string
  keywords: string[] | undefined
  count: number
}

export const useGalleryStore = defineStore('gallery', () => {
  const settings = useSettingsStore()

  const meta = ref<MetaResponse | null>(null)
  const metaError = ref('')
  const metaLoading = ref(false)

  const providerId = ref('')
  const gameId = ref('')
  const sourceId = ref('')
  const keyword = ref('')
  const count = ref(0)
  const imageMode = computed(() => settings.imageMode)

  const images = ref<FeedImage[]>([])
  const postMap = ref<Record<string, FeedPost>>({})
  const filterKeywords = ref<string[]>([])
  const loading = ref(false)
  const loadingMore = ref(false)
  /** 首屏 / reload 错误；仅影响空列表时的整页错误态 */
  const error = ref('')
  /** 加载更多失败：只写这个字段，绝不清空 images 或覆盖 error */
  const loadMoreError = ref('')
  const hasMore = ref(false)
  const cursor = ref<string | null>(null)
  const fetchedAt = ref('')
  const cacheState = ref('')
  const loaded = ref(false)
  /** 是否已应用过一次默认选择 */
  const initialized = ref(false)
  /** 最近一次 applyDefaults 对应的 settings.settingsVersion */
  const defaultsVersion = ref(-1)

  let controller: AbortController | null = null
  let loadMoreController: AbortController | null = null
  let seq = 0
  let metaPromise: Promise<void> | null = null
  let lastQuery: GalleryQuerySnapshot | null = null

  // 暂时在前端隐藏 X (Twitter) 数据源（保留 provider 代码与后端能力，便于后续恢复）
  const HIDDEN_PROVIDER_IDS = new Set(['x'])
  const visibleProviders = (list: MetaResponse['providers']) =>
    list.filter((item) => !HIDDEN_PROVIDER_IDS.has(item.id))

  const providers = computed(() => visibleProviders(meta.value?.providers ?? []))
  const activeProvider = computed(
    () => providers.value.find((item) => item.id === providerId.value) ?? providers.value[0] ?? null
  )
  const games = computed(() => activeProvider.value?.games ?? [])
  const activeGame = computed(
    () => games.value.find((item) => item.id === gameId.value) ?? games.value[0] ?? null
  )
  const sources = computed(() => activeGame.value?.sources ?? [])
  const activeSource = computed(
    () => sources.value.find((item) => item.id === sourceId.value) ?? sources.value[0] ?? null
  )
  const isSearch = computed(() => activeSource.value?.id === 'search')
  const sourceLabel = computed(() => activeSource.value?.label ?? '')
  const crumb = computed(() => {
    const bits = [activeGame.value?.name, activeSource.value?.label].filter(Boolean)
    return bits.join(' · ')
  })

  /** 关键词归一化：trim、去前导 #（# / ＃）、压缩空白 */
  function normalizeKeyword(raw: string): string {
    return String(raw ?? '')
      .trim()
      .replace(/^[#＃]+/, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  /** 标签去重 + 去前导 #；接口没给 / 形状不对就当没有 */
  function normalizeTags(raw: unknown): string[] {
    if (!Array.isArray(raw)) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const tag = normalizeKeyword(item)
      if (!tag) continue
      const lower = tag.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      out.push(tag)
    }
    return out
  }

  function buildGroups(list: FeedImage[]): PostGroup[] {
    const order: string[] = []
    const map = new Map<string, PostGroup>()
    for (const image of list) {
      const key = image.post_id ? String(image.post_id) : `u:${image.url}`
      let group = map.get(key)
      if (!group) {
        const post = postMap.value[image.post_id]
        group = {
          key,
          post_id: image.post_id,
          post_url: image.post_url || post?.post_url || '',
          title: image.title || post?.title || '',
          author: image.author || post?.author || '',
          created_at: post?.created_at ?? 0,
          provider: image.provider,
          images: [],
          tags: normalizeTags(post?.tags),
          text: typeof post?.text === 'string' ? post.text : ''
        }
        map.set(key, group)
        order.push(key)
      }
      group.images.push(image)
    }
    return order.map((key) => map.get(key) as PostGroup)
  }

  const visibleImages = computed<FeedImage[]>(() => images.value)
  const groups = computed<PostGroup[]>(() => buildGroups(images.value))
  const filterActive = computed(() => filterKeywords.value.length > 0)
  const frameCount = computed(() => images.value.length)
  const postCount = computed(() => groups.value.length)

  function normalizeSelection(): void {
    const list = providers.value
    if (!list.length) return
    if (!list.some((item) => item.id === providerId.value)) {
      providerId.value = list[0].id
    }
    const provider = list.find((item) => item.id === providerId.value) ?? list[0]
    const gameList = provider.games
    if (!gameList.some((item) => item.id === gameId.value)) {
      gameId.value = gameList[0]?.id ?? ''
    }
    const game = gameList.find((item) => item.id === gameId.value) ?? gameList[0]
    const sourceList = game?.sources ?? []
    if (!sourceList.some((item) => item.id === sourceId.value)) {
      sourceId.value = sourceList[0]?.id ?? ''
    }
  }

  /** 首屏：拉 /api/meta（单飞去重），未初始化时应用默认源 */
  function ensureMeta(): Promise<void> {
    if (metaPromise) return metaPromise
    if (meta.value) {
      if (!initialized.value) applyDefaults()
      return Promise.resolve()
    }
    metaLoading.value = true
    metaPromise = (async () => {
      try {
        meta.value = await fetchMeta()
        metaError.value = ''
      } catch (cause) {
        metaError.value =
          cause instanceof ApiError
            ? cause.display
            : cause instanceof Error
              ? cause.message
              : '元数据加载失败'
      } finally {
        metaLoading.value = false
        metaPromise = null
      }
      if (meta.value && !initialized.value) applyDefaults()
    })()
    return metaPromise
  }

  /** 按偏好（localStorage）重选默认源 / 默认游戏 / 每页张数，并清空搜索关键词 */
  function applyDefaults(): void {
    if (!meta.value) return
    const list = providers.value
    const provider = list.find((item) => item.id === settings.defaultProvider) ?? list[0]
    providerId.value = provider?.id ?? ''
    const game =
      provider?.games.find((item) => item.id === settings.defaultGame) ?? provider?.games[0]
    gameId.value = game?.id ?? ''
    sourceId.value = game?.sources[0]?.id ?? ''
    count.value = settings.pageSize
    keyword.value = ''
    initialized.value = true
    defaultsVersion.value = settings.settingsVersion
  }

  function abort(): void {
    controller?.abort()
    controller = null
    loadMoreController?.abort()
    loadMoreController = null
  }

  function currentKeywords(): string[] | undefined {
    return filterKeywords.value.length ? filterKeywords.value.slice() : undefined
  }

  async function reload(options: { keepImages?: boolean } = {}): Promise<void> {
    if (!meta.value) await ensureMeta()
    normalizeSelection()
    // 作废在途首屏与在途分页请求
    abort()
    seq += 1
    const ticket = seq
    loadingMore.value = false
    error.value = ''
    loadMoreError.value = ''
    cursor.value = null
    // 非搜索源强制清空关键词；lastQuery 快照也只用规范化后的搜索词
    const effectiveKeyword = isSearch.value ? keyword.value.trim() : ''
    if (!isSearch.value) keyword.value = ''
    lastQuery = {
      providerId: providerId.value,
      game: activeGame.value?.id ?? '',
      source: activeSource.value?.id ?? '',
      keyword: effectiveKeyword,
      keywords: currentKeywords(),
      count: count.value
    }
    // 搜索源没填关键词时不发请求
    if (isSearch.value && !effectiveKeyword) {
      images.value = []
      postMap.value = {}
      cursor.value = null
      hasMore.value = false
      loading.value = false
      loaded.value = true
      return
    }
    controller = new AbortController()
    const activeController = controller
    loading.value = !options.keepImages
    try {
      const response = await fetchFeed(
        {
          provider: lastQuery.providerId,
          game: lastQuery.game,
          source: lastQuery.source,
          keyword: lastQuery.keyword,
          keywords: lastQuery.keywords,
          count: lastQuery.count
        },
        activeController.signal
      )
      if (ticket !== seq) return
      images.value = response.images ?? []
      postMap.value = Object.fromEntries((response.posts ?? []).map((post) => [post.post_id, post]))
      cursor.value = response.next_cursor
      hasMore.value = Boolean(response.has_more)
      fetchedAt.value = response.fetched_at
      cacheState.value = response.cache
      loaded.value = true
      error.value = ''
      loadMoreError.value = ''
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return
      if (ticket !== seq) return
      // 首屏失败才清空列表与游标并写整页 error；若 keepImages 保留了旧列表，模板仍不隐藏卡片
      if (!options.keepImages || !images.value.length) {
        images.value = []
        postMap.value = {}
        cursor.value = null
        hasMore.value = false
      }
      error.value =
        cause instanceof ApiError
          ? cause.display
          : cause instanceof Error
            ? cause.message
            : '加载失败'
    } finally {
      if (ticket === seq) loading.value = false
      if (controller === activeController) controller = null
    }
  }

  async function loadMore(): Promise<void> {
    if (!hasMore.value || loadingMore.value || loading.value) return
    const nextCursor = cursor.value
    if (!nextCursor) return
    // 只使用首屏快照与游标；若快照意外缺失则丢弃游标不再发请求
    if (!lastQuery) {
      hasMore.value = false
      return
    }
    const querySnapshot: GalleryQuerySnapshot = {
      ...lastQuery,
      keywords: lastQuery.keywords ? lastQuery.keywords.slice() : undefined
    }
    loadingMore.value = true
    loadMoreError.value = ''
    const ticket = seq
    const moreController = new AbortController()
    loadMoreController?.abort()
    loadMoreController = moreController
    try {
      const response = await fetchFeed(
        {
          provider: querySnapshot.providerId,
          game: querySnapshot.game,
          source: querySnapshot.source,
          keyword: querySnapshot.keyword,
          keywords: querySnapshot.keywords,
          count: querySnapshot.count,
          cursor: nextCursor
        },
        moreController.signal
      )
      if (ticket !== seq) return
      const seen = new Set(images.value.map((image) => image.url))
      const fresh = (response.images ?? []).filter((image) => !seen.has(image.url))
      images.value = images.value.concat(fresh)
      postMap.value = {
        ...postMap.value,
        ...Object.fromEntries((response.posts ?? []).map((post) => [post.post_id, post]))
      }
      cursor.value = response.next_cursor
      hasMore.value = Boolean(response.has_more)
      cacheState.value = response.cache
      loadMoreError.value = ''
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return
      if (ticket !== seq) return
      loadMoreError.value =
        cause instanceof ApiError
          ? cause.display
          : cause instanceof Error
            ? cause.message
            : '加载更多失败'
    } finally {
      if (ticket === seq) loadingMore.value = false
      if (loadMoreController === moreController) loadMoreController = null
    }
  }

  function addFilterKeyword(raw: string): string[] {
    const added: string[] = []
    const seen = new Set(filterKeywords.value.map((item) => item.toLowerCase()))
    for (const part of String(raw ?? '').split(/[,，]/)) {
      const word = normalizeKeyword(part)
      if (!word) continue
      const lower = word.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      added.push(word)
    }
    if (added.length) {
      filterKeywords.value = filterKeywords.value.concat(added)
      void reload()
    }
    return added
  }

  function removeFilterKeyword(word: string): void {
    const target = normalizeKeyword(word).toLowerCase()
    if (!target) return
    const next = filterKeywords.value.filter((item) => item.toLowerCase() !== target)
    if (next.length === filterKeywords.value.length) return
    filterKeywords.value = next
    void reload()
  }

  function resetFilterKeywords(): boolean {
    if (!filterKeywords.value.length) return false
    filterKeywords.value = []
    return true
  }

  function clearFilterKeywords(): void {
    if (resetFilterKeywords()) void reload()
  }

  function setProvider(id: string): void {
    if (HIDDEN_PROVIDER_IDS.has(id)) return
    providerId.value = id
    gameId.value = ''
    sourceId.value = ''
    keyword.value = ''
    resetFilterKeywords()
    void reload()
  }

  function setGame(id: string): void {
    gameId.value = id
    sourceId.value = ''
    keyword.value = ''
    resetFilterKeywords()
    void reload()
  }

  function setSource(id: string): void {
    sourceId.value = id
    if (id !== 'search') keyword.value = ''
    resetFilterKeywords()
    void reload()
  }

  function setKeyword(value: string): void {
    keyword.value = value
    void reload()
  }

  function setCount(value: number): void {
    if (count.value === value) return
    count.value = value
    void reload()
  }

  function dispose(): void {
    abort()
  }

  return {
    meta,
    metaError,
    metaLoading,
    providerId,
    gameId,
    sourceId,
    keyword,
    count,
    imageMode,
    images,
    filterKeywords,
    visibleImages,
    groups,
    loading,
    loadingMore,
    error,
    loadMoreError,
    hasMore,
    fetchedAt,
    cacheState,
    loaded,
    initialized,
    defaultsVersion,
    providers,
    activeProvider,
    games,
    activeGame,
    sources,
    activeSource,
    isSearch,
    sourceLabel,
    crumb,
    frameCount,
    postCount,
    filterActive,
    ensureMeta,
    applyDefaults,
    reload,
    loadMore,
    setProvider,
    setGame,
    setSource,
    setKeyword,
    setCount,
    addFilterKeyword,
    removeFilterKeyword,
    clearFilterKeywords,
    dispose
  }
})