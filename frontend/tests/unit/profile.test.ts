import { beforeEach, describe, expect, it } from 'vitest'
import { createApp } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import LevelBar from '../../src/components/LevelBar.vue'
import {
  DAILY_XP_CAP,
  MAX_LEVEL,
  MAX_XP,
  SEEN_MAX,
  TITLE_TIERS,
  XP_AWARD,
  XP_PER_LEVEL,
  XP_STORAGE_KEY,
  XP_VERSION,
  clampXp,
  dayKey,
  defaultXpState,
  levelForXp,
  levelProgress,
  parseXpState,
  sanitizeSeen,
  sanitizeXpState,
  serializeXpState,
  titleForLevel,
  titleForXp,
  useProfileStore,
  xpForLevel
} from '../../src/stores/profile'

/**
 * 时间戳都相对「今天的本地 10:00」构造：store 的 dailyEarned 是拿真实今天比对的，
 * 固定年份的日期会让「跨天」用例失真。10:00 也避开了零点附近的自带抖动。
 */
const TODAY = (() => {
  const date = new Date()
  date.setHours(10, 0, 0, 0)
  return date.getTime()
})()
const YESTERDAY = TODAY - 24 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const NOW = TODAY

describe('profile 常量与键名', () => {
  it('持久化键是独立键 cosgallery:xp:v1，不写进 settings', () => {
    expect(XP_STORAGE_KEY).toBe('cosgallery:xp:v1')
    expect(XP_STORAGE_KEY).not.toBe('cosgallery:settings')
    expect(XP_VERSION).toBe(1)
  })

  it('等级规则常量：每级 40 XP、上限 60 级、满级 2360 XP', () => {
    expect(XP_PER_LEVEL).toBe(40)
    expect(MAX_LEVEL).toBe(60)
    expect(MAX_XP).toBe((MAX_LEVEL - 1) * XP_PER_LEVEL)
    expect(MAX_XP).toBe(2360)
  })

  it('6 档称号阈值与文案与参考站一致', () => {
    expect(TITLE_TIERS.map((t) => t.level)).toEqual([1, 5, 12, 25, 40, 60])
    expect(TITLE_TIERS.map((t) => t.title)).toEqual([
      '见习旅行者',
      '进阶旅行者',
      '精英探索者',
      '王牌探索者',
      '传奇漫游者',
      '星海旅人'
    ])
  })

  it('单次分值：浏览 +1、收藏 +3，每日有上限', () => {
    expect(XP_AWARD.view).toBe(1)
    expect(XP_AWARD.favorite).toBe(3)
    expect(DAILY_XP_CAP).toBeGreaterThan(XP_AWARD.favorite)
  })
})

describe('level / 称号边界（level = 1 + floor(xp / 40)，上限 60）', () => {
  const cases: [number, number, string][] = [
    [0, 1, '见习旅行者'],
    [39, 1, '见习旅行者'],
    [40, 2, '见习旅行者'],
    [159, 4, '见习旅行者'],
    [160, 5, '进阶旅行者'],
    [439, 11, '进阶旅行者'],
    [440, 12, '精英探索者'],
    [479, 12, '精英探索者'],
    [480, 13, '精英探索者'],
    [919, 23, '精英探索者'],
    [920, 24, '精英探索者'],
    [960, 25, '王牌探索者'],
    [1559, 39, '王牌探索者'],
    [1560, 40, '传奇漫游者'],
    [2359, 59, '传奇漫游者'],
    [2360, 60, '星海旅人'],
    [999999, 60, '星海旅人']
  ]

  it.each(cases)('xp=%i → level %i / %s', (xp, level, title) => {
    expect(levelForXp(xp)).toBe(level)
    expect(titleForLevel(level)).toBe(title)
    expect(titleForXp(xp)).toBe(title)
  })

  it('封顶后不再涨级，等级恒为 60', () => {
    expect(levelForXp(2360)).toBe(MAX_LEVEL)
    expect(levelForXp(Number.MAX_SAFE_INTEGER)).toBe(MAX_LEVEL)
  })

  it('称号查表对越界等级做钳制（0 → 第 1 档，999 → 第 6 档）', () => {
    expect(titleForLevel(0)).toBe('见习旅行者')
    expect(titleForLevel(-3)).toBe('见习旅行者')
    expect(titleForLevel(999)).toBe('星海旅人')
  })

  it('坏数值按 0 处理（NaN / 负数 / Infinity），小数向下取整', () => {
    expect(clampXp(Number.NaN)).toBe(0)
    expect(clampXp(-10)).toBe(0)
    expect(clampXp(Number.POSITIVE_INFINITY)).toBe(0)
    expect(clampXp(39.9)).toBe(39)
    expect(levelForXp(-10)).toBe(1)
    expect(levelForXp(Number.NaN)).toBe(1)
    expect(levelForXp(2360 + 10000)).toBe(60)
  })

  it('xpForLevel 是各等级的起始 XP（且 1 级为 0）', () => {
    expect(xpForLevel(1)).toBe(0)
    expect(xpForLevel(2)).toBe(40)
    expect(xpForLevel(5)).toBe(160)
    expect(xpForLevel(12)).toBe(440)
    expect(xpForLevel(25)).toBe(960)
    expect(xpForLevel(40)).toBe(1560)
    expect(xpForLevel(60)).toBe(2360)
    expect(xpForLevel(999)).toBe(MAX_XP)
  })
})

