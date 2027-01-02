import { defineStore } from 'pinia'
import { computed, ref, shallowRef } from 'vue'

/**
 * 等级 XP 与称号（参考站功能 #11 / 计划 §2.7）
 *
 * 规则（参考站同款）：
 *   level = 1 + floor(xp / 40)，上限 60
 *   6 档称号：见习旅行者(1) / 进阶旅行者(5) / 精英探索者(12) / 王牌探索者(25) / 传奇漫游者(40) / 星海旅人(60)
 *   浏览帖子 +1，收藏 +3；同一帖子只计一次；每日有封顶（防刷）
 *
 * 持久化用**独立键** cosgallery:xp:v1 —— 绝不写进 cosgallery:settings：
 *   设置页 save() 是整包覆盖写入，塞进去会被静默冲掉（计划 §5.2 / 裁决 R7）。
 *
 * 导出约定：纯函数（levelForXp / titleForLevel / levelProgress / sanitize* / parse* / serialize*）
 * 全都不依赖 Pinia，单测与组件都能直接用；store 只负责状态、去重、每日上限与落盘。
 */

/** 持久化键：独立于 settings，带版本后缀 */
export const XP_STORAGE_KEY = 'cosgallery:xp:v1'

/** 持久化体版本号 */
export const XP_VERSION = 1

/** 每一级所需 XP */
export const XP_PER_LEVEL = 40

/** 等级上限 */
export const MAX_LEVEL = 60

/** 满级对应 XP 总量（2360）：再攒也不再涨 */
export const MAX_XP = (MAX_LEVEL - 1) * XP_PER_LEVEL

/** 单次计分的事件类型 */
export type XpKind = 'view' | 'favorite'

/** 单次分值：浏览帖子 +1、收藏 +3（取消收藏不扣分，见下方说明） */
export const XP_AWARD: Readonly<Record<XpKind, number>> = {
  view: 1,
  favorite: 3
}

/** 每日最多获得的 XP（防刷上限；到顶后当日不再计分，次日零点自动重置） */
export const DAILY_XP_CAP = 120

/** 去重集合上限：只留最近计分的帖子 id，避免 localStorage 被无限写大 */
export const SEEN_MAX = 800

/** 称号档位：level 达到该值即启用对应称号 */
export interface TitleTier {
  level: number
  title: string
}

export const TITLE_TIERS: readonly TitleTier[] = [
  { level: 1, title: '见习旅行者' },
  { level: 5, title: '进阶旅行者' },
  { level: 12, title: '精英探索者' },
  { level: 25, title: '王牌探索者' },
  { level: 40, title: '传奇漫游者' },
  { level: 60, title: '星海旅人' }
]

/** XP 状态（不含版本号）：内存态与持久化体同构，方便整包读写 */
export interface XpState {
  /** 累计 XP（已按 0 ~ MAX_XP 钳制） */
  xp: number
  /** 已计分过的帖子 id（跨会话去重；封顶 SEEN_MAX，保留最近的） */
  seen: string[]
  /** 当日已获得的 XP（按本地日期切天） */
  daily: { date: string; xp: number }
  /** 上次计分的时间戳（ms），仅用于排查与调试 */
  updatedAt: number
}

/** 写进 localStorage 的形状：v 是版本号（计划 §2.7 的 {v, xp, updatedAt} 再加上去重与每日计数） */
export interface PersistedXp extends XpState {
  v: number
}

/** 空状态（每次返回独立副本，避免共用引用被改） */
export function defaultXpState(): XpState {
  return { xp: 0, seen: [], daily: { date: '', xp: 0 }, updatedAt: 0 }
}

/** XP 钳制：非有限数 / 负数 → 0，小数向下取整，超过满级 → MAX_XP */
export function clampXp(xp: number): number {
  if (typeof xp !== 'number' || !Number.isFinite(xp)) return 0
  return Math.min(MAX_XP, Math.max(0, Math.floor(xp)))
}

/** XP → 等级（1 ~ 60）：level = 1 + floor(xp / 40)，封顶 60 */
export function levelForXp(xp: number): number {
  return Math.min(MAX_LEVEL, Math.max(1, 1 + Math.floor(clampXp(xp) / XP_PER_LEVEL)))
}

/** 等级 → 进入该等级所需的最低 XP（level=1 → 0，level=60 → 2360） */
export function xpForLevel(level: number): number {
  const lv = Math.min(MAX_LEVEL, Math.max(1, Math.floor(Number.isFinite(level) ? level : 1)))
  return (lv - 1) * XP_PER_LEVEL
}

/** 等级 → 称号（取不超过该等级的最高档） */
export function titleForLevel(level: number): string {
  const lv = Math.min(MAX_LEVEL, Math.max(1, Math.floor(Number.isFinite(level) ? level : 1)))
  let title = TITLE_TIERS[0].title
  for (const tier of TITLE_TIERS) {
    if (lv >= tier.level) title = tier.title
  }
  return title
}

/** XP → 称号（level 与称号一起算，供组件直接展示） */
export function titleForXp(xp: number): string {
  return titleForLevel(levelForXp(xp))
}

