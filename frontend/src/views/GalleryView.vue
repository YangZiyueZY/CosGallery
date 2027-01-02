<script lang="ts">
/** 跨路由实例记住上次应用的非主题偏好签名（避免切换主题改变 settingsVersion 后重置用户浏览位置） */
let lastDefaultsSignature = ''
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RouterLink } from 'vue-router'
import type { ChannelOption, ChannelsField, FeedImage } from '@/api'
import { useCleanup } from '@/composables/useCleanup'
import { useMasonry } from '@/composables/useMasonry'
import type { MasonryGroup } from '@/composables/useMasonry'
import { downloadImage } from '@/lib/download'
import { readFlags } from '@/lib/flags'
import { pad3 } from '@/lib/format'
import { MASONRY_GAP, MASONRY_ROW_GAP, MOBILE_BREAKPOINT, columnCountForWidth } from '@/lib/masonry'
import { placeholderStyle, supportsIntersectionObserver } from '@/lib/reveal'
import { scrollToInstant } from '@/lib/scrollAnchor'
import type { ScrollAnchor } from '@/lib/scrollAnchor'
import { useFavoritesStore } from '@/stores/favorites'
import { useGalleryStore } from '@/stores/gallery'
import type { PostGroup } from '@/stores/gallery'
import { useProfileStore } from '@/stores/profile'
import { useSettingsStore, PAGE_SIZE_OPTIONS, MEDIA_FILTER_OPTIONS } from '@/stores/settings'
import type { MediaFilter } from '@/stores/settings'
import { useToastStore } from '@/stores/toast'
import { useViewerStore } from '@/stores/viewer'
import type { ViewerItem } from '@/stores/viewer'
import SkeletonGrid from '@/components/SkeletonGrid.vue'
import StateBlock from '@/components/StateBlock.vue'
import PostCard from '@/components/PostCard.vue'
import ChannelTabs from '@/components/header/ChannelTabs.vue'
import SortSegmented from '@/components/header/SortSegmented.vue'
import MediaSegmented from '@/components/header/MediaSegmented.vue'
import ContextBar from '@/components/gallery/ContextBar.vue'

const gallery = useGalleryStore()
const favorites = useFavoritesStore()
const profile = useProfileStore()
const settings = useSettingsStore()
const toast = useToastStore()
const viewer = useViewerStore()

const sentinel = ref<HTMLElement | null>(null)
let observer: IntersectionObserver | null = null

const booting = computed(() => !gallery.meta && !gallery.metaError)
const counts = PAGE_SIZE_OPTIONS
/** 搜索框本地草稿：回车 / 点「搜索」才提交，避免每敲一个字就发请求 */
const draftKeyword = ref(gallery.keyword)
const isComposing = ref(false)
const searchHint = computed(() => gallery.isSearch && !draftKeyword.value.trim())

/** 外部（切源 / applyDefaults 等）清空 store.keyword 时同步本地草稿 */
watch(
  () => gallery.keyword,
  (value) => {
    draftKeyword.value = value
  }
)

function onSearchCompositionStart(): void {
  isComposing.value = true
}

function onSearchCompositionEnd(): void {
  isComposing.value = false
}

