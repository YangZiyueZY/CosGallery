import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  BLOCKED_AUTHORS_MAX,
  DEFAULT_SETTINGS,
  MEDIA_FILTER_OPTIONS,
  PAGE_SIZE_OPTIONS,
  SETTINGS_KEY,
  SETTINGS_VERSION,
  defaultSettings,
  migrateSettings,
  parseSettings,
  sanitizeBlockedAuthors,
  sanitizeSettings,
  serializeSettings,
  useSettingsStore
} from '../../src/stores/settings'

/** v1 形状：只有 5 个旧字段，没有 version */
const LEGACY_V1 = {
  defaultProvider: 'miyoushe',
  defaultGame: 'genshin',
  pageSize: 40,
  imageMode: 'proxy',
  theme: 'light'
}

describe('settings 默认值与键名', () => {
  it('键名保持 cosgallery:settings（ui_check 的 STORAGE_KEY 断言硬依赖）', () => {
    expect(SETTINGS_KEY).toBe('cosgallery:settings')
    expect(SETTINGS_VERSION).toBe(2)
  })

  it('v2 新字段默认值：隐藏 AI 开、自动连播开、筛选全部、黑名单空、排序来源空', () => {
    const d = defaultSettings()
    expect(d).toEqual(DEFAULT_SETTINGS)
    expect(d.hideAi).toBe(true)
    expect(d.autoplay).toBe(true)
    expect(d.mediaFilter).toBe('all')
    expect(d.sortSourceId).toBe('')
    expect(d.blockedAuthors).toEqual([])
    // 旧字段默认值不变（pageSize 0 = 全部、直连、方案 B 暗色为默认视觉）
    expect(d.pageSize).toBe(0)
    expect(d.imageMode).toBe('direct')
    expect(d.theme).toBe('dark')
    // 默认值是独立副本：改一份不能污染另一份
    d.blockedAuthors.push('某人')
    expect(defaultSettings().blockedAuthors).toEqual([])
  })

  it('分段/每页张数选项表覆盖全部合法取值', () => {
    expect(MEDIA_FILTER_OPTIONS.map((o) => o.value)).toEqual(['all', 'image', 'video'])
    expect(PAGE_SIZE_OPTIONS.map((o) => o.value)).toEqual([0, 20, 40, 80])
  })
})

describe('settings 迁移（v1 → v2）', () => {
  it('v1（无 version）旧字段原样保留，新字段补默认值', () => {
    const migrated = migrateSettings(LEGACY_V1)
    expect(migrated.version).toBe(2)
    expect(migrated.defaultProvider).toBe('miyoushe')
    expect(migrated.defaultGame).toBe('genshin')
    expect(migrated.pageSize).toBe(40)
    expect(migrated.imageMode).toBe('proxy')
    expect(migrated.theme).toBe('light')
    // 迁移本身不造新字段，缺的由 sanitize 补默认值
    expect(migrated.hideAi).toBeUndefined()

    const next = parseSettings(JSON.stringify(LEGACY_V1))
    expect(next).toEqual({ ...LEGACY_V1, hideAi: true, blockedAuthors: [], autoplay: true, mediaFilter: 'all', sortSourceId: '' })
  })

  it('version=1 与 version 非法（字符串/NaN）都按 v1 处理', () => {
    expect(parseSettings(JSON.stringify({ ...LEGACY_V1, version: 1 })).version).toBeUndefined()
    expect(sanitizeSettings(migrateSettings({ ...LEGACY_V1, version: 1 })).imageMode).toBe('proxy')
    expect(sanitizeSettings(migrateSettings({ ...LEGACY_V1, version: '2' })).theme).toBe('light')
    expect(sanitizeSettings(migrateSettings({ ...LEGACY_V1, version: NaN })).pageSize).toBe(40)
  })

  it('version=2 已写的新字段原样读回（不被默认值覆盖）', () => {
    const v2 = {
      ...LEGACY_V1,
      version: 2,
      hideAi: false,
      autoplay: false,
      mediaFilter: 'video',
      sortSourceId: 'latest',
      blockedAuthors: ['甲', '乙']
    }
    const next = parseSettings(JSON.stringify(v2))
    expect(next.hideAi).toBe(false)
    expect(next.autoplay).toBe(false)
    expect(next.mediaFilter).toBe('video')
    expect(next.sortSourceId).toBe('latest')
    expect(next.blockedAuthors).toEqual(['甲', '乙'])
    expect(next.theme).toBe('light')
  })

  it('坏 JSON / null / 非对象一律回落默认值，不抛错', () => {
    expect(parseSettings('{oops')).toEqual(defaultSettings())
    expect(parseSettings(null)).toEqual(defaultSettings())
    expect(parseSettings('')).toEqual(defaultSettings())
    expect(parseSettings('[]')).toEqual(defaultSettings())
    expect(parseSettings('"hi"')).toEqual(defaultSettings())
    expect(parseSettings('null')).toEqual(defaultSettings())
  })

  it('迁移后写回带 version: 2，且往返无损', () => {
    const state = sanitizeSettings(migrateSettings(LEGACY_V1))
    const raw = JSON.parse(serializeSettings(state))
    expect(raw.version).toBe(2)
    expect(raw.pageSize).toBe(40)
    expect(raw.hideAi).toBe(true)
    expect(parseSettings(serializeSettings(state))).toEqual(state)
  })
})

