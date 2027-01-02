/**
 * lib/perfOverlay.ts —— 本地性能浮层的数据层（纯 TS，不依赖 Vue，不碰 DOM）。
 *
 * 用途：本地诊断时开的浮层（组件见 components/PerfOverlay.vue，挂在 App.vue 一次）。
 * 采集项：FPS / 长任务数 / LCP / CLS / 资源字节 / 当前路由（路由由组件补，本模块不读 router）。
 *
 * 开与关（两条路，二选一即可，默认**都关**）：
 *   - 开关表：`?flags=perfOverlay`（或 `?flags=all`）/ localStorage `{"perfOverlay": true}`
 *   - 快捷参数：`?perf=1`（与开关表无关，见 perfQueryEnabled）
 * 关掉时 App.vue 不挂载组件，本模块也不会创建任何 observer / 定时器。
 *
 * 开销约束（这台机器是 4 核 ARM，浮层自己不许变成性能噪音）：
 *   - **不常驻 rAF**：帧率用「短窗口 rAF 采样」——每 PERF_FPS_EVERY_MS 采 PERF_FPS_WINDOW_MS 的帧数，
 *     占空比 ~20%，剩下时间一个 rAF 都不挂；
 *   - 其余指标全部走 PerformanceObserver（longtask / layout-shift / largest-contentful-paint），
 *     不轮询、不打点；资源字节只在 1s 的主采样刻度上读一次 `performance.getEntriesByType('resource')`；
 *   - 卸载（组件 onBeforeUnmount → collector.stop()）会 disconnect 全部 observer、清 interval、取消在飞的 rAF；
 *   - 用 `livePerfCollectorCount()` 可以断言没有泄漏的 collector（单测用）。
 */
import { flag } from './flags'

/** `?perf=1` 的参数名（与 `?flags=` 分开：这个参数只点名性能浮层） */
export const PERF_QUERY_KEY = 'perf'

/** 主采样刻度（ms）：资源字节 + 重算快照 + 检查要不要采帧率 */
export const PERF_SAMPLE_MS = 1000
/** 帧率采样窗口（ms）：窗口内数 rAF 帧数 → fps */
export const PERF_FPS_WINDOW_MS = 400
/** 两次帧率采样之间的最短间隔（ms）：窗口 400 / 间隔 2000 → 占空比 20% */
export const PERF_FPS_EVERY_MS = 2000

const TRUTHY = new Set(['1', 'true', 'on', 'yes', 'y', 'enable', 'enabled'])

export interface PerfObserverLike {
  /** 断开观察（幂等） */
  disconnect(): void
}

export interface PerfEntryLike {
  startTime?: number
  duration?: number
  value?: number
  hadRecentInput?: boolean
}

export interface PerfResourceLike {
  transferSize?: number
  encodedBodySize?: number
  decodedBodySize?: number
}

/** 可注入的运行环境（单测用假实现驱动，浏览器里用 defaultPerfEnv） */
export interface PerfEnv {
  now(): number
  /** 创建并开始观察某类 entry；不支持（老浏览器 / jsdom）返回 null，绝不抛错 */
  observe(type: PerfObserveType, onEntries: (entries: PerfEntryLike[]) => void): PerfObserverLike | null
  raf(callback: () => void): number
  cancelRaf(id: number): void
  setInterval(callback: () => void, ms: number): number
  clearInterval(id: number): void
  resourceEntries(): PerfResourceLike[]
}

export type PerfObserveType = 'longtask' | 'layout-shift' | 'largest-contentful-paint'

/** 一次快照（浮层展示用；route 由组件自己补） */
export interface PerfOverlaySnapshot {
  fps: number
  longTasks: number
  longestTaskMs: number
  lcpMs: number
  cls: number
  resourceBytes: number
  /** 哪些 observer 真的挂上了（不支持的类型在浮层里显示 —） */
  supported: { longtask: boolean; layoutShift: boolean; lcp: boolean }
}

export function emptyPerfSnapshot(): PerfOverlaySnapshot {
  return {
    fps: 0,
    longTasks: 0,
    longestTaskMs: 0,
    lcpMs: 0,
    cls: 0,
    resourceBytes: 0,
    supported: { longtask: false, layoutShift: false, lcp: false }
  }
}

/** URL 查询串是否显式点名性能浮层（`?perf=1` / `?perf=true` / `?perf=on`；`?perf=0` 不算） */
export function perfQueryEnabled(search?: string): boolean {
  try {
    const raw = typeof search === 'string' ? search : window.location.search
    const value = new URLSearchParams(raw).get(PERF_QUERY_KEY)
    return value !== null && TRUTHY.has(value.trim().toLowerCase())
  } catch {
    return false
  }
}

