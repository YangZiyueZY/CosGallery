import { describe, expect, it } from 'vitest'
import {
  columnCountForWidth,
  columnWidthFor,
  estimateCardHeight,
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
    expect(estimateCardHeight({ aspect: 1 }, 418)).toBe(514)
    expect(estimateCardHeight({}, 418)).toBe(614)
    expect(estimateCardHeight({ width: 1000, height: 1250 }, 418)).toBe(614)
  })

  it('多图按 4 列 1:1 叠加；标签行 +28', () => {
    expect(estimateCardHeight({ aspect: 1, imageCount: 5 }, 418)).toBe(616)
    expect(estimateCardHeight({}, 418) + 28).toBe(estimateCardHeight({ hasTags: true }, 418))
  })

  it('极端宽高比被夹住，估算不失控', () => {
    expect(estimateCardHeight({ width: 1, height: 10000 }, 418)).toBe(2114)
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