function onSearchEnter(event: KeyboardEvent): void {
  if (isComposing.value || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  submitSearch()
}

function onFilterKeydown(event: KeyboardEvent): void {
  if (isComposing.value || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  addFilter()
}

/** 二步筛选输入框草稿；回车 / 点「添加」后交给 store 归一化并触发服务端重新请求 */
const filterDraft = ref('')
const filterHint = computed(() =>
  gallery.filterActive ? `已筛选 · 本页 ${gallery.postCount} 帖` : '未筛选'
)

/* ---------------- 内容筛选（all / image / video）与频道（分区） ---------------- */

/** 内容筛选单一真源在 settings（设置页与头部 MediaSegmented 都写它） */
const mediaFilter = computed<MediaFilter>(() => settings.mediaFilter)

/** 频道（分区）枚举：来自 /api/meta 的 games[].channels；后端没给就整行不渲染（降级） */
function normalizeChannels(field: ChannelsField | null | undefined): { id: string; label: string }[] {
  if (!field) return []
  const list: ChannelOption[] = Array.isArray(field)
    ? field
    : Object.entries(field).map(([key, value]) =>
        typeof value === 'string' ? { id: key, label: value } : { ...(value ?? {}), id: value?.id ?? key }
      )
  const out: { id: string; label: string }[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const id = item.id === undefined || item.id === null ? '' : String(item.id)
    const label = (item.label ?? item.name ?? '').trim() || id
    if (!id || !label || seen.has(id)) continue
    seen.add(id)
    out.push({ id, label })
  }
  return out
}

/** 当前游戏的分区 tabs（ChannelTabs 的输入） */
const channelTabs = computed(() => normalizeChannels(gallery.activeGame?.channels))
/** 选中的分区 id；换游戏时清空 */
const activeChannel = ref('')
/**
 * 频道行是否值得出现：既要有枚举，也要有帖子的 forum 字段（灰度期后端可能不给）——
 * 否则选中分区只会把列表筛空。
 */
const channelUsable = computed(
  () => channelTabs.value.length > 0 && gallery.groups.some((post) => post.images.some((image) => image.forum))
)

/** 实际生效的分区筛选（频道行不可用时一律视为未选） */
const effectiveChannel = computed(() => (channelUsable.value ? activeChannel.value : ''))

/** 实际渲染的帖子：客户端内容筛选 + 分区筛选（都不重新请求接口） */
const displayGroups = computed<PostGroup[]>(() => {
  const mode = mediaFilter.value
  const channel = effectiveChannel.value
  if (mode === 'all' && !channel) return gallery.groups
  return gallery.groups.filter((post) => {
    if (mode !== 'all') {
      const hasVideo = post.images.some((image) => Boolean(image.video_id))
      if (mode === 'video' ? !hasVideo : hasVideo) return false
    }
    if (channel) {
      // forum 缺失 = 未知：无法判定命中，按未命中处理（宁缺不错）
      const matched = post.images.some((image) => String(image.forum?.id ?? '') === channel)
      if (!matched) return false
    }
    return true
  })
})

/** 客户端筛选把本页作品全筛掉（gallery.images 非空但没有可见帖子） */
const displayFilteredEmpty = computed(
  () =>
    gallery.images.length > 0 &&
    !displayGroups.value.length &&
    (mediaFilter.value !== 'all' || Boolean(effectiveChannel.value))
)

/** 当前可见帖数（没有客户端筛选时直接复用 store 的 postCount） */
const visiblePostCount = computed(() => {
  const filtered = mediaFilter.value !== 'all' || Boolean(effectiveChannel.value)
  return filtered ? displayGroups.value.length : gallery.postCount
})

/* ---------------- 排序（热门 / 最新）与来源解耦 ---------------- */

/** 语义上属于「排序」的来源 id；其余（日 / 周 / 月榜、搜索…）留在来源行 */
const SORT_SOURCE_IDS = new Set(['hot', 'latest'])
const sortSources = computed(() => gallery.sources.filter((source) => SORT_SOURCE_IDS.has(source.id)))
const restSources = computed(() => gallery.sources.filter((source) => !SORT_SOURCE_IDS.has(source.id)))
/** 当前排序项：当前来源不是排序项时留空（滑块不落位） */
const activeSortId = computed(() => {
  const id = gallery.activeSource?.id ?? ''
  return sortSources.value.some((source) => source.id === id) ? id : ''
})

function onSortChange(id: string): void {
  gallery.setSource(id)
}

function onMediaChange(value: MediaFilter): void {
  if (value === settings.mediaFilter) return
  settings.save({ mediaFilter: value })
}

function onChannelChange(id: string): void {
  activeChannel.value = activeChannel.value === id ? '' : id
}

/* ---------------- 移动端（≤720px）：筛选面板折叠 + 摘要条 ---------------- */

/**
 * 窄屏默认收起 `.filter-panel`，只留一条紧凑摘要条 + 「筛选」按钮：
 * 面板在 DOM 里始终存在（#providerTabs / #gameTabs / #kindTabs / #searchInput 等
 * ui_check 依赖的 id 一个都不改），收起只由 CSS 的 display:none 负责，
 * 因此桌面端（>720px）完全保持现状，断言读写 DOM 也不受折叠影响。
 */
const mobileFiltersOpen = ref(false)

/** 摘要条里的语义标签：把「数据源 / 游戏 / 榜单 / 每页」写清楚，避免与头部排序、内容筛选混淆 */
const providerName = computed(
  () => gallery.providers.find((provider) => provider.id === gallery.providerId)?.name ?? '—'
)
const gameName = computed(() => gallery.activeGame?.name ?? '—')
const countLabel = computed(() => counts.find((option) => option.value === gallery.count)?.label ?? '全部')
const mediaLabel = computed(
  () => MEDIA_FILTER_OPTIONS.find((option) => option.value === mediaFilter.value)?.label ?? ''
)
const activeChannelLabel = computed(
  () => channelTabs.value.find((tab) => tab.id === effectiveChannel.value)?.label ?? ''
)
/** 摘要条上的「已加筛选」计数徽标：只统计非默认项（关键词 / 内容 / 频道） */
const activeFilterCount = computed(() => {
  let n = gallery.filterKeywords.length
  if (gallery.keyword) n += 1
  if (mediaFilter.value !== 'all') n += 1
  if (effectiveChannel.value) n += 1
  return n
})

/* ---------------- 窄屏横向滚动行：只在真的溢出时才挂右侧渐隐 ---------------- */

/** 头部第二行（频道 + 排序 + 内容筛选）：窄屏单行横向滚动，溢出时右侧 26px 渐隐 */
const channelRowEl = ref<HTMLElement | null>(null)
const channelOverflow = ref(false)
let channelMeasureRaf = 0

function measureChannelRow(): void {
  if (channelMeasureRaf) return
  channelMeasureRaf = cleanup.raf(() => {
    channelMeasureRaf = 0
    const el = channelRowEl.value
    channelOverflow.value = !!el && el.scrollWidth - el.clientWidth > 2
  })
}

watch(
  [
    () => channelTabs.value.map((tab) => tab.id + '\u0001' + tab.label).join('\u0002'),
    () => sortSources.value.map((source) => source.id).join('\u0002'),
    channelUsable
  ],
  () => {
    void nextTick().then(measureChannelRow)
  }
)

/**
 * 筛选面板里的三行 tabs（数据源 / 游戏 / 榜单）：全局样式给 .filter-scroll 常驻 28px 渐隐，
 * 窄屏上会「没溢出也把最后一项压暗」——这里按实测滚动宽度给 .filter-scroll 打 is-overflowing，
 * 窄屏只在真溢出时挂渐隐；再由 CSS 给 .tabs 留尾部内边距，滚到最右时末项完整可读、不再被裁。
 */
function measureFilterRows(): void {
  if (typeof document === 'undefined') return
  document.querySelectorAll<HTMLElement>('.filter-panel .filter-scroll').forEach((wrap) => {
    const scroller = wrap.querySelector<HTMLElement>('.tabs')
    if (!scroller) return
    wrap.classList.remove('is-overflowing')
    const overflowing = scroller.scrollWidth - scroller.clientWidth > 2
    wrap.classList.toggle('is-overflowing', overflowing)
  })
}

watch(
  [
    () => gallery.providers.map((provider) => provider.id).join('\u0002'),
    () => gallery.games.map((game) => game.id).join('\u0002'),
    () => restSources.value.map((source) => source.id).join('\u0002'),
    mobileFiltersOpen
  ],
  () => {
    void nextTick().then(measureFilterRows)
  }
)

/* ---------------- 上下文横幅（本轮只有搜索态） ---------------- */

/** 搜索源 → 搜索上下文横幅；作者主页 / 收藏夹上下文属于后续路由与收藏页 */
const contextMode = computed<'search' | ''>(() => (gallery.isSearch ? 'search' : ''))
const contextTitle = computed(() => {
  const word = gallery.keyword.trim()
  return word ? `「${word}」` : '搜索结果'
})
const contextSubtitle = computed(() =>
  [gallery.activeGame?.name, gallery.sourceLabel].filter(Boolean).join(' · ')
)

function exitContext(): void {
  draftKeyword.value = ''
  gallery.setKeyword('')
}

function onRefresh(): void {
  // 刷新必须带 refresh: true，否则 90s 内会命中 client 的内存缓存
  void gallery.reload({ refresh: true })
}

/** 服务端已返回空结果且筛选生效（用于空状态与 #filterEmptyMore 判断） */
const filteredEmpty = computed(() => gallery.filterActive && !gallery.images.length)

/**
 * 治理过滤空态：服务端确实返回了内容（rawImageCount > 0），但被「隐藏 AI 标记 / 屏蔽作者」
 * 全数挡掉——要和「真的没内容」区分开，否则用户只会看到「没有找到相关作品」而不知道原因。
 */
const governanceHiddenCount = computed(() => gallery.filteredAiCount + gallery.filteredAuthorCount)
const governanceEmpty = computed(
  () =>
    !gallery.images.length &&
    gallery.rawImageCount > 0 &&
    gallery.governanceFilterActive &&
    governanceHiddenCount.value > 0
)
const governanceEmptyText = computed(() => {
  const bits: string[] = []
  if (gallery.filteredAiCount > 0) bits.push(`AI 标记 ${gallery.filteredAiCount} 条`)
  if (gallery.filteredAuthorCount > 0) bits.push(`屏蔽作者 ${gallery.filteredAuthorCount} 条`)
  return `本页 ${gallery.rawImageCount} 张全部被治理规则隐藏（${bits.join(' / ')}）。去设置页调整「隐藏 AI 标记」或屏蔽作者名单即可看到。`
})

const filterEmptyText = computed(() =>
  gallery.hasMore
    ? '服务端已按关键词筛选，本页没有命中；可以继续加载下一页，或删掉一个关键词。'
    : '没有帖子同时命中全部关键词；可以删掉一个关键词，或清除筛选回到全部。'
)

const feedNote = computed(() => {
  const bits: string[] = []
  if (gallery.activeGame) bits.push(gallery.activeGame.name)
  if (gallery.sourceLabel) bits.push(gallery.sourceLabel)
  const head = bits.join(' · ')
  const visible = `${visiblePostCount.value} 帖 · ${gallery.frameCount} 张`
  // 服务端不再返回未筛选总数：筛选态只说明「已筛选 + 本页当前结果」
  const body = gallery.filterActive
    ? `已筛选 · 本页 ${visiblePostCount.value} 帖 · ${gallery.frameCount} 张`
    : visible
  const cache = gallery.cacheState ? ` · ${gallery.cacheState}` : ''
  return head ? `${head} — ${body}${cache}` : `${body}${cache}`
})

/* ---------------- 窗口化瀑布流：列分片 + 按组挂载 + 估算高度占位 ---------------- */

/** 首图缺 width / height 时的兜底宽高比（比 CSS 的 4/5 略矮一点，留出余量） */
// 缺宽高（旧缓存 / 上游没给）时的兜底比例：与 CSS 里帖内首图 4/5 的占位一致，避免占位与真高差太多
const FALLBACK_ASPECT = 0.8

/** 参与分片的卡片（= 一张 PostCard）；aspect / imageCount / hasTags 都是估高输入 */
interface GalleryMasonryGroup extends MasonryGroup {
  key: string
  /** 在整份列表里的原始顺序（POST 序号用） */
  index: number
  post: PostGroup
  aspect: number
  imageCount: number
  hasTags: boolean
}

/** 窗口化瀑布流总开关；关掉即完全回退到旧的行优先 Grid */
const windowedEnabled = readFlags().windowedMasonry

/** 间距与 gallery-theme.css 的媒体查询同源（窄屏 16 / 桌面 22 · 24） */
const compactGap = typeof window !== 'undefined' && window.innerWidth < MOBILE_BREAKPOINT
/** 窄屏单列：列 / 行间距都收到 10px（w10 定位：16px 让首屏少露一截） */
const columnGap = compactGap ? 10 : MASONRY_GAP
const rowGap = compactGap ? 10 : MASONRY_ROW_GAP

const cleanup = useCleanup()
const gridEl = ref<HTMLElement | null>(null)
/**
 * 头部第二行挂载点（App.vue 的 #mastheadSub）。w1-shell 的壳层就绪前它不存在，
 * 这时 Teleport 自动退化为原地渲染（禁用），不会报错。
 */
const headerRowTarget = ref<Element | null>(null)
const viewportHeight = ref(0)
/** 列数只由视口宽决定（3 / 2 / 1），与 lib/masonry.ts 的断点同源 */
const gridColumns = ref(typeof window === 'undefined' ? 3 : columnCountForWidth(window.innerWidth))

/** 全站唯一滚动容器（D2 已拍板保持 .scroll-area）：IO root 与滚动锚点都只认它 */
function scrollAreaEl(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  return document.querySelector<HTMLElement>('.scroll-area')
}

/**
 * 分片输入：每帖带首图宽高比、图片张数、是否有标签行。
 * aspect / imageCount / hasTags 由 gallery store 派生（PostGroup），缺失按 0.78 兜底。
 */
const masonryGroups = computed<GalleryMasonryGroup[]>(() =>
  displayGroups.value.map((post, index) => ({
    key: post.key,
    index,
    post,
    aspect: post.aspect ?? FALLBACK_ASPECT,
    imageCount: post.imageCount || post.images.length,
    hasTags: post.hasTags || post.tags.length > 0
  }))
)

const masonryApi = useMasonry<GalleryMasonryGroup>({
  groups: () => (windowedEnabled ? masonryGroups.value : []),
  scroller: () => scrollAreaEl(),
  container: () => gridEl.value,
  columnCount: () => gridColumns.value,
  viewportHeight: () => viewportHeight.value,
  gap: columnGap,
  rowGap
})

const masColumns = computed(() => masonryApi.columns.value)
const masWindowed = computed(() => masonryApi.windowed.value)
const masMountedCount = computed(() => masonryApi.mountedGroups.value.size)
const masPlaceholderCount = computed(() => masonryApi.placeholderCount.value)

/** #feedGrid 的列数 / 间距由 JS 内联给出：列数与列分片同源，避免与主题 CSS 的断点双写 */
const gridStyle = computed(() =>
  windowedEnabled
    ? {
        gridTemplateColumns: `repeat(${gridColumns.value}, minmax(0, 1fr))`,
        columnGap: `${columnGap}px`,
        rowGap: `${rowGap}px`
      }
    : undefined
)

/** 已挂载卡片的包装元素（实测高度与清理用） */
const cellElements = new Map<string, Element>()

/* ---------- 实测高度回填：只在启用窗口化后做（占位高度要跟真实卡片对齐） ---------- */

const pendingMeasures = new Map<string, number>()
let measureRaf = 0
let measureTimer = 0
let lastFlushAt = 0

/**
 * 高度回填的最小间隔（ms）。占位高度只要「大致准」就够，没必要每帧都回填：
 * 每次回填都会重算列分片 + 走一次锚点快照/复位（DOM 读 + 可能的 scrollTop 写），
 * 实测写 scrollTop 会同步触发一次滚动层更新（70–120ms 主线程）。攒批到 ~160ms 一次即可。
 */
const MEASURE_FLUSH_INTERVAL_MS = 160

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

/** 下一帧统一回填（节流窗口内先等定时器，窗口外直接排 rAF） */
function scheduleMeasureFlush(): void {
  if (measureRaf) return
  measureRaf = cleanup.raf(() => {
    measureRaf = 0
    flushMeasures()
  })
}

/** 攒到下一帧统一回填，避免逐张触发重排 */
function queueMeasure(key: string, height: number): void {
  if (!key || !Number.isFinite(height) || height <= 0) return
  pendingMeasures.set(key, height)
  if (measureRaf || measureTimer) return
  const wait = MEASURE_FLUSH_INTERVAL_MS - (nowMs() - lastFlushAt)
  if (wait > 16) {
    measureTimer = cleanup.timeout(() => {
      measureTimer = 0
      scheduleMeasureFlush()
    }, wait)
    return
  }
  scheduleMeasureFlush()
}

function flushMeasures(): void {
  if (!pendingMeasures.size) return
  lastFlushAt = nowMs()
  // 回填会改变列分片结果 → 先记下可见位置，重排后 instant 拉回，避免滚动位置被弹走
  const anchorSnapshot = masonryApi.anchor()
  const heightBefore = masonryApi.totalHeight.value
  const batch = Array.from(pendingMeasures.entries())
  pendingMeasures.clear()
  for (const [key, height] of batch) masonryApi.measure(key, height)
  // 1px 以内的抖动会被 measure() 丢掉 → 列分片结果没变，不必再走一次锚点复位
  if (!anchorSnapshot || masonryApi.totalHeight.value === heightBefore) return
  void masonryApi.restore(anchorSnapshot)
}

const measureObserver =
  typeof ResizeObserver === 'undefined'
    ? null
    : new ResizeObserver((entries) => {
        if (!masonryApi.windowed.value) return
        for (const entry of entries) {
          const el = entry.target as HTMLElement
          const key = el.getAttribute('data-mkey') ?? ''
          if (!key) continue
          // 未挂载的格子高度就是估算值本身，不能当作实测
          if (!masonryApi.mountedGroups.value.has(key)) continue
          const size = entry.borderBoxSize?.[0]
          queueMeasure(key, size ? size.blockSize : el.getBoundingClientRect().height)
        }
      })
if (measureObserver) cleanup.observe(measureObserver)

/** 待确认注销的 key（同一帧里可能「先挂新元素、后卸旧元素」） */
const pendingReleases = new Set<string>()

/**
 * 格子卸载后的注销：必须延到本帧 patch 结束再判断 ——
 * 列分片重排会把一张卡从一列移到另一列，此时旧元素的 ref(null) 可能发生在新元素挂载之后；
 * 只有确认该 key 在当前文档里已经没有元素了，才真正停掉 IO / ResizeObserver。
 */
function releaseCell(key: string): void {
  if (pendingReleases.has(key)) return
  pendingReleases.add(key)
  queueMicrotask(() => {
    pendingReleases.delete(key)
    const current = cellElements.get(key)
    if (current && current.isConnected) return
    masonryApi.observe(null, key)
    if (current) {
      measureObserver?.unobserve(current)
      cellElements.delete(key)
    }
  })
}

/**
 * 单元格包装元素登记：每个格子（含占位）都带 data-mkey，
 * 既给 IO 判「是否在挂载带内」，也给滚动锚点提供定位元素。
 */
function onCellRef(el: unknown, key: string): void {
  const element = el instanceof Element ? el : null
  if (!element) {
    releaseCell(key)
    return
  }
  cellElements.set(key, element)
  if (!windowedEnabled) return
  masonryApi.observe(element, key)
  measureObserver?.observe(element)
}

/* ---------- 视口变化：只改列数 / 视口高，130ms 内合并 ---------- */

let resizeTimer = 0
function applyResize(): void {
  resizeTimer = 0
  const nextColumns = columnCountForWidth(window.innerWidth)
  const anchorSnapshot = masonryApi.anchor()
  viewportHeight.value = scrollAreaEl()?.clientHeight ?? window.innerHeight
  if (nextColumns === gridColumns.value) return
  gridColumns.value = nextColumns
  if (anchorSnapshot) void masonryApi.restore(anchorSnapshot)
}

function scheduleResize(): void {
  if (resizeTimer) cleanup.clearTimeout(resizeTimer)
  resizeTimer = cleanup.timeout(applyResize, 130)
}

function scheduleRowMeasures(): void {
  measureChannelRow()
  measureFilterRows()
}

if (typeof window !== 'undefined') {
  cleanup.on(window, 'resize', scheduleResize, { passive: true })
  cleanup.on(window, 'resize', scheduleRowMeasures, { passive: true })
}

/** 窗口化刚启用（单屏估算 PostCard 数 > 24）时把已挂载卡片量一遍，占位高度立刻变准 */
watch(
  () => masonryApi.windowed.value,
  (on) => {
    if (!on) return
    const mounted = masonryApi.mountedGroups.value
    for (const [key, element] of cellElements) {
      if (!mounted.has(key)) continue
      queueMeasure(key, element.getBoundingClientRect().height)
    }
  }
)

/* ---------- 滚动锚点：切筛选 / 排序 / 频道 / 每页张数后 instant 复位 ---------- */

/** 会让服务端重新请求并整份重排的查询条件（频道=provider/game、排序源、关键词、每页张数） */
const querySignature = computed(() =>
  [
    gallery.providerId,
    gallery.gameId,
    gallery.sourceId,
    String(gallery.count),
    gallery.keyword,
    gallery.filterKeywords.join('\u0001')
  ].join('\u0002')
)

/** 重排前的锚点快照（非响应式：不参与渲染） */
let pendingAnchor: ScrollAnchor | null = null

watch(querySignature, () => {
  if (!windowedEnabled) return
  // 此刻 DOM 还是旧列表，正好取「当前可见的第一张卡」
  pendingAnchor = masonryApi.anchor()
})

/**
 * 客户端筛选（内容筛选 / 分区）不发请求，列表却会立刻重排：
 * 在 pre flush 里先取锚点，等 DOM 换完再 instant 复位。
 */
watch(
  () => [mediaFilter.value, effectiveChannel.value] as const,
  () => {
    if (!windowedEnabled) return
    const anchorSnapshot = masonryApi.anchor()
    if (anchorSnapshot) void masonryApi.restore(anchorSnapshot)
  }
)

/**
 * 加载更多（追加页）：也是「内容变多 → 重排」，同样要在 pre flush 里取锚点、
 * DOM 换完 instant 复位，保证追加前后**首个可见组的顶部位置不变**。
 * 配合 useMasonry 的列归属锁（旧组不换列、新组只往最短列追加），可见卡片就不会被顶走。
 * 只在组数变多（追加）时做：换源 / 筛选导致的组数变化由上面的 querySignature 锚点负责。
 */
watch(
  () => masonryGroups.value.length,
  (now, before) => {
    if (!windowedEnabled || !before || now <= before) return
    const anchorSnapshot = masonryApi.anchor()
    if (anchorSnapshot) void masonryApi.restore(anchorSnapshot)
  }
)

/** 换数据源 / 换游戏后分区枚举整批替换，旧的选中项作废 */
watch(
  () => `${gallery.providerId}|${gallery.gameId}`,
  () => {
    activeChannel.value = ''
  }
)

watch(
  () => gallery.loading,
  async (now, before) => {
    if (!windowedEnabled || now || !before) return
    const anchorSnapshot = pendingAnchor
    pendingAnchor = null
    if (!anchorSnapshot) return
    await nextTick()
    const restored = await masonryApi.restore(anchorSnapshot)
    // 锚点帖已不在新列表里（换源 / 换频道）→ 回到顶部，别把用户留在半空
    if (!restored) {
      const scroller = scrollAreaEl()
      if (scroller) scrollToInstant(scroller, 0)
    }
  }
)

/** 卡片里的收藏 / 下载事件按帖转发（窗口化后卡片不再是 #feedGrid 的直接子节点） */
function favoriteFromPost(post: PostGroup, url: string): void {
  const image = post.images.find((entry) => entry.url === url)
  // 头像以帖子层 author_info 为准（图片层缺失时才回落图片上的）；都没有 → 收藏页显示首字圆牌
  if (image) void toggleFavorite(image, post.author_info?.avatar ?? image.author_info?.avatar ?? '')
}

/** 添加筛选关键词：支持逗号 / 中文逗号一次拆多个；加进去后清空输入框（store 内部只 reload 一次） */
function addFilter(): void {
  const added = gallery.addFilterKeyword(filterDraft.value)
  if (added.length) filterDraft.value = ''
}

/** 点帖子标签 → 加进二步筛选 */
function addTagFilter(tag: string): void {
  gallery.addFilterKeyword(tag)
}

function clearFilter(): void {
  gallery.clearFilterKeywords()
  filterDraft.value = ''
}

function viewerItems(): ViewerItem[] {
  // 服务端已按 keywords 过滤，灯箱直接使用当前 images
  return gallery.images.map((image) => ({
    url: image.url,
    title: image.title,
    author: image.author,
    post_url: image.post_url,
    provider: image.provider,
    post_id: image.post_id,
    game: gallery.activeGame?.name ?? '',
    source: gallery.sourceLabel,
    width: image.width ?? null,
    height: image.height ?? null,
    index: image.index,
    total: image.total,
    crumb: gallery.crumb,
    video_id: image.video_id ?? null
  }))
}

function openImage(url: string): void {
  const index = gallery.images.findIndex((image) => image.url === url)
  viewer.show(viewerItems(), index < 0 ? 0 : index)
}

async function download(url: string, provider: string): Promise<void> {
  try {
    const mode = await downloadImage(url, provider)
    toast.push(mode === 'relay' ? '已交给服务端中转下载' : '已开始下载')
  } catch (cause) {
    toast.push(cause instanceof Error ? cause.message : '下载失败', 'error')
  }
}

async function toggleFavorite(image: FeedImage, authorAvatar = ''): Promise<void> {
  try {
    if (favorites.has(image.url)) {
      await favorites.remove(image.url)
      toast.push('已取消收藏')
      return
    }
    const added = await favorites.add({
      url: image.url,
      provider: image.provider,
      post_id: image.post_id,
      post_url: image.post_url,
      title: image.title,
      author: image.author,
      author_avatar: authorAvatar,
      game: gallery.activeGame?.name ?? '',
      source: gallery.sourceLabel,
      width: image.width ?? null,
      height: image.height ?? null
    })
    toast.push(added ? '已收藏' : '已在收藏中')
    // 收藏成功 +3 XP（幂等：同一帖子全局只计一次）
    if (added && image.post_id) {
      try {
        profile.awardFavorite(image.post_id)
      } catch {
        /* 埋点失败静默：不影响收藏 */
      }
    }
  } catch {
    toast.push('操作失败：存储不可用或空间不足', 'error')
  }
}

function submitSearch(): void {
  gallery.setKeyword(draftKeyword.value.trim())
}

function setupObserver(): void {
  observer?.disconnect()
  if (!sentinel.value || typeof IntersectionObserver === 'undefined') return
  observer = new IntersectionObserver(
    (entries) => {
      const entry = entries[0]
      // 本页 0 条（筛选态空结果）时不自动翻页，交给 #filterEmptyMore 手动继续；
      // 有内容时保持原来的无限滚动行为。
      if (
        entry?.isIntersecting &&
        gallery.hasMore &&
        !gallery.loading &&
        !gallery.loadingMore &&
        gallery.images.length > 0
      ) {
        void gallery.loadMore()
      }
    },
    // root 恒为 .scroll-area（D2：单一滚动容器），每次重建时现取，避免缓存到已卸载节点
    { root: scrollAreaEl(), rootMargin: '400px 0px' }
  )
  observer.observe(sentinel.value)
}

function defaultsSignature(): string {
  return [settings.defaultProvider, settings.defaultGame, settings.pageSize].join('|')
}

let unmounted = false
let appliedSettingsVersion = -1

onMounted(async () => {
  // 头部第二行挂载点（#mastheadSub）在壳层挂载时就存在：先接管 Teleport 目标，
  // 避免「先原地渲染 → 数据到达后再传送到页头」造成首屏跳动（也是之前首屏截图里频道行跑到页头下方的成因）
  headerRowTarget.value = document.querySelector('#mastheadSub')
  void nextTick().then(() => {
    measureChannelRow()
    measureFilterRows()
  })
  await gallery.ensureMeta()
  if (unmounted) return
  if (gallery.meta) {
    const sig = defaultsSignature()
    const needDefaults =
      !gallery.initialized ||
      !gallery.loaded ||
      !gallery.images.length ||
      lastDefaultsSignature !== sig
    if (needDefaults) {
      gallery.applyDefaults()
      lastDefaultsSignature = sig
      await gallery.reload()
      if (unmounted) return
    }
    appliedSettingsVersion = settings.settingsVersion
  }
  // 视口高度给窗口化阈值（单屏估算 PostCard 数）用；无 IO 环境退化为全量挂载
  viewportHeight.value = scrollAreaEl()?.clientHeight ?? window.innerHeight
  if (!supportsIntersectionObserver()) masonryApi.mountAll()
  setupObserver()
})

// 用户在设置页保存了新默认值（仅默认源/游戏/每页张数变化时重载；切换亮暗主题不重置画廊）
watch(
  () => [settings.defaultProvider, settings.defaultGame, settings.pageSize] as const,
  (vals) => {
    const version = settings.settingsVersion
    if (unmounted || version === appliedSettingsVersion || !gallery.meta) return
    const sig = vals.join('|')
    if (sig === lastDefaultsSignature) {
      appliedSettingsVersion = version
      return
    }
    lastDefaultsSignature = sig
    appliedSettingsVersion = version
    gallery.applyDefaults()
    void gallery.reload()
  }
)

watch(sentinel, () => setupObserver())
// 切 provider / game / source 时 store 会清空已选关键词；未提交的输入草稿也一起清掉
watch(
  () => `${gallery.providerId}|${gallery.gameId}|${gallery.sourceId}`,
  () => {
    filterDraft.value = ''
  }
)

onBeforeUnmount(() => {
  unmounted = true
  observer?.disconnect()
  observer = null
  masonryApi.stop()
  pendingMeasures.clear()
  if (measureTimer) cleanup.clearTimeout(measureTimer)
  measureTimer = 0
})
</script>

<template>
  <div v-if="booting" class="boot">
    <p class="eyebrow">GALLERY / 载入中</p>
    <h1 class="page-title">画廊</h1>
    <SkeletonGrid :posts="6" />
  </div>
  <template v-else>
    <header class="page-head">
      <div class="page-head__main">
        <p class="page-head__eyebrow eyebrow">
          GALLERY / {{ gallery.activeGame?.name || '全部' }}
        </p>
        <h1 class="page-head__title">画廊</h1>
        <p class="page-head__sub">
          米游社 / 森空岛 / 库街区 / QQ 频道 / 微博 / Bilibili / HoYoLAB · 每日 cos 写真选辑
        </p>
      </div>
      <div class="page-head__aside">
        <p class="head-stat">
          <span class="head-stat__num">{{ pad3(gallery.postCount) }}</span>
          <span class="head-stat__label">POSTS</span>
        </p>
        <p class="head-stat">
          <span class="head-stat__num">{{ pad3(gallery.frameCount) }}</span>
          <span class="head-stat__label">FRAMES</span>
        </p>
      </div>
    </header>

    <!-- 头部第二行（#mastheadSub）：频道（分区）+ 排序 + 内容筛选 -->
    <Teleport to="#mastheadSub" :disabled="!headerRowTarget">
      <div
        ref="channelRowEl"
        class="channel-row"
        :class="{ 'is-overflowing': channelOverflow }"
        data-channel-row
      >
        <ChannelTabs
          v-if="channelUsable"
          :tabs="channelTabs"
          :model-value="activeChannel"
          aria-label="频道（分区）"
          @update:model-value="onChannelChange"
        />
        <SortSegmented
          v-if="sortSources.length"
          :options="sortSources"
          :model-value="activeSortId"
          aria-label="排序方式"
          @update:model-value="onSortChange"
        />
        <MediaSegmented
          :model-value="mediaFilter"
          aria-label="内容类型筛选"
          @update:model-value="onMediaChange"
        />
      </div>
    </Teleport>

    <!-- 窄屏筛选摘要条：默认收起面板，只显示当前筛选摘要 + 「筛选」按钮（>720px 不显示） -->
    <div class="filter-bar" data-filter-bar>
      <div class="filter-bar__summary" aria-label="当前筛选摘要">
        <span class="filter-chip"><i class="filter-chip__k">数据源</i>{{ providerName }}</span>
        <span class="filter-chip"><i class="filter-chip__k">游戏</i>{{ gameName }}</span>
        <span v-if="gallery.sourceLabel" class="filter-chip"><i class="filter-chip__k">榜单</i>{{ gallery.sourceLabel }}</span>
        <span class="filter-chip"><i class="filter-chip__k">每页</i>{{ countLabel }}</span>
        <span v-if="mediaLabel && mediaFilter !== 'all'" class="filter-chip"><i class="filter-chip__k">内容</i>{{ mediaLabel }}</span>
        <span v-if="activeChannelLabel" class="filter-chip"><i class="filter-chip__k">频道</i>{{ activeChannelLabel }}</span>
        <span v-if="gallery.keyword" class="filter-chip"><i class="filter-chip__k">搜索</i>{{ gallery.keyword }}</span>
        <span v-for="word in gallery.filterKeywords" :key="word" class="filter-chip"><i class="filter-chip__k">词</i>{{ word }}</span>
      </div>
      <button
        class="filter-bar__toggle"
        id="filterToggle"
        type="button"
        aria-controls="filterPanel"
        :aria-expanded="mobileFiltersOpen ? 'true' : 'false'"
        @click="mobileFiltersOpen = !mobileFiltersOpen"
      >
        <svg class="ic" aria-hidden="true"><use :href="mobileFiltersOpen ? '#i-x' : '#i-sliders'" /></svg>
        <span>{{ mobileFiltersOpen ? '收起' : '筛选' }}</span>
        <span v-if="activeFilterCount && !mobileFiltersOpen" class="filter-bar__badge">{{ activeFilterCount }}</span>
      </button>
    </div>

    <section
      id="filterPanel"
      class="filters filter-panel"
      :class="{ 'is-open': mobileFiltersOpen, 'has-sources': restSources.length > 0 }"
      aria-label="筛选"
    >
      <div class="filter-row">
        <span class="filter-label">
          <span class="filter-label__en">PROVIDER</span>
          <span class="filter-label__cn">数据源</span>
        </span>
        <div class="filter-scroll">
          <div class="tabs" id="providerTabs">
            <button
              v-for="provider in gallery.providers"
              :key="provider.id"
              type="button"
              class="tab"
              :class="{ 'is-active': provider.id === gallery.providerId }"
              :data-provider="provider.id"
              @click="gallery.setProvider(provider.id)"
            >
              {{ provider.name }}
            </button>
          </div>
        </div>
      </div>
      <div class="filter-row">
        <span class="filter-label">
          <span class="filter-label__en">GAME</span>
          <span class="filter-label__cn">游戏</span>
        </span>
        <div class="filter-scroll">
          <div class="tabs" id="gameTabs">
            <button
              v-for="game in gallery.games"
              :key="game.id"
              type="button"
              class="tab"
              :class="{ 'is-active': game.id === gallery.activeGame?.id }"
              :data-game="game.id"
              @click="gallery.setGame(game.id)"
            >
              {{ game.name }}
            </button>
          </div>
        </div>
      </div>
      <!-- 来源行：热门 / 最新已提升到头部排序分段，这里只留其余来源（日 / 周 / 月榜、搜索…） -->
      <div class="filter-row filter-row--source">
        <span class="filter-label">
          <span class="filter-label__en">{{ restSources.length ? 'SOURCE' : 'COUNT' }}</span>
          <span class="filter-label__cn">{{ restSources.length ? '榜单' : '每页' }}</span>
        </span>
        <div class="filter-scroll">
          <div class="tabs" id="kindTabs">
            <button
              v-for="source in restSources"
              :key="source.id"
              type="button"
              class="tab"
              :class="{ 'is-active': source.id === gallery.activeSource?.id }"
              :data-source="source.id"
              @click="gallery.setSource(source.id)"
            >
              {{ source.label }}
            </button>
          </div>
        </div>
        <div class="filter-tools">
          <div class="counts" role="group" aria-label="图片数量">
            <button
              v-for="option in counts"
              :key="option.value"
              type="button"
              class="counts__btn"
              :class="{ 'is-active': gallery.count === option.value }"
              :data-count="option.value === 0 ? 'all' : option.value"
              :aria-pressed="gallery.count === option.value ? 'true' : 'false'"
              @click="gallery.setCount(option.value)"
            >
              {{ option.label }}
            </button>
          </div>
          <button
            class="icon-btn"
            id="refreshBtn"
            type="button"
            aria-label="刷新"
            @click="onRefresh"
          >
            <svg class="ic"><use href="#i-refresh" /></svg>
          </button>
        </div>
      </div>
      <div v-if="gallery.isSearch" class="search-row" id="searchRow">
        <svg class="ic" aria-hidden="true"><use href="#i-search" /></svg>
        <input
          class="search-input"
          id="searchInput"
          type="search"
          placeholder="输入关键词，回车搜索…"
          :value="draftKeyword"
          aria-label="搜索关键词"
          enterkeyhint="search"
          @input="draftKeyword = ($event.target as HTMLInputElement).value"
          @compositionstart="onSearchCompositionStart"
          @compositionend="onSearchCompositionEnd"
          @keydown.enter="onSearchEnter"
        />
        <button class="btn btn--ghost" id="searchBtn" type="button" @click="submitSearch">
          搜索
        </button>
      </div>
      <div class="filter-row filter-row--kw" id="filterRow">
        <span class="filter-label">
          <span class="filter-label__en">FILTER</span>
          <span class="filter-label__cn">关键词</span>
        </span>
        <div class="kw-field">
          <div class="kw-bar">
            <input
              class="kw-input"
              id="filterInput"
              type="text"
              :value="filterDraft"
              placeholder="关键词二次筛选（回车添加，逗号分隔）…"
              aria-label="二次筛选关键词"
              enterkeyhint="enter"
              @input="filterDraft = ($event.target as HTMLInputElement).value"
              @compositionstart="onSearchCompositionStart"
              @compositionend="onSearchCompositionEnd"
              @keydown.enter="onFilterKeydown"
            />
            <button class="btn btn--ghost kw-btn" id="filterAdd" type="button" @click="addFilter">
              添加
            </button>
            <button
              class="btn btn--ghost kw-btn"
              id="filterClear"
              type="button"
              :disabled="!gallery.filterActive && !filterDraft"
              @click="clearFilter"
            >
              清除
            </button>
            <p class="kw-count" id="filterCount" :class="{ 'is-on': gallery.filterActive }">
              {{ filterHint }}
            </p>
          </div>
          <ul class="kw-chips" id="filterChips" aria-label="已选筛选关键词">
            <li v-for="word in gallery.filterKeywords" :key="word" class="kw-chip">
              <span class="kw-chip__text">#{{ word }}</span>
              <button
                class="kw-chip__x"
                type="button"
                :data-keyword="word"
                :aria-label="'移除筛选关键词 ' + word"
                @click="gallery.removeFilterKeyword(word)"
              >×</button>
            </li>
          </ul>
        </div>
      </div>
      <div class="filter-close">
        <button class="btn btn--ghost" id="filterClose" type="button" @click="mobileFiltersOpen = false">
          收起筛选
        </button>
      </div>
    </section>

    <div class="feed-status">
      <p id="feedNote">{{ feedNote }}</p>
      <p class="feed-status__busy" :hidden="!gallery.loading">更新中…</p>
    </div>

    <ContextBar
      :mode="contextMode"
      :title="contextTitle"
      :subtitle="contextSubtitle"
      :count="gallery.postCount"
      @exit="exitContext"
    />

    <SkeletonGrid v-if="gallery.loading" :posts="6" />

    <StateBlock
      v-else-if="gallery.error && !gallery.images.length"
      tone="boxed"
      eyebrow="ERROR / 请求失败"
      title="暂时没能取到内容"
      :text="gallery.error"
    >
      <button class="btn btn--accent" type="button" @click="gallery.reload()">重试</button>
    </StateBlock>

    <StateBlock
      v-else-if="searchHint"
      eyebrow="SEARCH / 等待关键词"
      title="输入关键词开始搜索"
      text="搜索只在该源支持 search 时出现；输入关键词后回车即可。"
    />

    <!-- 治理过滤空态：有原始数据但被「隐藏 AI / 屏蔽作者」全挡掉 → 说清原因并给设置入口 -->
    <StateBlock
      v-else-if="governanceEmpty"
      class="governance-empty"
      eyebrow="GOVERNANCE / 已过滤"
      title="内容被治理规则隐藏了"
      :text="governanceEmptyText"
    >
      <RouterLink class="btn btn--accent" id="governanceSettingsLink" to="/settings">
        去设置页调整
      </RouterLink>
      <button class="btn" type="button" @click="onRefresh">重新加载</button>
    </StateBlock>

    <StateBlock
      v-else-if="filteredEmpty"
      class="filter-empty"
      eyebrow="FILTER / 无匹配"
      :title="gallery.hasMore ? '本页没有符合关键词的帖子' : '没有符合关键词的帖子'"
      :text="filterEmptyText"
    >
      <button
        v-if="gallery.hasMore"
        class="btn btn--accent filter-empty__more"
        id="filterEmptyMore"
        type="button"
        :disabled="gallery.loadingMore"
        @click="gallery.loadMore()"
      >
        {{ gallery.loadingMore ? '加载中…' : '继续加载下一页' }}
      </button>
      <button class="btn btn--accent" id="filterEmptyClear" type="button" @click="clearFilter">
        清除筛选
      </button>
    </StateBlock>

    <StateBlock
      v-else-if="!gallery.images.length"
      eyebrow="NO RESULTS / 空"
      title="没有找到相关作品"
      text="试试切换游戏或来源，也可以回到热门榜单重新开始。"
    >
      <button class="btn btn--accent" type="button" @click="gallery.reload()">重新加载</button>
    </StateBlock>

    <StateBlock
      v-else-if="displayFilteredEmpty"
      eyebrow="FILTER / 内容筛选"
      title="当前筛选下没有作品"
      text="把内容筛选 / 频道切回「全部」即可看到本页所有作品。"
    />

    <div
      v-else
      id="feedGrid"
      ref="gridEl"
      class="masonry masonry--posts"
      :class="{ 'is-windowed': masWindowed }"
      :data-total-groups="displayGroups.length"
      :data-mounted-groups="masMountedCount"
      :data-placeholder-groups="masPlaceholderCount"
      :data-windowed="masWindowed ? '1' : '0'"
      :data-columns="gridColumns"
      :style="gridStyle"
    >
      <!-- 窗口化瀑布流：按「组」挂载，未挂载或视口外的组留同高占位 -->
      <template v-if="windowedEnabled">
        <div
          v-for="(column, ci) in masColumns"
          :key="ci"
          class="mas-col"
          :style="{ gap: rowGap + 'px' }"
        >
          <div
            v-for="cell in column"
            :key="cell.key"
            :ref="(el) => onCellRef(el, cell.key)"
            class="mas-cell"
            :class="{ 'mas-window__placeholder': !cell.mounted }"
            :data-mkey="cell.key"
            :aria-hidden="cell.mounted ? undefined : 'true'"
            :style="cell.mounted ? undefined : placeholderStyle(cell.height)"
          >
            <PostCard
              v-if="cell.mounted"
              :group="cell.item.post"
              :index="cell.item.index"
              :image-mode="settings.imageMode"
              :faved-keys="favorites.keys"
              @open="openImage"
              @download="(url) => download(url, cell.item.post.provider)"
              @favorite="(url) => favoriteFromPost(cell.item.post, url)"
              @tag="addTagFilter"
            />
          </div>
        </div>
      </template>
      <!-- 开关关掉时回退到旧的行优先 Grid（flags: windowedMasonry=false） -->
      <template v-else>
        <PostCard
          v-for="(group, index) in displayGroups"
          :key="group.key"
          :group="group"
          :index="index"
          :image-mode="settings.imageMode"
          :faved-keys="favorites.keys"
          @open="openImage"
          @download="(url) => download(url, group.provider)"
          @favorite="(url) => favoriteFromPost(group, url)"
          @tag="addTagFilter"
        />
      </template>
    </div>

    <div
      ref="sentinel"
      class="feed-more"
      :class="{
        'is-loading': gallery.loadingMore,
        'is-error': !!gallery.loadMoreError,
        'is-done': !gallery.hasMore && !gallery.loadMoreError && !!gallery.images.length
      }"
    >
      <span class="feed-more__line" aria-hidden="true" />
      <div class="feed-more__inner">
        <p class="feed-more__text" role="status">
          <template v-if="gallery.loadingMore">加载中…</template>
          <template v-else-if="gallery.loadMoreError">{{ gallery.loadMoreError }}</template>
          <template v-else-if="!gallery.images.length">—</template>
          <template v-else-if="gallery.hasMore">继续下滑加载更多</template>
          <template v-else-if="!gallery.hasMore">
            已加载全部 · 共 {{ gallery.frameCount }} 张
          </template>
        </p>
        <button
          v-if="gallery.loadMoreError && gallery.images.length"
          class="feed-more__btn feed-more__btn--retry"
          type="button"
          :disabled="gallery.loadingMore"
          @click="gallery.loadMore()"
        >
          加载更多失败 · 点击重试
        </button>
        <button
          v-else-if="gallery.hasMore && !filteredEmpty"
          class="feed-more__btn"
          type="button"
          @click="gallery.loadMore()"
        >
          继续加载
        </button>
      </div>
    </div>
  </template>
</template>

<style scoped>
/* 头部第二行（Teleport 到 #mastheadSub）：频道 tabs + 排序 + 内容筛选 */
.channel-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  max-width: 100%;
}

