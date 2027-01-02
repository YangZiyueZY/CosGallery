import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import MorphLayer from '../../src/components/MorphLayer.vue'
import {
  CONTINUE_BASE,
  CONTINUE_SPAN,
  FALLBACK_GRACE,
  GHOST_ATTRIBUTE,
  GHOST_CLASS,
  IMAGE_KEYFRAMES,
  MORPH_DURATION,
  MORPH_DURATION_BACK,
  MORPH_EASING,
  MORPH_EASING_BACK,
  activeGhostCount,
  buildImageKeyframes,
  cancelMorph,
  cleanupMorph,
  continuationDuration,
  fitRect,
  fly,
  frameTransform,
  isMorphing,
  isRectVisible,
  lerpRect,
  normalizeRect,
  prefersReducedMotion,
  runMorph,
  setMorphHost,
  supportsWebAnimations,
  type MorphRect
} from '../../src/lib/morph'

/* ------------------------------------------------------------------ */
/* jsdom 没有真实 WAAPI：自己搭一个可观察、可手动 finish/cancel 的桩        */
/* ------------------------------------------------------------------ */

class FakeAnimation {
  readonly target: Element
  readonly keyframes: Keyframe[]
  readonly options: KeyframeAnimationOptions | number | undefined
  readonly effect: { getComputedTiming: () => { progress: number | null } }
  readonly finished: Promise<FakeAnimation>
  progress: number | null = null
  cancelled = false
  private resolveFinished: (anim: FakeAnimation) => void = () => undefined
  private rejectFinished: (error: Error) => void = () => undefined

  constructor(target: Element, keyframes: Keyframe[] | null, options?: number | KeyframeAnimationOptions) {
    this.target = target
    this.keyframes = Array.isArray(keyframes) ? keyframes : []
    this.options = options
    this.finished = new Promise<FakeAnimation>((resolve, reject) => {
      this.resolveFinished = resolve
      this.rejectFinished = reject
    })
    // 防止 cancel 造成的拒绝变成 unhandled rejection
    this.finished.catch(() => undefined)
    this.effect = { getComputedTiming: () => ({ progress: this.progress }) }
    animations.push(this)
  }

  /** 模拟动画正常播完 */
  finish(): void {
    this.resolveFinished(this)
  }

  /** 模拟 user agent 取消（finished 以 AbortError 拒绝，与真实 WAAPI 一致） */
  cancel(): void {
    if (this.cancelled) return
    this.cancelled = true
    this.rejectFinished(new Error('Animation cancelled'))
  }
  // 仅测试用：抢占当前进度，供连点折算读取
  setProgress(progress: number | null): void {
    this.progress = progress
  }
}

const animations: FakeAnimation[] = []
const originalAnimate = (Element.prototype as unknown as { animate?: unknown }).animate

function installAnimate(): void {
  ;(Element.prototype as unknown as { animate: unknown }).animate = function (this: Element, keyframes: Keyframe[] | null, options?: number | KeyframeAnimationOptions) {
    return new FakeAnimation(this, keyframes, options) as unknown as Animation
  }
}

/** ghost 容器上的动画（外层） */
function frameAnimations(): FakeAnimation[] {
  return animations.filter((anim) => anim.target.classList.contains(GHOST_CLASS))
}

/** 内层 img 上的动画 */
function imageAnimations(): FakeAnimation[] {
  return animations.filter((anim) => anim.target.tagName === 'IMG')
}

function ghosts(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`.${GHOST_CLASS}`))
}

function ghostImg(ghost: HTMLElement): HTMLImageElement {
  return ghost.querySelector('img') as HTMLImageElement
}

const FROM: MorphRect = { left: 100, top: 200, width: 120, height: 120 }
const TO: MorphRect = { left: 200, top: 100, width: 240, height: 180 }
const SRC = 'https://img.example.com/thumb.webp'
const IDENTITY_FRAME = 'translate3d(0px, 0px, 0) scale(1, 1)'

const originalMatchMedia = window.matchMedia