describe('levelProgress 进度快照', () => {
  it('xp=0：1 级、0%、差 40 升级', () => {
    const p = levelProgress(0)
    expect(p).toMatchObject({ level: 1, title: '见习旅行者', into: 0, remaining: 40, ratio: 0, percent: 0, isMax: false })
  })

  it('xp=900：23 级、等级内 20/40 = 50%', () => {
    const p = levelProgress(900)
    expect(p.level).toBe(23)
    expect(p.title).toBe('精英探索者')
    expect(p.into).toBe(20)
    expect(p.remaining).toBe(20)
    expect(p.ratio).toBe(0.5)
    expect(p.percent).toBe(50)
  })

  it('满级：进度恒为 100%，不再需要升级 XP', () => {
    const p = levelProgress(2360)
    expect(p.isMax).toBe(true)
    expect(p.ratio).toBe(1)
    expect(p.percent).toBe(100)
    expect(p.remaining).toBe(0)
    expect(levelProgress(999999).percent).toBe(100)
  })
})

describe('去重：同一帖子只计一次', () => {
  beforeEach(() => {
    window.localStorage.clear()
    setActivePinia(createPinia())
  })

  it('浏览同一帖第二次不再加分', () => {
    const store = useProfileStore()
    expect(store.awardView('post-1', NOW)).toBe(true)
    expect(store.xp).toBe(1)
    expect(store.awardView('post-1', NOW)).toBe(false)
    expect(store.awardView('post-1', NOW)).toBe(false)
    expect(store.xp).toBe(1)
    expect(store.hasSeen('post-1')).toBe(true)
    expect(store.hasSeen('post-2')).toBe(false)
  })

  it('不同帖子各自计分；收藏 +3 且重复收藏不叠加', () => {
    const store = useProfileStore()
    expect(store.awardFavorite('post-1', NOW)).toBe(true)
    expect(store.xp).toBe(3)
    expect(store.awardFavorite('post-1', NOW)).toBe(false)
    expect(store.awardView('post-1', NOW)).toBe(false)
    expect(store.xp).toBe(3)
    expect(store.awardView('post-2', NOW)).toBe(true)
    expect(store.xp).toBe(4)
  })

  it('数字 id 与字符串 id 视为同一帖（归一化后去重）', () => {
    const store = useProfileStore()
    expect(store.awardView(123456, NOW)).toBe(true)
    expect(store.awardView('123456', NOW)).toBe(false)
    expect(store.xp).toBe(1)
  })

  it('空 id 不计分（也不占去重名额）', () => {
    const store = useProfileStore()
    expect(store.awardView('', NOW)).toBe(false)
    expect(store.awardView('   ', NOW)).toBe(false)
    expect(store.awardView(Number.NaN, NOW)).toBe(false)
    expect(store.xp).toBe(0)
    expect(store.seen).toEqual([])
  })

  it('store 不提供任何扣分接口（取消收藏不扣分）', () => {
    const store = useProfileStore()
    // $ 开头的是 Pinia 自带成员（$patch/$subscribe/...），只看我们自己暴露的接口
    const keys = Object.keys(store).filter((key) => !key.startsWith('$'))
    expect(keys).toContain('awardFavorite')
    expect(keys.some((key) => /unfav|remove|subtract|deduct/.test(key))).toBe(false)
    // 反复开关收藏：分数只增不减
    store.awardFavorite('post-9', NOW)
    store.awardFavorite('post-9', NOW)
    expect(store.xp).toBe(3)
  })

  it('去重集合跨 store 重建仍然生效（已持久化）', () => {
    const first = useProfileStore()
    first.awardView('post-1', NOW)
    first.awardFavorite('post-2', NOW)
    expect(first.xp).toBe(4)
    // 新建 pinia + store 模拟刷新页面
    setActivePinia(createPinia())
    const second = useProfileStore()
    expect(second.xp).toBe(4)
    expect(second.hasSeen('post-1')).toBe(true)
    expect(second.awardView('post-1', NOW)).toBe(false)
    expect(second.awardView('post-3', NOW)).toBe(true)
    expect(second.xp).toBe(5)
  })

  it('去重集合封顶 SEEN_MAX，只保留最近的记录', () => {
    const store = useProfileStore()
    const total = SEEN_MAX + 5
    // 每日封顶 120，用浏览（+1）跨天累加，避免撞到满级钳制
    for (let i = 0; i < total; i += 1) {
      store.awardView(`bulk-${i}`, YESTERDAY + Math.floor(i / DAILY_XP_CAP) * DAY_MS)
    }
    expect(store.xp).toBe(total)
    expect(store.seen.length).toBe(SEEN_MAX)
    expect(store.seen[0]).toBe('bulk-5')
    expect(store.hasSeen('bulk-0')).toBe(false)
    expect(store.hasSeen(`bulk-${total - 1}`)).toBe(true)
  })
})

