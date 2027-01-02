/**
 * 分组挂载（IntersectionObserver）的纯逻辑。
 *
 * 滚动容器固定为 `.scroll-area`（D2 已拍板：保持单一滚动容器，不改回 window 滚动），
 * IO 的 root 就是它；rootMargin 上下各 1000px，进入即挂载整组，离开即卸载并留占位。
 */

/** IO 的 rootMargin：上下各预挂载 1000px */
export const REVEAL_ROOT_MARGIN = '1000px 0px'
/** 预挂载带单侧高度（px），与 rootMargin 保持一致 */
export const REVEAL_OVERSCAN = 1000

/** 一条 IO 回调结果折叠后的形状 */
export interface RevealEntry {
  key: string
  isIntersecting: boolean
}

export interface RevealObserverOptions extends IntersectionObserverInit {
  root: Element | null
}

/** 构造 IO 选项（root 传 `.scroll-area`；无容器时传 null = 视口） */
export function revealObserverOptions(
  root: Element | null = null,
  rootMargin: string = REVEAL_ROOT_MARGIN
): RevealObserverOptions {
  return { root, rootMargin, threshold: 0 }
}

/**
 * 把 IO 回调结果折叠进当前挂载集合：
 *   进入 → 挂载；离开 → 卸载（unmountOnLeave 默认 true，窗口化开启时才需要；关闭窗口化时靠调用方忽略卸载）。
 * 返回**新集合**（不原地改入参，方便 Vue 的浅层响应式替换）。
 */
export function applyRevealEntries(
  current: ReadonlySet<string>,
  entries: readonly RevealEntry[],
  options: { unmountOnLeave?: boolean } = {}
): Set<string> {
  const next = new Set(current)
  const unmount = options.unmountOnLeave !== false
  for (const entry of entries) {
    if (!entry.key) continue
    if (entry.isIntersecting) next.add(entry.key)
    else if (unmount) next.delete(entry.key)
  }
  return next
}

/** 未挂载占位块的内联样式（高度取整，避免亚像素抖动） */
export function placeholderStyle(height: number): { height: string } {
  return { height: `${Math.max(0, Math.round(Number.isFinite(height) ? height : 0))}px` }
}

/** 未挂载区对辅助技术隐藏（Tab 也进不去，与"未挂载"的真实语义一致） */
export function placeholderAttrs(mounted: boolean): { 'aria-hidden'?: 'true' } {
  return mounted ? {} : { 'aria-hidden': 'true' }
}

/** 无 IntersectionObserver 的环境（SSR / 老浏览器 / 单测）→ 全量挂载 */
export function supportsIntersectionObserver(): boolean {
  return typeof IntersectionObserver !== 'undefined'
}
