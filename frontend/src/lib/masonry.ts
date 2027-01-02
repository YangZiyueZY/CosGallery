/**
 * 瀑布流纯函数：卡片高度估算 + 贪心最短列分片 + 窗口化阈值判定。
 *
 * 常量与 `styles/gallery-theme.css` 同源（换 CSS 一定同步这里）：
 *   .post-card padding 8 / border 1、.post-card__media gap 6、
 *   首图 aspect-ratio 4/5、第二张起 1/1、.post-head ≈ 96、.post-tags ≈ 28、
 *   .masonry--posts gap 22 / row-gap 24。
 * 这里只做估算（先粗后准），真实高度由 ResizeObserver 量到后回填覆盖。
 *
 * 无 DOM 依赖，可在 node 环境单测。
 */

/** 卡片内边距（.post-card padding: 8px） */
export const CARD_PADDING = 8
/** 卡片描边（border: 1px） */
export const CARD_BORDER = 1
/** 信息区（.post-head：byline + 标题）估算高度 */
export const CARD_HEAD_HEIGHT = 96
/** 标签行估算高度（无标签为 0） */
export const CARD_TAGS_HEIGHT = 28
/** 帖内多图间距（.post-card__media gap: 6px） */
export const CARD_MEDIA_GAP = 6
/** 首图缺宽高时的兜底宽高比（CSS aspect-ratio: 4/5） */
export const DEFAULT_CARD_ASPECT = 0.8
/** 宽高比允许范围：极端值（长图/细条）会把估算拉飞，先夹住 */
export const MIN_CARD_ASPECT = 0.2
export const MAX_CARD_ASPECT = 5
/** 列间距（水平） */
export const MASONRY_GAP = 22
/** 行间距（垂直） */
export const MASONRY_ROW_GAP = 24
/** 窗口化阈值：单屏估算 PostCard 数 > 该值才启用窗口化 */
export const WINDOW_CARDS_PER_SCREEN = 24
/**
 * 窗口化阈值（现役判定）：**总组数** 或 **挂载带内的组数** 任一严格大于该值就启用。
 * 不用「单屏估算 PostCard 数」当门槛 —— 1440x900 / 3 列时一屏只有 12 张左右，
 * 那个门槛在真实布局下永远达不到，等于没有窗口化。
 */
export const WINDOW_GROUP_THRESHOLD = 24
/** 断点：与 gallery-theme.css 的 @media 一致（1199 / 639） */
export const WIDE_BREAKPOINT = 1200
export const MOBILE_BREAKPOINT = 640

/** 估算一张卡片所需的最小输入（结构化，不依赖 store 类型） */
export interface CardEstimateInput {
  /** 首图宽高比 width/height；缺省按 4/5 */
  aspect?: number | null
  /** 首图原始宽高（没有 aspect 时用它算） */
  width?: number | null
  height?: number | null
  /** 帖内图片张数；≥2 时第二张起按 1:1 排进 4 列网格 */
  imageCount?: number
  /** 是否有标签行 */
  hasTags?: boolean
}

