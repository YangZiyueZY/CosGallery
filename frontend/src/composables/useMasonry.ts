/**
 * 窗口化瀑布流 composable。
 *
 * 职责：
 *   1. 列分片（贪心最短列，见 lib/masonry.ts）→ `columns`（每格带占位高度与挂载态）
 *   2. **追加分页时冻结已展示组的列归属**（lockedColumns）：新组只往当前最短列追加，
 *      旧组不换列、不重排 —— 加载更多时可见卡片不会再整片搬走（布局位移）。
 *   3. 按「组」挂载：IntersectionObserver（root = .scroll-area，rootMargin 上下 1000px）
 *      + 与滚动位置同步的挂载带兜底；未挂载的格子用估算/实测高度占位，不产生真实 DOM 高度跳动
 *   4. 窗口化阈值：**总组数 > 24** 或 **挂载带内组数 > 24** 才启用（不再用「单屏估算
 *      PostCard 数」——1440x900 / 3 列一屏只有 12 张左右，那个门槛永远达不到）；
 *      未过阈值时全量挂载（占位数为 0），过阈值后带外组卸载并保留占位，滚回视口再挂载
 *   5. 滚动锚点：`anchor()` 取快照，重排后 `restore()` 用 instant 复位
 *
 * 不依赖任何 store：数据、容器、列数都由参数（getter）传入，便于单测与复用。
 */

import { computed, nextTick, ref, shallowRef } from 'vue'
import type { ComputedRef } from 'vue'
import {
  MASONRY_GAP,
  MASONRY_ROW_GAP,
  WINDOW_GROUP_THRESHOLD,
  averageHeight,
  columnCountForWidth,
  columnWidthFor,
  estimateCardsPerScreen,
  keysWithinRange,
  partitionColumns,
  shouldWindowGroups
} from '@/lib/masonry'
import type { CardEstimateInput, MasonryLayout } from '@/lib/masonry'
import { REVEAL_OVERSCAN, applyRevealEntries, revealObserverOptions } from '@/lib/reveal'
import { anchorFromDom, restoreFromDom } from '@/lib/scrollAnchor'
import type { ScrollAnchor } from '@/lib/scrollAnchor'
import { useCleanup } from './useCleanup'

/** 参与布局的最小「组」形状（= 一张 PostCard）；额外字段都是可选的估算输入 */
export interface MasonryGroup {
  key: string
  /** 首图宽高比；缺省走 metrics 回调或 4/5 兜底 */
  aspect?: number | null
  /** 帖内图片张数（多图时第二张起按 1/1 估算） */
  imageCount?: number
  /** 是否有标签行 */
  hasTags?: boolean
}

/** 渲染一格：已挂载渲染真实卡片，未挂载渲染同高占位 */
export interface MasonryCell<T extends MasonryGroup> {
  key: string
  item: T
  /** 占位高度（px，不含行间距）；实测优先，其次估算 */
  height: number
  mounted: boolean
}

export interface UseMasonryOptions<T extends MasonryGroup> {
  /** 数据源（按当前展示顺序） */
  groups: () => readonly T[]
  /** 滚动容器；缺省 `document.querySelector('.scroll-area')`（D2 的单一滚动容器） */
  scroller?: () => HTMLElement | null
  /** 网格容器（量宽用）；缺省退回滚动容器 */
  container?: () => HTMLElement | null
  /** 直接给内容宽度（优先于 container / scroller 实测） */
  containerWidth?: () => number
  /** 视口高度（优先于 scroller.clientHeight / window.innerHeight） */
  viewportHeight?: () => number
  /** 列数；缺省按容器宽查断点（3/2/1） */
  columnCount?: () => number
  gap?: number
  rowGap?: number
  /** 估算输入（首图宽高比 / 张数 / 标签行） */
  metrics?: (item: T) => CardEstimateInput
  /** 窗口化阈值（总组数 / 挂载带内组数），默认 24 */
  windowThreshold?: number
  /** IO 预挂载带（单侧 px），默认 1000 */
  overscan?: number
}

