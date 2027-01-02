/**
 * 共享元素一镜到底（morph / FLIP）：Web Animations API，纯 TS，**不依赖 Vue**。
 *
 * 契约（照抄参考站 app.js `E()` @6918 / `S()` @5878 / `T()`）：
 *   - 一次飞行 = 一个 ghost `div.ik-morph-ghost`（`position: fixed`，写死起点/落点矩形）
 *     + 内部 `<img decoding="sync">`（同一 URL 已解码，首帧就有像素）。
 *   - **两层 transform**：外层容器 `translate3d(dx, dy, 0) scale(sx, sy)` 走「矩形 → 矩形」的位移与缩放；
 *     内层 img 再乘 `scale(max(sx,sy)/sx, max(sx,sy)/sy)` —— 外层非等比拉伸时把图片拉回等比，
 *     `object-fit: cover` 的裁切语义不变、图片**不变形**（少了这步图会被压扁）。
 *   - ghost 的盒子钉在「锚点」上：正向锚点 = 目标矩形（末帧恒等变换），回飞锚点 = 源矩形；
 *     首帧变换把起始矩形映射到锚点坐标，所以 `S(rect, anchor).frame` 与 `getBoundingClientRect()` 可互相还原。
 *   - 时长/缓动：正向 320ms `cubic-bezier(0.22,1,0.36,1)`，回飞 210ms `cubic-bezier(0.32,0,0.22,1)`，
 *     `fill: 'both'`（与 tokens.css `--dur-morph` / `--dur-morph-back` / `--ease-morph` / `--ease-back` 同源）。
 *   - 连点复用：已有飞行中的 ghost（同一张图）时**不新建**，取消旧动画、从当前渲染矩形接着飞，
 *     剩余时长按 `0.55 + 0.45 * progress` 折算（连点不闪烁的关键）。
 *   - `prefers-reduced-motion: reduce` → 整段短路：返回 `instant: true` 的已完成结果，不建 ghost、不飞。
 *   - 清理：动画 `finished` 之后 cancel 两条动画（`fill: both` 不清会留在 `document.getAnimations()` 里）
 *     并移除 ghost；另有兜底定时器防止句柄永不 resolve 时 ghost 永久残留。
 *
 * 调用方（LightboxPane / detail 拆分后的 DetailOverlay / PhotoStage）负责的「首尾遮挡」不在本模块：
 *   飞行前给源卡加 `is-morph-source`、浮层加 `is-morphing`，落位后移除并给目标加 `is-landed`。
 *
 * 红线：本文件所有 DOM / Animation 句柄都放模块级普通变量，**不进 `ref()`/`reactive()`**；
 * ghost 一律 `document.createElement` 建好 append 进飞行层，**不写进 Vue 模板**。
 */

/** 正向时长（ms）：≡ tokens.css `--dur-morph: 320ms` */
export const MORPH_DURATION = 320
/** 回飞时长（ms）：≡ tokens.css `--dur-morph-back: 210ms` */
export const MORPH_DURATION_BACK = 210
/** 正向缓动：≡ tokens.css `--ease-morph` */
export const MORPH_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
/** 回飞缓动：≡ tokens.css `--ease-back` */
export const MORPH_EASING_BACK = 'cubic-bezier(0.32, 0, 0.22, 1)'
/** ghost 类名（ui_check / perf_check 的残留选择器就是它） */
export const GHOST_CLASS = 'ik-morph-ghost'
/** ghost 上的数据属性（残留选择器的第二条兜底，类名被样式改名也不会漏检） */
export const GHOST_ATTRIBUTE = 'data-morph-ghost'
/** 连点复用折算基数：剩余 = duration * (CONTINUE_BASE + CONTINUE_SPAN * progress) */
export const CONTINUE_BASE = 0.55
/** 连点复用折算跨度 */
export const CONTINUE_SPAN = 0.45
/** 内层 img 校正的关键帧采样数（参考站 17 帧） */
export const IMAGE_KEYFRAMES = 17
/** 小于该边长（px）的矩形不值得飞 → instant */
export const MIN_RECT_SIZE = 2
/** 源矩形完全在视口外（含该容差）→ 调用方应走 instant，不飞（参考站 `C(rect, 140)`） */
export const VIEWPORT_MARGIN = 140
/** ghost 圆角（px）：贴合 `.photo-card__media` 的 10px */
export const GHOST_RADIUS = 10
/** 兜底清理定时器在 duration 之外多等的余量（ms） */
export const FALLBACK_GRACE = 600