/** 等级进度快照：给进度条与 aria 属性用的完整信息 */
export interface LevelProgress {
  /** 钳制后的 XP */
  xp: number
  /** 当前等级 1 ~ 60 */
  level: number
  /** 当前称号 */
  title: string
  /** 当前等级内已积累的 XP（0 ~ 39） */
  into: number
  /** 升到下一级还差多少 XP；已满级为 0 */
  remaining: number
  /** 当前等级进度 0 ~ 1（已满级恒为 1） */
  ratio: number
  /** 进度百分比 0 ~ 100 整数（已满级 100） */
  percent: number
  /** 是否已满级 */
  isMax: boolean
}

/** 纯函数：由 XP 算等级 / 称号 / 当前等级进度（不读 store，便于单测与跨组件复用） */
export function levelProgress(xp: number): LevelProgress {
  const safe = clampXp(xp)
  const level = levelForXp(safe)
  const isMax = level >= MAX_LEVEL
  const base = xpForLevel(level)
  const into = isMax ? XP_PER_LEVEL : Math.min(XP_PER_LEVEL, safe - base)
  const ratio = isMax ? 1 : into / XP_PER_LEVEL
  return {
    xp: safe,
    level,
    title: titleForLevel(level),
    into,
    remaining: isMax ? 0 : XP_PER_LEVEL - into,
    ratio,
    percent: Math.round(ratio * 100),
    isMax
  }
}

/** 本地日期键 YYYY-MM-DD：每日上限按**本地**日期切天，不用 UTC 避免跨时区零点错位 */
export function dayKey(now: number = Date.now()): string {
  const date = new Date(now)
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** 帖子 id 归一化：数字转字符串、去首尾空白；空值返回 ''（该帖不计分） */
export function normalizePostId(postId: string | number | null | undefined): string {
  if (typeof postId === 'number') return Number.isFinite(postId) ? String(postId) : ''
  if (typeof postId !== 'string') return ''
  return postId.trim()
}

/** 去重集合清洗：只收字符串、去空、去重，超长时保留**最近**的 SEEN_MAX 条 */
export function sanitizeSeen(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string' && typeof item !== 'number') continue
    const id = normalizePostId(item)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out.length > SEEN_MAX ? out.slice(out.length - SEEN_MAX) : out
}

/** 每日计数清洗：日期只留前 10 位（YYYY-MM-DD），xp 钳制在 0 ~ DAILY_XP_CAP */
export function sanitizeDaily(raw: unknown): { date: string; xp: number } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { date: '', xp: 0 }
  const value = raw as Record<string, unknown>
  const date = typeof value.date === 'string' ? value.date.replace(/[^0-9-]/g, '').slice(0, 10) : ''
  const rawXp = typeof value.xp === 'number' && Number.isFinite(value.xp) ? Math.floor(value.xp) : 0
  return { date, xp: Math.min(DAILY_XP_CAP, Math.max(0, rawXp)) }
}

/** 白名单清洗：坏字段一律回落默认值（xp 坏 → 0），多余字段丢弃 */
export function sanitizeXpState(raw: unknown): XpState {
  const next = defaultXpState()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return next
  const value = raw as Record<string, unknown>
  next.xp = clampXp(typeof value.xp === 'number' ? value.xp : 0)
  next.seen = sanitizeSeen(value.seen)
  next.daily = sanitizeDaily(value.daily)
  next.updatedAt =
    typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? Math.max(0, Math.floor(value.updatedAt)) : 0
  return next
}

/**
 * 原始字符串 → XP 状态。坏 JSON / 非对象 / 未知版本号（v 缺失按 v1）一律回落空状态（xp=0）。
 * 版本号高于当前（未来的格式）不猜，直接回落 —— 宁可显示 1 级，也不把别人的数据读错。
 */
export function parseXpState(raw: string | null | undefined): XpState {
  if (!raw) return defaultXpState()
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaultXpState()
    const version = (parsed as Record<string, unknown>).v
    const normalized = typeof version === 'number' && Number.isFinite(version) ? version : XP_VERSION
    if (Math.floor(normalized) !== XP_VERSION) return defaultXpState()
    return sanitizeXpState(parsed)
  } catch {
    /* 坏 JSON：回落空状态，不抛错 */
    return defaultXpState()
  }
}

/** XP 状态 → 写进 localStorage 的字符串（带 v 版本号，字段全部过一遍清洗） */
export function serializeXpState(state: XpState): string {
  const payload: PersistedXp = {
    v: XP_VERSION,
    xp: clampXp(state.xp),
    seen: sanitizeSeen(state.seen),
    daily: sanitizeDaily(state.daily),
    updatedAt: state.updatedAt
  }
  return JSON.stringify(payload)
}

function readStorage(): XpState {
  let state: XpState
  try {
    state = parseXpState(window.localStorage.getItem(XP_STORAGE_KEY))
  } catch {
    /* localStorage 不可用（隐私模式 / 被禁用）时退回空状态 */
    return { ...defaultXpState(), daily: { date: dayKey(), xp: 0 } }
  }
  /* 跨天后读取时当日计数归零（不立刻写回，等下次计分再落盘，避免只读就写存储） */
  if (state.daily.date !== dayKey()) return { ...state, daily: { date: dayKey(), xp: 0 } }
  return state
}

