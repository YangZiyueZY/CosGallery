/**
 * 统一清理登记处：rAF / 定时器 / AbortController / observer / 自定义清理回调。
 *
 * 用法（组件 setup 里）：
 *   const cleanup = useCleanup()
 *   cleanup.raf(...) / cleanup.timeout(...) / cleanup.controller() / cleanup.observe(io) / cleanup.on(win, 'scroll', fn)
 *   → 组件卸载时自动清空；也可以手动 cleanup.clearAll()
 *
 * 泄漏探针：`window.__cosCleanupProbe.activeCount()` 返回**全局**未清理句柄数，
 * ui_check / perf_check 的"无残留"断言直接读它。
 */

import { getCurrentInstance, getCurrentScope, onBeforeUnmount, onScopeDispose } from 'vue'

/** 句柄分类计数 */
export interface CleanupCounts {
  raf: number
  timeout: number
  interval: number
  controller: number
  observer: number
  disposer: number
  listener: number
}

/** 只要能被 disconnect 的东西（IntersectionObserver / ResizeObserver / MutationObserver） */
export interface Disconnectable {
  disconnect(): void
}

export interface CleanupRegistry {
  /** 登记一次 requestAnimationFrame；回调执行后自动销账 */
  raf(fn: FrameRequestCallback): number
  cancelRaf(id: number): void
  timeout(fn: () => void, ms?: number): number
  clearTimeout(id: number): void
  interval(fn: () => void, ms?: number): number
  clearInterval(id: number): void
  /** 新建并登记 AbortController（卸载时自动 abort） */
  controller(): AbortController
  /** 登记 observer（卸载时自动 disconnect） */
  observe(observer: Disconnectable): void
  /** 登记事件监听，返回解绑函数（卸载时自动解绑） */
  on(
    target: EventTarget,
    type: string,
    handler: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions | boolean
  ): () => void
  /** 登记任意清理回调 */
  dispose(fn: () => void): void
  /** 清空所有已登记句柄（幂等） */
  clearAll(): void
  /** 本 registry 当前未清理句柄数 */
  activeCount(): number
  /** 本 registry 的分类明细 */
  counts(): CleanupCounts
}

/** 全局探针形状（挂在 window.__cosCleanupProbe 上，也直接导出） */
export interface CleanupProbe {
  /** 全局未清理句柄总数 */
  activeCount(): number
  /** 全局分类明细 */
  counts(): CleanupCounts
  /** 当前活跃的 registry 数量（≈ 使用过 useCleanup 的组件实例数） */
  registries(): number
}

declare global {
  interface Window {
    __cosCleanupProbe?: CleanupProbe
  }
}

const EMPTY_COUNTS = (): CleanupCounts => ({
  raf: 0,
  timeout: 0,
  interval: 0,
  controller: 0,
  observer: 0,
  disposer: 0,
  listener: 0
})

const totals: CleanupCounts = EMPTY_COUNTS()
const live = new Set<CleanupRegistry>()