function stubReducedMotion(on: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: on && query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false
  })) as unknown as typeof window.matchMedia
}

beforeEach(() => {
  animations.length = 0
  installAnimate()
  stubReducedMotion(false)
  setMorphHost(null)
})

afterEach(() => {
  cleanupMorph()
  setMorphHost(null)
  window.matchMedia = originalMatchMedia
  ;(Element.prototype as unknown as { animate: unknown }).animate = originalAnimate
  document.body.innerHTML = ''
})

/* ------------------------------------------------------------------ */
/* 纯函数                                                              */
/* ------------------------------------------------------------------ */

describe('两层 transform 数学', () => {
  it('frameTransform：外层 translate3d+scale，内层按 max(sx,sy) 拉回等比', () => {
    const anchor = TO
    const { frame, image } = frameTransform(FROM, anchor)
    expect(frame).toBe('translate3d(-160px, 70px, 0) scale(0.5, 0.6667)')
    expect(image).toBe('scale(1.3333, 1)')
  })

  it('frameTransform：矩形与锚点重合时是恒等变换（末帧不能跳）', () => {
    expect(frameTransform(TO, TO)).toEqual({ frame: IDENTITY_FRAME, image: 'scale(1, 1)' })
  })

  it('frameTransform：内层校正后 x/y 净缩放相等（= max(sx,sy)），图片永不变形', () => {
    const rects: MorphRect[] = [
      { left: 0, top: 0, width: 300, height: 100 },
      { left: 40, top: 20, width: 90, height: 400 },
      { left: -20, top: 12, width: 77, height: 33 }
    ]
    for (const rect of rects) {
      const sx = rect.width / TO.width
      const sy = rect.height / TO.height
      const { image } = frameTransform(rect, TO)
      const [ix, iy] = image.replace('scale(', '').replace(')', '').split(',').map(Number)
      // 净缩放 = 外层 scale × 内层 scale，应相等
      expect(sx * ix).toBeCloseTo(sy * iy, 2)
      expect(sx * ix).toBeCloseTo(Math.max(sx, sy), 2)
    }
  })

  it('lerpRect：端点与中点', () => {
    expect(lerpRect(FROM, TO, 0)).toEqual(FROM)
    expect(lerpRect(FROM, TO, 1)).toEqual(TO)
    expect(lerpRect(FROM, TO, 0.5)).toEqual({ left: 150, top: 150, width: 180, height: 150 })
  })
})

describe('fitRect（contain 收拢成图片可见区域）', () => {
  it('图片比盒子宽 → 顶满宽、高度收窄并居中', () => {
    expect(fitRect({ left: 0, top: 0, width: 200, height: 400 }, 2)).toEqual({
      left: 0,
      top: 150,
      width: 200,
      height: 100
    })
  })

  it('图片比盒子窄 → 顶满高、宽度收窄并居中', () => {
    expect(fitRect({ left: 0, top: 0, width: 200, height: 400 }, 0.25)).toEqual({
      left: 50,
      top: 0,
      width: 100,
      height: 400
    })
  })

  it('aspect 缺省/越界 → 原样返回（卡片 cover 裁切走这条）', () => {
    expect(fitRect(FROM)).toEqual(FROM)
    expect(fitRect(FROM, null)).toEqual(FROM)
    expect(fitRect(FROM, 0)).toEqual(FROM)
    expect(fitRect(FROM, 99)).toEqual(FROM)
  })
})

