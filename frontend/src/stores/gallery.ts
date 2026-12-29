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
  /**
   * 二步筛选关键词（AND）：作为 /api/feed?keywords= 交给服务端匹配，前端不再本地过滤；
   * 与搜索源的 API 级 keyword 相互独立。响应里的 keywords 字段老接口可能缺失，这里始终以已选关键词为准。
   */
  const filterKeywords = ref<string[]>([])
  const loading = ref(false)
  const loadingMore = ref(false)
  const error = ref('')
  const hasMore = ref(false)
  const cursor = ref<string | null>(null)
  const fetchedAt = ref('')
  const cacheState = ref('')
  const loaded = ref(false)

  let controller: AbortController | null = null
  let seq = 0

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
    // 必须先 trim 再去 #：用户常输入「 #胡桃 」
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

  /** 一个帖子一张卡：帖内图片保持接口返回顺序 */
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

  /**
   * 可见图片：服务端已按 keywords 过滤，前端不再做任何本地过滤；
   * 保留这个别名只为兼容旧调用点，内容始终等于 images。
   */
  const visibleImages = computed<FeedImage[]>(() => images.value)

  /** 列表分组：PostCard 列表 / 空状态 / 灯箱都用这一份，直接来自服务端返回 */
  const groups = computed<PostGroup[]>(() => buildGroups(images.value))

  const filterActive = computed(() => filterKeywords.value.length > 0)

  /** 当前服务端返回结果（服务端不再返回未筛选总数，也不再有「x / y」） */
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

  /** 首屏：拉 /api/meta，再按偏好（localStorage）选默认源 / 默认游戏 */
  async function ensureMeta(): Promise<void> {
    if (meta.value) return
    metaLoading.value = true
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
    }
    if (!meta.value) return
    const list = providers.value
    const preferredProvider = list.find((item) => item.id === settings.defaultProvider)
    const provider = preferredProvider ?? list[0]
    providerId.value = provider?.id ?? ''
    const preferredGame = provider?.games.find((item) => item.id === settings.defaultGame)
    const game = preferredGame ?? provider?.games[0]
    gameId.value = game?.id ?? ''
    sourceId.value = game?.sources[0]?.id ?? ''
    count.value = settings.pageSize
  }

  /** 按偏好（localStorage）重选默认源 / 默认游戏 / 每页张数 */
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
  }

  function abort(): void {
    controller?.abort()
    controller = null
  }

  /** 当前筛选关键词快照；空数组不传，避免请求里出现空的 keywords */
  function currentKeywords(): string[] | undefined {
    return filterKeywords.value.length ? filterKeywords.value.slice() : undefined
  }

  async function reload(options: { keepImages?: boolean } = {}): Promise<void> {
    if (!meta.value) await ensureMeta()
    normalizeSelection()
    // 作废在途请求（含 loadMore 的结果校验），筛选变更后旧响应一律丢弃
    abort()
    seq += 1
    const ticket = seq
    loadingMore.value = false
    error.value = ''
    // 换关键词 / 搜索词 / 数据源都是重新从首页取：旧游标立即失效，
    // 避免任何路径把旧筛选的 cursor 带到新筛选（各源游标口径不同，不可跨条件复用）。
    cursor.value = null
    // 搜索源没填关键词时不发请求；也要让上一轮响应失效，避免旧数据回填
    if (isSearch.value && !keyword.value.trim()) {
      images.value = []
      postMap.value = {}
      cursor.value = null
      hasMore.value = false
      loading.value = false
      loaded.value = true
      return
    }
    controller = new AbortController()
    loading.value = !options.keepImages
    try {
      const response = await fetchFeed(
        {
          provider: providerId.value,
          game: activeGame.value?.id ?? '',
          source: activeSource.value?.id ?? '',
          keyword: keyword.value.trim(),
          keywords: currentKeywords(),
          count: count.value
        },
        controller.signal
      )
      if (ticket !== seq) return
      images.value = response.images ?? []
      postMap.value = Object.fromEntries((response.posts ?? []).map((post) => [post.post_id, post]))
      cursor.value = response.next_cursor
      hasMore.value = Boolean(response.has_more)
      fetchedAt.value = response.fetched_at
      cacheState.value = response.cache
      loaded.value = true
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return
      if (ticket !== seq) return
      // 失败时清空结果与游标：不能把旧筛选的数据/游标留给新筛选使用
      images.value = []
      postMap.value = {}
      cursor.value = null
      hasMore.value = false
      error.value =
        cause instanceof ApiError
          ? cause.display
          : cause instanceof Error
            ? cause.message
            : '加载失败'
    } finally {
      if (ticket === seq) loading.value = false
    }
  }

  async function loadMore(): Promise<void> {
    if (!hasMore.value || loadingMore.value || loading.value) return
    const nextCursor = cursor.value
    if (!nextCursor) return
    loadingMore.value = true
    const ticket = seq
    try {
      const response = await fetchFeed({
        provider: providerId.value,
        game: activeGame.value?.id ?? '',
        source: activeSource.value?.id ?? '',
        keyword: keyword.value.trim(),
        keywords: currentKeywords(),
        count: count.value,
        cursor: nextCursor
      })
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
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return
      // 筛选/切源后旧分页请求的结果与错误都作废，不能覆盖新结果
      if (ticket !== seq) return
      error.value = cause instanceof ApiError ? cause.display : '加载更多失败'
    } finally {
      if (ticket === seq) loadingMore.value = false
    }
  }

  /**
   * 添加筛选关键词：支持英文逗号 / 中文逗号一次拆多个；
   * 每个词 trim、去前导 #、忽略空串、大小写不敏感去重。
   * 有新增时只触发一次 reload（从首页 + 当前关键词重新请求服务端）；无变化不重发。
   * 返回本次实际新增的词（没新增就是空数组）。
   */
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

  /** 只重置本地关键词、不自己发请求；给会紧接着 reload 的切换动作复用，避免重复请求 */
  function resetFilterKeywords(): boolean {
    if (!filterKeywords.value.length) return false
    filterKeywords.value = []
    return true
  }

  /** 清除筛选关键词；有变化才从首页重新请求（无关键词 = 不过滤） */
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
    hasMore,
    fetchedAt,
    cacheState,
    loaded,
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