export interface UseMasonryResult<T extends MasonryGroup> {
  /** 每列的格子（含高度与挂载态） */
  columns: ComputedRef<MasonryCell<T>[][]>
  columnCount: ComputedRef<number>
  columnWidth: ComputedRef<number>
  /** 已挂载的组 key（断言/测试用） */
  mountedGroups: ComputedRef<Set<string>>
  /** 当前未挂载、用占位表示的组数（断言/测试用） */
  placeholderCount: ComputedRef<number>
  /** 窗口化是否启用 */
  windowed: ComputedRef<boolean>
  /** 单屏估算 PostCard 数（诊断用；窗口化判定已改成按组数，见 lib/masonry.ts） */
  cardsPerScreen: ComputedRef<number>
  /** 最高列高度（总占位） */
  totalHeight: ComputedRef<number>
  /** 给格子的包装元素登记 IO（模板 ref 回调里调用；传 null 表示卸载） */
  observe: (el: Element | null, key: string) => void
  /** 实测高度回填（ResizeObserver 量到真实高度后调用） */
  measure: (key: string, height: number) => void
  /** 取锚点快照（重排前调用） */
  anchor: () => ScrollAnchor | null
  /** 重排后复位（nextTick + 一帧 rAF，instant 滚动） */
  restore: (target: ScrollAnchor | null) => Promise<boolean>
  /** 立即全量挂载（无 IO 降级 / 调试） */
  mountAll: () => void
  /** 停止 IO（不清理定时器，留给 useCleanup 的卸载清理） */
  stop: () => void
}

function defaultMetrics<T extends MasonryGroup>(item: T): CardEstimateInput {
  return { aspect: item.aspect ?? null, imageCount: item.imageCount, hasTags: item.hasTags }
}

/** 新 key 列表是不是旧列表的「前缀延伸」（追加分页 / 加载更多） */
function isForwardExtension(previous: readonly string[], next: readonly string[]): boolean {
  if (next.length < previous.length) return false
  for (let i = 0; i < previous.length; i += 1) {
    if (previous[i] !== next[i]) return false
  }
  return true
}

