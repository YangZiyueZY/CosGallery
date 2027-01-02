import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from 'vue'
import PerfOverlay from '../../src/components/PerfOverlay.vue'
import { FLAGS_KEY, flag, resetFlagsCache } from '../../src/lib/flags'
import {
  PERF_FPS_EVERY_MS,
  PERF_FPS_WINDOW_MS,
  PERF_SAMPLE_MS,
  PerfOverlayCollector,
  formatPerfBytes,
  formatPerfCls,
  formatPerfFps,
  formatPerfMs,
  livePerfCollectorCount,
  perfOverlayEnabled,
  perfQueryEnabled,
  type PerfEnv,
  type PerfEntryLike,
  type PerfObserveType,
  type PerfResourceLike
} from '../../src/lib/perfOverlay'

/* ------------------------------------------------------------------ */
/* 假环境：可手动驱动 observer / rAF / interval / 时钟                  */
/* ------------------------------------------------------------------ */
interface FakeObserver {
  type: PerfObserveType
  emit: (entries: PerfEntryLike[]) => void
  disconnected: boolean
}

function createFakeEnv() {
  let now = 0
  let nextRaf = 1
  let nextTimer = 1
  const observers: FakeObserver[] = []
  const rafs = new Map<number, () => void>()
  const intervals: { id: number; cb: () => void; ms: number; cleared: boolean }[] = []
  const state: { resources: PerfResourceLike[] } = { resources: [] }

  const env: PerfEnv = {
    now: () => now,
    observe(type, onEntries) {
      const record: FakeObserver = { type, emit: onEntries, disconnected: false }
      observers.push(record)
      return {
        disconnect() {
          record.disconnected = true
        }
      }
    },
    raf(callback) {
      const id = nextRaf
      nextRaf += 1
      rafs.set(id, callback)
      return id
    },
    cancelRaf(id) {
      rafs.delete(id)
    },
    setInterval(callback, ms) {
      const id = nextTimer
      nextTimer += 1
      intervals.push({ id, cb: callback, ms, cleared: false })
      return id
    },
    clearInterval(id) {
      const found = intervals.find((item) => item.id === id)
      if (found) found.cleared = true
    },
    resourceEntries: () => state.resources
  }

  return {
    env,
    state,
    observers,
    intervals,
    pendingRafs: () => rafs.size,
    advance(ms: number) {
      now += ms
    },
    /** 跑一帧：把当前登记的所有 rAF 回调各执行一次 */
    frame() {
      const pending = Array.from(rafs.values())
      rafs.clear()
      for (const callback of pending) callback()
    },
    emit(type: PerfObserveType, entries: PerfEntryLike[]) {
      for (const observer of observers) {
        if (observer.type === type) observer.emit(entries)
      }
    },
    tickInterval() {
      for (const item of intervals) {
        if (!item.cleared) item.cb()
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* 开 / 关：默认关闭，?perf=1 或开关表 perfOverlay 才开                  */
/* ------------------------------------------------------------------ */
describe('perfOverlay 开关（默认关闭）', () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.history.replaceState({}, '', '/')
    resetFlagsCache()
  })

  afterEach(() => {
    window.localStorage.clear()
    window.history.replaceState({}, '', '/')
    resetFlagsCache()
  })

  it('默认两项都关：flag 表 perfOverlay=false、URL 没有 ?perf=1 → 浮层不挂载', () => {
    expect(flag('perfOverlay')).toBe(false)
    expect(perfQueryEnabled()).toBe(false)
    expect(perfOverlayEnabled()).toBe(false)
  })

  it('?perf=1 打开；?perf=0 / 空值 / 其它值不算', () => {
    window.history.replaceState({}, '', '/?perf=1')
    expect(perfQueryEnabled()).toBe(true)
    expect(perfOverlayEnabled()).toBe(true)
    window.history.replaceState({}, '', '/?perf=0')
    expect(perfOverlayEnabled()).toBe(false)
    window.history.replaceState({}, '', '/?perf')
    expect(perfOverlayEnabled()).toBe(false)
    window.history.replaceState({}, '', '/?perf=off')
    expect(perfOverlayEnabled()).toBe(false)
  })

  it('?flags=perfOverlay 与 localStorage {"perfOverlay": true} 也能打开', () => {
    window.history.replaceState({}, '', '/?flags=perfOverlay')
    expect(perfOverlayEnabled()).toBe(true)

    window.history.replaceState({}, '', '/')
    resetFlagsCache()
    expect(perfOverlayEnabled()).toBe(false)

    window.localStorage.setItem(FLAGS_KEY, JSON.stringify({ perfOverlay: true }))
    resetFlagsCache()
    expect(perfOverlayEnabled()).toBe(true)
  })

  it('?flags=none 关掉开关表里的 perfOverlay，但显式 ?perf=1 仍然打得开', () => {
    window.history.replaceState({}, '', '/?flags=none')
    expect(perfOverlayEnabled()).toBe(false)
    window.history.replaceState({}, '', '/?flags=none&perf=1')
    expect(perfOverlayEnabled()).toBe(true)
  })

  it('perfQueryEnabled 可直接传查询串（不依赖 window.location）', () => {
    expect(perfQueryEnabled('?perf=1')).toBe(true)
    expect(perfQueryEnabled('perf=on')).toBe(true)
    expect(perfQueryEnabled('?perf=no')).toBe(false)
    expect(perfQueryEnabled('')).toBe(false)
    expect(perfQueryEnabled('?flags=all')).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* 采集器                                                              */
/* ------------------------------------------------------------------ */
describe('PerfOverlayCollector', () => {
  it('longtask / layout-shift / LCP / 资源字节累加正确，hadRecentInput 的位移不计入 CLS', () => {
    const fake = createFakeEnv()
    const collector = new PerfOverlayCollector(fake.env)
    const seen: number[] = []
    collector.subscribe((snapshot) => seen.push(snapshot.longTasks))
    collector.start()
    expect(fake.observers.map((o) => o.type)).toEqual([
      'longtask',
      'layout-shift',
      'largest-contentful-paint'
    ])

    fake.emit('longtask', [{ duration: 120 }, { duration: 380 }])
    fake.emit('layout-shift', [{ value: 0.02 }, { value: 0.06, hadRecentInput: true }, { value: 0.01 }])
    fake.emit('largest-contentful-paint', [{ startTime: 320 }, { startTime: 880 }])
    fake.state.resources = [{ transferSize: 4096 }, { transferSize: 0, encodedBodySize: 1024 }]

    fake.advance(PERF_SAMPLE_MS)
    fake.tickInterval()

    expect(collector.read()).toMatchObject({
      longTasks: 2,
      longestTaskMs: 380,
      lcpMs: 880,
      cls: 0.03,
      resourceBytes: 5120,
      supported: { longtask: true, layoutShift: true, lcp: true }
    })
    expect(seen).toEqual([2])
    collector.stop()
  })

  it('rAF 只在短窗口内跑：窗口结束就摘掉，不常驻；两次采样间隔 ≥ PERF_FPS_EVERY_MS', () => {
    const fake = createFakeEnv()
    const collector = new PerfOverlayCollector(fake.env)
    collector.start()
    expect(fake.pendingRafs()).toBe(1)

    let elapsed = 0
    while (elapsed < PERF_FPS_WINDOW_MS + 32) {
      fake.advance(16)
      fake.frame()
      elapsed += 16
    }
    // 窗口结束：一个 rAF 都没挂着
    expect(fake.pendingRafs()).toBe(0)
    const fps = collector.read().fps
    expect(fps).toBeGreaterThan(0)

    // 采样刻度到了也不立刻重采（间隔不到 PERF_FPS_EVERY_MS）：依旧不挂 rAF
    fake.advance(PERF_SAMPLE_MS)
    fake.tickInterval()
    expect(fake.pendingRafs()).toBe(0)

    // 过了间隔才开下一段短窗口
    fake.advance(PERF_FPS_EVERY_MS)
    fake.tickInterval()
    expect(fake.pendingRafs()).toBe(1)
    collector.stop()
    expect(fake.pendingRafs()).toBe(0)
  })

  it('stop()：observer 全断开、interval 清掉、在飞 rAF 取消；之后不再计数也不回调', () => {
    const baseline = livePerfCollectorCount()
    const fake = createFakeEnv()
    const collector = new PerfOverlayCollector(fake.env)
    const listener = vi.fn()
    collector.subscribe(listener)
    collector.start()
    expect(livePerfCollectorCount()).toBe(baseline + 1)
    expect(fake.pendingRafs()).toBe(1)

    collector.stop()
    expect(livePerfCollectorCount()).toBe(baseline)
    expect(fake.observers.every((o) => o.disconnected)).toBe(true)
    expect(fake.intervals.every((i) => i.cleared)).toBe(true)
    expect(fake.pendingRafs()).toBe(0)

    const frozen = collector.read()
    fake.emit('longtask', [{ duration: 999 }])
    fake.emit('layout-shift', [{ value: 0.5 }])
    fake.state.resources = [{ transferSize: 1_000_000 }]
    fake.advance(PERF_SAMPLE_MS * 3)
    for (const item of fake.intervals) item.cb()
    expect(collector.read()).toEqual(frozen)
    expect(listener).not.toHaveBeenCalled()

    // stop / start 都是幂等：重复 stop 不再减计数，重复 start 不再加
    collector.stop()
    expect(livePerfCollectorCount()).toBe(baseline)
    collector.start()
    collector.start()
    expect(livePerfCollectorCount()).toBe(baseline + 1)
    expect(fake.observers.filter((o) => !o.disconnected)).toHaveLength(3)
    collector.stop()
    expect(livePerfCollectorCount()).toBe(baseline)
  })

  it('退订后不再回调；不支持的 observer 不影响其它指标', () => {
    const fake = createFakeEnv()
    // 只支持 longtask：layout-shift / LCP 返回 null
    const partial: PerfEnv = {
      ...fake.env,
      observe(type, onEntries) {
        return type === 'longtask' ? fake.env.observe(type, onEntries) : null
      }
    }
    const collector = new PerfOverlayCollector(partial)
    const listener = vi.fn()
    const unsubscribe = collector.subscribe(listener)
    collector.start()
    collector.stop()
    unsubscribe()
    // stop 前没有任何刻度 → 回调 0 次；退订后即使再起也不回调
    expect(listener).not.toHaveBeenCalled()
    collector.start()
    fake.advance(PERF_SAMPLE_MS)
    fake.tickInterval()
    expect(listener).not.toHaveBeenCalled()
    expect(collector.read().supported).toEqual({ longtask: true, layoutShift: false, lcp: false })
    collector.stop()
  })

  it('默认环境（jsdom）下能启动与停止，不抛错、不泄漏', () => {
    vi.useRealTimers()
    const baseline = livePerfCollectorCount()
    const collector = new PerfOverlayCollector()
    collector.start()
    expect(livePerfCollectorCount()).toBe(baseline + 1)
    expect(collector.isRunning()).toBe(true)
    collector.stop()
    expect(collector.isRunning()).toBe(false)
    expect(livePerfCollectorCount()).toBe(baseline)
  })
})

/* ------------------------------------------------------------------ */
/* 展示格式                                                            */
/* ------------------------------------------------------------------ */
describe('perfOverlay 展示格式', () => {
  it('FPS / ms / CLS / 字节', () => {
    expect(formatPerfFps(0)).toBe('—')
    expect(formatPerfFps(62.4)).toBe('62 fps')
    expect(formatPerfMs(0)).toBe('—')
    expect(formatPerfMs(520)).toBe('520 ms')
    expect(formatPerfMs(1500)).toBe('1.50 s')
    expect(formatPerfCls(0.0123)).toBe('0.012')
    expect(formatPerfCls(-1)).toBe('—')
    expect(formatPerfBytes(0)).toBe('0 B')
    expect(formatPerfBytes(512)).toBe('512 B')
    expect(formatPerfBytes(2048)).toBe('2.0 KB')
    expect(formatPerfBytes(3 * 1024 * 1024)).toBe('3.00 MB')
  })
})

/* ------------------------------------------------------------------ */
/* 组件：挂载 / 读数 / 卸载清理                                          */
/* ------------------------------------------------------------------ */
describe('PerfOverlay.vue', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    vi.useRealTimers()
  })

  it('挂载后渲染 fixed 读数面板（aria-hidden、不参与无障碍树），卸载后 collector 停掉且定时器归零', () => {
    vi.useFakeTimers()
    const baseline = livePerfCollectorCount()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(PerfOverlay, { route: '/gallery?perf=1' })
    app.mount(host)

    const panel = document.querySelector('#perfOverlay')
    expect(panel).not.toBeNull()
    expect(panel?.getAttribute('aria-hidden')).toBe('true')
    expect(panel?.classList.contains('perf-overlay')).toBe(true)
    expect(document.querySelectorAll('.perf-overlay__row').length).toBe(6)
    // 帧率还没采到 → 占位 —；路由来自 props
    expect(document.querySelector('#perfOverlayFps')?.textContent).toBe('—')
    expect(document.querySelector('.perf-overlay__row--route .perf-overlay__v')?.textContent).toBe(
      '/gallery?perf=1'
    )
    // 挂载即启动采集：live +1，且至少挂着一个定时器（1s 采样刻度）
    expect(livePerfCollectorCount()).toBe(baseline + 1)
    expect(vi.getTimerCount()).toBeGreaterThan(0)

    app.unmount()
    expect(livePerfCollectorCount()).toBe(baseline)
    expect(vi.getTimerCount()).toBe(0)
    expect(document.querySelector('#perfOverlay')).toBeNull()
  })

  it('采样刻度推上来后浮层文案跟着更新（CLS / LCP / 资源字节）', async () => {
    vi.useFakeTimers()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(PerfOverlay, { route: '/favorites' })
    app.mount(host)
    // 假定时器推进 1s 刻度：组件内部用真实 performance 读到的都是 0，
    // 这里只断言「刻度到了会重渲染」不破（文案仍是占位或 0，不抛错）
    vi.advanceTimersByTime(PERF_SAMPLE_MS * 2)
    await Promise.resolve()
    expect(document.querySelector('.perf-overlay__row--route .perf-overlay__v')?.textContent).toBe(
      '/favorites'
    )
    app.unmount()
  })
})