export const useProfileStore = defineStore('profile', () => {
  const initial = readStorage()

  const xp = ref(initial.xp)
  /** 去重表只做判重与落盘，没有 UI 绑定它 → 用 shallowRef 避免上 Proxy 拖慢每次计分 */
  const seen = shallowRef<string[]>(initial.seen)
  const dailyDate = ref(initial.daily.date)
  const dailyXp = ref(initial.daily.xp)
  const updatedAt = ref(initial.updatedAt)
  /** 内存去重集合：与 seen 同步，避免每次判重都线性扫数组 */
  const seenSet = new Set(initial.seen)

  /** 包一层防止 Set 与 ref 脱节（外部只走这里改） */
  function trackSeen(id: string): void {
    if (seenSet.has(id)) return
    seenSet.add(id)
    seen.value.push(id)
    if (seen.value.length > SEEN_MAX) {
      const dropped = seen.value.shift()
      if (dropped !== undefined) seenSet.delete(dropped)
    }
  }

  /** 当前等级 1 ~ 60 */
  const level = computed(() => levelForXp(xp.value))
  /** 当前称号 */
  const levelTitle = computed(() => titleForLevel(level.value))
  /** 完整进度快照（等级 / 称号 / 进度百分比） */
  const progress = computed<LevelProgress>(() => levelProgress(xp.value))
  /** 进度百分比 0 ~ 100（已满级恒为 100） */
  const xpPercent = computed(() => progress.value.percent)
  /** 是否已满级 */
  const isMaxLevel = computed(() => progress.value.isMax)
  /** 当日已获得的 XP（跨天视为 0） */
  const dailyEarned = computed(() => (dailyDate.value === dayKey() ? dailyXp.value : 0))
  /** 当日还能再获得多少 XP */
  const dailyRemaining = computed(() => Math.max(0, DAILY_XP_CAP - dailyEarned.value))

  function persist(): boolean {
    try {
      window.localStorage.setItem(
        XP_STORAGE_KEY,
        serializeXpState({
          xp: xp.value,
          seen: seen.value,
          daily: { date: dailyDate.value, xp: dailyXp.value },
          updatedAt: updatedAt.value
        })
      )
      return true
    } catch {
      /* localStorage 不可用：降级为内存态，返回 false 由调用方决定是否提示 */
      return false
    }
  }

  /** 跨天则把当日计数归零（每次计分前调用） */
  function syncDaily(now: number): void {
    const key = dayKey(now)
    if (dailyDate.value !== key) {
      dailyDate.value = key
      dailyXp.value = 0
    }
  }

  /**
   * 计分核心：同一帖子只计一次（seen 去重）、受每日上限与满级钳制。
   * 返回 true 表示 XP 确实增长了（调用方可用它决定要不要弹提示）。
   * 一个字都没加上（重复帖 / 当日封顶 / 已满级 / 空 id）→ 返回 false，且**不占用去重名额**。
   */
  function award(kind: XpKind, postId: string | number, now: number = Date.now()): boolean {
    const delta = XP_AWARD[kind] ?? 0
    if (delta <= 0) return false
    const id = normalizePostId(postId)
    if (!id) return false
    if (seenSet.has(id)) return false
    if (xp.value >= MAX_XP) return false

    syncDaily(now)
    const remaining = DAILY_XP_CAP - dailyXp.value
    if (remaining <= 0) return false

    const granted = Math.min(delta, remaining, MAX_XP - xp.value)
    if (granted <= 0) return false

    xp.value += granted
    dailyXp.value += granted
    updatedAt.value = now
    trackSeen(id)
    persist()
    return true
  }

  /** 浏览一帖 +1（同一 post 全局只计一次） */
  function awardView(postId: string | number, now: number = Date.now()): boolean {
    return award('view', postId, now)
  }

  /**
   * 收藏一帖 +3。取消收藏**不扣分**（手工在收藏页反复开关不该清零进度）；
   * 同一帖子再次收藏因 seen 去重也不会重复加分 —— 两端都靠 dedupe 兜底。
   */
  function awardFavorite(postId: string | number, now: number = Date.now()): boolean {
    return award('favorite', postId, now)
  }

  /** 该帖子是否已计过分（详情打开 / 收藏前可先用它判断要不要走 award） */
  function hasSeen(postId: string | number): boolean {
    const id = normalizePostId(postId)
    return !!id && seenSet.has(id)
  }

  /** 清空 XP 与去重记录（设置页的「重置等级」等入口自行做二次确认后再调） */
  function resetXp(): boolean {
    xp.value = 0
    seen.value = []
    seenSet.clear()
    dailyXp.value = 0
    dailyDate.value = dayKey()
    updatedAt.value = 0
    return persist()
  }

  return {
    xp,
    seen,
    updatedAt,
    level,
    levelTitle,
    progress,
    xpPercent,
    isMaxLevel,
    dailyEarned,
    dailyRemaining,
    award,
    awardView,
    awardFavorite,
    hasSeen,
    resetXp,
    persist
  }
})
