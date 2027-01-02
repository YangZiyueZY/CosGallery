import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

/** localStorage 唯一键：偏好整包存放（键名不可改，ui_check 的 STORAGE_KEY 断言硬依赖） */
export const SETTINGS_KEY = 'cosgallery:settings'

/** 偏好持久化体版本号：缺 version / version=1 视为 v1，读出时先走 migrateSettings 升级 */
export const SETTINGS_VERSION = 2

export type ImageMode = 'direct' | 'proxy'
export type ThemeMode = 'light' | 'dark'
/** 内容筛选：全部 / 图文 / 视频 */
export type MediaFilter = 'all' | 'image' | 'video'

/** 屏蔽作者黑名单上限：只为防 localStorage 被写爆，正常使用远达不到 */
export const BLOCKED_AUTHORS_MAX = 200

export interface SettingsState {
  /** 默认数据源 provider id，空 = 用 meta 里第一个 */
  defaultProvider: string
  /** 默认游戏，空 = 该源第一款游戏 */
  defaultGame: string
  /** 每页张数；0 = 全部（请求不带 count） */
  pageSize: number
  /** 图片来源：直连源站 / 走 /api/image 中转 */
  imageMode: ImageMode
  /** 主题（方案 B 暗色为默认视觉，亮色为适配分支） */
  theme: ThemeMode
  /** 隐藏带 AI 标记的作品（v2 新增）；字段缺失 = 未知，一律保留，宁漏杀不错杀 */
  hideAi: boolean
  /** 屏蔽作者黑名单（v2 新增）：存作者昵称，精确匹配、大小写敏感 */
  blockedAuthors: string[]
  /** 自动连播（v2 新增）：图片帧按 2000ms 推进 */
  autoplay: boolean
  /** 内容筛选（v2 新增）：全部 / 图文 / 视频 */
  mediaFilter: MediaFilter
  /** 默认排序来源（v2 新增）：meta 里 games[].sources 的 id；空 = 跟随数据源默认 */
  sortSourceId: string
}

/** 持久化体（state + version），写进 localStorage 的形状 */
export interface PersistedSettings extends SettingsState {
  version: number
}

export const PAGE_SIZE_OPTIONS = [
  { value: 0, label: '全部' },
  { value: 20, label: '20' },
  { value: 40, label: '40' },
  { value: 80, label: '80' }
] as const

export const MEDIA_FILTER_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'image', label: '图文' },
  { value: 'video', label: '视频' }
] as const

export const DEFAULT_SETTINGS: SettingsState = {
  defaultProvider: '',
  defaultGame: '',
  pageSize: 0,
  imageMode: 'direct',
  theme: 'dark',
  hideAi: true,
  blockedAuthors: [],
  autoplay: true,
  mediaFilter: 'all',
  sortSourceId: ''
}

/** 默认值的独立副本（blockedAuthors 是数组，不能共用同一个引用） */
export function defaultSettings(): SettingsState {
  return { ...DEFAULT_SETTINGS, blockedAuthors: [] }
}

/** 黑名单清洗：只收非空字符串、去首尾空白、按原样（大小写敏感）去重、封顶 BLOCKED_AUTHORS_MAX */
export function sanitizeBlockedAuthors(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const name = item.trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push(name)
    if (out.length >= BLOCKED_AUTHORS_MAX) break
  }
  return out
}

/**
 * 迁移到当前版本。
 * v1（无 version 或 version=1）只有 5 个旧字段（defaultProvider / defaultGame / pageSize / imageMode / theme）；
 * v2 追加 hideAi / blockedAuthors / autoplay / mediaFilter / sortSourceId。
 * 规则：旧字段**原样搬运**（键名与语义都不改），新字段缺失交给 sanitizeSettings 补默认值。
 */
export function migrateSettings(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const source = raw as Record<string, unknown>
  const version =
    typeof source.version === 'number' && Number.isFinite(source.version) ? source.version : 1
  // 无论 v1 还是更高版本，都原样保留已有字段；只把 version 抬到当前值
  return { ...source, version: Math.max(version, SETTINGS_VERSION) }
}

