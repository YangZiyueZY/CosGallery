/**
 * C2 回归：画廊卡片显示作者头像（PostCard / PhotoCard 图下 info 栏）。
 *
 * 断言口径：
 *   1. store 把 feed posts[].author_info 透传到 PostGroup（帖子层优先、图片层兜底、缺字段为 null），
 *      且不影响分组记忆化（同 post 引用 + 同图片数组 → 复用旧对象）；
 *   2. 有 avatar → 渲染 20px 圆形头像 <img>，地址按 provider 走 thumbUrlFor：
 *      weibo 强制 /api/image?stream=1（图床带 Referer 防盗链且无 ACAO），
 *      miyoushe 等按 imageMode（proxy → /api/image 302；direct → 直连）且带 x-oss-process 缩略参数；
 *   3. 没有 avatar / 图片加载失败 → 回退「首字圆牌」（不再只剩文字）；
 *   4. 头像容器有 aria-label（role=img）；PhotoCard 的 info 栏同样支持。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import PostCard from '../../src/components/PostCard.vue'
import PhotoCard from '../../src/components/PhotoCard.vue'
import { buildPostGroups, createPostGroupMemo } from '../../src/stores/gallery'
import type { PostGroup } from '../../src/stores/gallery'
import type { FeedImage, FeedPost } from '../../src/api/types'

const IMAGE_URL = 'https://upload-bbs.miyoushe.com/upload/2026/12/07/a.jpg'
const AVATAR_URL = 'https://upload-bbs.miyoushe.com/upload/avatar/274632377.png'
const WEIBO_AVATAR = 'https://tvax4.sinaimg.cn/avatar/9000000001_hd.jpg'

function makeImage(over: Partial<FeedImage> = {}): FeedImage {
  return {
    url: IMAGE_URL,
    post_id: '80093960',
    post_url: 'https://www.miyoushe.com/ys/article/80093960',
    title: '心海兔兔',
    author: '白昼泠泠',
    provider: 'miyoushe',
    index: 1,
    total: 1,
    width: 640,
    height: 960,
    ...over
  }
}

function makePost(over: Partial<FeedPost> = {}): FeedPost {
  return {
    post_id: '80093960',
    provider: 'miyoushe',
    post_url: 'https://www.miyoushe.com/ys/article/80093960',
    title: '心海兔兔',
    author: '白昼泠泠',
    created_at: 1796634034,
    cover: IMAGE_URL,
    images: [{ url: IMAGE_URL, width: 640, height: 960 }],
    image_count: 1,
    ...over
  }
}

function makeGroup(over: Partial<PostGroup> = {}): PostGroup {
  const image = makeImage()
  return {
    key: '80093960',
    post_id: '80093960',
    post_url: 'https://www.miyoushe.com/ys/article/80093960',
    title: '心海兔兔',
    author: '白昼泠泠',
    author_info: null,
    created_at: 1796634034,
    provider: 'miyoushe',
    images: [image],
    tags: [],
    text: '',
    aspect: 0.667,
    imageCount: 1,
    hasTags: false,
    license: 'unknown',
    ...over
  }
}

const apps: App[] = []

function mount(component: unknown, props: Record<string, unknown>): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(component as never, props)
  app.config.warnHandler = () => {}
  app.mount(host)
  apps.push(app)
  return host
}

afterEach(() => {
  for (const app of apps.splice(0)) app.unmount()
  document.body.innerHTML = ''
})

function mountPostCard(group: PostGroup, imageMode: 'direct' | 'proxy' = 'direct'): HTMLElement {
  return mount(PostCard, { group, index: 0, imageMode, favedKeys: new Set<string>() })
}

function avatarImg(host: HTMLElement): HTMLImageElement | null {
  return host.querySelector<HTMLImageElement>('.post-head__avatar img')
}

describe('stores/gallery：author_info 透传到 PostGroup', () => {
  it('帖子层 author_info 进 PostGroup；缺字段为 null；图片层兜底', () => {
    const info = { uid: '274632377', nickname: '白昼泠泠', avatar: AVATAR_URL }
    const groups = buildPostGroups([makeImage()], {
      '80093960': makePost({ author_info: info })
    })
    expect(groups).toHaveLength(1)
    expect(groups[0].author_info).toEqual(info)

    // 帖子层 / 图片层都没有 author_info → null（卡片回退首字圆牌）
    expect(buildPostGroups([makeImage()], { '80093960': makePost() })[0].author_info).toBeNull()

    // 帖子层缺字段时回落图片层的 author_info（扁平图列表里也可能带）
    const imageOnly = buildPostGroups([makeImage({ author_info: { avatar: AVATAR_URL } })], {
      '80093960': makePost()
    })
    expect(imageOnly[0].author_info).toEqual({ avatar: AVATAR_URL })
  })

  it('分组记忆化不受影响：同 post 引用复用旧对象，author_info 跟着帖子走', () => {
    const memo = createPostGroupMemo()
    const image = makeImage()
    const post = makePost({ author_info: { avatar: AVATAR_URL } })
    const first = memo.build([image], { '80093960': post })
    expect(first[0].author_info).toEqual({ avatar: AVATAR_URL })

    const again = memo.build([image], { '80093960': post })
    expect(again[0]).toBe(first[0])
    expect(memo.stats.reused).toBe(1)

    // 帖子元信息换了引用（头像变了）→ 重建，新头像进 PostGroup
    const changed = makePost({ author_info: { avatar: WEIBO_AVATAR } })
    const next = memo.build([image], { '80093960': changed })
    expect(next[0]).not.toBe(first[0])
    expect(next[0].author_info).toEqual({ avatar: WEIBO_AVATAR })
  })
})

describe('PostCard 作者头像', () => {
  it('有 avatar：渲染头像 <img>，按 provider 走 provider-aware 缩略地址（proxy → /api/image）', () => {
    const host = mountPostCard(
      makeGroup({ author_info: { nickname: '白昼泠泠', avatar: AVATAR_URL } }),
      'proxy'
    )
    const img = avatarImg(host)
    expect(img).not.toBeNull()
    const src = img!.getAttribute('src') ?? ''
    expect(src).toContain('/api/image?')
    expect(src).toContain('x-oss-process')
    // 头像走 96px 档缩略，不拉原图
    expect(decodeURIComponent(src)).toContain('w_96')
    expect(img!.getAttribute('referrerpolicy')).toBe('no-referrer')
  })

  it('direct 模式下米游社头像直连源站，仍带缩略参数', () => {
    const host = mountPostCard(
      makeGroup({ author_info: { avatar: AVATAR_URL } }),
      'direct'
    )
    const src = avatarImg(host)!.getAttribute('src') ?? ''
    expect(src.startsWith('https://upload-bbs.miyoushe.com/')).toBe(true)
    expect(src).toContain('x-oss-process')
  })

  it('微博头像强制走 /api/image?stream=1（图床有 Referer 防盗链且无 ACAO）', () => {
    const host = mountPostCard(
      makeGroup({
        provider: 'weibo',
        author_info: { uid: '9000000001', nickname: '微博作者', avatar: WEIBO_AVATAR }
      }),
      'direct'
    )
    const src = avatarImg(host)!.getAttribute('src') ?? ''
    expect(src).toContain('/api/image?')
    expect(src).toContain('stream=1')
    expect(decodeURIComponent(src)).toContain(WEIBO_AVATAR)
  })

  it('没有 avatar：回退首字圆牌（不是只剩文字），并带 aria-label', () => {
    const host = mountPostCard(makeGroup({ author_info: { nickname: '白昼泠泠' } }))
    expect(avatarImg(host)).toBeNull()
    const chip = host.querySelector<HTMLElement>('.post-head__avatar')!
    expect(chip).not.toBeNull()
    expect(chip.textContent?.trim()).toBe('白')
    expect(chip.getAttribute('role')).toBe('img')
    expect(chip.getAttribute('aria-label')).toBe('白昼泠泠 头像')
    // 昵称文字照旧在 meta 行里
    expect(host.querySelector('.post-head__author')?.textContent).toContain('白昼泠泠')
  })

  it('图片加载失败：退回首字圆牌（不留下破图）', async () => {
    const host = mountPostCard(makeGroup({ author_info: { avatar: AVATAR_URL } }))
    const img = avatarImg(host)!
    expect(img).not.toBeNull()
    img.dispatchEvent(new Event('error'))
    await nextTick()
    expect(avatarImg(host)).toBeNull()
    expect(host.querySelector('.post-head__avatar')?.textContent?.trim()).toBe('白')
  })
})

describe('PhotoCard 图下 info 栏作者头像', () => {
  function mountInfo(over: Record<string, unknown> = {}): HTMLElement {
    return mount(PhotoCard, {
      src: IMAGE_URL,
      title: '心海兔兔',
      author: '白昼泠泠',
      provider: 'miyoushe',
      imageMode: 'direct',
      info: true,
      mode: 'fav',
      ...over
    })
  }

  it('传了 authorAvatar：info 栏渲染头像，走 thumbUrlFor 缩略', () => {
    const host = mountInfo({ authorAvatar: AVATAR_URL })
    const img = host.querySelector<HTMLImageElement>('.photo-card__avatar img')!
    expect(img).not.toBeNull()
    const src = img.getAttribute('src') ?? ''
    expect(src).toContain('x-oss-process')
  })

  it('微博头像同样强制 stream=1', () => {
    const host = mountInfo({ provider: 'weibo', authorAvatar: WEIBO_AVATAR })
    const src = host.querySelector<HTMLImageElement>('.photo-card__avatar img')!.getAttribute('src') ?? ''
    expect(src).toContain('stream=1')
  })

  it('没传 / 加载失败：回退首字圆牌', async () => {
    const host = mountInfo()
    const chip = host.querySelector<HTMLElement>('.photo-card__avatar')!
    expect(chip.querySelector('img')).toBeNull()
    expect(chip.textContent?.trim()).toBe('白')
    expect(chip.getAttribute('aria-label')).toBe('白昼泠泠 头像')

    const withAvatar = mountInfo({ authorAvatar: AVATAR_URL })
    withAvatar.querySelector('.photo-card__avatar img')!.dispatchEvent(new Event('error'))
    await nextTick()
    expect(withAvatar.querySelector('.photo-card__avatar img')).toBeNull()
    expect(withAvatar.querySelector('.photo-card__avatar')?.textContent?.trim()).toBe('白')
  })
})
