/**
 * 视频 HUD 状态机骨架（本轮只给可用的最小实现与类型，第 2 波在 detail/VideoHud.vue 里接实 DOM）。
 *
 * 规则（20-smoothness §3 / §4）：
 *   - 无操作 3s 自动隐藏 HUD（idle）；任意用户活动（指针移动 / 按键 / 触摸）调 `reveal()` 重新计时
 *   - 进度条 rAF **按需**驱动：只在「页面可见 + 未暂停 + 非拖动」时跑，其余情况立刻停
 *   - 进度用 `transform: scaleX()` 而不是 `width`（由调用方在 onFrame 里写）
 *   - 所有 rAF / 计时器都登记进 useCleanup：组件卸载时自动取消，不留句柄
 */

import { ref } from 'vue'
import type { Ref } from 'vue'
import { useCleanup } from './useCleanup'

/** idle 隐藏时长（ms） */
export const VIDEO_HUD_IDLE_MS = 3000

export interface UseVideoHudOptions {
  /** 自定义 idle 时长，默认 3000ms */
  idleMs?: number
  /** 浮层/页面是否可见（不可见时停 rAF） */
  visible?: () => boolean
  /** 视频是否暂停（暂停时停 rAF） */
  paused?: () => boolean
  /** 是否正在拖动进度条（拖动时停 rAF，避免和手势打架） */
  scrubbing?: () => boolean
  /** 每帧回调；不传则完全不跑 rAF（纯 idle 隐藏） */
  onFrame?: (dt: number, now: number) => void
}

export interface VideoHudController {
  /** HUD 当前是否显示 */
  shown: Ref<boolean>
  /** 用户活动：显示 HUD 并重置 3s 计时 */
  reveal(): void
  /** 立即隐藏（例如刚点了播放键） */
  hide(): void
  /** 播放状态 / 可见性 / 拖动状态变化后重新评估 rAF */
  sync(): void
  /** 彻底停止（rAF + 计时器） */
  stop(): void
}

export function useVideoHud(options: UseVideoHudOptions = {}): VideoHudController {
  const cleanup = useCleanup()
  const idleMs = options.idleMs ?? VIDEO_HUD_IDLE_MS
  const shown = ref(true)

  let hideTimer = 0
  let rafId = 0
  let lastFrame = 0
  let stopped = false

  function shouldDrive(): boolean {
    if (stopped) return false
    if (typeof options.onFrame !== 'function') return false
    if (options.visible && !options.visible()) return false
    if (options.paused && options.paused()) return false
    if (options.scrubbing && options.scrubbing()) return false
    return true
  }

  function schedule(): void {
    if (rafId || !shouldDrive()) return
    rafId = cleanup.raf(tick)
  }

  function stopRaf(): void {
    if (rafId) {
      cleanup.cancelRaf(rafId)
      rafId = 0
    }
    lastFrame = 0
  }

  function tick(now: number): void {
    rafId = 0
    const dt = lastFrame ? now - lastFrame : 16
    lastFrame = now
    options.onFrame?.(dt, now)
    // 跑完一帧再决定要不要续帧（暂停 / 拖动 / 隐藏时立即停）
    if (shouldDrive()) schedule()
  }

  function clearHideTimer(): void {
    if (hideTimer) {
      cleanup.clearTimeout(hideTimer)
      hideTimer = 0
    }
  }

  function reveal(): void {
    if (stopped) return
    shown.value = true
    clearHideTimer()
    hideTimer = cleanup.timeout(() => {
      hideTimer = 0
      shown.value = false
    }, idleMs)
    schedule()
  }

  function hide(): void {
    clearHideTimer()
    shown.value = false
  }

  function sync(): void {
    if (shouldDrive()) schedule()
    else stopRaf()
  }

  function stop(): void {
    stopped = true
    clearHideTimer()
    stopRaf()
  }

  // 组件卸载时 useCleanup 会自动取消 rAF 与计时器
  return { shown, reveal, hide, sync, stop }
}