describe('连点折算与几何判定', () => {
  it('continuationDuration：0.55 + 0.45 * progress', () => {
    expect(CONTINUE_BASE + CONTINUE_SPAN).toBeCloseTo(1, 10)
    expect(continuationDuration(MORPH_DURATION, 0)).toBe(176)
    expect(continuationDuration(MORPH_DURATION, 0.5)).toBe(248)
    expect(continuationDuration(MORPH_DURATION, 1)).toBe(320)
    expect(continuationDuration(MORPH_DURATION_BACK, 0.25)).toBe(139)
    expect(continuationDuration(320, 5)).toBe(320)
    expect(continuationDuration(320, -1)).toBe(176)
  })

  it('isRectVisible：视口外（含 140px 容差）判为不可见', () => {
    expect(isRectVisible({ left: 0, top: 0, width: 10, height: 10 })).toBe(true)
    // 顶部只冒出 100px：仍在 140px 容差内
    expect(isRectVisible({ left: 0, top: -100, width: 10, height: 10 })).toBe(true)
    // 完全在视口上方 190px：超容差 → 不飞
    expect(isRectVisible({ left: 0, top: -200, width: 10, height: 10 })).toBe(false)
    expect(isRectVisible({ left: 5000, top: 0, width: 10, height: 10 })).toBe(false)
    expect(isRectVisible(null)).toBe(false)
  })

  it('normalizeRect：宽高必须为正的有限数', () => {
    expect(normalizeRect(FROM)).toEqual(FROM)
    expect(normalizeRect({ left: 0, top: 0, width: 0, height: 10 })).toBeNull()
    expect(normalizeRect({ left: NaN, top: 0, width: 10, height: 10 })).toBeNull()
    expect(normalizeRect(null)).toBeNull()
  })
})

describe('内层 img 关键帧', () => {
  it('采样 IMAGE_KEYFRAMES 帧，offset 线性铺满 0..1，首帧 = from 的校正值', () => {
    const frames = buildImageKeyframes(FROM, TO, TO)
    expect(frames).toHaveLength(IMAGE_KEYFRAMES)
    expect(frames[0].offset).toBe(0)
    expect(frames[IMAGE_KEYFRAMES - 1].offset).toBe(1)
    expect(frames[0].transform).toBe(frameTransform(FROM, TO).image)
    expect(frames[IMAGE_KEYFRAMES - 1].transform).toBe('scale(1, 1)')
    frames.forEach((frame, index) => {
      expect(frame.offset).toBeCloseTo(index / (IMAGE_KEYFRAMES - 1), 10)
    })
  })

  it('首帧可被覆盖（复用飞行中的 ghost 时保持当前 transform，不跳）', () => {
    const frames = buildImageKeyframes(FROM, TO, TO, { firstTransform: 'matrix(2, 0, 0, 1, 0, 0)' })
    expect(frames[0].transform).toBe('matrix(2, 0, 0, 1, 0, 0)')
  })

  it('fadeTail（span 0.8）：末帧 offset 由 span 决定，再补一帧 offset 1 保持变换', () => {
    const frames = buildImageKeyframes(FROM, TO, TO, { span: 0.8 })
    expect(frames).toHaveLength(IMAGE_KEYFRAMES + 1)
    expect(frames[frames.length - 2].offset).toBeCloseTo(0.8, 10)
    expect(frames[frames.length - 1].offset).toBe(1)
    expect(frames[frames.length - 1].transform).toBe(frames[frames.length - 2].transform)
  })
})

/* ------------------------------------------------------------------ */
/* 正向 / 回飞                                                          */
/* ------------------------------------------------------------------ */