describe('每日上限', () => {
  beforeEach(() => {
    window.localStorage.clear()
    setActivePinia(createPinia())
  })

  it('当日刷满 DAILY_XP_CAP 后不再计分', () => {
    const store = useProfileStore()
    let granted = 0
    for (let i = 0; i < DAILY_XP_CAP + 10; i += 1) {
      if (store.awardView(`d-${i}`, NOW)) granted += 1
    }
    expect(granted).toBe(DAILY_XP_CAP)
    expect(store.xp).toBe(DAILY_XP_CAP)
    expect(store.dailyEarned).toBe(DAILY_XP_CAP)
    expect(store.dailyRemaining).toBe(0)
    expect(store.awardView('d-extra', NOW)).toBe(false)
    expect(store.xp).toBe(DAILY_XP_CAP)
    // 被封顶挡下的帖子没有占去重名额：换一天还能计分
    expect(store.hasSeen('d-extra')).toBe(false)
  })

  it('临近封顶时只加剩余额度（不越过上限）', () => {
    const store = useProfileStore()
    for (let i = 0; i < DAILY_XP_CAP - 1; i += 1) store.awardView(`c-${i}`, NOW)
    expect(store.dailyRemaining).toBe(1)
    expect(store.awardFavorite('fav-1', NOW)).toBe(true)
    expect(store.xp).toBe(DAILY_XP_CAP)
    expect(store.dailyEarned).toBe(DAILY_XP_CAP)
    expect(store.dailyRemaining).toBe(0)
  })

  it('跨天后额度重置', () => {
    const store = useProfileStore()
    // 昨天刷满
    for (let i = 0; i < DAILY_XP_CAP + 5; i += 1) store.awardView(`x-${i}`, YESTERDAY)
    expect(store.xp).toBe(DAILY_XP_CAP)
    expect(store.awardView('over-cap', YESTERDAY)).toBe(false)
    // 今天第一帖重新计数
    expect(store.awardView('next-day-post', TODAY)).toBe(true)
    expect(store.dailyEarned).toBe(1)
    expect(store.dailyRemaining).toBe(DAILY_XP_CAP - 1)
    expect(store.xp).toBe(DAILY_XP_CAP + 1)
    expect(levelForXp(store.xp)).toBe(1 + Math.floor((DAILY_XP_CAP + 1) / 40))
  })

  it('满级后再攒也不越界（xp 钳制在 MAX_XP）', () => {
    const store = useProfileStore()
    // 收藏 +3，每天 42 次（封顶 120/天）；20 天就够摸到 2360
    for (let day = 0; day < 21; day += 1) {
      const now = YESTERDAY + day * DAY_MS
      for (let i = 0; i < 42; i += 1) store.awardFavorite(`cap-${day}-${i}`, now)
    }
    expect(store.xp).toBe(MAX_XP)
    expect(store.level).toBe(MAX_LEVEL)
    expect(store.levelTitle).toBe('星海旅人')
    expect(store.xpPercent).toBe(100)
    expect(store.awardView('after-max', YESTERDAY + 30 * DAY_MS)).toBe(false)
    expect(store.hasSeen('after-max')).toBe(false)
  })
})