describe('settings sanitize（白名单 + 非法值回落）', () => {
  it('旧字段非法值回落默认', () => {
    const next = sanitizeSettings({
      defaultProvider: 123,
      defaultGame: null,
      pageSize: 33,
      imageMode: 'stream',
      theme: 'blue'
    })
    expect(next.defaultProvider).toBe('')
    expect(next.defaultGame).toBe('')
    expect(next.pageSize).toBe(0)
    expect(next.imageMode).toBe('direct')
    expect(next.theme).toBe('dark')
  })

  it('新字段非法值回落默认，合法值保留', () => {
    const bad = sanitizeSettings({ hideAi: 'yes', autoplay: 1, mediaFilter: 'gif', sortSourceId: 42 })
    expect(bad.hideAi).toBe(true)
    expect(bad.autoplay).toBe(true)
    expect(bad.mediaFilter).toBe('all')
    expect(bad.sortSourceId).toBe('')

    const good = sanitizeSettings({ hideAi: false, autoplay: false, mediaFilter: 'image', sortSourceId: ' hot ' })
    expect(good.hideAi).toBe(false)
    expect(good.autoplay).toBe(false)
    expect(good.mediaFilter).toBe('image')
    // 排序来源 id 去首尾空白
    expect(good.sortSourceId).toBe('hot')
  })

  it('未知字段直接丢弃（不落盘）', () => {
    const next = sanitizeSettings({ version: 2, xp: 999, extra: 'x' })
    expect(Object.keys(next).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort())
  })

  it('黑名单清洗：只收非空字符串、去空白、精确去重、封顶上限', () => {
    expect(sanitizeBlockedAuthors(null)).toEqual([])
    expect(sanitizeBlockedAuthors('某人')).toEqual([])
    expect(sanitizeBlockedAuthors([1, '', '  ', null, {}, ' 甲 ', '甲', '甲', 'Bob', 'bob'])).toEqual([
      '甲',
      'Bob',
      'bob'
    ])
    const many = Array.from({ length: BLOCKED_AUTHORS_MAX + 30 }, (_, i) => `作者${i}`)
    expect(sanitizeBlockedAuthors(many)).toHaveLength(BLOCKED_AUTHORS_MAX)
  })
})

