import { describe, expect, it, vi } from 'vitest'
import { VIDEO_HUD_IDLE_MS, useVideoHud } from '../../src/composables/useVideoHud'

describe('useVideoHud 骨架', () => {
  it('idle 3s 自动隐藏，reveal 重新计时', () => {
    vi.useFakeTimers()
    try {
      const hud = useVideoHud({})
      expect(VIDEO_HUD_IDLE_MS).toBe(3000)
      expect(hud.shown.value).toBe(true)
      hud.reveal()
      vi.advanceTimersByTime(2999)
      expect(hud.shown.value).toBe(true)
      vi.advanceTimersByTime(1)
      expect(hud.shown.value).toBe(false)
      hud.reveal()
      expect(hud.shown.value).toBe(true)
      hud.hide()
      expect(hud.shown.value).toBe(false)
      hud.stop()
      hud.sync()
      expect(hud.shown.value).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('不可见 / 暂停 / 拖动时不驱动 rAF', () => {
    let frames = 0
    const hud = useVideoHud({
      onFrame: () => {
        frames++
      },
      visible: () => false
    })
    hud.sync()
    expect(frames).toBe(0)
    hud.stop()
  })
})
