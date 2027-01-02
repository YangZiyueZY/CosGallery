import { describe, expect, it } from 'vitest'
import { ref } from 'vue'
import { useMasonry } from '../../src/composables/useMasonry'
import { createCardHeightCache, estimateCardHeight } from '../../src/lib/masonry'

interface Group {
  key: string
  aspect?: number
  imageCount?: number
  hasTags?: boolean
}
const make = (count: number): Group[] =>
  Array.from({ length: count }, (_, i) => ({ key: `p${i}`, aspect: 0.8, imageCount: 1, hasTags: false }))

const baseOptions = {
  columnCount: () => 3,
  containerWidth: () => 1200,
  viewportHeight: () => 800,
  scroller: () => null
}

/** 取某格当前占位高度（px） */
function heightOf(
  m: { columns: { value: { key: string; height: number }[][] } },
  key: string
): number {
  return m.columns.value.flat().find((cell) => cell.key === key)?.height ?? 0
}

describe('useMasonry 窗口化', () => {
  it('未过阈值（单屏估算 PostCard <= 24）时全量挂载、无占位', () => {
    const groups = make(6)
    const m = useMasonry({ groups: () => groups, ...baseOptions })
    expect(m.windowed.value).toBe(false)
    expect(m.cardsPerScreen.value).toBeLessThanOrEqual(24)
    expect(m.mountedGroups.value.size).toBe(6)
    expect(m.placeholderCount.value).toBe(0)
    expect(m.columns.value.flat().every((cell) => cell.mounted)).toBe(true)
    expect(m.totalHeight.value).toBeGreaterThan(0)
    expect(m.columnCount.value).toBe(3)
  })

  it('过阈值后远处组卸载并保留占位高度', () => {
    const groups = make(120)
    const m = useMasonry({ groups: () => groups, windowThreshold: 0, ...baseOptions })
    expect(m.windowed.value).toBe(true)
    expect(m.placeholderCount.value).toBeGreaterThan(0)
    expect(m.mountedGroups.value.size + m.placeholderCount.value).toBe(120)
    expect(m.columns.value.flat().every((cell) => cell.height > 0)).toBe(true)
  })

  it('实测回填覆盖估算高度', () => {
    const groups = make(4)
    const m = useMasonry({ groups: () => groups, columnCount: () => 2, containerWidth: () => 800, viewportHeight: () => 800, scroller: () => null })
    const before = m.columns.value.flat().find((cell) => cell.key === 'p0')?.height ?? 0
    m.measure('p0', before + 500)
    expect(m.columns.value.flat().find((cell) => cell.key === 'p0')?.height).toBe(before + 500)
  })

  it('有滚动容器时 anchor 取首卡，restore 走 nextTick + 一帧 rAF 后命中', async () => {
    const scroller = document.createElement('div')
    scroller.className = 'scroll-area'
    scroller.innerHTML = '<div data-mkey="p0"></div>'
    document.body.appendChild(scroller)
    try {
      const groups = make(3)
      const m = useMasonry({ groups: () => groups, ...baseOptions, scroller: () => scroller })
      const snapshot = m.anchor()
      expect(snapshot?.key).toBe('p0')
      expect(await m.restore(snapshot)).toBe(true)
    } finally {
      document.body.removeChild(scroller)
    }
  })

  it('mountAll 立即全量挂载（无 IO 降级）', () => {
    const groups = make(40)
    const m = useMasonry({ groups: () => groups, windowThreshold: 0, ...baseOptions })
    expect(m.placeholderCount.value).toBeGreaterThan(0)
    m.mountAll()
    expect(m.placeholderCount.value).toBe(0)
    m.stop()
  })
})