export function useMasonry<T extends MasonryGroup>(options: UseMasonryOptions<T>): UseMasonryResult<T> {
  const cleanup = useCleanup()
  const gap = options.gap ?? MASONRY_GAP
  const rowGap = options.rowGap ?? MASONRY_ROW_GAP
  const overscan = options.overscan ?? REVEAL_OVERSCAN
  const threshold = options.windowThreshold ?? WINDOW_GROUP_THRESHOLD

  function scrollerEl(): HTMLElement | null {
    const given = options.scroller?.()
    if (given) return given
    if (typeof document === 'undefined') return null
    return document.querySelector<HTMLElement>('.scroll-area')
  }

  function readWidth(): number {
    const custom = options.containerWidth?.()
    if (typeof custom === 'number' && custom > 0) return custom
    const el = options.container?.() ?? scrollerEl()
    if (el && el.clientWidth > 0) return el.clientWidth
    if (typeof window !== 'undefined' && window.innerWidth > 0) return window.innerWidth
    return 1200
  }

  function readViewportHeight(): number {
    const custom = options.viewportHeight?.()
    if (typeof custom === 'number' && custom > 0) return custom
    const el = scrollerEl()
    if (el && el.clientHeight > 0) return el.clientHeight
    if (typeof window !== 'undefined' && window.innerHeight > 0) return window.innerHeight
    return 900
  }

  /** 实测高度回填表（key → px） */
  const measured = new Map<string, number>()
  const measuredVersion = ref(0)
  const width = ref(readWidth())
  /** IO 挂载结果（「应挂载」集合，缺的在 computed 里用挂载带补齐） */
  const mounted = shallowRef<Set<string>>(new Set())

  // 容器宽度变化（ResizeObserver，不是 window.resize）
  if (!options.containerWidth && typeof ResizeObserver !== 'undefined') {
    const target = options.container?.() ?? scrollerEl()
    if (target) {
      const observer = new ResizeObserver(() => {
        width.value = readWidth()
      })
      observer.observe(target)
      cleanup.observe(observer)
    }
  }

  /* ---------- 滚动位置镜像（挂载带跟着视口走，而不是永远钉在列表顶部） ---------- */

  /** 滚动容器 scrollTop 的响应式镜像：rAF 合帧，一帧最多刷一次 */
  const scrollTick = ref(0)
  let scrollBound: HTMLElement | null = null
  let scrollOff: (() => void) | null = null
  let scrollFrame = 0

  function bindScroll(): void {
    const el = scrollerEl()
    if (!el || el === scrollBound) return
    scrollOff?.()
    scrollBound = el
    scrollOff = cleanup.on(
      el,
      'scroll',
      () => {
        if (scrollFrame) return
        scrollFrame = cleanup.raf(() => {
          scrollFrame = 0
          scrollTick.value++
        })
      },
      { passive: true }
    )
  }

  const columnCount = computed(() => {
    const custom = options.columnCount?.()
    if (typeof custom === 'number' && custom > 0) return Math.floor(custom)
    return columnCountForWidth(width.value)
  })

  /* ---------- 列分片：追加页只往最短列加新组，已展示组的列归属冻结 ---------- */

  /** 列归属锁（key → 列号）；几何变化或列表不是前缀延伸时整体作废 */
  const columnLock = {
    geometry: '',
    keys: [] as string[],
    columns: new Map<string, number>()
  }

  const layout = computed<MasonryLayout<T>>(() => {
    void measuredVersion.value
    const groups = options.groups()
    const cols = columnCount.value
    const colWidth = columnWidthFor(width.value, cols, gap)
    const geometry = `${cols}|${colWidth.toFixed(2)}|${gap}|${rowGap}`
    const keys = groups.map((item) => item.key)
    if (columnLock.geometry !== geometry || !isForwardExtension(columnLock.keys, keys)) {
      columnLock.geometry = geometry
      columnLock.keys = keys.slice()
      columnLock.columns = new Map()
    }
    const result = partitionColumns(groups, {
      columnCount: cols,
      columnWidth: colWidth,
      gap,
      rowGap,
      metrics: (item) => options.metrics?.(item) ?? defaultMetrics(item),
      measured: (item) => measured.get(item.key),
      lockedColumns: columnLock.columns
    })
    columnLock.keys = keys.slice()
    // 首次（或解锁后）把分片结果锁下来；后续追加只给新 key 找列，旧 key 原地不动
    if (!columnLock.columns.size) {
      result.columns.forEach((column, index) => {
        for (const item of column) columnLock.columns.set(item.key, index)
      })
    }
    return result
  })

  const allKeys = computed(() => options.groups().map((item) => item.key))
  const keySet = computed(() => new Set(allKeys.value))

  /** 视口（含上下预挂载带）在网格坐标系里的区间；网格相对滚动内容的偏移现量 */
  function bandRange(): { top: number; bottom: number } {
    const el = scrollerEl()
    const grid = options.container?.() ?? null
    const scrollTop = el ? el.scrollTop : 0
    let gridTop = 0
    if (el && grid) {
      gridTop = grid.getBoundingClientRect().top - el.getBoundingClientRect().top + scrollTop
    }
    return {
      top: scrollTop - gridTop - overscan,
      bottom: scrollTop - gridTop + readViewportHeight() + overscan
    }
  }

  /** 当前挂载带内的组（随滚动更新） */
  const bandKeys = computed<Set<string>>(() => {
    void scrollTick.value
    const range = bandRange()
    return keysWithinRange(layout.value, range.top, range.bottom)
  })

  const cardsPerScreen = computed(() =>
    estimateCardsPerScreen({
      viewportHeight: readViewportHeight(),
      columnCount: columnCount.value,
      averageCardHeight: averageHeight(layout.value.heights.values()),
      rowGap,
      overscan: overscan * 2
    })
  )

  const windowed = computed(() =>
    shouldWindowGroups({
      totalGroups: allKeys.value.length,
      bandGroups: bandKeys.value.size,
      threshold
    })
  )

  const mountedGroups = computed<Set<string>>(() => {
    // 未过阈值：全量挂载，不存在占位
    if (!windowed.value) return new Set(allKeys.value)
    const next = new Set<string>()
    for (const key of mounted.value) {
      if (keySet.value.has(key)) next.add(key)
    }
    // 兜底：无 IO 环境 / 首帧 / 滚回视口时，落在挂载带内的直接算已挂载
    for (const key of bandKeys.value) next.add(key)
    return next
  })

  const placeholderCount = computed(() => allKeys.value.length - mountedGroups.value.size)

  const columns = computed<MasonryCell<T>[][]>(() => {
    const shown = mountedGroups.value
    const heights = layout.value.heights
    return layout.value.columns.map((column) =>
      column.map((item) => ({
        key: item.key,
        item,
        height: heights.get(item.key) ?? 0,
        mounted: shown.has(item.key)
      }))
    )
  })

  const columnWidth = computed(() => layout.value.columnWidth)
  const totalHeight = computed(() => layout.value.totalHeight)

  let observer: IntersectionObserver | null = null
  const observed = new Map<string, Element>()

  function ensureObserver(): IntersectionObserver | null {
    if (observer) return observer
    if (typeof IntersectionObserver === 'undefined') return null
    observer = new IntersectionObserver(
      (entries) => {
        const changes = entries.map((entry) => ({
          key: (entry.target as HTMLElement).getAttribute('data-mkey') ?? '',
          isIntersecting: entry.isIntersecting
        }))
        mounted.value = applyRevealEntries(mounted.value, changes, { unmountOnLeave: true })
      },
      revealObserverOptions(scrollerEl(), `${overscan}px 0px`)
    )
    cleanup.observe(observer)
    return observer
  }

  function observe(el: Element | null, key: string): void {
    if (!key) return
    bindScroll()
    const previous = observed.get(key)
    if (previous && previous !== el) {
      observer?.unobserve(previous)
      observed.delete(key)
    }
    if (!el) {
      // 元素真卸载了（有 IO 时说明该组离开了挂载带）：把 key 从 IO 挂载集合里摘掉，
      // 否则来回滚动后这些 key 会永远留在集合里，窗口化就白做了
      if (observer && mounted.value.has(key)) {
        const next = new Set(mounted.value)
        next.delete(key)
        mounted.value = next
      }
      return
    }
    observed.set(key, el)
    if (el instanceof HTMLElement && el.getAttribute('data-mkey') !== key) {
      el.setAttribute('data-mkey', key)
    }
    ensureObserver()?.observe(el)
  }

  function measure(key: string, height: number): void {
    if (!key || !Number.isFinite(height) || height <= 0) return
    const rounded = Math.round(height)
    const previous = measured.get(key)
    // 1px 以内的抖动不回填，避免 ResizeObserver ↔ 布局互相触发
    if (previous !== undefined && Math.abs(previous - rounded) < 1) return
    measured.set(key, rounded)
    measuredVersion.value++
  }

  function anchor(): ScrollAnchor | null {
    bindScroll()
    return anchorFromDom(scrollerEl())
  }

  async function restore(target: ScrollAnchor | null): Promise<boolean> {
    const el = scrollerEl()
    if (!el || !target) return false
    bindScroll()
    await nextTick()
    await new Promise<void>((resolve) => {
      const fallback = cleanup.timeout(() => resolve(), 120)
      cleanup.raf(() => {
        cleanup.clearTimeout(fallback)
        resolve()
      })
    })
    if (scrollerEl() !== el) return false
    return restoreFromDom(el, target)
  }

  function mountAll(): void {
    mounted.value = new Set(allKeys.value)
  }

  function stop(): void {
    observer?.disconnect()
    observer = null
    observed.clear()
  }

  return {
    columns,
    columnCount,
    columnWidth,
    mountedGroups,
    placeholderCount,
    windowed,
    cardsPerScreen,
    totalHeight,
    observe,
    measure,
    anchor,
    restore,
    mountAll,
    stop
  }
}
