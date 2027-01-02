import type { AuthorSummary, PostCopyright } from '@/api'

/**
 * 内容治理纯函数（T3-3）：隐藏 AI / 屏蔽作者 / 转载授权三态。
 *
 * 总原则「宁漏杀不错杀」：B 档新字段（is_ai / copyright / author_info）在灰度期可能整体缺失，
 * 缺失一律算「未知」，绝不当成命中：
 *   - AI 判定：只有 `is_ai === true` 才算 AI；缺失 / null / 其它值都按非 AI 处理；
 *   - 作者屏蔽：同时比对 `author`（昵称字符串）、`author_info.nickname`、`author_info.uid`，
 *     双方都做「去空白 + 小写」归一化后精确比对（不做模糊匹配）；
 *   - 转载授权三态：`republish_authorization === 1` → restricted（仅浏览、禁用保存原图）；
 *     字段缺失 / null → unknown（授权未知，默认允许保存）；其余数值 → allowed。
 *
 * 本文件不依赖 Vue / store / DOM，可在 node 环境直接单测。
 */

/** 转载授权三态；只有 restricted 才禁止保存原图 */
export type LicenseState = 'allowed' | 'restricted' | 'unknown'

/** 参与治理判定的最小字段集：FeedImage / FeedPost / PostDetailResponse 都结构兼容 */
export interface GovernanceFields {
  author?: string | null
  author_info?: AuthorSummary | null
  copyright?: PostCopyright | null
  is_ai?: boolean | null
}

/** 过滤开关快照：hideAi + 已归一化的屏蔽作者索引 */
export interface GovernanceOptions {
  /** 隐藏带 AI 标记的作品（is_ai === true） */
  hideAi: boolean
  /** 屏蔽作者索引：元素已去空白 + 小写 */
  blocked: ReadonlySet<string>
}

/** 条目被治理规则隐藏的原因（作者优先于 AI，与计划 §2.9 的谓词顺序一致） */
export type GovernanceHiddenReason = 'author' | 'ai' | ''

/** 作者标识归一化：去空白（含全角空格之外的常规空白）+ 小写；空值一律空串 */
export function normalizeAuthorKey(raw: unknown): string {
  if (raw === null || raw === undefined) return ''
  return String(raw).replace(/\s+/g, '').toLowerCase()
}

/** 设置里的屏蔽名单 → 归一化索引（空串丢弃；重复项天然合并） */
export function buildBlockedAuthorIndex(
  names: readonly unknown[] | null | undefined
): Set<string> {
  const index = new Set<string>()
  if (!Array.isArray(names)) return index
  for (const name of names) {
    const key = normalizeAuthorKey(name)
    if (key) index.add(key)
  }
  return index
}

/** 是否带 AI 标记：只认严格 `=== true`，缺失 / null / 其他一律「非 AI」 */
export function isAiMarked(item: GovernanceFields | null | undefined): boolean {
  return item?.is_ai === true
}

/** 单个对象上的作者标识（昵称字符串 + 作者档案昵称 + uid），已归一化去重 */
export function authorKeysOf(item: GovernanceFields | null | undefined): string[] {
  if (!item || typeof item !== 'object') return []
  const keys: string[] = []
  const candidates: unknown[] = [item.author, item.author_info?.nickname, item.author_info?.uid]
  for (const raw of candidates) {
    const key = normalizeAuthorKey(raw)
    if (key && !keys.includes(key)) keys.push(key)
  }
  return keys
}

/**
 * 作者是否被屏蔽。`blocked` 可传预构建的索引（推荐，热路径复用），也可直接传原始名单数组。
 * 比对覆盖 author 昵称字符串、author_info.nickname 与 author_info.uid（uid 数字也会转字符串比对）。
 */
export function isAuthorBlocked(
  item: GovernanceFields | null | undefined,
  blocked: ReadonlySet<string> | readonly unknown[] | null | undefined
): boolean {
  if (!blocked) return false
  const index = blocked instanceof Set ? blocked : buildBlockedAuthorIndex(blocked as readonly unknown[])
  if (index.size === 0) return false
  return authorKeysOf(item).some((key) => index.has(key))
}

/** 单个对象的授权三态：restricted 仅当 `republish_authorization === 1`；缺失 / null / 非数值 → unknown */
function licenseOf(item: GovernanceFields | null | undefined): LicenseState {
  const copyright = item?.copyright
  if (!copyright || typeof copyright !== 'object') return 'unknown'
  const authorization = copyright.republish_authorization
  if (authorization === 1) return 'restricted'
  if (typeof authorization !== 'number' || !Number.isFinite(authorization)) return 'unknown'
  return 'allowed'
}

/**
 * 转载授权三态（可传多个对象，如 `resolveLicense(post, image)`）：
 * 按参数顺序取第一个「有定论」的判定（restricted / allowed），全都未知才返回 unknown。
 * 这样帖子层给了字段就听帖子层，帖子层缺字段再回落到图片层。
 */
export function resolveLicense(...items: Array<GovernanceFields | null | undefined>): LicenseState {
  for (const item of items) {
    const state = licenseOf(item)
    if (state !== 'unknown') return state
  }
  return 'unknown'
}

/** 该授权态是否允许「保存原图」：只有 restricted 禁用，unknown 与 allowed 一律允许 */
export function canSaveWithLicense(state: LicenseState): boolean {
  return state !== 'restricted'
}

/** 该授权态是否「仅浏览」 */
export function isLicenseRestricted(state: LicenseState): boolean {
  return state === 'restricted'
}

/** 作品是否禁止保存原图（restricted 才禁止；缺失字段 = unknown = 允许） */
export function isSaveBlocked(...items: Array<GovernanceFields | null | undefined>): boolean {
  return resolveLicense(...items) === 'restricted'
}

/** 从设置的 hideAi / blockedAuthors 构造过滤快照（只认真布尔与字符串名单） */
export function createGovernanceOptions(
  hideAi: unknown,
  blockedAuthors: readonly unknown[] | null | undefined
): GovernanceOptions {
  return { hideAi: hideAi === true, blocked: buildBlockedAuthorIndex(blockedAuthors) }
}

/**
 * 过滤条件 key：hideAi + 排序后的屏蔽作者索引。
 * 给分组记忆化（gallery.ts 的 PostGroupMemo）当条件指纹用——条件变了缓存必须作废。
 */
export function governanceConditionKey(options: GovernanceOptions): string {
  const blocked = Array.from(options.blocked).sort().join(',')
  return `ai:${options.hideAi ? 1 : 0}|b:${blocked}`
}

/**
 * 治理判定：图片 + 所属帖子成对判定（任一层命中即隐藏）。
 * 顺序：先看屏蔽作者，再看 AI 标记；都不命中返回空串（可见）。
 */
export function governanceHiddenReason(
  image: GovernanceFields | null | undefined,
  post: GovernanceFields | null | undefined,
  options: GovernanceOptions
): GovernanceHiddenReason {
  if (
    options.blocked.size > 0 &&
    (isAuthorBlocked(image, options.blocked) || isAuthorBlocked(post, options.blocked))
  ) {
    return 'author'
  }
  if (options.hideAi && (isAiMarked(image) || isAiMarked(post))) return 'ai'
  return ''
}