describe('runMorph 正向（卡片 → 详情）', () => {
  it('建 ghost + 两层 WAAPI 动画，参数取 320ms / 正向缓动 / fill:both', () => {
    const pending = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })

    expect(activeGhostCount()).toBe(1)
    expect(isMorphing()).toBe(true)
    const ghost = ghosts()[0]
    expect(ghost).toBeTruthy()
    expect(ghost.getAttribute(GHOST_ATTRIBUTE)).toBe('')
    expect(ghost.parentElement).toBe(document.body)
    // 正向锚点 = 目标矩形
    expect(ghost.style.left).toBe(`${TO.left}px`)
    expect(ghost.style.top).toBe(`${TO.top}px`)
    expect(ghost.style.width).toBe(`${TO.width}px`)
    expect(ghost.style.height).toBe(`${TO.height}px`)
    expect(ghost.style.pointerEvents).toBe('none')

    const img = ghostImg(ghost)
    expect(img.getAttribute('decoding')).toBe('sync')
    expect(img.getAttribute('src')).toBe(SRC)
    expect(img.style.objectFit).toBe('cover')

    const [frame, image] = [frameAnimations(), imageAnimations()]
    expect(frame).toHaveLength(1)
    expect(image).toHaveLength(1)
    expect(frame[0].target).toBe(ghost)
    expect(image[0].target).toBe(img)
    expect(frame[0].options).toEqual({ duration: MORPH_DURATION, easing: MORPH_EASING, fill: 'both' })
    expect(image[0].options).toEqual({ duration: MORPH_DURATION, easing: MORPH_EASING, fill: 'both' })

    // 外层：首帧 = 源矩形相对锚点的映射，末帧 = 恒等（落位即目标矩形）
    expect(frame[0].keyframes[0]).toEqual({ transform: frameTransform(FROM, TO).frame, opacity: 1 })
    expect(frame[0].keyframes[frame[0].keyframes.length - 1]).toEqual({ transform: IDENTITY_FRAME, opacity: 1 })
    // 内层：17 帧等比校正
    expect(image[0].keyframes).toHaveLength(IMAGE_KEYFRAMES)
    expect(image[0].keyframes[0].transform).toBe(frameTransform(FROM, TO).image)

    frameAt(pending).finish()
  })

  it('动画结束：completed=true、ghost 移除、两条动画都被 cancel（fill:both 不留残留）', async () => {
    const pending = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    const frame = frameAnimations()[0]
    const image = imageAnimations()[0]
    frame.finish()

    const result = await pending
    expect(result).toEqual({ completed: true, instant: false, duration: MORPH_DURATION, reused: false, reason: undefined })
    expect(ghosts()).toHaveLength(0)
    expect(activeGhostCount()).toBe(0)
    expect(isMorphing()).toBe(false)
    expect(frame.cancelled).toBe(true)
    expect(image.cancelled).toBe(true)
  })

  it('fadeTail：外层 3 帧（80% 到位后淡出），内层多一帧 hold', async () => {
    const pending = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC, fadeTail: true })
    const frame = frameAnimations()[0]
    expect(frame.keyframes).toHaveLength(3)
    expect(frame.keyframes[1]).toEqual({ transform: IDENTITY_FRAME, opacity: 0.92, offset: 0.8 })
    expect(frame.keyframes[2]).toEqual({ transform: IDENTITY_FRAME, opacity: 0 })
    expect(imageAnimations()[0].keyframes).toHaveLength(IMAGE_KEYFRAMES + 1)
    frame.finish()
    await pending
  })
})

describe('runMorph 回飞（详情 → 卡片）', () => {
  it('reverse:true → 210ms / 回飞缓动，锚点在源矩形（起飞点不必位移）', async () => {
    const pending = runMorph({ fromRect: TO, toRect: FROM, imageSrc: SRC, reverse: true })
    const ghost = ghosts()[0]
    expect(ghost.style.left).toBe(`${TO.left}px`)
    expect(ghost.style.width).toBe(`${TO.width}px`)
    const frame = frameAnimations()[0]
    expect(frame.options).toEqual({ duration: MORPH_DURATION_BACK, easing: MORPH_EASING_BACK, fill: 'both' })
    expect(frame.keyframes[0].transform).toBe(IDENTITY_FRAME)
    expect(frame.keyframes[1].transform).toBe(frameTransform(FROM, TO).frame)
    frame.finish()
    const result = await pending
    expect(result.duration).toBe(MORPH_DURATION_BACK)
    expect(result.completed).toBe(true)
  })

  it('direction 优先于 reverse；显式 duration/easing 覆盖默认值', async () => {
    const pending = runMorph({
      fromRect: FROM,
      toRect: TO,
      imageSrc: SRC,
      direction: 'forward',
      reverse: true,
      duration: 250,
      easing: 'linear'
    })
    const frame = frameAnimations()[0]
    expect(frame.options).toEqual({ duration: 250, easing: 'linear', fill: 'both' })
    frame.finish()
    await pending
  })

  it('toAspect 把目标矩形收成真实图片可见区域（contain）', async () => {
    const pending = runMorph({
      fromRect: FROM,
      toRect: { left: 0, top: 0, width: 200, height: 400 },
      toAspect: 2,
      imageSrc: SRC
    })
    const ghost = ghosts()[0]
    expect(ghost.style.left).toBe('0px')
    expect(ghost.style.top).toBe('150px')
    expect(ghost.style.width).toBe('200px')
    expect(ghost.style.height).toBe('100px')
    frameAnimations()[0].finish()
    await pending
  })

  it('fly(from, to, { back }) 是位置参数别名', async () => {
    const pending = fly(FROM, TO, { back: true, imageSrc: SRC })
    expect(frameAnimations()[0].options).toMatchObject({ duration: MORPH_DURATION_BACK, easing: MORPH_EASING_BACK })
    frameAnimations()[0].finish()
    await pending
  })
})

