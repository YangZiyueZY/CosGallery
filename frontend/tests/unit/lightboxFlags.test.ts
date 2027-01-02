import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App as VueApp } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

const fetchPostMock = vi.fn()
const runMorphMock = vi.fn()

vi.mock('@/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api')>()
  return { ...actual, fetchPost: (...args: unknown[]) => fetchPostMock(...args) }
})

// 只替换 runMorph（真正的 WAAPI 飞行在 jsdom 里跑不了），其余几何工具走真实现
vi.mock('@/lib/morph', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/morph')>()
  return { ...actual, runMorph: (...args: unknown[]) => runMorphMock(...args) }
})

import LightboxPane from '../../src/components/LightboxPane.vue'
import { FLAGS_KEY, resetFlagsCache } from '../../src/lib/flags'
import { useFavoritesStore } from '../../src/stores/favorites'
import { useViewerStore } from '../../src/stores/viewer'

/**
 * LightboxPane 的两个特性开关（lib/flags.ts）：
 *   - morph：false → 跳过 runMorph，打开走 160ms 纯淡入（is-morph-instant），关闭不回飞；
 *   - detailDrawer：false → 不给抽屉（is-no-drawer），点「作品信息」不再展开 / 不再出遮罩，
 *     信息栏改为常驻可滚（CSS 在组件里，jsdom 不算样式，这里断言驱动 CSS 的类与状态）。
 * 另附一处收藏调用点的可选字段：author_avatar 透传。
 */

const DETAIL = {
  post_id: 'p1',
  provider: 'miyoushe',
  title: 't1',
  author: '作者甲',
  created_at: 1_700_000_000_000,
  cover: 'https://img.example.com/a.jpg',
  images: [],
  image_count: 1,
  content: [],
  author_info: { nickname: '作者甲', avatar: 'https://img.example.com/avatar.png' },
  copyright: { is_original: true, republish_authorization: 1 }
}

const ITEM = {
  url: 'https://img.example.com/a.jpg',
  title: 't1',
  author: '作者甲',
  post_url: 'https://post.example.com/1',
  provider: 'miyoushe',
  post_id: 'p1',
  game: 'genshin',
  source: 'hot',
  width: 800,
  height: 1000,
  index: 1,
  total: 1,
  crumb: '原神 · 米游社'
}

const RECT = {
  x: 100,
  y: 100,
  left: 100,
  top: 100,
  width: 200,
  height: 300,
  right: 300,
  bottom: 400,
  toJSON: () => ({})
}

let app: VueApp | null = null
let host: HTMLElement | null = null

/** 源卡片 + 详情主图的几何：全部给一个视口内的正矩形（jsdom 默认全是 0，量不出可见性） */
function seedDom(): void {
  host = document.createElement('div')
  document.body.appendChild(host)
  const card = document.createElement('div')
  card.className = 'mas-cell'
  card.innerHTML =
    '<div class="post-card" data-post="p1">' +
    '<div class="photo-card" data-url="https://img.example.com/a.jpg">' +
    '<div class="photo-card__media"></div></div></div>'
  document.body.appendChild(card)
}

function mountPane(): { pane: VueApp; viewer: ReturnType<typeof useViewerStore> } {
  const pinia = createPinia()
  setActivePinia(pinia)
  const pane = createApp(LightboxPane)
  pane.use(pinia)
  pane.mount(host as HTMLElement)
  return { pane, viewer: useViewerStore(pinia) }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await nextTick()
  await Promise.resolve()
}

beforeEach(() => {
  window.localStorage.clear()
  window.history.replaceState({}, '', '/')
  resetFlagsCache()
  fetchPostMock.mockReset()
  fetchPostMock.mockResolvedValue(DETAIL)
  runMorphMock.mockReset()
  runMorphMock.mockResolvedValue({ completed: true, instant: false, duration: 320, reused: false })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(RECT as DOMRect)
  seedDom()
})

afterEach(() => {
  app?.unmount()
  app = null
  host?.remove()
  host = null
  document.body.innerHTML = ''
  vi.restoreAllMocks()
  window.localStorage.clear()
  resetFlagsCache()
})

