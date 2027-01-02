import { describe, expect, it, vi } from 'vitest'
import { cleanupProbe, useCleanup } from '../../src/composables/useCleanup'

describe('useCleanup 统一清理', () => {
  it('rAF / 定时器 / controller / observer 计数与手动取消', () => {
    const clean = useCleanup()
    const rafId = clean.raf(() => {})
    const timerId = clean.timeout(() => {}, 10_000)
    const controller = clean.controller()
    const observer = { disconnect: vi.fn() }
    clean.observe(observer)
    expect(clean.activeCount()).toBe(4)
    expect(clean.counts()).toMatchObject({ raf: 1, timeout: 1, controller: 1, observer: 1 })
    clean.cancelRaf(rafId)
    clean.clearTimeout(timerId)
    expect(clean.activeCount()).toBe(2)
    clean.clearAll()
    expect(clean.activeCount()).toBe(0)
    expect(controller.signal.aborted).toBe(true)
    expect(observer.disconnect).toHaveBeenCalledTimes(1)
  })

  it('clearAll 幂等；window.__cosCleanupProbe 可读', () => {
    const clean = useCleanup()
    clean.interval(() => {}, 1000)
    expect(cleanupProbe.activeCount()).toBeGreaterThan(0)
    clean.clearAll()
    clean.clearAll()
    expect(clean.activeCount()).toBe(0)
    expect(window.__cosCleanupProbe?.activeCount()).toBe(cleanupProbe.activeCount())
    expect(typeof window.__cosCleanupProbe?.registries()).toBe('number')
  })

  it('rAF 回调执行后自动销账', async () => {
    const clean = useCleanup()
    await new Promise<void>((resolve) => {
      clean.raf(() => resolve())
    })
    expect(clean.activeCount()).toBe(0)
  })

  it('事件监听随 clearAll 解绑', () => {
    const clean = useCleanup()
    let hits = 0
    clean.on(window, 'resize', () => {
      hits++
    })
    window.dispatchEvent(new Event('resize'))
    expect(hits).toBe(1)
    expect(clean.counts().listener).toBe(1)
    clean.clearAll()
    window.dispatchEvent(new Event('resize'))
    expect(hits).toBe(1)
    expect(clean.counts().listener).toBe(0)
  })
})
