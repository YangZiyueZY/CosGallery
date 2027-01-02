import { describe, expect, it } from 'vitest'
import {
  ASPECT_QUANT,
  HEIGHT_CACHE_MAX,
  cardHeightKey,
  columnCountForWidth,
  columnWidthFor,
  createCardHeightCache,
  estimateCardHeight,
  estimateCardHeightCached,
  estimateCardsPerScreen,
  keysWithinBand,
  partitionColumns,
  shouldWindow
} from '../../src/lib/masonry'

interface TestItem {
  key: string
  h?: number
}
const measured = (item: TestItem) => item.h
const seven = (): TestItem[] => ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((key) => ({ key, h: 100 }))

describe('卡片高度估算（宽/宽高比 + 文字区）', () => {
  it('单图：内容宽 / 宽高比 + post-head + 内边距', () => {
    expect(estimateCardHeight({ aspect: 1 }, 418)).toBe(482)
    expect(estimateCardHeight({}, 418)).toBe(582)
    expect(estimateCardHeight({ width: 1000, height: 1250 }, 418)).toBe(582)
  })

  it('多图按 4 列 1:1 叠加；标签行 +32', () => {
    expect(estimateCardHeight({ aspect: 1, imageCount: 2 }, 418)).toBe(583)
    expect(estimateCardHeight({ aspect: 1, imageCount: 4 }, 418)).toBe(583)
    // 奇数张（≥3）：最后一张被拉成「整行居中、宽 = 内容宽/2 - 4」→ 单独一行
    expect(estimateCardHeight({ aspect: 1, imageCount: 3 }, 418)).toBe(784)
    expect(estimateCardHeight({ aspect: 1, imageCount: 5 }, 418)).toBe(784)
    expect(estimateCardHeight({}, 418) + 32).toBe(estimateCardHeight({ hasTags: true }, 418))
  })

  it('极端宽高比被夹住，估算不失控', () => {
    expect(estimateCardHeight({ width: 1, height: 10000 }, 418)).toBe(2074)
  })

  it('与浏览器实测对齐（1440x900 / 3 列：单图实测 602.1、两图实测 707.3）', () => {
    // 列宽 = (容器 1348 - 2*22) / 3 = 434.67；首图按 CSS 4/5 = 0.8（GalleryView 的 0.78 兜底另见摘要）
    const width = 434.67
    expect(Math.abs(estimateCardHeight({ aspect: 0.8, imageCount: 1 }, width) - 602.1)).toBeLessThanOrEqual(1.5)
    expect(Math.abs(estimateCardHeight({ aspect: 0.8, imageCount: 2 }, width) - 707.3)).toBeLessThanOrEqual(1.5)
    // 3 图帖实测 916.6（奇数尾图单独一行）；4 图帖实测 707.3
    expect(Math.abs(estimateCardHeight({ aspect: 0.8, imageCount: 3 }, width) - 916.6)).toBeLessThanOrEqual(1.5)
    expect(Math.abs(estimateCardHeight({ aspect: 0.8, imageCount: 4 }, width) - 707.3)).toBeLessThanOrEqual(1.5)
  })
})

describe('贪心最短列分片', () => {
  it('并列取靠左，列高与列内 top 正确', () => {
    const layout = partitionColumns(seven(), { columnCount: 3, columnWidth: 400, measured })
    expect(layout.columns.map((col) => col.map((i) => i.key))).toEqual([['a', 'd', 'g'], ['b', 'e'], ['c', 'f']])
    expect(layout.tops.get('g')).toBe(248)
    expect(layout.columnHeights).toEqual([348, 224, 224])
    expect(layout.totalHeight).toBe(348)
  })

  it('高卡不堆在一列：短列优先', () => {
    const items: TestItem[] = [{ key: 'a', h: 400 }, { key: 'b', h: 100 }, { key: 'c', h: 100 }, { key: 'd', h: 100 }]
    const layout = partitionColumns(items, { columnCount: 3, columnWidth: 400, measured })
    expect(layout.columns[1].map((i) => i.key)).toEqual(['b', 'd'])
  })

  it('挂载带内的 key 按列序输出', () => {
    const layout = partitionColumns(seven(), { columnCount: 3, columnWidth: 400, measured })
    expect([...keysWithinBand(layout, 200)]).toEqual(['a', 'd', 'b', 'e', 'c', 'f'])
  })
})

describe('列数 / 列宽 / 窗口化阈值', () => {
  it('列宽与断点列数（posts 3/2/1，photos 4/3/2）', () => {
    expect(columnWidthFor(1200, 3, 22)).toBeCloseTo(385.33, 2)
    expect(columnCountForWidth(1440)).toBe(3)
    expect(columnCountForWidth(1100)).toBe(2)
    expect(columnCountForWidth(390)).toBe(1)
    expect(columnCountForWidth(1440, 'photos')).toBe(4)
    expect(columnCountForWidth(390, 'photos')).toBe(2)
  })

  it('单屏估算 PostCard 数 > 24 才启用窗口化', () => {
    const three = estimateCardsPerScreen({ viewportHeight: 900, columnCount: 3, averageCardHeight: 580, overscan: 2000 })
    expect(three).toBe(15)
    expect(shouldWindow(three)).toBe(false)
    expect(shouldWindow(24)).toBe(false)
    expect(shouldWindow(25)).toBe(true)
    const wide = estimateCardsPerScreen({ viewportHeight: 1000, columnCount: 5, averageCardHeight: 470, overscan: 2000 })
    expect(wide).toBe(35)
    expect(shouldWindow(wide)).toBe(true)
  })
})