/** 参与分片的最小元素形状 */
export interface MasonryItem {
  key: string
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

/** 首图宽高比（aspect 优先，其次 width/height，最后兜底 4/5） */
export function aspectOf(input: CardEstimateInput): number {
  const { aspect, width, height } = input
  if (typeof aspect === 'number' && Number.isFinite(aspect) && aspect > 0) {
    return clamp(aspect, MIN_CARD_ASPECT, MAX_CARD_ASPECT)
  }
  if (
    typeof width === 'number' &&
    typeof height === 'number' &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    return clamp(width / height, MIN_CARD_ASPECT, MAX_CARD_ASPECT)
  }
  return DEFAULT_CARD_ASPECT
}

/**
 * 估算卡片高度（px）。
 * 首图区高 = 内容宽 / 宽高比；帖内第二张起按 4 列 1:1 网格叠加。
 */
export function estimateCardHeight(input: CardEstimateInput, columnWidth: number): number {
  const outer = Math.max(1, columnWidth)
  const inner = Math.max(1, outer - 2 * (CARD_PADDING + CARD_BORDER))
  const first = inner / aspectOf(input)
  const extras = Math.max(0, Math.floor(input.imageCount ?? 1) - 1)
  let media = first
  if (extras > 0) {
    const cell = Math.max(1, (inner - CARD_MEDIA_GAP * 3) / 4)
    const rows = Math.ceil(extras / 4)
    media += CARD_MEDIA_GAP + rows * cell + (rows - 1) * CARD_MEDIA_GAP
  }
  const head = CARD_HEAD_HEIGHT + (input.hasTags ? CARD_TAGS_HEIGHT : 0)
  return Math.round(2 * (CARD_PADDING + CARD_BORDER) + media + head)
}

/** 单列宽度 = (容器宽 - 列间距总和) / 列数 */
export function columnWidthFor(containerWidth: number, columnCount: number, gap: number = MASONRY_GAP): number {
  const cols = Math.max(1, Math.floor(columnCount) || 1)
  const usable = Math.max(1, containerWidth - gap * (cols - 1))
  return usable / cols
}

/**
 * 视口宽 → 列数（照 gallery-theme.css 的断点）。
 * posts（画廊）：3 / 2 / 1；photos（收藏的 .masonry）：4 / 3 / 2。
 */
export function columnCountForWidth(
  viewportWidth: number,
  variant: 'posts' | 'photos' = 'posts'
): number {
  const wide = viewportWidth >= WIDE_BREAKPOINT
  const mobile = viewportWidth < MOBILE_BREAKPOINT
  if (variant === 'photos') return wide ? 4 : mobile ? 2 : 3
  return wide ? 3 : mobile ? 1 : 2
}

export interface PartitionOptions<T extends MasonryItem> {
  /** 列数（≥1）；由调用方按容器宽算好传入 */
  columnCount: number
  /** 容器内容宽；未给时用 columnWidth */
  containerWidth?: number
  /** 单列宽；优先于 containerWidth */
  columnWidth?: number
  gap?: number
  rowGap?: number
  /** 估算输入；缺省按空对象估算（即 4/5 首图、无标签、单图） */
  metrics?: (item: T) => CardEstimateInput
  /** 实测高度回填；返回 undefined 表示还没量到 */
  measured?: (item: T) => number | undefined
  /**
   * 列归属锁：key → 列号。锁住的格子**不再参与贪心最短列分配**，原地保留在指定列。
   * 追加分页时用它冻结已经展示过的组 —— 新组只往当前最短列追加，旧组不换列（否则
   * 重排会让视口里的卡片整片搬走 = 布局位移）。越界 / 非整数取值忽略，按未锁处理。
   */
  lockedColumns?: ReadonlyMap<string, number>
}

export interface MasonryLayout<T extends MasonryItem> {
  /** 每列的卡片（保序） */
  columns: T[][]
  /** key → 该卡高度（实测优先，其次估算；不含行间距） */
  heights: Map<string, number>
  /** key → 该卡在列内的起始 y（不含自身高度，含前面行间距） */
  tops: Map<string, number>
  /** 每列累计高度（含行间距，已扣掉末行多余的 rowGap） */
  columnHeights: number[]
  /** 最高列高度 = 总占位高度 */
  totalHeight: number
  columnWidth: number
}

/**
 * 贪心最短列分片：每张卡放进当前累计高度最小的列（并列取靠左）。
 * 输出保持输入顺序（同列内顺序 = 输入顺序）。
 */
export function partitionColumns<T extends MasonryItem>(
  items: readonly T[],
  options: PartitionOptions<T>
): MasonryLayout<T> {
  const cols = Math.max(1, Math.floor(options.columnCount) || 1)
  const gap = options.gap ?? MASONRY_GAP
  const rowGap = options.rowGap ?? MASONRY_ROW_GAP
  const columnWidth =
    typeof options.columnWidth === 'number' && options.columnWidth > 0
      ? options.columnWidth
      : columnWidthFor(Math.max(options.containerWidth ?? 0, cols * 1), cols, gap)

  const columns: T[][] = Array.from({ length: cols }, () => [] as T[])
  const pending = new Array<number>(cols).fill(0)
  const heights = new Map<string, number>()
  const tops = new Map<string, number>()
  const locked = options.lockedColumns

  for (const item of items) {
    const lockedColumn = locked?.get(item.key)
    let target = 0
    if (
      typeof lockedColumn === 'number' &&
      Number.isInteger(lockedColumn) &&
      lockedColumn >= 0 &&
      lockedColumn < cols
    ) {
      target = lockedColumn
    } else {
      for (let i = 1; i < cols; i++) {
        if (pending[i] < pending[target]) target = i
      }
    }
    const measured = options.measured?.(item)
    const height =
      typeof measured === 'number' && Number.isFinite(measured) && measured > 0
        ? measured
        : estimateCardHeight(options.metrics?.(item) ?? {}, columnWidth)
    tops.set(item.key, pending[target])
    heights.set(item.key, height)
    columns[target].push(item)
    pending[target] += height + rowGap
  }

  const columnHeights = pending.map((value, index) => (columns[index].length ? Math.max(0, value - rowGap) : 0))
  return {
    columns,
    heights,
    tops,
    columnHeights,
    totalHeight: columnHeights.length ? Math.max(...columnHeights) : 0,
    columnWidth
  }
}

/** 挂载带判定需要的最小布局形状（heights 可选：给了才能判断「整张卡都在带上方」） */
export interface BandLayout<T extends MasonryItem> {
  columns: T[][]
  tops: Map<string, number>
  heights?: Map<string, number>
}

/**
 * 落在竖直区间 [top, bottom) 内的 key（列内 tops 单调递增，越界即可停）。
 * top 允许为负（视口上方仍有预挂载带）；卡片的**底部**在带上方时跳过。
 * 输出顺序 = 列序 + 列内顺序（与 keysWithinBand 一致）。
 */
export function keysWithinRange<T extends MasonryItem>(
  layout: BandLayout<T>,
  top: number,
  bottom: number
): Set<string> {
  const floor = Number.isFinite(top) ? top : -Infinity
  const limit = Number.isFinite(bottom) ? bottom : Infinity
  const out = new Set<string>()
  if (limit <= floor) return out
  for (const column of layout.columns) {
    for (const item of column) {
      const y = layout.tops.get(item.key) ?? 0
      // 列内 tops 单调递增，一旦越出挂载带，本列后面的卡都不必再看
      if (y >= limit) break
      if (Number.isFinite(floor) && y + (layout.heights?.get(item.key) ?? 0) <= floor) continue
      out.add(item.key)
    }
  }
  return out
}

/** 落在挂载带（列内起始 y < bandHeight）内的 key，用于首帧 / 无 IO 环境的初始挂载 */
export function keysWithinBand<T extends MasonryItem>(
  layout: BandLayout<T>,
  bandHeight: number
): Set<string> {
  return keysWithinRange(layout, 0, Math.max(0, bandHeight))
}

export interface CardsPerScreenOptions {
  /** 视口高度（滚动容器 clientHeight） */
  viewportHeight: number
  columnCount: number
  /** 平均卡高（估算值或实测均值） */
  averageCardHeight: number
  rowGap?: number
  /** 上下预挂载带合计高度（IO rootMargin × 2）；0 表示只看一屏 */
  overscan?: number
}

/**
 * 单屏估算 PostCard 数 = 列数 × 一屏（含预挂载带）能容纳的行数。
 * 行数按平均卡高 + 行间距向上取整，至少 1 行。
 */
export function estimateCardsPerScreen(options: CardsPerScreenOptions): number {
  const rowGap = options.rowGap ?? MASONRY_ROW_GAP
  const band = Math.max(1, options.viewportHeight + (options.overscan ?? 0))
  const rowHeight = Math.max(1, options.averageCardHeight + rowGap)
  const rows = Math.max(1, Math.ceil(band / rowHeight))
  return Math.max(1, Math.floor(options.columnCount) || 1) * rows
}

/** 窗口化开关判定：单屏估算 PostCard 数 **严格大于** 阈值（默认 24）才启用 */
export function shouldWindow(cardsPerScreen: number, threshold: number = WINDOW_CARDS_PER_SCREEN): boolean {
  return Number.isFinite(cardsPerScreen) && cardsPerScreen > threshold
}

export interface WindowTriggerOptions {
  /** 当前总组数（= 列表里的帖子数） */
  totalGroups: number
  /** 挂载带（视口 + 上下预挂载带）内的组数，即「如果全挂会挂多少张」 */
  bandGroups: number
  threshold?: number
}

/**
 * 窗口化开关判定（现役）：**总组数 > 阈值** 或 **挂载带内组数 > 阈值** 任一成立才启用。
 * 两者都不是「单屏卡片数」—— 门槛因此不再依赖卡片平均高度，长列表一定能触发。
 */
export function shouldWindowGroups(options: WindowTriggerOptions): boolean {
  const threshold = options.threshold ?? WINDOW_GROUP_THRESHOLD
  const total = Number.isFinite(options.totalGroups) ? options.totalGroups : 0
  const band = Number.isFinite(options.bandGroups) ? options.bandGroups : 0
  return total > threshold || band > threshold
}

/** 一组高度的均值（非法值跳过；空集合返回 0） */
export function averageHeight(values: Iterable<number>): number {
  let sum = 0
  let count = 0
  for (const value of values) {
    if (Number.isFinite(value) && value > 0) {
      sum += value
      count++
    }
  }
  return count ? sum / count : 0
}