describe('flag: morph', () => {
  it('默认（开启）：打开详情会调 runMorph(forward)，落位后给主图加 is-landed', async () => {
    const mounted = mountPane()
    app = mounted.pane
    mounted.viewer.show([ITEM], 0)
    await flush()
    expect(runMorphMock).toHaveBeenCalledTimes(1)
    expect(runMorphMock.mock.calls[0][0]).toMatchObject({ direction: 'forward' })
    const img = document.querySelector<HTMLElement>('#lbImg')
    expect(img?.classList.contains('is-morph-instant')).toBe(false)
    // 落位脉冲（completed 后 320ms 的 is-landed）
    expect(img?.classList.contains('is-landed')).toBe(true)
  })

  it('morph=false：跳过 runMorph，改走 160ms 纯淡入（is-morph-instant），关闭也不回飞', async () => {
    window.localStorage.setItem(FLAGS_KEY, JSON.stringify({ morph: false }))
    resetFlagsCache()
    const mounted = mountPane()
    app = mounted.pane
    mounted.viewer.show([ITEM], 0)
    await flush()
    expect(runMorphMock).not.toHaveBeenCalled()
    const img = document.querySelector<HTMLElement>('#lbImg')
    expect(img?.classList.contains('is-morph-instant')).toBe(true)
    expect(img?.classList.contains('is-landed')).toBe(false)
    // 浮层没有进「飞行中」态（is-morphing 不加 → 主图不会被藏住）
    expect(document.querySelector('#lightbox')?.classList.contains('is-morphing')).toBe(false)

    mounted.viewer.close()
    await flush()
    expect(runMorphMock).not.toHaveBeenCalled()
    expect(img?.classList.contains('is-morph-instant')).toBe(false)
  })

  it('默认（开启）：关闭详情会调 runMorph(back) 回飞', async () => {
    const mounted = mountPane()
    app = mounted.pane
    mounted.viewer.show([ITEM], 0)
    await flush()
    mounted.viewer.close()
    await flush()
    expect(runMorphMock).toHaveBeenCalledTimes(2)
    expect(runMorphMock.mock.calls[1][0]).toMatchObject({ direction: 'back' })
  })
})

describe('flag: detailDrawer', () => {
  it('默认（开启）：点 #detailInfoBtn 展开抽屉 → is-info-open + 遮罩出现', async () => {
    const mounted = mountPane()
    app = mounted.pane
    mounted.viewer.show([ITEM], 0)
    await flush()
    const lightbox = document.querySelector('#lightbox') as HTMLElement
    expect(lightbox.classList.contains('is-no-drawer')).toBe(false)
    const btn = document.querySelector<HTMLButtonElement>('#detailInfoBtn')
    expect(btn).not.toBeNull()
    btn?.click()
    await flush()
    expect(lightbox.classList.contains('is-info-open')).toBe(true)
    expect(document.querySelector('.lb__info-scrim')).not.toBeNull()
    // 再点一次收起
    btn?.click()
    await flush()
    expect(lightbox.classList.contains('is-info-open')).toBe(false)
    expect(document.querySelector('.lb__info-scrim')).toBeNull()
  })

  it('detailDrawer=false：浮层打 is-no-drawer，点「作品信息」不展开抽屉、不出遮罩', async () => {
    window.localStorage.setItem(FLAGS_KEY, JSON.stringify({ detailDrawer: false }))
    resetFlagsCache()
    const mounted = mountPane()
    app = mounted.pane
    mounted.viewer.show([ITEM], 0)
    await flush()
    const lightbox = document.querySelector('#lightbox') as HTMLElement
    expect(lightbox.classList.contains('is-no-drawer')).toBe(true)
    const btn = document.querySelector<HTMLButtonElement>('#detailInfoBtn')
    expect(btn).not.toBeNull()
    btn?.click()
    await flush()
    expect(lightbox.classList.contains('is-info-open')).toBe(false)
    expect(document.querySelector('.lb__info-scrim')).toBeNull()
    // 抓手点击同样不切换
    document.querySelector<HTMLButtonElement>('#detailDrawerHandle')?.click()
    await flush()
    expect(lightbox.classList.contains('is-info-open')).toBe(false)
  })
})

describe('收藏调用点：author_avatar 透传', () => {
  it('详情带 author_info.avatar → favorites.add 收到 author_avatar', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const favorites = useFavoritesStore(pinia)
    const addSpy = vi.spyOn(favorites, 'add').mockResolvedValue(true)
    app = createApp(LightboxPane)
    app.use(pinia)
    app.mount(host as HTMLElement)
    const viewer = useViewerStore(pinia)
    viewer.show([ITEM], 0)
    await flush()
    document.querySelector<HTMLButtonElement>('#lbFav')?.click()
    await flush()
    expect(addSpy).toHaveBeenCalledTimes(1)
    expect(addSpy.mock.calls[0][0]).toMatchObject({ author_avatar: 'https://img.example.com/avatar.png' })
  })

  it('详情没有头像字段 → 传 undefined（不写这个键）', async () => {
    fetchPostMock.mockResolvedValue({ ...DETAIL, author_info: null })
    const pinia = createPinia()
    setActivePinia(pinia)
    const favorites = useFavoritesStore(pinia)
    const addSpy = vi.spyOn(favorites, 'add').mockResolvedValue(true)
    app = createApp(LightboxPane)
    app.use(pinia)
    app.mount(host as HTMLElement)
    const viewer = useViewerStore(pinia)
    viewer.show([ITEM], 0)
    await flush()
    document.querySelector<HTMLButtonElement>('#lbFav')?.click()
    await flush()
    expect(addSpy).toHaveBeenCalledTimes(1)
    expect(addSpy.mock.calls[0][0].author_avatar).toBeUndefined()
  })
})