/** 视口坐标系矩形（`getBoundingClientRect()` 的形状，只取这四个字段） */
export interface MorphRect {
  left: number
  top: number
  width: number
  height: number
}

/** 飞行方向：正向 = 卡片 → 详情；回飞 = 详情 → 卡片 */
export type MorphDirection = 'forward' | 'back'

/** 短路原因（诊断用；正常飞行时为空） */
export type MorphInstantReason =
  | 'reduced-motion'
  | 'invalid-rect'
  | 'invalid-src'
  | 'no-animate'
  | 'no-dom'
  | 'cancelled'
  | 'timeout'

export interface MorphOptions {
  /** 起始矩形（源卡媒体区 / 详情主图），视口坐标；**先取矩形再改状态** */
  fromRect: MorphRect
  /** 落点矩形（详情主图 / 源卡媒体区），视口坐标 */
  toRect: MorphRect
  /** 飞行用的图片 URL（已解码的缩略图或预览图） */
  imageSrc: string
  /**
   * 源端真实图片宽高比（width / height）。给了就按「contain 收拢」把 `fromRect` 收成图片可见区域；
   * 卡片是 cover 裁切（可见区域 = 整个媒体框）时**不要传**。
   */
  fromAspect?: number | null
  /** 目标端真实图片宽高比；详情主图 / 灯箱是 contain 呈现时传它（参考站 `x(rect, aspect)`） */
  toAspect?: number | null
  /** 方向；缺省 'forward' */
  direction?: MorphDirection
  /** 兼容参考站的 `reverse: true` 写法（等价 direction: 'back'；direction 优先） */
  reverse?: boolean
  /** 时长（ms）；缺省正向 320 / 回飞 210 */
  duration?: number
  /** 缓动；缺省正向/回飞各自的 token 值 */
  easing?: string
  /** 飞行层容器；缺省用 `setMorphHost()` 登记的容器，再退到 `document.body` */
  host?: HTMLElement | null
  /** 连点复用飞行中的 ghost（默认 true）；设为 false 强制新建 */
  continueActive?: boolean
  /** 末段淡出（参考站 fadeTail）：变换在 80% 处到位，之后 opacity 1 → .92 → 0 */
  fadeTail?: boolean
  /** ghost 圆角（px 或 CSS 长度）；缺省 10px */
  radius?: number | string
}

export interface MorphResult {
  /** 动画正常走完（未被取消 / 未超时）→ 调用方据此加 `is-landed` 脉冲 */
  completed: boolean
  /** 整段短路（reduced-motion / 参数无效 / 无 WAAPI）→ 调用方**跳过动画**，直接淡入 */
  instant: boolean
  /** 本次实际使用的时长（连点复用会折算） */
  duration: number
  /** 是否复用了飞行中的 ghost */
  reused: boolean
  /** 短路 / 中断原因 */
  reason?: MorphInstantReason
}

/** 单次飞行的全部句柄（模块级普通对象，**不要**塞进响应式） */
interface ActiveFlight {
  ghost: HTMLDivElement
  img: HTMLImageElement
  anchor: MorphRect
  frameAnimation: Animation
  imageAnimation: Animation
  duration: number
  imageSrc: string
  host: HTMLElement
  fallbackTimer: ReturnType<typeof setTimeout> | null
}