describe('settings store', () => {
  beforeEach(() => {
    window.localStorage.clear()
    setActivePinia(createPinia())
  })

  it('空存储时用默认值', () => {
    const store = useSettingsStore()
    expect(store.defaultProvider).toBe('')
    expect(store.hideAi).toBe(true)
    expect(store.autoplay).toBe(true)
    expect(store.mediaFilter).toBe('all')
    expect(store.sortSourceId).toBe('')
    expect(store.blockedAuthors).toEqual([])
    expect(store.asObject).toEqual(defaultSettings())
  })

  it('读到 v1 旧数据：5 个旧字段保持、新字段取默认、settingsVersion 从 0 起', () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(LEGACY_V1))
    setActivePinia(createPinia())
    const store = useSettingsStore()
    expect(store.defaultProvider).toBe('miyoushe')
    expect(store.defaultGame).toBe('genshin')
    expect(store.pageSize).toBe(40)
    expect(store.imageMode).toBe('proxy')
    expect(store.theme).toBe('light')
    expect(store.hideAi).toBe(true)
    expect(store.autoplay).toBe(true)
    expect(store.mediaFilter).toBe('all')
    expect(store.sortSourceId).toBe('')
    expect(store.blockedAuthors).toEqual([])
    expect(store.settingsVersion).toBe(0)
  })

  it('save 写回同一键 + version 2，整包字段完整，settingsVersion 自增', () => {
    const store = useSettingsStore()
    expect(store.save({ pageSize: 20, hideAi: false })).toBe(true)
    const raw = JSON.parse(window.localStorage.getItem(SETTINGS_KEY) || '{}')
    expect(raw.version).toBe(2)
    expect(raw.pageSize).toBe(20)
    expect(raw.hideAi).toBe(false)
    expect(raw.autoplay).toBe(true)
    expect(raw.mediaFilter).toBe('all')
    expect(raw.blockedAuthors).toEqual([])
    expect(store.settingsVersion).toBe(1)
    expect(store.savedAt).toBeGreaterThan(0)

    store.save({ mediaFilter: 'video', sortSourceId: 'latest', autoplay: false })
    expect(store.mediaFilter).toBe('video')
    expect(store.sortSourceId).toBe('latest')
    expect(store.autoplay).toBe(false)
    expect(store.settingsVersion).toBe(2)
    // 非法分段值不写入
    store.save({ mediaFilter: 'gif' as never })
    expect(store.mediaFilter).toBe('video')
  })

  it('blockAuthor / unblockAuthor：精确匹配、重复不叠加、空名忽略', () => {
    const store = useSettingsStore()
    expect(store.blockAuthor('  ')).toBe(false)
    expect(store.blockAuthor(' 画师甲 ')).toBe(true)
    expect(store.blockAuthor('画师甲')).toBe(true)
    expect(store.blockedAuthors).toEqual(['画师甲'])
    expect(store.isAuthorBlocked('画师甲')).toBe(true)
    // 大小写敏感：不同的作者名视为不同条目
    expect(store.isAuthorBlocked('画师甲甲')).toBe(false)
    expect(store.blockAuthor('Bob')).toBe(true)
    expect(store.blockAuthor('bob')).toBe(true)
    expect(store.blockedAuthors).toEqual(['画师甲', 'Bob', 'bob'])
    expect(JSON.parse(window.localStorage.getItem(SETTINGS_KEY) || '{}').blockedAuthors).toEqual([
      '画师甲',
      'Bob',
      'bob'
    ])
    expect(store.unblockAuthor('Bob')).toBe(true)
    expect(store.blockedAuthors).toEqual(['画师甲', 'bob'])
    expect(store.unblockAuthor('不存在')).toBe(true)
    expect(store.blockedAuthors).toEqual(['画师甲', 'bob'])
  })

  it('reset 默认重置偏好但保留屏蔽名单；显式 keepBlockedAuthors=false 才清空', () => {
    const store = useSettingsStore()
    store.save({
      defaultProvider: 'miyoushe',
      pageSize: 40,
      imageMode: 'proxy',
      theme: 'light',
      hideAi: false,
      autoplay: false,
      mediaFilter: 'video',
      sortSourceId: 'latest',
      blockedAuthors: ['画师甲']
    })
    store.reset()
    expect(store.defaultProvider).toBe('')
    expect(store.pageSize).toBe(0)
    expect(store.imageMode).toBe('direct')
    expect(store.theme).toBe('dark')
    expect(store.hideAi).toBe(true)
    expect(store.autoplay).toBe(true)
    expect(store.mediaFilter).toBe('all')
    expect(store.sortSourceId).toBe('')
    expect(store.blockedAuthors).toEqual(['画师甲'])

    store.reset({ keepBlockedAuthors: false })
    expect(store.blockedAuthors).toEqual([])
    expect(JSON.parse(window.localStorage.getItem(SETTINGS_KEY) || '{}').blockedAuthors).toEqual([])
  })

  it('setTheme 只接受 light / dark 并落盘', () => {
    const store = useSettingsStore()
    expect(store.setTheme('light')).toBe(true)
    expect(store.theme).toBe('light')
    expect(JSON.parse(window.localStorage.getItem(SETTINGS_KEY) || '{}').theme).toBe('light')
    expect(store.setTheme('blue' as never)).toBe(false)
    expect(store.theme).toBe('light')
  })

  it('localStorage 写入失败时降级为内存态并返回 false（不抛错）', () => {
    const store = useSettingsStore()
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    try {
      expect(store.save({ hideAi: false })).toBe(false)
      // 内存态仍然生效
      expect(store.hideAi).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })
})