describe('卡片高度记忆（R5）', () => {
  const card = { aspect: 0.8, imageCount: 1, hasTags: false }

  it('同特征命中；宽高比 / 图片数 / 标签不同则未命中', () => {
    const cache = createCardHeightCache()
    expect(cache.set(card, 400, 602.4)).toBe(true)
    expect(cache.get(card, 400)).toBe(602)
    expect(cache.get({ ...card, aspect: 0.82 }, 400)).toBeUndefined()
    expect(cache.get({ ...card, imageCount: 2 }, 400)).toBeUndefined()
    expect(cache.get({ ...card, hasTags: true }, 400)).toBeUndefined()
    const stats = cache.stats()
    expect(stats.hits).toBe(1)
    expect(stats.misses).toBe(3)
    expect(stats.writes).toBe(1)
    expect(stats.size).toBe(1)
    expect(stats.max).toBe(HEIGHT_CACHE_MAX)
  })

  it('宽高比按 0.001 量化；列宽按 1px 分桶（几何变化不跨桶复用）', () => {
    const cache = createCardHeightCache()
    cache.set(card, 400.2, 600)
    // 同一列宽桶（400.2 / 400.4 → 400）命中；0.0004 的宽高比差在同一桶
    expect(cache.get({ ...card, aspect: 0.8 + ASPECT_QUANT * 0.4 }, 400.4)).toBe(600)
    // 列宽变了（几何变化）→ 另一桶，不命中
    expect(cache.get(card, 500)).toBeUndefined()
    expect(cardHeightKey(card, 400.2)).not.toBe(cardHeightKey(card, 500))
  })

  it('上限淘汰：超出 max 按 LRU 淘汰最久未用的条目，命中会刷新顺序', () => {
    const cache = createCardHeightCache({ max: 3 })
    const f = (aspect: number) => ({ aspect, imageCount: 1, hasTags: false })
    cache.set(f(0.5), 400, 500)
    cache.set(f(0.6), 400, 600)
    cache.set(f(0.7), 400, 700)
    // 命中 f(0.5) → 刷新为最近使用
    expect(cache.get(f(0.5), 400)).toBe(500)
    cache.set(f(0.8), 400, 800)
    expect(cache.size).toBe(3)
    expect(cache.get(f(0.6), 400)).toBeUndefined() // 被淘汰
    expect(cache.get(f(0.5), 400)).toBe(500)
    expect(cache.get(f(0.7), 400)).toBe(700)
    expect(cache.get(f(0.8), 400)).toBe(800)
    expect(cache.stats().evictions).toBe(1)
  })

  it('1px 内的抖动不回写（避免缓存值来回翻转）', () => {
    const cache = createCardHeightCache()
    cache.set(card, 400, 600)
    expect(cache.set(card, 400, 601)).toBe(false)
    expect(cache.get(card, 400)).toBe(600)
    expect(cache.stats().rejected).toBe(1)
    // 差 2px 以上视为新事实，正常更新
    expect(cache.set(card, 400, 604)).toBe(true)
    expect(cache.get(card, 400)).toBe(604)
  })

  it('非法值（0 / 负数 / NaN / 非法列宽）不写入', () => {
    const cache = createCardHeightCache()
    expect(cache.set(card, 400, 0)).toBe(false)
    expect(cache.set(card, 400, -3)).toBe(false)
    expect(cache.set(card, 400, Number.NaN)).toBe(false)
    expect(cache.set(card, 0, 500)).toBe(false)
    expect(cache.size).toBe(0)
    expect(cache.stats().rejected).toBe(4)
    expect(cache.get(card, 0)).toBeUndefined()
  })

  it('reset 清空条目（几何整体失效 / 测试）', () => {
    const cache = createCardHeightCache()
    cache.set(card, 400, 600)
    expect(cache.size).toBe(1)
    cache.reset()
    expect(cache.size).toBe(0)
    expect(cache.get(card, 400)).toBeUndefined()
  })

  it('estimateCardHeightCached：命中用实测、未命中等于启发式', () => {
    const cache = createCardHeightCache()
    const miss = estimateCardHeightCached(card, 400, cache)
    expect(miss).toBe(estimateCardHeight(card, 400))
    cache.set(card, 400, 777)
    expect(estimateCardHeightCached(card, 400, cache)).toBe(777)
    // 不传 cache 时保持纯启发式
    expect(estimateCardHeightCached(card, 400, null)).toBe(estimateCardHeight(card, 400))
  })

  it('partitionColumns 估高优先用高度记忆；per-key 实测仍优先于缓存', () => {
    const cache = createCardHeightCache()
    const input = { aspect: 0.8, imageCount: 1, hasTags: false }
    cache.set(input, 400, 900)
    const items = [{ key: 'a' }, { key: 'b' }, { key: 'c' }]
    const layout = partitionColumns(items, {
      columnCount: 2,
      columnWidth: 400,
      metrics: () => input,
      measured: (item) => (item.key === 'b' ? 500 : undefined),
      heightCache: cache
    })
    expect(layout.heights.get('a')).toBe(900)
    expect(layout.heights.get('b')).toBe(500)
    expect(layout.heights.get('c')).toBe(900)
    // 最短列：a → 列0(900)，b → 列1(500)，c → 列1(500+24+900=1424)
    expect(layout.columnHeights).toEqual([900, 1424])
  })

  it('没有缓存时退化为启发式（行为与旧版一致）', () => {
    const input = { aspect: 0.8, imageCount: 1, hasTags: false }
    const layout = partitionColumns([{ key: 'a' }], {
      columnCount: 1,
      columnWidth: 400,
      metrics: () => input
    })
    expect(layout.heights.get('a')).toBe(estimateCardHeight(input, 400))
  })
})