/* ------------------------------------------------------------------ */
/* reduced-motion 短路                                                   */
/* ------------------------------------------------------------------ */

describe('prefers-reduced-motion 短路', () => {
  it('命中 reduce：不建 ghost、不调 animate，立即返回 instant 结果', async () => {
    stubReducedMotion(true)
    expect(prefersReducedMotion()).toBe(true)
    const result = await runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    expect(result).toEqual({
      completed: false,
      instant: true,
      duration: MORPH_DURATION,
      reused: false,
      reason: 'reduced-motion'
    })
    expect(animations).toHaveLength(0)
    expect(ghosts()).toHaveLength(0)
    expect(activeGhostCount()).toBe(0)
  })

  it('命中 reduce 时若已有飞行中的 ghost，会被清掉（不留悬空飞行物）', async () => {
    void runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    expect(activeGhostCount()).toBe(1)
    stubReducedMotion(true)
    const result = await runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    expect(result.instant).toBe(true)
    expect(ghosts()).toHaveLength(0)
    expect(activeGhostCount()).toBe(0)
  })

  it('未命中 reduce 时不短路', () => {
    expect(prefersReducedMotion()).toBe(false)
    expect(supportsWebAnimations()).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* 连点复用                                                             */
/* ------------------------------------------------------------------ */

describe('连点复用飞行中的 ghost', () => {
  it('复用同一 ghost，剩余时长按 0.55 + 0.45*progress 折算，旧动画 cancel', async () => {
    const first = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    const [oldFrame, oldImage] = [frameAnimations()[0], imageAnimations()[0]]
    oldFrame.setProgress(0.5)

    // 飞行中的 ghost 当前渲染矩形（真实浏览器里是含 transform 的矩形）
    const mid: MorphRect = { left: 170, top: 140, width: 180, height: 150 }
    const ghost = ghosts()[0]
    ghost.getBoundingClientRect = () => ({ ...mid, right: mid.left + mid.width, bottom: mid.top + mid.height, x: mid.left, y: mid.top, toJSON: () => ({}) })
    ghostImg(ghost).style.transform = 'scale(1.2, 1)'
    const computed = vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const rect = { transform: (el as HTMLElement).style?.transform || 'none' }
      return rect as unknown as CSSStyleDeclaration
    })

    const second = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })

    // 没有新建 ghost：DOM 里仍只有 1 个，且是同一个节点
    expect(ghosts()).toHaveLength(1)
    expect(ghosts()[0]).toBe(ghost)
    expect(oldFrame.cancelled).toBe(true)
    expect(oldImage.cancelled).toBe(true)
    expect(frameAnimations()).toHaveLength(2)

    const fresh = frameAnimations()[1]
    const expectedDuration = Math.round(MORPH_DURATION * (0.55 + 0.45 * 0.5))
    expect(expectedDuration).toBe(248)
    expect(fresh.options).toEqual({ duration: expectedDuration, easing: MORPH_EASING, fill: 'both' })
    // 从「当前渲染矩形」接着飞，不从原点重新起飞
    expect(fresh.keyframes[0].transform).toBe(frameTransform(mid, TO).frame)
    expect(fresh.keyframes[1].transform).toBe(IDENTITY_FRAME)
    // 内层首帧沿用中断瞬间的 transform，避免图片跳变
    expect(imageAnimations()[1].keyframes[0].transform).toBe('scale(1.2, 1)')

    computed.mockRestore()
    fresh.finish()
    const [resultFirst, resultSecond] = await Promise.all([first, second])
    expect(resultFirst.completed).toBe(false)
    expect(resultFirst.reason).toBe('cancelled')
    expect(resultSecond).toMatchObject({ completed: true, instant: false, reused: true, duration: 248 })
    expect(ghosts()).toHaveLength(0)
    expect(activeGhostCount()).toBe(0)
  })

  it('progress 0 / 1 时折算到 176 / 320', async () => {
    for (const [progress, expected] of [
      [0, 176],
      [1, 320]
    ] as const) {
      animations.length = 0
      const first = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
      frameAnimations()[0].setProgress(progress)
      const second = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC, continueActive: true })
      const fresh = frameAnimations()[frameAnimations().length - 1]
      expect(fresh.options).toMatchObject({ duration: expected })
      fresh.finish()
      const [, result] = await Promise.all([first, second])
      expect(result.duration).toBe(expected)
      expect(result.reused).toBe(true)
      expect(activeGhostCount()).toBe(0)
    }
  })

  it('continueActive:false → 强制新建 ghost（旧 ghost 被换掉）', async () => {
    const first = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    const oldGhost = ghosts()[0]
    const second = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC, continueActive: false })
    expect(ghosts()).toHaveLength(1)
    expect(ghosts()[0]).not.toBe(oldGhost)
    expect(oldGhost.isConnected).toBe(false)
    frameAnimations()[frameAnimations().length - 1].finish()
    const [, result] = await Promise.all([first, second])
    expect(result.reused).toBe(false)
    expect(activeGhostCount()).toBe(0)
  })

  it('换了图片（imageSrc 不同）→ 不复用，旧 ghost 让位', async () => {
    const first = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    const oldGhost = ghosts()[0]
    const second = runMorph({ fromRect: FROM, toRect: TO, imageSrc: 'https://img.example.com/other.webp' })
    expect(ghosts()).toHaveLength(1)
    expect(ghosts()[0]).not.toBe(oldGhost)
    expect(ghostImg(ghosts()[0]).getAttribute('src')).toBe('https://img.example.com/other.webp')
    frameAnimations()[frameAnimations().length - 1].finish()
    const [, result] = await Promise.all([first, second])
    expect(result.reused).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* 清理 / 参数短路                                                       */
/* ------------------------------------------------------------------ */

describe('清理与残留探针', () => {
  it('cleanupMorph：ghost 移除、动画 cancel、activeGhostCount 归零', async () => {
    const pending = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    expect(activeGhostCount()).toBe(1)
    cleanupMorph()
    expect(activeGhostCount()).toBe(0)
    expect(ghosts()).toHaveLength(0)
    expect(isMorphing()).toBe(false)
    expect(frameAnimations()[0].cancelled).toBe(true)
    const result = await pending
    expect(result).toMatchObject({ completed: false, instant: false, reason: 'cancelled' })
  })

  it('cancelMorph 幂等；cleanupMorph 会扫掉游离在 DOM 里的 ghost', () => {
    const stray = document.createElement('div')
    stray.className = GHOST_CLASS
    document.body.appendChild(stray)
    cancelMorph()
    expect(ghosts()).toHaveLength(1)
    cleanupMorph()
    cleanupMorph()
    expect(ghosts()).toHaveLength(0)
    expect(activeGhostCount()).toBe(0)
  })

  it('ghost 挂到 setMorphHost 登记的容器（MorphLayer）里；注销后回落到 body', async () => {
    const layer = document.createElement('div')
    layer.className = 'morph-layer'
    document.body.appendChild(layer)
    setMorphHost(layer)
    const first = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    expect(ghosts()[0].parentElement).toBe(layer)
    frameAnimations()[0].finish()
    await first

    setMorphHost(null)
    const second = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    expect(ghosts()[0].parentElement).toBe(document.body)
    frameAnimations()[frameAnimations().length - 1].finish()
    await second
  })

  it('兜底定时器：finished 永不 resolve 时也会清场并结束 Promise', async () => {
    vi.useFakeTimers()
    try {
      const pending = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
      expect(activeGhostCount()).toBe(1)
      vi.advanceTimersByTime(MORPH_DURATION + FALLBACK_GRACE + 1)
      const result = await pending
      expect(result).toMatchObject({ completed: false, instant: false, reason: 'timeout' })
      expect(ghosts()).toHaveLength(0)
      expect(activeGhostCount()).toBe(0)
      expect(frameAnimations()[0].cancelled).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('参数非法 → instant 短路（绝不建 ghost）', () => {
  it('矩形太小 / 非法 → invalid-rect', async () => {
    const result = await runMorph({ fromRect: { left: 0, top: 0, width: 1, height: 1 }, toRect: TO, imageSrc: SRC })
    expect(result).toMatchObject({ instant: true, completed: false, reason: 'invalid-rect' })
    expect(animations).toHaveLength(0)
    expect(ghosts()).toHaveLength(0)
  })

  it('缺 imageSrc → invalid-src', async () => {
    const result = await runMorph({ fromRect: FROM, toRect: TO, imageSrc: '   ' })
    expect(result).toMatchObject({ instant: true, reason: 'invalid-src' })
    expect(ghosts()).toHaveLength(0)
  })

  it('无 WAAPI → no-animate（jsdom 本来就没有，装上桩后才有）', async () => {
    ;(Element.prototype as unknown as { animate: unknown }).animate = undefined
    const result = await runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    expect(result).toMatchObject({ instant: true, reason: 'no-animate' })
    expect(ghosts()).toHaveLength(0)
    installAnimate()
  })
})

/* ------------------------------------------------------------------ */
/* MorphLayer.vue：全屏飞行层 + 卸载清理                                  */
/* ------------------------------------------------------------------ */

describe('MorphLayer.vue', () => {
  it('挂载后 Teleport 到 body、登记为 ghost 宿主；卸载时清掉所有 ghost 与动画', async () => {
    const mountPoint = document.createElement('div')
    document.body.appendChild(mountPoint)
    const app = createApp(MorphLayer)
    app.mount(mountPoint)
    await nextTick()

    const layer = document.querySelector<HTMLElement>('[data-morph-layer]')
    expect(layer).toBeTruthy()
    // Teleport 到 body：飞行层不在组件挂载点里
    expect(layer?.parentElement).toBe(document.body)
    expect(mountPoint.contains(layer)).toBe(false)
    expect(layer?.getAttribute('aria-hidden')).toBe('true')

    // lib 拿到的默认宿主就是这层 → ghost 必须挂在里面
    const pending = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    expect(ghosts()).toHaveLength(1)
    expect(ghosts()[0].parentElement).toBe(layer)

    // 卸载：ghost 与动画一并清空，Promise 以 cancelled 收尾（不留悬空飞行物）
    app.unmount()
    await nextTick()
    expect(ghosts()).toHaveLength(0)
    expect(activeGhostCount()).toBe(0)
    expect(isMorphing()).toBe(false)
    expect(document.querySelector('[data-morph-layer]')).toBeNull()
    const result = await pending
    expect(result).toMatchObject({ completed: false, instant: false, reason: 'cancelled' })

    // 注销宿主后：新 ghost 回落到 body
    const next = runMorph({ fromRect: FROM, toRect: TO, imageSrc: SRC })
    expect(ghosts()[0].parentElement).toBe(document.body)
    frameAnimations()[frameAnimations().length - 1].finish()
    await next
  })
})

/** 取本次调用的外层动画（测试里只跑单个飞行时用它收尾） */
function frameAt(pending: Promise<unknown>): FakeAnimation {
  void pending
  return frameAnimations()[frameAnimations().length - 1]
}