/** 白名单校验：非法 / 缺失字段一律回落默认值，多余字段丢弃 */
export function sanitizeSettings(raw: unknown): SettingsState {
  const next = defaultSettings()
  if (!raw || typeof raw !== 'object') return next
  const value = raw as Record<string, unknown>
  if (typeof value.defaultProvider === 'string') next.defaultProvider = value.defaultProvider
  if (typeof value.defaultGame === 'string') next.defaultGame = value.defaultGame
  if (typeof value.pageSize === 'number' && PAGE_SIZE_OPTIONS.some((o) => o.value === value.pageSize)) {
    next.pageSize = value.pageSize
  }
  if (value.imageMode === 'direct' || value.imageMode === 'proxy') next.imageMode = value.imageMode
  if (value.theme === 'light' || value.theme === 'dark') next.theme = value.theme
  if (typeof value.hideAi === 'boolean') next.hideAi = value.hideAi
  if (typeof value.autoplay === 'boolean') next.autoplay = value.autoplay
  if (value.mediaFilter === 'all' || value.mediaFilter === 'image' || value.mediaFilter === 'video') {
    next.mediaFilter = value.mediaFilter
  }
  if (typeof value.sortSourceId === 'string') next.sortSourceId = value.sortSourceId.trim()
  next.blockedAuthors = sanitizeBlockedAuthors(value.blockedAuthors)
  return next
}

/** localStorage 原始字符串 → 当前版本的设置（迁移 + 清洗；坏 JSON / 无数据一律回落默认值） */
export function parseSettings(raw: string | null | undefined): SettingsState {
  if (!raw) return defaultSettings()
  try {
    return sanitizeSettings(migrateSettings(JSON.parse(raw)))
  } catch {
    return defaultSettings()
  }
}

/** 设置 → 写入 localStorage 的字符串（带 version，便于下次读取时判断是否需要迁移） */
export function serializeSettings(state: SettingsState): string {
  const payload: PersistedSettings = {
    ...state,
    blockedAuthors: sanitizeBlockedAuthors(state.blockedAuthors),
    version: SETTINGS_VERSION
  }
  return JSON.stringify(payload)
}

function readStorage(): SettingsState {
  try {
    return parseSettings(window.localStorage.getItem(SETTINGS_KEY))
  } catch {
    /* localStorage 不可用（隐私模式 / 被禁用）时退回默认值 */
    return defaultSettings()
  }
}