function bump(kind: keyof CleanupCounts, delta: number): void {
  totals[kind] = Math.max(0, totals[kind] + delta)
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

function timerSet(fn: () => void, ms: number): number {
  return (globalThis.setTimeout as unknown as (cb: () => void, delay: number) => number)(fn, ms)
}

function timerClear(id: number): void {
  ;(globalThis.clearTimeout as unknown as (handle: number) => void)(id)
}

function intervalSet(fn: () => void, ms: number): number {
  return (globalThis.setInterval as unknown as (cb: () => void, delay: number) => number)(fn, ms)
}

function intervalClear(id: number): void {
  ;(globalThis.clearInterval as unknown as (handle: number) => void)(id)
}

function hasNativeRaf(): boolean {
  return typeof globalThis.requestAnimationFrame === 'function' && typeof globalThis.cancelAnimationFrame === 'function'
}

function rafSet(cb: (time: number) => void): number {
  if (hasNativeRaf()) return globalThis.requestAnimationFrame(cb)
  // 无 rAF 的环境（老浏览器 / 非浏览器宿主）退化为 16ms 定时器
  return timerSet(() => cb(nowMs()), 16)
}

function rafCancel(id: number): void {
  if (hasNativeRaf()) globalThis.cancelAnimationFrame(id)
  else timerClear(id)
}

/** 全局探针对象 */
export const cleanupProbe: CleanupProbe = {
  activeCount: () => {
    let sum = 0
    for (const registry of live) sum += registry.activeCount()
    return sum
  },
  counts: () => ({ ...totals }),
  registries: () => live.size
}

let probeInstalled = false

function installProbe(): void {
  if (probeInstalled || typeof window === 'undefined') return
  probeInstalled = true
  window.__cosCleanupProbe = cleanupProbe
}

/**
 * 新建一个清理登记处；在组件 setup 中调用会自动绑定卸载清理。
 * 在组件外（单测 / 模块级）调用不会自动清理，需要手动 clearAll()。
 */
export function useCleanup(): CleanupRegistry {
  installProbe()

  const own: CleanupCounts = EMPTY_COUNTS()
  const rafs = new Set<number>()
  const timeouts = new Set<number>()
  const intervals = new Set<number>()
  const controllers = new Set<AbortController>()
  const observers = new Set<Disconnectable>()
  const disposers = new Set<() => void>()
  const listeners = new Set<() => void>()

  function track(kind: keyof CleanupCounts, delta: number): void {
    own[kind] = Math.max(0, own[kind] + delta)
    bump(kind, delta)
    if (delta > 0) live.add(registry)
  }

  const registry: CleanupRegistry = {
    raf(fn) {
      let handle = 0
      const tick = (time: number): void => {
        if (rafs.delete(handle)) track('raf', -1)
        fn(time)
      }
      handle = rafSet(tick)
      rafs.add(handle)
      track('raf', 1)
      return handle
    },
    cancelRaf(id) {
      if (!id) return
      if (rafs.delete(id)) track('raf', -1)
      rafCancel(id)
    },
    timeout(fn, ms = 0) {
      let handle = 0
      handle = timerSet(() => {
        if (timeouts.delete(handle)) track('timeout', -1)
        fn()
      }, ms)
      timeouts.add(handle)
      track('timeout', 1)
      return handle
    },
    clearTimeout(id) {
      if (!id) return
      if (timeouts.delete(id)) track('timeout', -1)
      timerClear(id)
    },
    interval(fn, ms = 0) {
      const handle = intervalSet(fn, ms)
      intervals.add(handle)
      track('interval', 1)
      return handle
    },
    clearInterval(id) {
      if (!id) return
      if (intervals.delete(id)) track('interval', -1)
      intervalClear(id)
    },
    controller() {
      const controller = new AbortController()
      controllers.add(controller)
      track('controller', 1)
      return controller
    },
    observe(observer) {
      if (observers.has(observer)) return
      observers.add(observer)
      track('observer', 1)
    },
    on(target, type, handler, options) {
      target.addEventListener(type, handler, options)
      const off = (): void => {
        if (!listeners.delete(off)) return
        track('listener', -1)
        target.removeEventListener(type, handler, options)
      }
      listeners.add(off)
      track('listener', 1)
      return off
    },
    dispose(fn) {
      disposers.add(fn)
      track('disposer', 1)
    },
    clearAll() {
      for (const id of [...rafs]) {
        rafs.delete(id)
        track('raf', -1)
        rafCancel(id)
      }
      for (const id of [...timeouts]) {
        timeouts.delete(id)
        track('timeout', -1)
        timerClear(id)
      }
      for (const id of [...intervals]) {
        intervals.delete(id)
        track('interval', -1)
        intervalClear(id)
      }
      for (const controller of [...controllers]) {
        controllers.delete(controller)
        track('controller', -1)
        controller.abort()
      }
      for (const observer of [...observers]) {
        observers.delete(observer)
        track('observer', -1)
        observer.disconnect()
      }
      for (const fn of [...disposers]) {
        disposers.delete(fn)
        track('disposer', -1)
        try {
          fn()
        } catch {
          /* 单个清理回调抛错不能拖垮整轮清理 */
        }
      }
      for (const off of [...listeners]) off()
      live.delete(registry)
    },
    activeCount() {
      return own.raf + own.timeout + own.interval + own.controller + own.observer + own.disposer + own.listener
    },
    counts() {
      return { ...own }
    }
  }

  live.add(registry)

  if (getCurrentInstance()) onBeforeUnmount(() => registry.clearAll())
  else if (getCurrentScope()) onScopeDispose(() => registry.clearAll())

  return registry
}