describe('useMasonry 高度记忆（R5 占位精度）', () => {
  const metrics = { aspect: 0.8, imageCount: 1, hasTags: false }

  it('实测回填写进高度记忆：同特征卡片的占位立刻变准', () => {
    const groups = make(4)
    const m = useMasonry({
      groups: () => groups,
      columnCount: () => 2,
      containerWidth: () => 800,
      viewportHeight: () => 800,
      scroller: () => null
    })
    const columnWidth = (800 - 22) / 2
    const estimate = estimateCardHeight(metrics, columnWidth)
    expect(heightOf(m, 'p1')).toBe(estimate)

    m.measure('p0', 900)
    expect(heightOf(m, 'p0')).toBe(900)
    // 同特征（同 aspect/imageCount/hasTags + 同列宽）的占位直接复用实测值
    expect(heightOf(m, 'p1')).toBe(900)
    expect(heightOf(m, 'p2')).toBe(900)
    expect(m.heightCache.stats().writes).toBe(1)
    expect(m.heightCache.stats().hits).toBeGreaterThan(0)
  })

  it('改列数（几何变化）后不复用旧列宽的缓存，退回启发式', () => {
    const groups = make(4)
    const cols = ref(2)
    const m = useMasonry({
      groups: () => groups,
      columnCount: () => cols.value,
      containerWidth: () => 800,
      viewportHeight: () => 800,
      scroller: () => null
    })
    m.measure('p0', 900)
    expect(heightOf(m, 'p1')).toBe(900)

    cols.value = 3
    const expected = estimateCardHeight(metrics, (800 - 44) / 3)
    expect(heightOf(m, 'p1')).toBe(expected)
    expect(heightOf(m, 'p1')).not.toBe(900)
    // per-key 实测不受几何变化影响（该卡自己量到的高度仍然有效）
    expect(heightOf(m, 'p0')).toBe(900)
  })

  it('1px 抖动不污染高度记忆：同特征后续占位仍是稳定值', () => {
    const groups = make(4)
    const m = useMasonry({
      groups: () => groups,
      columnCount: () => 2,
      containerWidth: () => 800,
      viewportHeight: () => 800,
      scroller: () => null
    })
    m.measure('p0', 900)
    m.measure('p1', 901)
    // p1 自己的实测照常回填，但缓存里同特征仍是 900（901 被当抖动丢弃）
    expect(heightOf(m, 'p1')).toBe(901)
    expect(heightOf(m, 'p2')).toBe(900)
    expect(m.heightCache.stats().rejected).toBe(1)

    // 差 5px 是真实变化 → 缓存更新
    m.measure('p2', 905)
    expect(heightOf(m, 'p3')).toBe(905)
  })

  it('注入的高度记忆有上限淘汰，不随长会话无限增长', () => {
    const cache = createCardHeightCache({ max: 3 })
    const groups = Array.from({ length: 6 }, (_, i) => ({
      key: `p${i}`,
      aspect: 0.5 + i * 0.05,
      imageCount: 1,
      hasTags: false
    }))
    const m = useMasonry({
      groups: () => groups,
      columnCount: () => 2,
      containerWidth: () => 800,
      viewportHeight: () => 800,
      scroller: () => null,
      heightCache: cache
    })
    for (const item of groups) m.measure(item.key, 900)
    expect(m.heightCache).toBe(cache)
    expect(cache.size).toBeLessThanOrEqual(3)
    expect(cache.stats().evictions).toBeGreaterThan(0)
  })

  /** 造一个带「帖内图卡」的格子元素；probe 的 checkVisibility 返回值控制是否被 content-visibility 跳过 */
  function cellElement(rendered: boolean): HTMLElement {
    const cell = document.createElement('div')
    const media = document.createElement('div')
    media.className = 'post-card__media'
    const photo = document.createElement('div')
    photo.className = 'photo-card'
    const frame = document.createElement('div')
    ;(frame as unknown as { checkVisibility: () => boolean }).checkVisibility = () => rendered
    photo.appendChild(frame)
    media.appendChild(photo)
    cell.appendChild(media)
    return cell
  }

  it('content-visibility 跳过渲染量到的占位尺寸不算实测（不回填、不写缓存）', () => {
    const groups = make(3)
    const m = useMasonry({
      groups: () => groups,
      columnCount: () => 2,
      containerWidth: () => 800,
      viewportHeight: () => 800,
      scroller: () => null
    })
    m.observe(cellElement(false), 'p0')
    const before = heightOf(m, 'p0')
    // 跳过时量到 290（contain-intrinsic 100 × 2 图），与启发式估算差了 250 多 px → 丢弃
    m.measure('p0', 290)
    expect(heightOf(m, 'p0')).toBe(before)
    expect(heightOf(m, 'p1')).toBe(before)
    expect(m.heightCache.size).toBe(0)
  })

  it('跳过但占位已与真高同量级（差 ≤ 24px）时照常收下（CSS intrinsic 已校准的场景）', () => {
    const groups = make(3)
    const m = useMasonry({
      groups: () => groups,
      columnCount: () => 2,
      containerWidth: () => 800,
      viewportHeight: () => 800,
      scroller: () => null
    })
    m.observe(cellElement(false), 'p0')
    const estimate = heightOf(m, 'p0')
    // 跳过状态下量到 estimate + 2：与真高同量级，可以信
    m.measure('p0', estimate + 2)
    expect(heightOf(m, 'p0')).toBe(estimate + 2)
    expect(heightOf(m, 'p1')).toBe(estimate + 2)
    expect(m.heightCache.size).toBe(1)
  })

  it('元素真正渲染（非跳过）时实测正常回填并写缓存', () => {
    const groups = make(3)
    const m = useMasonry({
      groups: () => groups,
      columnCount: () => 2,
      containerWidth: () => 800,
      viewportHeight: () => 800,
      scroller: () => null
    })
    m.observe(cellElement(true), 'p0')
    m.measure('p0', 700)
    expect(heightOf(m, 'p0')).toBe(700)
    expect(heightOf(m, 'p1')).toBe(700)
    expect(m.heightCache.size).toBe(1)
  })
})