.channel-row > * {
  min-width: 0;
}

/* 窄屏筛选摘要条 / 折叠面板：只 ≤720px 生效；桌面端本块规则全部不参与（display:none 的节点不占位） */
.filter-bar { display: none; }
.filter-close { display: none; }
.filter-label__cn { display: none; }

@media (max-width: 720px) {
  /* 头部第二行：单行横向滚动 + 溢出才渐隐（不再折成两行吃掉首屏） */
  .channel-row {
    flex-wrap: nowrap;
    gap: 6px;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior-x: contain;
    padding-right: 14px;
  }
  .channel-row::-webkit-scrollbar { display: none; }
  .channel-row > * { flex: 0 0 auto; }
  .channel-row.is-overflowing {
    -webkit-mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 26px), transparent 100%);
    mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 26px), transparent 100%);
  }

  /* 页头精简：标题小一号、计数并排、副标题截断 */
  .page-head { gap: 8px; padding-bottom: 8px; }
  .page-head__title { font-size: 21px; line-height: 1.12; }
  .page-head__eyebrow { margin-bottom: 3px; font-size: 9px; letter-spacing: .1em; }
  .page-head__sub {
    margin-top: 3px;
    max-width: 20ch;
    font-size: 11px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .page-head__aside { gap: 10px; padding-bottom: 1px; }
  .head-stat__num { font-size: 15px; }
  .head-stat__label { margin-top: 1px; font-size: 8.5px; letter-spacing: .08em; }

  /* 摘要条：当前筛选摘要（横向滚动）+ 44px 命中区的「筛选」按钮 */
  .filter-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 10px;
    min-width: 0;
  }
  .filter-bar__summary {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 2px 18px 2px 0;
    overflow-x: auto;
    scrollbar-width: none;
    -webkit-overflow-scrolling: touch;
    -webkit-mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 18px), transparent 100%);
    mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 18px), transparent 100%);
  }
  .filter-bar__summary::-webkit-scrollbar { display: none; }
  .filter-chip {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 32px;
    padding: 0 10px;
    border: 1px solid var(--line-strong);
    border-radius: 999px;
    background: var(--surface);
    font-size: 11.5px;
    letter-spacing: .01em;
    white-space: nowrap;
    color: var(--ink-2);
  }
  .filter-chip__k {
    font-family: var(--mono);
    font-size: 9px;
    font-style: normal;
    letter-spacing: .08em;
    color: var(--muted);
  }
  .filter-bar__toggle {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-width: 86px;
    height: 44px;
    padding: 0 12px;
    border: 1px solid var(--accent);
    border-radius: 12px;
    background: var(--accent-soft);
    color: var(--accent-ink);
    font-size: 12.5px;
    font-weight: 600;
    letter-spacing: .04em;
  }
  .filter-bar__toggle .ic { width: 15px; height: 15px; }
  .filter-bar__badge {
    min-width: 16px;
    height: 16px;
    padding: 0 4px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--on-accent);
    font-family: var(--mono);
    font-size: 9.5px;
    line-height: 16px;
    text-align: center;
  }

  /* 折叠：默认收起（DOM 与 #id 全保留），展开时面板内可滚动 */
  .filter-panel:not(.is-open) { display: none; }
  .filter-panel.is-open {
    margin-top: 8px;
    padding: 4px 10px 8px;
    max-height: min(62dvh, 420px);
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
  }
  .filter-close { display: flex; padding-top: 2px; }
  .filter-close .btn { flex: 1 1 auto; min-height: 40px; justify-content: center; }

  /* 行标签换中文：与头部「热门/最新」「全部/图文/视频」的语义区分开（窄列也确实放不下英文全称） */
  .filter-label { flex: 0 0 40px; font-size: 10px; letter-spacing: .04em; }
  .filter-label__en { display: none; }
  .filter-label__cn { display: inline; }

  /* 三行 tabs：只在真溢出时渐隐 + 尾部留白，滚到最右末项完整可读、不再被裁 */
  .filter-row { gap: 8px; padding: 3px 0; }
  .filter-scroll { -webkit-mask-image: none; mask-image: none; }
  .filter-scroll.is-overflowing {
    -webkit-mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 20px), transparent 100%);
    mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 20px), transparent 100%);
  }
  .filter-scroll.is-overflowing .tabs { padding-right: 28px; }
  .tabs { gap: 6px; padding: 2px 0; }
  .tab { font-size: 12px; padding: 5px 11px; }

  /* 榜单/数量行：tabs 占满一行，数量 + 刷新落到第二行，不再挤成三行 */
  .filter-row--source { flex-wrap: wrap; row-gap: 4px; }
  .filter-row--source .filter-scroll { flex: 1 1 calc(100% - 48px); }
  .filter-row--source .filter-tools {
    flex: 1 1 100%;
    margin-left: 0;
    justify-content: flex-start;
    gap: 8px;
    padding: 0 0 2px;
  }
  /* 数量行换到第二行后补一个「每页」行标签（与上一行「榜单」区分），刷新按钮推到最右 */
  .filter-panel.has-sources .filter-row--source .filter-tools::before {
    content: '每页';
    flex: 0 0 40px;
    font-family: var(--mono);
    font-size: 10px;
    letter-spacing: .04em;
    color: var(--muted);
  }
  .filter-row--source .filter-tools .icon-btn { margin-left: auto; }
  .counts__btn { padding: 5px 12px; font-size: 11px; }
  .icon-btn { width: 36px; height: 36px; }

  /* 搜索行 / 关键词行 */
  .search-row { margin: 6px 0 4px; padding: 6px 10px; gap: 8px; }
  .search-input { font-size: 14px; }
  .filter-row--kw { padding: 4px 0 2px; }
  .filter-row--kw .filter-label { flex: 0 0 40px; }
  .kw-field { flex: 1 1 calc(100% - 48px); }
  .kw-bar { gap: 6px; }
  .kw-input { font-size: 12px; padding: 7px 10px; }
  .kw-btn { padding: 7px 10px; }
}

/* 窗口化瀑布流：列容器与单元格包装。
   #feedGrid 的列数 / 列间距由 JS 内联给出（见 gridStyle），不再和主题 CSS 的断点双写。 */
.mas-col {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.mas-cell {
  min-width: 0;
}

/* 未挂载组的估算高度占位：只占空间、不可交互（模板里已 aria-hidden） */
.mas-window__placeholder {
  border-radius: var(--r-card);
  background: var(--photo-bg);
  box-sizing: border-box;
}
</style>
