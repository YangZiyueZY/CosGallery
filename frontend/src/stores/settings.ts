import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

/** localStorage 唯一键：偏好整包存放 */
export const SETTINGS_KEY = 'cosgallery:settings'

export type ImageMode = 'direct' | 'proxy'
export type ThemeMode = 'light' | 'dark'

export interface SettingsState {
  /** 默认数据源 provider id，空 = 用 meta 里第一个 */
  defaultProvider: string
  /** 默认游戏，空 = 该源第一款游戏 */
  defaultGame: string
  /** 每页张数；0 = 全部（请求不带 count） */
  pageSize: number
  /** 图片来源：直连源站 / 走 /api/image 中转 */
  imageMode: ImageMode
  /** 主题（默认浅色） */
  theme: ThemeMode
}

export const PAGE_SIZE_OPTIONS = [
  { value: 0, label: '全部' },
  { value: 20, label: '20' },
  { value: 40, label: '40' },
  { value: 80, label: '80' }
] as const

export const DEFAULT_SETTINGS: SettingsState = {
  defaultProvider: '',
  defaultGame: '',
  pageSize: 0,
  imageMode: 'direct',
  theme: 'light'
}

function sanitize(raw: unknown): SettingsState {
  const next: SettingsState = { ...DEFAULT_SETTINGS }
  if (!raw || typeof raw !== 'object') return next
  const value = raw as Record<string, unknown>
  if (typeof value.defaultProvider === 'string') next.defaultProvider = value.defaultProvider
  if (typeof value.defaultGame === 'string') next.defaultGame = value.defaultGame
  if (typeof value.pageSize === 'number' && PAGE_SIZE_OPTIONS.some((o) => o.value === value.pageSize)) {
    next.pageSize = value.pageSize
  }
  if (value.imageMode === 'direct' || value.imageMode === 'proxy') next.imageMode = value.imageMode
  if (value.theme === 'light' || value.theme === 'dark') next.theme = value.theme
  return next
}

function readStorage(): SettingsState {
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY)
    if (!raw) return { ...DEFAULT_SETTINGS }
    return sanitize(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

export const useSettingsStore = defineStore('settings', () => {
  const initial = readStorage()
  const defaultProvider = ref(initial.defaultProvider)
  const defaultGame = ref(initial.defaultGame)
  const pageSize = ref(initial.pageSize)
  const imageMode = ref<ImageMode>(initial.imageMode)
  const theme = ref<ThemeMode>(initial.theme)
  /** 已保存标记，设置页用来显示「已保存」提示 */
  const savedAt = ref(0)
  /** 保存次数版本号：GalleryView 比对后决定是否重应用默认偏好 */
  const settingsVersion = ref(0)

  const asObject = computed<SettingsState>(() => ({
    defaultProvider: defaultProvider.value,
    defaultGame: defaultGame.value,
    pageSize: pageSize.value,
    imageMode: imageMode.value,
    theme: theme.value
  }))

  function persist(): boolean {
    try {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(asObject.value))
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
    settingsVersion.value += 1
    return persist()
  }

  function setTheme(t: ThemeMode): boolean {
    if (t !== 'light' && t !== 'dark') return false
    theme.value = t
    settingsVersion.value += 1
    return persist()
  }

  function reset(): boolean {
    defaultProvider.value = DEFAULT_SETTINGS.defaultProvider
    defaultGame.value = DEFAULT_SETTINGS.defaultGame
    pageSize.value = DEFAULT_SETTINGS.pageSize
    imageMode.value = DEFAULT_SETTINGS.imageMode
    theme.value = DEFAULT_SETTINGS.theme
    settingsVersion.value += 1
    return persist()
  }

  return {
    defaultProvider,
    defaultGame,
    pageSize,
    imageMode,
    theme,
    savedAt,
    settingsVersion,
    asObject,
    persist,
    save,
    setTheme,
    reset
  }
})