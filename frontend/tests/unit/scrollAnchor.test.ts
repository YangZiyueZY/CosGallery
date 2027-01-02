import { afterEach, describe, expect, it } from 'vitest'
import {
  anchorFromDom,
  findAnchorEl,
  pickAnchor,
  resolveRestoreTop,
  restoreFromDom,
  scrollToInstant
} from '../../src/lib/scrollAnchor'

afterEach(() => {
  document.body.innerHTML = ''
})

function mountScroller(): HTMLElement {
  const scroller = document.createElement('div')
  scroller.className = 'scroll-area'
  scroller.innerHTML = '<div data-post="p1"></div><div data-mkey="p2"></div>'
  document.body.appendChild(scroller)
  return scroller
}

describe('锚点纯数学', () => {
  it('pickAnchor：取第一个 top >= rootTop；全都滚出时退回最后一个', () => {
    const list = [{ key: 'a', top: -80 }, { key: 'b', top: 12 }, { key: 'c', top: 420 }]
    expect(pickAnchor(list, 0)?.key).toBe('b')
    expect(pickAnchor(list, 400)?.key).toBe('c')
    expect(pickAnchor([{ key: 'a', top: -90 }], 0)?.key).toBe('a')
    expect(pickAnchor([], 0)).toBeNull()
  })

  it('resolveRestoreTop：按锚点偏移差补偿，且不小于 0', () => {
    expect(resolveRestoreTop(1000, 300, 10)).toBe(1290)
    expect(resolveRestoreTop(1000, 100, 10)).toBe(1090)
    expect(resolveRestoreTop(0, -50, 10)).toBe(0)
  })
})

describe('锚点 DOM 读写', () => {
  it('anchorFromDom 取第一张可见卡；restoreFromDom 命中返回 true', () => {
    const scroller = mountScroller()
    const anchor = anchorFromDom(scroller)
    expect(anchor?.key).toBe('p1')
    expect(anchor?.topOffset).toBe(0)
    expect(restoreFromDom(scroller, anchor)).toBe(true)
    expect(restoreFromDom(scroller, { key: 'gone', topOffset: 0, scrollTop: 0 })).toBe(false)
    expect(restoreFromDom(scroller, null)).toBe(false)
    expect(findAnchorEl(scroller, 'p2')?.getAttribute('data-mkey')).toBe('p2')
    expect(anchorFromDom(null)).toBeNull()
  })

  it('scrollToInstant 走 scrollTo({ behavior: "instant" })', () => {
    const calls: ScrollToOptions[] = []
    const fake = {
      scrollTop: 0,
      scrollLeft: 0,
      scrollTo: (opts: ScrollToOptions) => calls.push(opts)
    } as unknown as HTMLElement
    scrollToInstant(fake, 120)
    expect(calls[0]).toMatchObject({ top: 120, behavior: 'instant' })
    scrollToInstant(fake, -5)
    expect(calls[1]).toMatchObject({ top: 0 })
  })
})