describe('持久化：独立键 + version + sanitize', () => {
  beforeEach(() => {
    window.localStorage.clear()
    setActivePinia(createPinia())
  })

  it('写入独立键 cosgallery:xp:v1，且绝不碰 cosgallery:settings', () => {
    const store = useProfileStore()
    store.awardView('post-1', NOW)
    const raw = window.localStorage.getItem(XP_STORAGE_KEY)
    expect(raw).toBeTruthy()
    const parsed = JSON.parse(raw as string)
    expect(parsed.v).toBe(XP_VERSION)
    expect(parsed.xp).toBe(1)
    expect(parsed.seen).toEqual(['post-1'])
    expect(parsed.daily).toEqual({ date: dayKey(NOW), xp: 1 })
    expect(parsed.updatedAt).toBe(NOW)
    expect(window.localStorage.getItem('cosgallery:settings')).toBeNull()
  })

  it('serialize / parse 往返一致', () => {
    const state = { xp: 480, seen: ['a', 'b'], daily: { date: '2027-01-02', xp: 5 }, updatedAt: 123 }
    expect(parseXpState(serializeXpState(state))).toEqual(state)
  })

  it('坏 JSON / 非对象 / 空值一律回落 xp=0 且不抛错', () => {
    for (const raw of ['{坏掉的', '[]', '"str"', '123', 'null', '', null, undefined]) {
      const state = parseXpState(raw)
      expect(state.xp).toBe(0)
      expect(state.seen).toEqual([])
      expect(levelForXp(state.xp)).toBe(1)
    }
  })

  it('xp 字段类型错 / 负数 / 超上限 都被清洗', () => {
    expect(sanitizeXpState({ xp: '100' }).xp).toBe(0)
    expect(sanitizeXpState({ xp: null }).xp).toBe(0)
    expect(sanitizeXpState({ xp: -20 }).xp).toBe(0)
    expect(sanitizeXpState({ xp: Number.NaN }).xp).toBe(0)
    expect(sanitizeXpState({ xp: 12.9 }).xp).toBe(12)
    expect(sanitizeXpState({ xp: 999999 }).xp).toBe(MAX_XP)
    expect(sanitizeXpState(undefined).xp).toBe(0)
    expect(sanitizeXpState('nope').xp).toBe(0)
  })

  it('未知版本号（v 缺失按 v1，v 更高则不信）', () => {
    expect(parseXpState(JSON.stringify({ xp: 160, seen: [], daily: { date: '', xp: 0 }, updatedAt: 0 })).xp).toBe(160)
    expect(parseXpState(JSON.stringify({ v: 2, xp: 160 })).xp).toBe(0)
    expect(parseXpState(JSON.stringify({ v: 0, xp: 160 })).xp).toBe(0)
  })

  it('seen 清洗：只留字符串 id、去空、去重、保留最近 SEEN_MAX 条', () => {
    expect(sanitizeSeen([1, 2, '1', '', '  a  ', null, {}, 'b'])).toEqual(['1', '2', 'a', 'b'])
    expect(sanitizeSeen('not-array')).toEqual([])
    const many = Array.from({ length: SEEN_MAX + 20 }, (_, i) => `id-${i}`)
    const clean = sanitizeSeen(many)
    expect(clean.length).toBe(SEEN_MAX)
    expect(clean[0]).toBe('id-20')
  })

  it('daily 清洗：日期截到 YYYY-MM-DD，xp 钳制在 0 ~ DAILY_XP_CAP', () => {
    expect(sanitizeXpState({ daily: { date: '2027-01-02T10:00:00Z', xp: 999 } }).daily).toEqual({
      date: '2027-01-02',
      xp: DAILY_XP_CAP
    })
    expect(sanitizeXpState({ daily: { date: 123, xp: -5 } }).daily).toEqual({ date: '', xp: 0 })
    expect(sanitizeXpState({ daily: 'oops' }).daily).toEqual({ date: '', xp: 0 })
    expect(defaultXpState().daily).toEqual({ date: '', xp: 0 })
  })

  it('localStorage 里是坏数据时 store 回落 1 级 0 XP', () => {
    window.localStorage.setItem(XP_STORAGE_KEY, '{坏掉了')
    setActivePinia(createPinia())
    const store = useProfileStore()
    expect(store.xp).toBe(0)
    expect(store.level).toBe(1)
    expect(store.levelTitle).toBe('见习旅行者')
    expect(store.xpPercent).toBe(0)
    expect(store.seen).toEqual([])
  })

  it('localStorage 里 xp 超上限时读回来被钳到 MAX_XP（60 级）', () => {
    window.localStorage.setItem(XP_STORAGE_KEY, JSON.stringify({ v: 1, xp: 99999, seen: [], daily: { date: '', xp: 0 }, updatedAt: 0 }))
    setActivePinia(createPinia())
    const store = useProfileStore()
    expect(store.xp).toBe(MAX_XP)
    expect(store.level).toBe(MAX_LEVEL)
    expect(store.xpPercent).toBe(100)
  })

  it('resetXp 清空并落盘', () => {
    const store = useProfileStore()
    store.awardFavorite('post-1', NOW)
    expect(store.xp).toBe(3)
    expect(store.resetXp()).toBe(true)
    expect(store.xp).toBe(0)
    expect(store.seen).toEqual([])
    expect(store.hasSeen('post-1')).toBe(false)
    expect(JSON.parse(window.localStorage.getItem(XP_STORAGE_KEY) as string).xp).toBe(0)
    // 清空后同一帖可以重新计分
    expect(store.awardView('post-1', NOW)).toBe(true)
    expect(store.xp).toBe(1)
  })

  it('dayKey 用本地日期', () => {
    expect(dayKey(new Date(2027, 0, 2, 23, 59, 59).getTime())).toBe('2027-01-02')
    expect(dayKey(new Date(2027, 11, 31, 0, 0, 0).getTime())).toBe('2027-12-31')
  })
})

