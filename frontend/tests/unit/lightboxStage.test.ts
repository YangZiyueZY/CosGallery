/**
 * B1 回归：灯箱主图的「可见性」与「自动连播」不能再互相打架。
 *
 * 线上现象（微博 / 森空岛）：点开详情后主图始终不显示，只剩模糊氛围底。
 * 根因：PhotoStage 的主图要等 @load 才置 is-loaded（opacity 0 → 1），而自动连播
 * 默认开启、每 2000ms 换一帧；微博 / 森空岛的原图走 /api/image?stream=1 透传
 * （3–7 MB），2s 内读不完就被换掉 → load 事件永远赶不上 → 一直 opacity:0。
 *
 * 断言口径：
 *   1. PhotoStage 只要真有像素（load 事件，或元素已 complete 且 naturalWidth>0）就必须亮；
 *   2. 失败（error）也要发 settled，不能让壳干等；
 *   3. 壳（LightboxPane）在主图就绪前不得换帧；就绪后才按 2000ms 推进。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/api', () => ({
  apiUrl: (path, params) => {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value === null || value === undefined || value === '') continue
      search.set(key, String(value))
    }
    const query = search.toString()
    return query ? path + '?' + query : path
  },
  fetchPost: async () => ({
    post_id: '5382330291590431',
    provider: 'weibo',
    post_url: 'https://weibo.com/6380840216/RyxMN6FK7',
    title: '微博测试帖',
    author: '测试作者',
    created_at: 0,
    content: [],
    images: [],
    stats: { likes: 0, comments: 0, views: 0 },
    cached: false,
    cache: 'MISS'
  })
}))

vi.mock('@/lib/download', () => ({
  downloadBlockedReason: () => '',
  downloadImage: async () => 'direct'
}))

vi.mock('@/stores/favorites', () => ({
  useFavoritesStore: () => ({ has: () => false, add: async () => true, remove: async () => true })
}))

vi.mock('@/stores/profile', () => ({
  useProfileStore: () => ({ awardView: () => true, awardFavorite: () => true })
}))

import PhotoStage from '../../src/components/detail/PhotoStage.vue'
import LightboxPane from '../../src/components/LightboxPane.vue'
import { useViewerStore } from '../../src/stores/viewer'
import { useSettingsStore } from '../../src/stores/settings'

const WEIBO_A = 'https://wx1.sinaimg.cn/large/aaa.jpg'
const WEIBO_B = 'https://wx2.sinaimg.cn/large/bbb.jpg'

function mountStage(initial: { src: string; active: boolean }): {
  state: { src: string; active: boolean }
  settled: number[]
  img: () => HTMLImageElement
  unmount: () => void
} {
  const state = reactive({ ...initial })
  const settled: number[] = []
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () =>
      h(PhotoStage, {
        src: state.src,
        active: state.active,
        ambientSrc: '',
        onSettled: () => settled.push(1)
      })
  })
  app.mount(host)
  return {
    state,
    settled,
    img: () => host.querySelector('#lbImg') as HTMLImageElement,
    unmount: () => {
      app.unmount()
      host.remove()
    }
  }
}

describe('PhotoStage 主图可见性（B1）', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('没等到 load 之前不置 is-loaded；load 之后亮起并通知壳 settled', async () => {
    const stage = mountStage({ src: '', active: true })
    expect(stage.img().classList.contains('is-loaded')).toBe(false)

    stage.state.src = WEIBO_A
    await nextTick()
    expect(stage.img().src).toBe(WEIBO_A)
    expect(stage.img().classList.contains('is-loaded')).toBe(false)
    expect(stage.settled).toHaveLength(0)

    stage.img().dispatchEvent(new Event('load'))
    await nextTick()
    expect(stage.img().classList.contains('is-loaded')).toBe(true)
    expect(stage.settled).toHaveLength(1)
    stage.unmount()
  })

  it('漏掉 load 事件（元素已 complete 且有像素）时换源后自愈：直接置 is-loaded', async () => {
    const stage = mountStage({ src: WEIBO_A, active: true })
    await nextTick()
    const img = stage.img()
    // 模拟「浏览器已经有像素、但 load 事件没落到我们头上」（命中缓存 / 元素复用）
    Object.defineProperty(img, 'complete', { configurable: true, get: () => true })
    Object.defineProperty(img, 'naturalWidth', { configurable: true, get: () => 1000 })
    expect(img.classList.contains('is-loaded')).toBe(false)

    stage.state.src = WEIBO_B
    // 换源 → 微任务里自查 → 需要几拍才落到 DOM class 上（render + nextTick 各一拍）
    await nextTick()
    await nextTick()
    await nextTick()
    expect(img.classList.contains('is-loaded')).toBe(true)
    expect(stage.settled.length).toBeGreaterThan(0)
    stage.unmount()
  })

  it('关闭态清掉 is-loaded（下次打开重新淡入）', async () => {
    const stage = mountStage({ src: WEIBO_A, active: true })
    await nextTick()
    stage.img().dispatchEvent(new Event('load'))
    await nextTick()
    expect(stage.img().classList.contains('is-loaded')).toBe(true)

    stage.state.active = false
    await nextTick()
    expect(stage.img().classList.contains('is-loaded')).toBe(false)
    stage.unmount()
  })

  it('加载失败也发 settled（否则自动连播会干等一个永远不会来的 load）', async () => {
    const stage = mountStage({ src: WEIBO_A, active: true })
    await nextTick()
    stage.img().dispatchEvent(new Event('error'))
    await nextTick()
    expect(stage.img().classList.contains('is-broken')).toBe(true)
    expect(stage.settled).toHaveLength(1)
    stage.unmount()
  })
})

describe('灯箱自动连播等主图就绪（B1）', () => {
  const ITEM = {
    url: WEIBO_A,
    title: '微博测试帖',
    author: '测试作者',
    post_url: 'https://weibo.com/6380840216/RyxMN6FK7',
    provider: 'weibo',
    post_id: '5382330291590431',
    game: '原神',
    source: 'hot',
    width: 1080,
    height: 1920,
    index: 1,
    total: 2,
    crumb: '原神 · 热门'
  }

  beforeEach(() => {
    vi.useFakeTimers()
    window.localStorage.clear()
  })
  afterEach(() => {
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('主图未就绪时不换帧；就绪后才按 2000ms 推进', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(LightboxPane)
    app.use(pinia)
    app.mount(host)

    const viewer = useViewerStore()
    const settings = useSettingsStore()
    settings.save({ autoplay: true })
    viewer.show([{ ...ITEM }, { ...ITEM, url: WEIBO_B, index: 2 }], 0)
    await nextTick()
    await nextTick()

    const img = host.querySelector('#lbImg') as HTMLImageElement
    expect(img).toBeTruthy()
    // 微博图片一律走 /api/image?stream=1 透传（不能被改直连）
    expect(img.getAttribute('src') ?? '').toContain('stream=1')

    // 主图一直没 load：无论等多久都不许换帧（旧行为 2s 就换一帧 → 主图永远 opacity:0）
    await vi.advanceTimersByTimeAsync(6000)
    expect(viewer.index).toBe(0)
    expect(img.classList.contains('is-loaded')).toBe(false)

    // 主图就绪：先亮，再起 2000ms 计时
    img.dispatchEvent(new Event('load'))
    await nextTick()
    expect(img.classList.contains('is-loaded')).toBe(true)
    await vi.advanceTimersByTimeAsync(1500)
    expect(viewer.index).toBe(0)
    await vi.advanceTimersByTimeAsync(800)
    expect(viewer.index).toBe(1)
    app.unmount()
  })

  it('主图迟迟不就绪时仍有兜底推进（不会把连播卡死）', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(LightboxPane)
    app.use(pinia)
    app.mount(host)

    const viewer = useViewerStore()
    useSettingsStore().save({ autoplay: true })
    viewer.show([{ ...ITEM }, { ...ITEM, url: WEIBO_B, index: 2 }], 0)
    await nextTick()
    await nextTick()

    await vi.advanceTimersByTimeAsync(21_000)
    expect(viewer.index).toBe(1)
    app.unmount()
  })
})
