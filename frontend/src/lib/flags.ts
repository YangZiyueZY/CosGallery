/**
 * 特性开关（feature flag）。
 *
 * 与偏好键 `cosgallery:settings` **完全分开**（不动偏好存储），三种来源按优先级覆盖：
 *   默认值（见 `FLAG_DEFAULTS`：只有 `perfOverlay` 默认关闭，其余默认开启）
 *   < localStorage `cosgallery:flags` < URL 查询串 `?flags=`
 *
 * 关闭示例：
 *   - `localStorage.setItem('cosgallery:flags', '{"windowedMasonry": false}')`
 *   - `?flags=-windowedMasonry` / `?flags=morph=0` / `?flags=none`（全关）/ `?flags=all`（全开）
 *
 * `perfOverlay` 默认关闭（本地诊断工具，不给普通用户看），开启方式二选一：
 *   - `?flags=perfOverlay` / `?flags=all` / localStorage `{"perfOverlay": true}`
 *   - `?perf=1`（不走开关表的快捷开关，见 `lib/perfOverlay.ts` 的 `perfOverlayEnabled()`）
 *
 * 用于灰度与一键回滚旧路径：开关为 false 时调用方走改造前的实现。
 */

/** localStorage 键（独立于 cosgallery:settings） */
export const FLAGS_KEY = 'cosgallery:flags'

/** URL 查询串参数名 */
export const FLAGS_QUERY_KEY = 'flags'

/** 开关表：名称 → 默认值；新增开关只改这张表即可 */
export const FLAG_DEFAULTS = {
  /** 窗口化瀑布流（列分片 + 分组挂载）；false 回退到现有行优先 Grid */
  windowedMasonry: true,
  /** 卡片 → 详情共享元素一镜到底（WAAPI FLIP）；false 跳过飞行，直接 160ms 纯淡入 */
  morph: true,
  /** 本地性能悬浮层（帧率 / 长任务 / LCP / CLS / 资源字节 / 路由）：默认**关闭**，诊断时才开 */
  perfOverlay: false,
  /** 详情浮层改双栏/抽屉布局（阶段 2）；false 时移动端不提供抽屉入口，信息栏常驻可滚 */
  detailDrawer: true
} as const satisfies Record<string, boolean>

export type FlagName = keyof typeof FLAG_DEFAULTS

/** 完整的开关快照（每项都是布尔） */
export type FeatureFlags = { [K in FlagName]: boolean }

/** 部分覆盖（localStorage / URL 解析结果） */
export type FlagOverrides = Partial<FeatureFlags>

export const FLAG_NAMES = Object.keys(FLAG_DEFAULTS) as FlagName[]

function isFlagName(value: string): value is FlagName {
  return Object.prototype.hasOwnProperty.call(FLAG_DEFAULTS, value)
}

/** 默认值副本（调用方可安全修改） */
export function defaultFlags(): FeatureFlags {
  return { ...FLAG_DEFAULTS } as FeatureFlags
}

const FALSY = new Set(['0', 'false', 'off', 'no', 'n', 'disable', 'disabled'])
const TRUTHY = new Set(['1', 'true', 'on', 'yes', 'y', 'enable', 'enabled'])

/**
 * 解析 URL 查询串里的 `flags` 值（逗号或空白分隔，后者覆盖前者）：
 *   - `all` / `*` → 全开；`none` / `off` → 全关
 *   - `name` → 开；`-name` / `!name` → 关；`name=0|off|false` / `name=1|on|true`
 *   未知名字与无法判定的写法一律忽略。
 */
export function parseFlagsQuery(raw: string | null | undefined): FlagOverrides {
  const out: FlagOverrides = {}
  if (typeof raw !== 'string') return out
  for (const token of raw.split(/[,\s]+/)) {
    const item = token.trim()
    if (!item) continue
    const lower = item.toLowerCase()
    if (lower === 'all' || lower === '*') {
      for (const name of FLAG_NAMES) out[name] = true
      continue
    }
    if (lower === 'none' || lower === 'off') {
      for (const name of FLAG_NAMES) out[name] = false
      continue
    }
    const eq = item.indexOf('=')
    let name = eq >= 0 ? item.slice(0, eq) : item
    const value = eq >= 0 ? item.slice(eq + 1).toLowerCase() : ''
    let on: boolean | null = null
    if (eq < 0) {
      if (name.startsWith('-') || name.startsWith('!')) {
        name = name.slice(1)
        on = false
      } else {
        on = true
      }
    } else if (FALSY.has(value)) {
      on = false
    } else if (TRUTHY.has(value)) {
      on = true
    }
    if (on === null || !isFlagName(name)) continue
    out[name] = on
  }
  return out
}

/** 解析 localStorage 里的 JSON；只接受布尔值，坏数据 / 未知开关忽略 */
export function parseFlagsStorage(raw: string | null | undefined): FlagOverrides {
  const out: FlagOverrides = {}
  if (typeof raw !== 'string' || !raw.trim()) return out
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return out
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'boolean' || !isFlagName(name)) continue
    out[name] = value
  }
  return out
}

/** 合并：低优先级在前（默认值 ← localStorage ← URL） */
export function mergeFlags(...layers: FlagOverrides[]): FeatureFlags {
  const out = defaultFlags()
  for (const layer of layers) {
    for (const name of FLAG_NAMES) {
      const value = layer[name]
      if (typeof value === 'boolean') out[name] = value
    }
  }
  return out
}

function readStorageRaw(): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null
    return window.localStorage.getItem(FLAGS_KEY)
  } catch {
    /* 隐私模式 / localStorage 被禁用：退化为默认值 */
    return null
  }
}

function readQueryRaw(): string {
  try {
    if (typeof window === 'undefined' || !window.location) return ''
    return new URLSearchParams(window.location.search).get(FLAGS_QUERY_KEY) ?? ''
  } catch {
    return ''
  }
}

let snapshot: FeatureFlags | null = null
let snapshotKey = ''

/** 清掉缓存（单测与 HMR 用；正常调用不必理会） */
export function resetFlagsCache(): void {
  snapshot = null
  snapshotKey = ''
}

/**
 * 读取当前生效的开关快照。
 * 结果按「原始存储串 + 查询串」缓存，源没变就不重新解析。
 */
export function readFlags(): FeatureFlags {
  const storageRaw = readStorageRaw() ?? ''
  const queryRaw = readQueryRaw()
  const key = storageRaw + '\u0000' + queryRaw
  if (snapshot && key === snapshotKey) return snapshot
  snapshot = mergeFlags(parseFlagsStorage(storageRaw), parseFlagsQuery(queryRaw))
  snapshotKey = key
  return snapshot
}

/** 单个开关 */
export function flag(name: FlagName): boolean {
  return readFlags()[name]
}