describe('LevelBar 组件', () => {
  beforeEach(() => {
    window.localStorage.clear()
    setActivePinia(createPinia())
  })

  function mount(props: Record<string, unknown> = {}) {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(LevelBar, props)
    app.mount(host)
    return { host, app }
  }

  it('role=progressbar 带 aria-valuenow/min/max 与 valuetext', () => {
    const { host, app } = mount({ xp: 900 })
    const bar = host.querySelector('[role="progressbar"]')
    expect(bar).toBeTruthy()
    expect(bar?.getAttribute('aria-valuemin')).toBe('0')
    expect(bar?.getAttribute('aria-valuemax')).toBe('100')
    expect(bar?.getAttribute('aria-valuenow')).toBe('50')
    expect(bar?.getAttribute('aria-valuetext')).toContain('等级 23')
    expect(bar?.getAttribute('aria-valuetext')).toContain('50%')
    app.unmount()
    host.remove()
  })

  it('展示等级 / 称号 / 百分比，并用 CSS 变量驱动 scaleX', () => {
    const { host, app } = mount({ xp: 900 })
    expect(host.textContent).toContain('LV')
    expect(host.textContent).toContain('23')
    expect(host.textContent).toContain('精英探索者')
    expect(host.textContent).toContain('50%')
    expect(host.querySelector('[role="group"]')?.getAttribute('aria-label')).toBe('等级 23 · 精英探索者')
    const fill = host.querySelector<HTMLElement>('.level-bar__fill')
    expect(fill?.style.getPropertyValue('--level-progress')).toBe('0.5')
    app.unmount()
    host.remove()
  })

  it('满级显示「已满级」且进度 100', () => {
    const { host, app } = mount({ xp: MAX_XP })
    expect(host.textContent).toContain('星海旅人')
    expect(host.textContent).toContain('已满级')
    const bar = host.querySelector('[role="progressbar"]')
    expect(bar?.getAttribute('aria-valuenow')).toBe('100')
    expect(bar?.getAttribute('aria-valuetext')).toContain('已满级')
    app.unmount()
    host.remove()
  })

  it('不传 xp 时自动取 store（xp=160 → 5 级 进阶旅行者）', () => {
    window.localStorage.setItem(
      XP_STORAGE_KEY,
      JSON.stringify({ v: 1, xp: 160, seen: [], daily: { date: '', xp: 0 }, updatedAt: 0 })
    )
    setActivePinia(createPinia())
    const { host, app } = mount()
    expect(host.textContent).toContain('进阶旅行者')
    expect(host.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('0')
    app.unmount()
    host.remove()
  })

  it('compact 模式隐藏称号与百分比，只留徽章 + 进度条', () => {
    const { host, app } = mount({ xp: 900, compact: true })
    expect(host.querySelector('.level-bar')?.classList.contains('is-compact')).toBe(true)
    expect(host.textContent).not.toContain('精英探索者')
    expect(host.querySelector('[role="progressbar"]')).toBeTruthy()
    app.unmount()
    host.remove()
  })

  it('卸载后不残留 rAF / 定时器', () => {
    const probe = window.__cosCleanupProbe
    const before = probe?.activeCount() ?? 0
    const { host, app } = mount({ xp: 40 })
    app.unmount()
    host.remove()
    expect(probe?.activeCount() ?? 0).toBe(before)
  })
})