/**
 * 浮层该不该挂载：开关表的 perfOverlay 开 **或** URL 带 `?perf=1`。
 * 两者都没有（默认）→ 不挂载、不建 observer、不装定时器。
 */
export function perfOverlayEnabled(search?: string): boolean {
  try {
    if (flag('perfOverlay')) return true
  } catch {
    /* 读开关失败按关处理，交给 ?perf=1 */
  }
  return perfQueryEnabled(search)
}

/* ------------------------------------------------------------------ */
/* 浏览器默认环境                                                       */
/* ------------------------------------------------------------------ */
function globalScope(): Record<string, unknown> {
  return (typeof window !== 'undefined' ? window : globalThis) as unknown as Record<string, unknown>
}

export function defaultPerfEnv(): PerfEnv {
  const g = globalScope()
  const hasRaf =
    typeof g.requestAnimationFrame === 'function' && typeof g.cancelAnimationFrame === 'function'
  return {
    now(): number {
      return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now()
    },
    observe(type, onEntries) {
      const Ctor = g.PerformanceObserver as
        | (new (cb: (list: { getEntries(): unknown[] }) => void) => {
            observe(options: { type: string; buffered?: boolean }): void
            disconnect(): void
          })
        | undefined
      if (typeof Ctor !== 'function') return null
      try {
        const observer = new Ctor((list) => {
          try {
            onEntries(list.getEntries() as PerfEntryLike[])
          } catch {
            /* 单条 entry 解析失败不影响观察 */
          }
        })
        // buffered: 首屏那些在浮层挂载前就发生过的 entry 也要补上
        observer.observe({ type, buffered: true })
        return {
          disconnect(): void {
            try {
              observer.disconnect()
            } catch {
              /* 幂等 */
            }
          }
        }
      } catch {
        // 老浏览器 / 未知 entry 类型（Safari 对 type 选项会抛）→ 视为不支持
        return null
      }
    },
    raf(callback) {
      if (hasRaf) return (g.requestAnimationFrame as (cb: () => void) => number)(() => callback())
      return (g.setTimeout as (cb: () => void, ms: number) => number)(callback, 16)
    },
    cancelRaf(id) {
      if (hasRaf) {
        ;(g.cancelAnimationFrame as (id: number) => void)(id)
        return
      }
      ;(g.clearTimeout as (id: number) => void)(id)
    },
    setInterval(callback, ms) {
      return (g.setInterval as (cb: () => void, ms: number) => number)(callback, ms)
    },
    clearInterval(id) {
      ;(g.clearInterval as (id: number) => void)(id)
    },
    resourceEntries() {
      try {
        if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return []
        return performance.getEntriesByType('resource') as unknown as PerfResourceLike[]
      } catch {
        return []
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* 采集器                                                              */
/* ------------------------------------------------------------------ */
/** 活着的 collector 数（单测断言「没有泄漏」用；stop() 之后必须归零） */
let liveCollectors = 0

export function livePerfCollectorCount(): number {
  return liveCollectors
}

export class PerfOverlayCollector {
  private readonly env: PerfEnv
  private readonly observers: PerfObserverLike[] = []
  private running = false
  private timer = 0
  private rafId = 0
  private fpsToken = 0
  private fpsSampledAt = -Infinity
  private fps = 0
  private longTasks = 0
  private longestTaskMs = 0
  private lcpMs = 0
  private cls = 0
  private resourceBytes = 0
  private listener: ((snapshot: PerfOverlaySnapshot) => void) | null = null
  private readonly supported = { longtask: false, layoutShift: false, lcp: false }

  constructor(env: PerfEnv = defaultPerfEnv()) {
    this.env = env
  }

  /** 订阅快照（每个采样刻度回调一次；返回值是退订函数） */
  subscribe(listener: (snapshot: PerfOverlaySnapshot) => void): () => void {
    this.listener = listener
    return () => {
      if (this.listener === listener) this.listener = null
    }
  }

  /** 开始采集（幂等）。observer 挂不上就只是那一项不支持，不影响其它项 */
  start(): this {
    if (this.running) return this
    this.running = true
    liveCollectors += 1

    this.observe('longtask', (entries) => {
      for (const entry of entries) {
        const duration = Number(entry.duration) || 0
        this.longTasks += 1
        if (duration > this.longestTaskMs) this.longestTaskMs = duration
      }
    })
    this.observe('layout-shift', (entries) => {
      for (const entry of entries) {
        // 有最近用户输入的位移不算 CLS（与 Web Vitals 口径一致）
        if (entry.hadRecentInput) continue
        this.cls += Number(entry.value) || 0
      }
    })

    this.observe('largest-contentful-paint', (entries) => {
      for (const entry of entries) {
        const start = Number(entry.startTime) || 0
        if (start >= this.lcpMs) this.lcpMs = start
      }
    })

    this.resourceBytes = this.readResourceBytes()
    this.timer = this.env.setInterval(() => this.tick(), PERF_SAMPLE_MS)
    // 首帧立刻采一次：不用等 2s 才看到 FPS
    this.sampleFps()
    return this
  }

  /** 停止采集并释放（幂等）：observer 全 disconnect、interval 清掉、在飞的 rAF 取消 */
  stop(): void {
    if (!this.running) return
    this.running = false
    liveCollectors -= 1
    this.fpsToken += 1
    this.listener = null
    if (this.timer) {
      this.env.clearInterval(this.timer)
      this.timer = 0
    }
    if (this.rafId) {
      this.env.cancelRaf(this.rafId)
      this.rafId = 0
    }
    for (const observer of this.observers.splice(0)) {
      try {
        observer.disconnect()
      } catch {
        /* 忽略 */
      }
    }
  }

  /** 当前是否在采集 */
  isRunning(): boolean {
    return this.running
  }

  /** 读当前快照（停掉之后仍可读，只是数字不再更新） */
  read(): PerfOverlaySnapshot {
    return {
      fps: Math.round(this.fps),
      longTasks: this.longTasks,
      longestTaskMs: Math.round(this.longestTaskMs),
      lcpMs: Math.round(this.lcpMs),
      cls: Math.round(this.cls * 10000) / 10000,
      resourceBytes: this.resourceBytes,
      supported: { ...this.supported }
    }
  }

  /** 一个采样刻度：刷资源字节、必要时采帧率、推快照 */
  tick(): void {
    if (!this.running) return
    const now = this.env.now()
    this.resourceBytes = this.readResourceBytes()
    if (now - this.fpsSampledAt >= PERF_FPS_EVERY_MS) this.sampleFps()
    this.emit()
  }

  private emit(): void {
    const listener = this.listener
    if (!listener || !this.running) return
    try {
      listener(this.read())
    } catch {
      /* 订阅方异常不影响采集 */
    }
  }

  private observe(type: PerfObserveType, onEntries: (entries: PerfEntryLike[]) => void): void {
    let observer: PerfObserverLike | null = null
    try {
      observer = this.env.observe(type, (entries) => {
        if (!this.running) return
        onEntries(entries)
      })
    } catch {
      observer = null
    }
    if (!observer) return
    this.observers.push(observer)
    if (type === 'longtask') this.supported.longtask = true
    else if (type === 'layout-shift') this.supported.layoutShift = true
    else this.supported.lcp = true
  }

  /** 短窗口 rAF 采样帧率：窗口结束就把 rAF 摘掉，不常驻 */
  private sampleFps(): void {
    if (!this.running || this.rafId) return
    const started = this.env.now()
    this.fpsSampledAt = started
    const token = ++this.fpsToken
    let frames = 0
    const step = (): void => {
      if (!this.running || token !== this.fpsToken) {
        this.rafId = 0
        return
      }
      frames += 1
      const elapsed = this.env.now() - started
      if (elapsed < PERF_FPS_WINDOW_MS) {
        this.rafId = this.env.raf(step)
        return
      }
      this.rafId = 0
      this.fps = elapsed > 0 ? (frames / elapsed) * 1000 : 0
      this.emit()
    }
    this.rafId = this.env.raf(step)
  }

  private readResourceBytes(): number {
    let total = 0
    try {
      for (const entry of this.env.resourceEntries()) {
        const transferred = Number(entry.transferSize) || 0
        if (transferred > 0) {
          total += transferred
          continue
        }
        // 跨源无 TAO 时 transferSize 是 0，退到 encodedBodySize（同样可能是 0 → 计 0）
        total += Number(entry.encodedBodySize) || Number(entry.decodedBodySize) || 0
      }
    } catch {
      return 0
    }
    return total
  }
}

/* ------------------------------------------------------------------ */
/* 展示格式（浮层与单测共用）                                            */
/* ------------------------------------------------------------------ */
/** 帧率：没采到（0）显示 — */
export function formatPerfFps(fps: number): string {
  if (!Number.isFinite(fps) || fps <= 0) return '—'
  return String(Math.round(fps)) + ' fps'
}

export function formatPerfMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : Math.round(ms) + ' ms'
}

export function formatPerfCls(cls: number): string {
  if (!Number.isFinite(cls) || cls < 0) return '—'
  return cls.toFixed(3)
}

export function formatPerfBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return Math.round(bytes) + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB'
}
