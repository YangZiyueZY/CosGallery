import { describe, expect, it } from 'vitest'
import { useMasonry } from '../../src/composables/useMasonry'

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
