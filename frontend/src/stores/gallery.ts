import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { fetchFeed, fetchMeta } from '@/api'
import type { AuthorSummary, FeedImage, FeedPost, MetaResponse } from '@/api'
import { ApiError } from '@/api/client'
import {
  createGovernanceOptions,
  governanceConditionKey,
  governanceHiddenReason,
  resolveLicense
} from '@/lib/governance'
import type { GovernanceOptions, LicenseState } from '@/lib/governance'
import { useSettingsStore } from './settings'

/* ===========================================================================
 * 一、纯逻辑层（不依赖 store / Vue，可在 node 环境单测）
 *
 * 职责边界：
 *   - 关键词归一化（normalizeKeyword / normalizeTags）
 *   - 图片列表 → 帖子分组（buildPostGroups / createPostGroupMemo）
 * 状态层的三块状态见下方 store 内的 ①②③④ 分段：元数据 / 查询条件 / 列表与游标 / 分组结果。
 * ======================================================================== */

export interface PostGroup {
  key: string
  post_id: string
  post_url: string
  title: string
  author: string
  /**
   * 作者档案摘要（feed posts[].author_info；缺失 = null）。
   * 画廊卡片头像取这里的 avatar，缺失时卡片回退「首字圆牌」。
   * 帖子层没给时回落图片层（两者都是 B 档兼容加字段，可能整体缺失）。
   */
  author_info: AuthorSummary | null
  created_at: number
  provider: string
  images: FeedImage[]
  /** 帖子标签；feed/detail 没给就是空数组 */
  tags: string[]
  /** 帖子正文纯文本；没给就是空串（服务端筛选依据之一，前端只透传、不展示） */
  text: string
  /**
   * 首图宽高比（width / height）；缺宽高时为 null。
   * 给窗口化瀑布流估算卡高用（见 lib/masonry.ts 的 CardEstimateInput）；
   * 这里不兜底默认比，避免两处常量打架。
   */
  aspect: number | null
  /** 帖内图片张数（= images.length），估算卡高用 */
  imageCount: number
  /** 是否有标签行（估算卡高用） */
  hasTags: boolean
  /** 转载授权三态（缺字段 = unknown，默认允许保存；只有 restricted 禁用保存原图） */
  license: LicenseState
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

/** 关键词归一化：trim、去前导 #（# / ＃）、压缩空白 */
export function normalizeKeyword(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^[#＃]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 标签去重 + 去前导 #；接口没给 / 形状不对就当没有 */
export function normalizeTags(raw: unknown): string[] {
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

/** 首图宽高比；缺宽高 / 非法值一律 null（由调用方兜底） */
function imageAspect(image: FeedImage | undefined): number | null {
  const width = image?.width
  const height = image?.height
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null
  }
  return Math.round((width / height) * 1000) / 1000
}

function groupKeyOf(image: FeedImage): string {
  return image.post_id ? String(image.post_id) : `u:${image.url}`
}

/** 用同一帖的图片 + 帖子元信息造一个分组对象（只在内容真的变了时才调用） */
function makeGroup(key: string, images: FeedImage[], post: FeedPost | undefined): PostGroup {
  const first = images[0]
  const tags = normalizeTags(post?.tags)
  // 帖子层优先（feed 的 posts[] 是头像的权威来源），帖子层缺失才回落到图片层的 author_info
  const authorInfo = post?.author_info ?? first.author_info ?? null
  return {
    key,
    post_id: first.post_id,
    post_url: first.post_url || post?.post_url || '',
    title: first.title || post?.title || '',
    author: first.author || post?.author || '',
    author_info: authorInfo,
    created_at: post?.created_at ?? 0,
    provider: first.provider,
    images,
    tags,
    text: typeof post?.text === 'string' ? post.text : '',
    aspect: imageAspect(first),
    imageCount: images.length,
    hasTags: tags.length > 0,
    // 帖子层给了版权字段就听帖子层，缺字段回落到图片层；两层都缺 = unknown
    license: resolveLicense(post, first)
  }
}

function sameImages(a: readonly FeedImage[], b: readonly FeedImage[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** 分组记忆的命中/重建计数（单测与调试用） */
export interface PostGroupMemoStats {
  /** 本轮直接复用旧对象的分组数 */
  reused: number
  /** 本轮新建分组对象的分组数 */
  rebuilt: number
  /** 本轮消失（被删掉记忆）的分组数 */
  dropped: number
}

export interface PostGroupMemo {
  /**
   * 组装分组；同一 key 在「图片元素与帖子元信息都没变」时返回上一轮的对象引用。
   * `conditionKey` 是分组依赖的外部条件指纹（如治理过滤条件）：一旦变化就整体作废旧记忆，
   * 避免条件变了还复用按旧条件产出的分组对象；不传等价于空串。
   */
  build(list: readonly FeedImage[], postMap: Record<string, FeedPost>, conditionKey?: string): PostGroup[]
  readonly stats: PostGroupMemoStats
  /** 清空记忆（换数据源 / 单测用） */
  reset(): void
}

/**
 * 带记忆的分组器：
 *  - 记忆是**普通 Map（不进响应式）**，不会触发额外依赖收集；
 *  - 复用判据 = 同 key + 同 `postMap` 条目引用 + 图片数组逐个元素同一引用；
 *  - 只做线性遍历（每张图比对一次），没有 O(n²)；
 *  - 本轮没出现的 key 会被丢掉，记忆大小随当前页帖子数有界。
 * 这样 loadMore 追加 N 张图时，已有帖子的 PostGroup 引用不变 → PostCard 的 `:group` prop 不变 →
 * 整页卡片不重渲染（审计 §3.2 的硬伤）。
 */
export function createPostGroupMemo(): PostGroupMemo {
  interface Remembered {
    group: PostGroup
    post: FeedPost | undefined
  }
  let remembered = new Map<string, Remembered>()
  const stats: PostGroupMemoStats = { reused: 0, rebuilt: 0, dropped: 0 }
  /** 上一次 build 的条件指纹；null = 还没 build 过 */
  let lastConditionKey: string | null = null

  function clearMemory(): void {
    remembered = new Map<string, Remembered>()
    stats.reused = 0
    stats.rebuilt = 0
    stats.dropped = 0
  }

  function build(
    list: readonly FeedImage[],
    postMap: Record<string, FeedPost>,
    conditionKey = ''
  ): PostGroup[] {
    // 过滤条件（hideAi / 屏蔽作者）变了 → 旧记忆整体作废，按新条件重建
    if (lastConditionKey !== null && conditionKey !== lastConditionKey) clearMemory()
    lastConditionKey = conditionKey
    // 第一遍：按出现顺序把同一帖的图片收拢（key = post_id，缺 post_id 用 url）
    const order: string[] = []
    const buckets = new Map<string, FeedImage[]>()
    for (const image of list) {
      const key = groupKeyOf(image)
      const bucket = buckets.get(key)
      if (bucket) bucket.push(image)
      else {
        buckets.set(key, [image])
        order.push(key)
      }
    }

    stats.reused = 0
    stats.rebuilt = 0
    stats.dropped = 0
    const next = new Map<string, Remembered>()
    const out: PostGroup[] = []
    for (const key of order) {
      const images = buckets.get(key) as FeedImage[]
      const postId = images[0].post_id
      const post = postId ? postMap[postId] : undefined
      const old = remembered.get(key)
      if (old && old.post === post && sameImages(old.group.images, images)) {
        stats.reused += 1
        next.set(key, old)
        out.push(old.group)
        continue
      }
      const group = makeGroup(key, images, post)
      stats.rebuilt += 1
      next.set(key, { group, post })
      out.push(group)
    }
    for (const key of remembered.keys()) {
      if (!next.has(key)) stats.dropped += 1
    }
    remembered = next
    return out
  }

  function reset(): void {
    clearMemory()
    lastConditionKey = null
  }

  return { build, stats, reset }
}

/** `reload()` 的可选参数 */
export interface ReloadOptions {
  /** 保留旧列表（不清屏），避免刷新时整页闪骨架 */
  keepImages?: boolean
  /** 强制走网络取最新（带 refresh=1，跳过客户端内存缓存）；用户点「刷新」时用 */
  refresh?: boolean
}

/** 一次性组装（不记忆，纯函数；单测与临时调用用） */
export function buildPostGroups(
  list: readonly FeedImage[],
  postMap: Record<string, FeedPost>
): PostGroup[] {
  return createPostGroupMemo().build(list, postMap)
}

/* ===========================================================================
 * 二、对外 store（字段 / 方法名与改造前完全一致，只增不改）
 * ======================================================================== */

export const useGalleryStore = defineStore('gallery', () => {
  const settings = useSettingsStore()

  /* ------------------------------------------------------------------
   * ① 元数据（/api/meta）：来源树 + 默认选择
   * ------------------------------------------------------------------ */
  const meta = ref<MetaResponse | null>(null)
  const metaError = ref('')
  const metaLoading = ref(false)
  /** 是否已应用过一次默认选择 */
  const initialized = ref(false)
  /** 最近一次 applyDefaults 对应的 settings.settingsVersion */
  const defaultsVersion = ref(-1)

  let metaPromise: Promise<void> | null = null

  // 暂时在前端隐藏 X (Twitter) 数据源（保留 provider 代码与后端能力，便于后续恢复）
  const HIDDEN_PROVIDER_IDS = new Set(['x'])
  const visibleProviders = (list: MetaResponse['providers']) =>
    list.filter((item) => !HIDDEN_PROVIDER_IDS.has(item.id))

  const providers = computed(() => visibleProviders(meta.value?.providers ?? []))

  /* ------------------------------------------------------------------
   * ② 查询条件：provider / game / source / keyword / 二步筛选关键词 / 每页张数
   *    （只放「用户在选什么」，不放请求结果；只读它不会因为列表更新而重算）
   * ------------------------------------------------------------------ */
  const providerId = ref('')
  const gameId = ref('')
  const sourceId = ref('')
  const keyword = ref('')
  const count = ref(0)
  const filterKeywords = ref<string[]>([])
  const imageMode = computed(() => settings.imageMode)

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
  const filterActive = computed(() => filterKeywords.value.length > 0)

  /* ------------------------------------------------------------------
   * ③ 列表数据与游标：rawImages（原始列表）/ postMap / cursor / hasMore / 加载态与错误
   *   对外可见的 `images` 在 ④ 里由治理过滤派生；游标分页只认这里的原始列表与服务端游标
   * ------------------------------------------------------------------ */
  /** 服务端返回的未过滤图片列表：分页去重（URL 集合）、游标推进只看它 */
  const rawImages = ref<FeedImage[]>([])
  const postMap = ref<Record<string, FeedPost>>({})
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

  let controller: AbortController | null = null
  let loadMoreController: AbortController | null = null
  let seq = 0
  let lastQuery: GalleryQuerySnapshot | null = null

  /** 已见 URL 集合（loadMore 去重用）：images 追加时增量维护，不在每页重建 O(n) Set */
  let urlSetSource: FeedImage[] | null = null
  let urlSet = new Set<string>()

  function seenUrls(list: FeedImage[]): Set<string> {
    if (urlSetSource === list) return urlSet
    urlSet = new Set(list.map((image) => image.url))
    urlSetSource = list
    return urlSet
  }

  function resetSeenUrls(): void {
    urlSetSource = null
    urlSet = new Set()
  }

  /* ------------------------------------------------------------------
   * ④ 内容治理过滤与分组结果
   *   - 治理过滤（T3-3）：hideAi 隐藏 is_ai === true 的帖子；blockedAuthors 隐藏被屏蔽作者；
   *     只在内存里做，不动 cursor / hasMore（游标永远由服务端响应推进），
   *     所以整页被过滤掉时 loadMore 仍能继续往后翻；
   *   - 原始列表留在 rawImages，对外 `images` 是过滤后的可见列表；
   *   - 分组记忆化带上过滤条件指纹（governanceKey）：条件一变旧记忆整体作废。
   * ------------------------------------------------------------------ */
  const governanceOptions = computed<GovernanceOptions>(() =>
    createGovernanceOptions(settings.hideAi, settings.blockedAuthors)
  )
  const governanceKey = computed(() => governanceConditionKey(governanceOptions.value))
  const governanceView = computed<{ list: FeedImage[]; hiddenAi: number; hiddenAuthor: number }>(() => {
    const options = governanceOptions.value
    const list = rawImages.value
    // 没开任何治理开关：直接复用原始数组引用，零拷贝
    if (!options.hideAi && options.blocked.size === 0) {
      return { list, hiddenAi: 0, hiddenAuthor: 0 }
    }
    const map = postMap.value
    const visible: FeedImage[] = []
    let hiddenAi = 0
    let hiddenAuthor = 0
    for (const image of list) {
      // 图片层与所属帖子层一起判：任一层命中即隐藏（帖子元信息可能后到，随 postMap 变化重算）
      const reason = governanceHiddenReason(image, map[image.post_id], options)
      if (reason === 'author') hiddenAuthor += 1
      else if (reason === 'ai') hiddenAi += 1
      else visible.push(image)
    }
    return { list: visible, hiddenAi, hiddenAuthor }
  })
  /** 可见图片（治理过滤后）；分组、计数、灯箱列表都基于它 */
  const images = computed<FeedImage[]>(() => governanceView.value.list)
  const visibleImages = computed<FeedImage[]>(() => images.value)
  /** 服务端已加载的原始图片数（未过滤；区分「真没数据」与「全被治理规则隐藏」用） */
  const rawImageCount = computed(() => rawImages.value.length)
  /** 当前已加载部分里被 hideAi 隐藏的图片数（状态横幅用） */
  const filteredAiCount = computed(() => governanceView.value.hiddenAi)
  /** 当前已加载部分里被屏蔽作者隐藏的图片数（状态横幅用） */
  const filteredAuthorCount = computed(() => governanceView.value.hiddenAuthor)
  /** 治理过滤是否生效（开了隐藏 AI 或屏蔽名单非空） */
  const governanceFilterActive = computed(
    () => governanceOptions.value.hideAi || governanceOptions.value.blocked.size > 0
  )

  const groupMemo = createPostGroupMemo()
  const groups = computed<PostGroup[]>(() =>
    groupMemo.build(images.value, postMap.value, governanceKey.value)
  )
  const frameCount = computed(() => images.value.length)
  const postCount = computed(() => groups.value.length)

  /* ------------------------------------------------------------------
   * ⑤ 动作：元数据 / 查询条件切换 / 首屏 reload / 分页 loadMore / 筛选词
   * ------------------------------------------------------------------ */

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

  async function reload(options: ReloadOptions = {}): Promise<void> {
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
      resetList()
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
          count: lastQuery.count,
          refresh: options.refresh ? true : undefined
        },
        activeController.signal
      )
      if (ticket !== seq) return
      replaceList(response.images ?? [], response.posts ?? [])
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
      if (!options.keepImages || !rawImages.value.length) {
        resetList()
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

  /** 清空列表 / 帖子表 / 游标（不动错误字段，由调用方决定写哪个错误） */
  function resetList(): void {
    rawImages.value = []
    postMap.value = {}
    cursor.value = null
    hasMore.value = false
    resetSeenUrls()
  }

  /** 首屏替换整份列表 */
  function replaceList(list: FeedImage[], posts: FeedPost[]): void {
    rawImages.value = list
    postMap.value = Object.fromEntries(posts.map((post) => [post.post_id, post]))
    resetSeenUrls()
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
      // 去重与追加只看原始列表：被治理过滤掉的条目照样参与跨页 URL 去重，不推进游标
      const current = rawImages.value
      const seen = seenUrls(current)
      const fresh = (response.images ?? []).filter((image) => !seen.has(image.url))
      for (const image of fresh) seen.add(image.url)
      const merged = current.concat(fresh)
      // 先登记新的 URL 集合来源再写 images（下一轮 loadMore 可以直接复用同一个 Set）
      urlSetSource = merged
      rawImages.value = merged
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
    // ① 元数据
    meta,
    metaError,
    metaLoading,
    initialized,
    defaultsVersion,
    providers,
    // ② 查询条件
    providerId,
    gameId,
    sourceId,
    keyword,
    count,
    filterKeywords,
    imageMode,
    activeProvider,
    games,
    activeGame,
    sources,
    activeSource,
    isSearch,
    sourceLabel,
    crumb,
    filterActive,
    // ③ 列表数据与游标（images 见 ④，是治理过滤后的可见列表）
    postMap,
    loading,
    loadingMore,
    error,
    loadMoreError,
    hasMore,
    cursor,
    fetchedAt,
    cacheState,
    loaded,
    // ④ 分组结果
    images,
    visibleImages,
    rawImageCount,
    groups,
    frameCount,
    postCount,
    filteredAiCount,
    filteredAuthorCount,
    governanceFilterActive,
    // ⑤ 动作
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