/* ------------------------------------------------------------------ */
/* 状态（普通变量，非响应式）                                            */
/* ------------------------------------------------------------------ */

let active: ActiveFlight | null = null
let hostEl: HTMLElement | null = null

/** 登记飞行层容器（`MorphLayer.vue` 挂载时调用；传 null 注销） */
export function setMorphHost(el: HTMLElement | null): void {
  hostEl = el ?? null
}

function defaultHost(): HTMLElement | null {
  if (hostEl && hostEl.isConnected) return hostEl
  if (typeof document !== 'undefined' && document.body) return document.body
  return null
}

/* ------------------------------------------------------------------ */
/* 纯函数（可单测，无 DOM 依赖）                                          */
/* ------------------------------------------------------------------ */

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

function fmt(value: number): string {
  if (!Number.isFinite(value)) return '0'
  const rounded = Math.round(value * 10000) / 10000
  return String(Object.is(rounded, -0) ? 0 : rounded)
}

/** 宽高比是否可用（越界值会把几何算飞，直接丢弃） */
export function isUsableAspect(aspect: number | null | undefined): aspect is number {
  return typeof aspect === 'number' && Number.isFinite(aspect) && aspect > 0.05 && aspect < 20
}

/**
 * 把元素矩形收成「图片真实可见区域」（contain 语义，居中等比内缩）。
 * `aspect` 缺省或不可用时原样返回传入矩形（卡片 cover 裁切走这条）。
 * 参考站等价实现：`x(rect, aspect)`。
 */
export function fitRect(rect: MorphRect, aspect?: number | null): MorphRect {
  const width = Math.max(1, Number.isFinite(rect.width) ? rect.width : 1)
  const height = Math.max(1, Number.isFinite(rect.height) ? rect.height : 1)
  const boxAspect = width / height
  const target = isUsableAspect(aspect) ? aspect : boxAspect
  let fittedWidth: number
  let fittedHeight: number
  if (target >= boxAspect) {
    fittedWidth = width
    fittedHeight = width / target
  } else {
    fittedHeight = height
    fittedWidth = height * target
  }
  return {
    left: rect.left + (width - fittedWidth) / 2,
    top: rect.top + (height - fittedHeight) / 2,
    width: fittedWidth,
    height: fittedHeight
  }
}

/** 矩形线性插值（t ∈ [0,1]） */
export function lerpRect(from: MorphRect, to: MorphRect, t: number): MorphRect {
  const k = Number.isFinite(t) ? clamp(t, 0, 1) : 0
  return {
    left: from.left + (to.left - from.left) * k,
    top: from.top + (to.top - from.top) * k,
    width: from.width + (to.width - from.width) * k,
    height: from.height + (to.height - from.height) * k
  }
}

/**
 * 两层 transform 的核心（参考站 `S()`）：
 *   frame —— 外层容器用：`translate3d(dx, dy, 0) scale(sx, sy)`，把 `rect` 从一个「与 anchor 重合的盒子」搬过去；
 *   image —— 内层 img 用：`scale(max(sx,sy)/sx, max(sx,sy)/sy)`，抵消外层的非等比缩放 → 图片永不变形。
 * 变换原点均为 50% 50%，所以位移量取「中心点之差」，缩放围绕中心。
 */
export function frameTransform(rect: MorphRect, anchor: MorphRect): { frame: string; image: string } {
  const anchorWidth = Math.max(1e-6, anchor.width)
  const anchorHeight = Math.max(1e-6, anchor.height)
  const sx = rect.width / anchorWidth
  const sy = rect.height / anchorHeight
  const dx = rect.left - anchor.left + (rect.width - anchor.width) / 2
  const dy = rect.top - anchor.top + (rect.height - anchor.height) / 2
  const uniform = Math.max(sx, sy)
  return {
    frame: `translate3d(${fmt(dx)}px, ${fmt(dy)}px, 0) scale(${fmt(sx)}, ${fmt(sy)})`,
    image: `scale(${fmt(uniform / sx)}, ${fmt(uniform / sy)})`
  }
}