export const useSettingsStore = defineStore('settings', () => {
  const initial = readStorage()
  const defaultProvider = ref(initial.defaultProvider)
  const defaultGame = ref(initial.defaultGame)
  const pageSize = ref(initial.pageSize)
  const imageMode = ref<ImageMode>(initial.imageMode)
  const theme = ref<ThemeMode>(initial.theme)
  const hideAi = ref(initial.hideAi)
  const blockedAuthors = ref<string[]>(initial.blockedAuthors)
  const autoplay = ref(initial.autoplay)
  const mediaFilter = ref<MediaFilter>(initial.mediaFilter)
  const sortSourceId = ref(initial.sortSourceId)
  /** 已保存标记，设置页用来显示「已保存」提示 */
  const savedAt = ref(0)
  /** 保存次数版本号：GalleryView 比对后决定是否重应用默认偏好 */
  const settingsVersion = ref(0)

  const asObject = computed<SettingsState>(() => ({
    defaultProvider: defaultProvider.value,
    defaultGame: defaultGame.value,
    pageSize: pageSize.value,
    imageMode: imageMode.value,
    theme: theme.value,
    hideAi: hideAi.value,
    blockedAuthors: [...blockedAuthors.value],
    autoplay: autoplay.value,
    mediaFilter: mediaFilter.value,
    sortSourceId: sortSourceId.value
  }))

  function persist(): boolean {
    try {
      window.localStorage.setItem(SETTINGS_KEY, serializeSettings(asObject.value))
      savedAt.value = Date.now()
      return true
    } catch {
      /* localStorage 不可用时降级为内存态，返回 false 由调用方提示 */
      return false
    }
  }

  function save(patch: Partial<SettingsState> = {}): boolean {
    if (patch.defaultProvider !== undefined) defaultProvider.value = patch.defaultProvider
    if (patch.defaultGame !== undefined) defaultGame.value = patch.defaultGame
    if (patch.pageSize !== undefined) pageSize.value = patch.pageSize
    if (patch.imageMode !== undefined) imageMode.value = patch.imageMode
    if (patch.theme === 'light' || patch.theme === 'dark') theme.value = patch.theme
    if (typeof patch.hideAi === 'boolean') hideAi.value = patch.hideAi
    if (typeof patch.autoplay === 'boolean') autoplay.value = patch.autoplay
    if (patch.mediaFilter === 'all' || patch.mediaFilter === 'image' || patch.mediaFilter === 'video') {
      mediaFilter.value = patch.mediaFilter
    }
    if (typeof patch.sortSourceId === 'string') sortSourceId.value = patch.sortSourceId
    if (Array.isArray(patch.blockedAuthors)) {
      blockedAuthors.value = sanitizeBlockedAuthors(patch.blockedAuthors)
    }
    settingsVersion.value += 1
    return persist()
  }

  /** 作者是否已在黑名单（精确匹配、大小写敏感） */
  function isAuthorBlocked(name: string): boolean {
    return blockedAuthors.value.includes(name.trim())
  }

  /** 拉黑一位作者；已在名单里直接返回 true（不重复写） */
  function blockAuthor(name: string): boolean {
    const clean = name.trim()
    if (!clean) return false
    if (blockedAuthors.value.includes(clean)) return true
    if (blockedAuthors.value.length >= BLOCKED_AUTHORS_MAX) return false
    return save({ blockedAuthors: [...blockedAuthors.value, clean] })
  }

  /** 解除屏蔽 */
  function unblockAuthor(name: string): boolean {
    const clean = name.trim()
    if (!blockedAuthors.value.includes(clean)) return true
    return save({ blockedAuthors: blockedAuthors.value.filter((item) => item !== clean) })
  }

  function setTheme(t: ThemeMode): boolean {
    if (t !== 'light' && t !== 'dark') return false
    theme.value = t
    settingsVersion.value += 1
    return persist()
  }

  /**
   * 恢复默认：重置 settings 的所有偏好字段。
   * 屏蔽作者黑名单属于用户手动维护的名单，默认**保留**（要清空请显式传 keepBlockedAuthors: false）。
   */
  function reset(options: { keepBlockedAuthors?: boolean } = {}): boolean {
    const keepBlocked = options.keepBlockedAuthors !== false
    const blocked = keepBlocked ? [...blockedAuthors.value] : []
    defaultProvider.value = DEFAULT_SETTINGS.defaultProvider
    defaultGame.value = DEFAULT_SETTINGS.defaultGame
    pageSize.value = DEFAULT_SETTINGS.pageSize
    imageMode.value = DEFAULT_SETTINGS.imageMode
    theme.value = DEFAULT_SETTINGS.theme
    hideAi.value = DEFAULT_SETTINGS.hideAi
    autoplay.value = DEFAULT_SETTINGS.autoplay
    mediaFilter.value = DEFAULT_SETTINGS.mediaFilter
    sortSourceId.value = DEFAULT_SETTINGS.sortSourceId
    blockedAuthors.value = blocked
    settingsVersion.value += 1
    return persist()
  }

  return {
    defaultProvider,
    defaultGame,
    pageSize,
    imageMode,
    theme,
    hideAi,
    blockedAuthors,
    autoplay,
    mediaFilter,
    sortSourceId,
    savedAt,
    settingsVersion,
    asObject,
    persist,
    save,
    setTheme,
    isAuthorBlocked,
    blockAuthor,
    unblockAuthor,
    reset
  }
})
