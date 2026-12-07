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

  const providers = computed(() => meta.value?.providers ?? [])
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

  /** 一个帖子一张卡：帖内图片保持接口返回顺序 */
  const groups = computed<PostGroup[]>(() => {
    const order: string[] = []
    const map = new Map<string, PostGroup>()
    for (const image of images.value) {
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
          images: []
        }
        map.set(key, group)
        order.push(key)
      }
      group.images.push(image)
    }
    return order.map((key) => map.get(key) as PostGroup)
  })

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
    const preferredProvider = meta.value.providers.find(
      (item) => item.id === settings.defaultProvider
    )
    const provider = preferredProvider ?? meta.value.providers[0]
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
    const provider =
      meta.value.providers.find((item) => item.id === settings.defaultProvider) ??
      meta.value.providers[0]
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

  async function reload(options: { keepImages?: boolean } = {}): Promise<void> {
    if (!meta.value) await ensureMeta()
    normalizeSelection()
    if (isSearch.value && !keyword.value.trim()) {
      images.value = []
      loaded.value = true
      hasMore.value = false
      error.value = ''
      return
    }
    abort()
    controller = new AbortController()
    seq += 1
    const ticket = seq
    loading.value = !options.keepImages
    loadingMore.value = false
    error.value = ''
    try {
      const response = await fetchFeed(
        {
          provider: providerId.value,
          game: activeGame.value?.id ?? '',
          source: activeSource.value?.id ?? '',
          keyword: keyword.value.trim(),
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
      images.value = []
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
    if (!cursor.value) return
    loadingMore.value = true
    const ticket = seq
    try {
      const response = await fetchFeed({
        provider: providerId.value,
        game: activeGame.value?.id ?? '',
        source: activeSource.value?.id ?? '',
        keyword: keyword.value.trim(),
        count: count.value,
        cursor: cursor.value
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
      error.value = cause instanceof ApiError ? cause.display : '加载更多失败'
    } finally {
      loadingMore.value = false
    }
  }

  function setProvider(id: string): void {
    providerId.value = id
    gameId.value = ''
    sourceId.value = ''
    keyword.value = ''
    void reload()
  }

  function setGame(id: string): void {
    gameId.value = id
    sourceId.value = ''
    keyword.value = ''
    void reload()
  }

  function setSource(id: string): void {
    sourceId.value = id
    if (id !== 'search') keyword.value = ''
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
    ensureMeta,
    applyDefaults,
    reload,
    loadMore,
    setProvider,
    setGame,
    setSource,
    setKeyword,
    setCount,
    dispose
  }
})