/**
 * 连点复用的剩余时长：`round(duration * (0.55 + 0.45 * progress))`。
 * progress 取旧动画 `effect.getComputedTiming().progress`（0..1）。
 */
export function continuationDuration(duration: number, progress: number): number {
  const total = Number.isFinite(duration) && duration > 0 ? duration : MORPH_DURATION
  const p = clamp(Number.isFinite(progress) ? progress : 0, 0, 1)
  return Math.max(1, Math.round(total * (CONTINUE_BASE + CONTINUE_SPAN * p)))
}

/** 矩形是否有足够尺寸可飞（宽高都 ≥ MIN_RECT_SIZE） */
export function isFlyableRect(rect: MorphRect | null | undefined): rect is MorphRect {
  return (
    !!rect &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width >= MIN_RECT_SIZE &&
    rect.height >= MIN_RECT_SIZE
  )
}

/** 矩形是否（至少部分）在视口内；完全在视口外 → 调用方应走 instant，不飞 */
export function isRectVisible(rect: MorphRect | null | undefined, margin: number = VIEWPORT_MARGIN): boolean {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return false
  const viewWidth = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
  const viewHeight = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800
  const slack = Number.isFinite(margin) ? margin : VIEWPORT_MARGIN
  return (
    rect.top + rect.height >= -slack &&
    rect.top <= viewHeight + slack &&
    rect.left + rect.width >= -slack &&
    rect.left <= viewWidth + slack
  )
}

/** 规范化外部传入的矩形；非法返回 null */
export function normalizeRect(rect: MorphRect | null | undefined): MorphRect | null {
  if (!rect) return null
  const { left, top, width, height } = rect
  if (typeof left !== 'number' || typeof top !== 'number') return null
  if (!Number.isFinite(left) || !Number.isFinite(top)) return null
  if (typeof width !== 'number' || typeof height !== 'number') return null
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null
  if (width <= 0 || height <= 0) return null
  return { left, top, width, height }
}

/** 内层 img 的关键帧：沿 from → to 采样 IMAGE_KEYFRAMES 个点，每点算一次等比校正 */
export function buildImageKeyframes(
  from: MorphRect,
  to: MorphRect,
  anchor: MorphRect,
  options: { span?: number; samples?: number; firstTransform?: string | null } = {}
): Keyframe[] {
  const samples = Math.max(2, Math.round(options.samples ?? IMAGE_KEYFRAMES))
  const span = clamp(Number.isFinite(options.span) ? (options.span as number) : 1, 0, 1)
  const frames: Keyframe[] = []
  let last = ''
  for (let index = 0; index < samples; index += 1) {
    const t = index / (samples - 1)
    const transform =
      index === 0 && options.firstTransform
        ? options.firstTransform
        : frameTransform(lerpRect(from, to, t), anchor).image
    last = transform
    frames.push({ offset: t * span, transform })
  }
  // 末段淡出（fadeTail）时变换在 span 处到位，之后保持不动只淡 opacity
  if (span < 1) frames.push({ offset: 1, transform: last })
  return frames
}

/* ------------------------------------------------------------------ */
/* 环境判定                                                             */
/* ------------------------------------------------------------------ */

/** `prefers-reduced-motion: reduce` 命中 → 整段 morph 必须短路（可访问性硬要求） */
export function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches === true
    )
  } catch {
    return false
  }
}

/** 环境是否有 Web Animations API（jsdom / 老浏览器没有 → instant） */
export function supportsWebAnimations(): boolean {
  return (
    typeof HTMLElement !== 'undefined' &&
    typeof (HTMLElement.prototype as unknown as { animate?: unknown }).animate === 'function'
  )
}

