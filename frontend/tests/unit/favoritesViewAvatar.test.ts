/**
 * R3 回归：收藏页把 author_avatar / imageMode 传给 PhotoCard。
 *
 * 断言口径（不 mock PhotoCard，真的挂载 FavoritesView）：
 *   1. 收藏记录带 author_avatar → 卡片 info 栏渲染头像 <img>，src 走 thumbUrlFor 的头像档；
 *   2. 老记录没有 author_avatar → 回退首字圆牌（不出现 <img>）；
 *   3. settings.imageMode = proxy 时头像与主图都改走 /api/image?url=…（证明 image-mode 真的传下去了）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import 'fake-indexeddb/auto'

vi.mock('@/stores/gallery', () => ({
  useGalleryStore: () => ({
    providers: [{ id: 'miyoushe', name: '米游社' }],
    ensureMeta: async () => {}
  })
}))

import FavoritesView from '../../src/views/FavoritesView.vue'
import { useSettingsStore } from '../../src/stores/settings'

const AVATAR = 'https://bbs-static.miyoushe.com/communityweb/avatar/avatar40002.png'
const IMAGE_A = 'https://upload-bbs.miyoushe.com/upload/2026/12/07/a.jpg'
const IMAGE_B = 'https://upload-bbs.miyoushe.com/upload/2026/12/07/b.jpg'

function record(over: Record<string, unknown>) {
  return {
    key: IMAGE_A,
    url: IMAGE_A,
    provider: 'miyoushe',
    post_id: '80093960',
    post_url: 'https://www.miyoushe.com/ys/article/80093960',
    title: '作品',
    author: '白昼泠泠',
    game: '原神',
    source: '热门',
    created_at: 1700000000000,
    width: 640,
    height: 960,
    ...over
  }
}

let app: App | null = null
let host: HTMLElement | null = null

async function mountFavorites(imageMode: 'direct' | 'proxy'): Promise<HTMLElement> {
  const pinia = createPinia()
  setActivePinia(pinia)
  useSettingsStore().save({ imageMode })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/favorites', component: FavoritesView },
      { path: '/gallery', component: { template: '<div />' } }
    ]
  })
  await router.push('/favorites')
  await router.isReady()
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp(FavoritesView)
  app.use(pinia)
  app.use(router)
  app.mount(host)
  // onMounted 里先 ensureMeta 再 favorites.load（IndexedDB + blob 水合），等卡片出现
  const deadline = Date.now() + 3000
  while (Date.now() < deadline && host.querySelectorAll('.photo-card').length < 2) {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return host
}

function cardByTitle(root: HTMLElement, title: string): HTMLElement {
  const card = Array.from(root.querySelectorAll<HTMLElement>('.photo-card')).find(
    (el) => el.querySelector('.photo-card__title')?.textContent?.trim() === title
  )
  if (!card) throw new Error('找不到卡片：' + title)
  return card
}

describe('收藏页头像与图片来源', () => {
  beforeEach(async () => {
    window.localStorage.clear()
    const idb = await import('../../src/lib/idb')
    await idb.clearFavorites()
    await idb.clearImages()
    await idb.putFavorite(
      record({
        key: IMAGE_A,
        url: IMAGE_A,
        title: '有头像的作品',
        created_at: 1700000002000,
        author_avatar: AVATAR
      }) as never
    )
    await idb.putFavorite(
      record({
        key: IMAGE_B,
        url: IMAGE_B,
        title: '无头像的作品',
        post_id: '80003636',
        created_at: 1700000001000
      }) as never
    )
  })

  afterEach(() => {
    app?.unmount()
    app = null
    host?.remove()
    host = null
    vi.unstubAllGlobals()
  })

  it('有 author_avatar 的收藏渲染头像，缺 avatar 的老记录回退首字圆牌', async () => {
    const root = await mountFavorites('direct')
    const withAvatar = cardByTitle(root, '有头像的作品')
    const img = withAvatar.querySelector<HTMLImageElement>('.photo-card__avatar img')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe(AVATAR)

    const withoutAvatar = cardByTitle(root, '无头像的作品')
    expect(withoutAvatar.querySelector('.photo-card__avatar img')).toBeNull()
    expect(withoutAvatar.querySelector('.photo-card__avatar')?.textContent?.trim()).toBe('白')
  })

  it('imageMode 传给了 PhotoCard：proxy 时头像与主图都走 /api/image?url=…', async () => {
    const root = await mountFavorites('proxy')
    const withAvatar = cardByTitle(root, '有头像的作品')
    const avatarSrc = withAvatar.querySelector<HTMLImageElement>('.photo-card__avatar img')?.getAttribute('src') ?? ''
    expect(avatarSrc).toContain('/api/image?url=')
    expect(avatarSrc).toContain(encodeURIComponent(AVATAR))

    const mediaSrc = withAvatar.querySelector<HTMLImageElement>('.photo-card__img')?.getAttribute('src') ?? ''
    expect(mediaSrc).toContain('/api/image?url=')
    expect(mediaSrc).toContain('x-oss-process')
  })

  it('direct 时主图直连带 x-oss-process 缩略参数，头像原样直连', async () => {
    const root = await mountFavorites('direct')
    const withAvatar = cardByTitle(root, '有头像的作品')
    const mediaSrc = withAvatar.querySelector<HTMLImageElement>('.photo-card__img')?.getAttribute('src') ?? ''
    expect(mediaSrc).toContain('upload-bbs.miyoushe.com')
    expect(mediaSrc).toContain('x-oss-process')
    expect(mediaSrc).not.toContain('/api/image')
  })
})
