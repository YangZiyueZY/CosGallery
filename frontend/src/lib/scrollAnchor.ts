/**
 * 滚动锚点：重排（筛选 / 排序 / 切源 / 分页 / 窗口卸载）前后保持视觉位置。
 *
 * 纯数学部分（pickAnchor / resolveRestoreTop）可在 node 单测；
 * DOM 部分（anchorFromDom / restoreFromDom）只读矩形 + 写 scrollTop，**一律 instant**
 * （不要 smooth：复位动画会让用户看到"被弹飞"）。
 *
 * 锚点元素约定：优先 `data-mkey`（useMasonry 的列卡片包装层），其次 `data-post`（PostCard 自带）。
 */

/** 锚点元素选择器 */
export const ANCHOR_SELECTOR = '[data-mkey],[data-post]'

/** 候选：一张已挂载卡片相对滚动容器顶部的距离（可负 = 已滚出上方） */
export interface AnchorCandidate {
  key: string
  top: number
}

/** 锚点快照 */
export interface ScrollAnchor {
  key: string
  /** 取锚点时，该卡相对滚动容器顶部的距离（一屏内第一张可见卡通常为小正数） */
  topOffset: number
  /** 取锚点时的 scrollTop（诊断用，不参与复位计算） */
  scrollTop: number
}

/**
 * 取锚点：第一个 top >= rootTop 的候选；全都滚出上方时退回最后一个（最接近视口顶部）。
 * rootTop 一般是 0（容器顶部坐标）。
 */
export function pickAnchor(candidates: readonly AnchorCandidate[], rootTop = 0): AnchorCandidate | null {
  if (!candidates.length) return null
  for (const candidate of candidates) {
    if (candidate.top >= rootTop) return candidate
  }
  return candidates[candidates.length - 1] ?? null
}

/**
 * 复位后的 scrollTop：让锚点卡重新回到取锚点时的相对位置。
 *   next = currentScrollTop + (currentTopOffset - anchorTopOffset)
 * 结果不小于 0。
 */
export function resolveRestoreTop(
  currentScrollTop: number,
  currentTopOffset: number,
  anchorTopOffset: number
): number {
  const current = Number.isFinite(currentScrollTop) ? currentScrollTop : 0
  const offsetNow = Number.isFinite(currentTopOffset) ? currentTopOffset : 0
  const offsetBefore = Number.isFinite(anchorTopOffset) ? anchorTopOffset : 0
  return Math.max(0, current + (offsetNow - offsetBefore))
}

function escapeAttrValue(value: string): string {
  return value.replace(/["\\]/g, '\\$&')
}

/** 在滚动容器内按 key 找锚点元素 */
export function findAnchorEl(scroller: HTMLElement, key: string): HTMLElement | null {
  if (!key) return null
  const escaped = escapeAttrValue(key)
  return (
    scroller.querySelector<HTMLElement>(`[data-mkey="${escaped}"]`) ??
    scroller.querySelector<HTMLElement>(`[data-post="${escaped}"]`)
  )
}

/** 读当前滚动容器里第一个可见卡的锚点（无候选 / 无容器返回 null） */
export function anchorFromDom(scroller: HTMLElement | null | undefined, selector = ANCHOR_SELECTOR): ScrollAnchor | null {
  if (!scroller) return null
  const rootRect = scroller.getBoundingClientRect()
  const nodes = Array.from(scroller.querySelectorAll<HTMLElement>(selector))
  const candidates: AnchorCandidate[] = []
  for (const node of nodes) {
    const key = node.getAttribute('data-mkey') ?? node.getAttribute('data-post') ?? ''
    if (!key) continue
    candidates.push({ key, top: node.getBoundingClientRect().top - rootRect.top })
  }
  const picked = pickAnchor(candidates, 0)
  if (!picked) return null
  return { key: picked.key, topOffset: picked.top, scrollTop: scroller.scrollTop }
}

/** 写 scrollTop：优先 scrollTo({behavior:'instant'})，不可用时退回直接赋值 */
export function scrollToInstant(scroller: HTMLElement, top: number): void {
  const next = Number.isFinite(top) ? Math.max(0, top) : 0
  if (typeof scroller.scrollTo === 'function') {
    try {
      scroller.scrollTo({ top: next, left: scroller.scrollLeft ?? 0, behavior: 'instant' })
      return
    } catch {
      /* 老环境不认 behavior: 'instant' → 落到直接赋值 */
    }
  }
  scroller.scrollTop = next
}

/**
 * 复位锚点：把锚点卡拉回取锚点时的相对位置。
 * 锚点元素已被卸载（窗口化丢弃 / 数据变了）时返回 false，调用方保持现状即可。
 */
export function restoreFromDom(scroller: HTMLElement | null | undefined, anchor: ScrollAnchor | null): boolean {
  if (!scroller || !anchor) return false
  const el = findAnchorEl(scroller, anchor.key)
  if (!el) return false
  const rootRect = scroller.getBoundingClientRect()
  const currentTopOffset = el.getBoundingClientRect().top - rootRect.top
  const current = scroller.scrollTop
  const next = resolveRestoreTop(current, currentTopOffset, anchor.topOffset)
  // 位置没变就不写 scrollTop：每次写入都会同步触发一次滚动层更新
  // （实测 ScrollableArea::SetScrollOffset → ScrollLayer 单次 70–120ms 主线程阻塞），
  // 而高度回填绝大多数时候并不改变锚点的位置。
  if (Math.abs(next - current) < 0.5) return true
  scrollToInstant(scroller, next)
  return true
}