/* ------------------------------------------------------------------ */
/* ghost 构建与清理                                                     */
/* ------------------------------------------------------------------ */

function createGhost(rect: MorphRect, imageSrc: string, options: MorphOptions): {
  ghost: HTMLDivElement
  img: HTMLImageElement
} {
  const ghost = document.createElement('div')
  ghost.className = GHOST_CLASS
  ghost.setAttribute(GHOST_ATTRIBUTE, '')
  ghost.setAttribute('aria-hidden', 'true')
  ghost.style.position = 'fixed'
  ghost.style.left = `${rect.left}px`
  ghost.style.top = `${rect.top}px`
  ghost.style.width = `${rect.width}px`
  ghost.style.height = `${rect.height}px`
  ghost.style.margin = '0'
  ghost.style.padding = '0'
  ghost.style.border = '0'
  ghost.style.overflow = 'hidden'
  ghost.style.pointerEvents = 'none'
  ghost.style.boxSizing = 'border-box'
  ghost.style.transformOrigin = '50% 50%'
  ghost.style.willChange = 'transform, opacity'
  ghost.style.contain = 'layout style paint'
  const radius = options.radius ?? GHOST_RADIUS
  ghost.style.borderRadius = typeof radius === 'number' ? `${radius}px` : radius

  const img = document.createElement('img')
  img.alt = ''
  // 属性 + IDL 属性都写：jsdom 不反射 decoding，而老浏览器只认其中之一
  img.setAttribute('decoding', 'sync')
  img.decoding = 'sync'
  img.referrerPolicy = 'no-referrer'
  img.draggable = false
  img.style.display = 'block'
  img.style.width = '100%'
  img.style.height = '100%'
  img.style.maxWidth = 'none'
  img.style.maxHeight = 'none'
  img.style.objectFit = 'cover'
  img.style.transformOrigin = '50% 50%'
  img.style.willChange = 'transform'
  img.src = imageSrc
  ghost.appendChild(img)
  return { ghost, img }
}

function safeCancel(animation: Animation | null | undefined): void {
  try {
    animation?.cancel?.()
  } catch {
    /* 已 idle / 已取消：忽略 */
  }
}

/** 取消当前飞行：cancel 两条动画 + 移除 ghost + 清兜底定时器（幂等） */
export function cancelMorph(): void {
  const flight = active
  if (!flight) return
  active = null
  if (flight.fallbackTimer !== null) {
    clearTimeout(flight.fallbackTimer)
    flight.fallbackTimer = null
  }
  safeCancel(flight.frameAnimation)
  safeCancel(flight.imageAnimation)
  flight.ghost.remove()
}

/**
 * 彻底清场：先取消当前飞行，再扫掉 DOM 里任何残留 ghost（HMR / 异常路径兜底）。
 * `MorphLayer` 卸载与单测 `afterEach` 用这个；`cancelMorph()` 只动本次飞行。
 */
export function cleanupMorph(): void {
  cancelMorph()
  if (typeof document === 'undefined') return
  const strays = document.querySelectorAll<HTMLElement>(`.${GHOST_CLASS},[${GHOST_ATTRIBUTE}]`)
  for (const node of Array.from(strays)) node.remove()
}

/** 是否正在飞行（有活着的 ghost） */
export function isMorphing(): boolean {
  return active !== null
}

/**
 * 活跃 ghost 数：取「模块登记的在飞 ghost」与「DOM 里残留的 ghost 节点」的较大值。
 * 泄漏探针（ui_check P7 / perf_check B12）直接断言它归零。
 */
export function activeGhostCount(): number {
  const tracked = active ? 1 : 0
  if (typeof document === 'undefined') return tracked
  const dom = document.querySelectorAll(`.${GHOST_CLASS},[${GHOST_ATTRIBUTE}]`).length
  return Math.max(tracked, dom)
}

/* ------------------------------------------------------------------ */
/* 主入口                                                               */
/* ------------------------------------------------------------------ */

function readProgress(animation: Animation | null | undefined): number {
  try {
    const progress = animation?.effect?.getComputedTiming?.().progress
    return typeof progress === 'number' && Number.isFinite(progress) ? clamp(progress, 0, 1) : 0
  } catch {
    return 0
  }
}

function readTransform(el: HTMLElement): string {
  try {
    const value = typeof getComputedStyle === 'function' ? getComputedStyle(el).transform : ''
    return value && value !== 'none' ? value : ''
  } catch {
    return ''
  }
}

function rectFromDom(el: HTMLElement): MorphRect | null {
  try {
    return normalizeRect(el.getBoundingClientRect())
  } catch {
    return null
  }
}

/**
 * 跑一次一镜到底。
 *
 * 返回值：`instant: true` = 整段短路，调用方**跳过动画**直接呈现（淡入即可）；
 *         `completed: true` = 正常落位，可给目标加 `is-landed` 脉冲。
 * 永不 reject（取消/超时都折成 `completed: false`）。
 */
export function runMorph(options: MorphOptions): Promise<MorphResult> {
  const direction: MorphDirection = options.direction ?? (options.reverse ? 'back' : 'forward')
  const back = direction === 'back'
  const requestedDuration =
    typeof options.duration === 'number' && Number.isFinite(options.duration) && options.duration > 0
      ? options.duration
      : back
        ? MORPH_DURATION_BACK
        : MORPH_DURATION
  const easing = options.easing ?? (back ? MORPH_EASING_BACK : MORPH_EASING)

  const shortCircuit = (reason: MorphInstantReason): Promise<MorphResult> => {
    // 参考站同样在这里先清旧 ghost：非飞行路径不能留下悬空的飞行物
    cancelMorph()
    return Promise.resolve({
      completed: false,
      instant: true,
      duration: requestedDuration,
      reused: false,
      reason
    })
  }

  if (prefersReducedMotion()) return shortCircuit('reduced-motion')
  if (typeof document === 'undefined') return shortCircuit('no-dom')
  if (!supportsWebAnimations()) return shortCircuit('no-animate')

  const imageSrc = typeof options.imageSrc === 'string' ? options.imageSrc.trim() : ''
  if (!imageSrc) return shortCircuit('invalid-src')

  const rawFrom = normalizeRect(options.fromRect)
  const rawTo = normalizeRect(options.toRect)
  const fromRect = rawFrom ? fitRect(rawFrom, options.fromAspect) : null
  const toRect = rawTo ? fitRect(rawTo, options.toAspect) : null
  if (!isFlyableRect(fromRect) || !isFlyableRect(toRect)) return shortCircuit('invalid-rect')

  const host = options.host ?? defaultHost()
  if (!host) return shortCircuit('no-dom')

  // 连点复用：同一张图、且明确允许复用时，接着飞已有 ghost
  const previous =
    options.continueActive !== false && active && active.imageSrc === imageSrc ? active : null

  let ghost: HTMLDivElement
  let img: HTMLImageElement
  let anchor: MorphRect
  let origin: MorphRect
  let imageStart = ''
  let duration = requestedDuration
  let reused = false

  if (previous) {
    reused = true
    ghost = previous.ghost
    img = previous.img
    anchor = previous.anchor
    duration = continuationDuration(requestedDuration, readProgress(previous.frameAnimation))
    // 先读「中断瞬间」的渲染矩形与 img 的当前变换，再取消旧动画（否则会跳回 anchor）
    origin = rectFromDom(ghost) ?? anchor
    imageStart = readTransform(img)
    if (previous.fallbackTimer !== null) {
      clearTimeout(previous.fallbackTimer)
      previous.fallbackTimer = null
    }
    safeCancel(previous.frameAnimation)
    safeCancel(previous.imageAnimation)
  } else {
    cancelMorph()
    anchor = back ? fromRect : toRect
    const created = createGhost(anchor, imageSrc, options)
    ghost = created.ghost
    img = created.img
    host.appendChild(ghost)
    // 新建：ghost 盒子钉在 anchor 上，但首帧要把它变换回「起始矩形」
    origin = { ...fromRect }
  }

  const fadeTail = options.fadeTail === true
  const span = fadeTail ? 0.8 : 1
  const startFrame = frameTransform(origin, anchor).frame
  const endFrame = frameTransform(toRect, anchor).frame
  const ghostFrames: Keyframe[] = fadeTail
    ? [
        { transform: startFrame, opacity: 1 },
        { transform: endFrame, opacity: 0.92, offset: span },
        { transform: endFrame, opacity: 0 }
      ]
    : [
        { transform: startFrame, opacity: 1 },
        { transform: endFrame, opacity: 1 }
      ]
  const imageFrames = buildImageKeyframes(origin, toRect, anchor, {
    span,
    firstTransform: imageStart || null
  })
  const timing: KeyframeAnimationOptions = { duration, easing, fill: 'both' }

  let frameAnimation: Animation
  let imageAnimation: Animation
  try {
    frameAnimation = ghost.animate(ghostFrames, timing)
    imageAnimation = img.animate(imageFrames, timing)
  } catch {
    // WAAPI 抛错（非法关键帧 / 元素不可动画）→ 清场并短路，绝不让 ghost 卡在屏幕上
    cleanupMorph()
    return Promise.resolve({
      completed: false,
      instant: true,
      duration,
      reused,
      reason: 'no-animate'
    })
  }

  // 只 await 外层动画；img 动画的 finished 必须吞掉拒绝（cancel 时它是 rejected promise）
  if (imageAnimation?.finished && typeof imageAnimation.finished.catch === 'function') {
    imageAnimation.finished.catch(() => undefined)
  }

  let resolveResult: (result: MorphResult) => void = () => undefined
  const result = new Promise<MorphResult>((resolve) => {
    resolveResult = resolve
  })

  const flight: ActiveFlight = {
    ghost,
    img,
    anchor,
    frameAnimation,
    imageAnimation,
    duration,
    imageSrc,
    host,
    fallbackTimer: null
  }
  active = flight

  let settled = false
  const settle = (completed: boolean, reason?: MorphInstantReason): void => {
    if (settled) return
    settled = true
    if (flight.fallbackTimer !== null) {
      clearTimeout(flight.fallbackTimer)
      flight.fallbackTimer = null
    }
    if (active === flight) {
      // 仍是当前飞行 → 由自己收尾：cancel 两条动画（`fill: both` 不清会残留在 getAnimations()）+ 移除 ghost
      active = null
      safeCancel(flight.frameAnimation)
      safeCancel(flight.imageAnimation)
      flight.ghost.remove()
    }
    resolveResult({ completed, instant: false, duration, reused, reason })
  }

  // 兜底：`finished` 永不 resolve（页面后台化 / 句柄被吞）时也要把 ghost 与动画清掉并结束 Promise
  flight.fallbackTimer = setTimeout(() => settle(false, 'timeout'), duration + FALLBACK_GRACE)

  frameAnimation.finished.then(
    () => settle(true),
    () => settle(false, 'cancelled')
  )

  return result
}

/**
 * 位置参数别名（对齐 10-design §2.2 的 `fly(fromRect, toRect, { back })` 写法）。
 * 新代码统一用 `runMorph({...})`；这里只是让旧的签名猜测不至于踩空。
 */
export function fly(
  fromRect: MorphRect,
  toRect: MorphRect,
  options: Omit<MorphOptions, 'fromRect' | 'toRect'> & { back?: boolean }
): Promise<MorphResult> {
  const { back, ...rest } = options
  return runMorph({
    ...rest,
    fromRect,
    toRect,
    direction: rest.direction ?? (back ? 'back' : 'forward')
  })
}
