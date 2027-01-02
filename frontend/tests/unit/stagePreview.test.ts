/**
 * C1 灯箱舞台预览档（weibo / skland 大图）回归。
 *
 * 背景：微博原图 /large/ 实测 136 KB ~ 7.17 MB、森空岛原图 4333×6500 / 1.8 MB，
 * 灯箱舞台每帧直接上原图太慢（换帧要等大图）；改成舞台先给预览档，
 * 原图只在「原图」入口（#lbOpen 新窗口 / ZoomLayer 看原图）与下载时加载。
 *
 * 断言口径：
 *   1. 只有 weibo / skland 走预览档（微博 /orj1080/、森空岛 style/thumbnail），仍 stream=1；
 *   2. miyoushe / kuro / qq / hoyolab / bilibili / x 的舞台地址与原图地址完全一致
 *      （bilibili 必须是 hdslb 直链、不带 @ 缩放后缀 —— ui_check 有断言）；
 *   3. 下载 / 原图链接 / ZoomLayer 拿到的仍是原图；
 *   4. ZoomLayer 先显示预览档，原图下好再换上去；没有预览档时不额外预取。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

import {
  STAGE_PREVIEW_PROVIDERS,
  STAGE_PREVIEW_SKLAND_STYLE,
  STAGE_PREVIEW_WEIBO_SIZE,
  providerNeedsStagePreview,
  withStagePreview,
  withThumb
} from '../../src/lib/thumb'
import { imageUrlFor, stageUrlFor, thumbUrlFor } from '../../src/api/client'
import ZoomLayer from '../../src/components/detail/ZoomLayer.vue'

const WEIBO_ORIGINAL = 'https://wx2.sinaimg.cn/large/006PHFZegy1ikfgpvq5nnj325m2vju12.jpg'
const WEIBO_PREVIEW = 'https://wx2.sinaimg.cn/orj1080/006PHFZegy1ikfgpvq5nnj325m2vju12.jpg'
const SKLAND_ORIGINAL = 'https://bbs.hycdn.cn/image/common/20270101/368824/abc.webp'
const SKLAND_PREVIEW = SKLAND_ORIGINAL + '?x-oss-process=style/thumbnail'
const BILI_ORIGINAL = 'https://i0.hdslb.com/bfs/new_dyn/6f1c2b3d4e5f6a7b8c9d0e1f2a3b4c5d.jpg'

/** 从 /api/image?url=<encoded>&stream=1 里解出上游地址（便于按源站形态断言） */
function upstreamOf(apiUrl: string): string {
  const query = apiUrl.split('?')[1] ?? ''
  for (const pair of query.split('&')) {
    const [key, value = ''] = pair.split('=')
    if (key === 'url') return decodeURIComponent(value)
  }
  return ''
}

describe('舞台预览档：provider 分支', () => {
  it('只有 weibo / skland 需要预览档', () => {
    expect(providerNeedsStagePreview('weibo')).toBe(true)
    expect(providerNeedsStagePreview('skland')).toBe(true)
    for (const provider of ['miyoushe', 'kuro', 'qq', 'hoyolab', 'bilibili', 'x', '']) {
      expect(providerNeedsStagePreview(provider)).toBe(false)
    }
    expect([...STAGE_PREVIEW_PROVIDERS].sort()).toEqual(['skland', 'weibo'])
  })

  it('微博：舞台地址 = /orj1080/ 预览档 + /api/image?stream=1（direct / proxy 都一样）', () => {
    for (const mode of ['direct', 'proxy'] as const) {
      const url = stageUrlFor(WEIBO_ORIGINAL, 'weibo', mode)
      expect(url).toContain('/api/image')
      expect(url).toContain('stream=1')
      expect(upstreamOf(url)).toBe(WEIBO_PREVIEW)
      // 舞台绝不请求 /large/ 原图
      expect(upstreamOf(url)).not.toContain('/large/')
    }
  })

  it('森空岛：舞台地址 = style/thumbnail（短边 492，用户口径省流量优先）+ stream=1', () => {
    for (const mode of ['direct', 'proxy'] as const) {
      const url = stageUrlFor(SKLAND_ORIGINAL, 'skland', mode)
      expect(url).toContain('stream=1')
      expect(upstreamOf(url)).toBe(SKLAND_PREVIEW)
      expect(upstreamOf(url)).toContain('x-oss-process=style/thumbnail')
      // 舞台不再要全分辨率再编码的 item_style（86–1397 KB、p50 690 KB，是 thumbnail 中位的约 20 倍）
      expect(upstreamOf(url)).not.toContain('style/item_style')
    }
  })

  it('其它 provider 的舞台地址与原图地址逐字相同（保持原图）', () => {
    const cases: Array<[string, string]> = [
      ['miyoushe', 'https://upload-bbs.miyoushe.com/upload/a.jpg'],
      ['kuro', 'https://prod-alicdn-community.kurobbs.com/x/a.jpg'],
      ['hoyolab', 'https://upload-os-bbs.hoyolab.com/a.jpg'],
      ['qq', 'https://channel.qpic.cn/psc?/channel/AbC!/o=&bo=1'],
      ['bilibili', BILI_ORIGINAL],
      ['x', 'https://x.ailian.kdns.fr/media/pbs.twimg.com/media/abc?format=jpg&name=large']
    ]
    for (const [provider, url] of cases) {
      for (const mode of ['direct', 'proxy'] as const) {
        expect(stageUrlFor(url, provider, mode)).toBe(imageUrlFor(url, provider, mode))
      }
    }
    expect(stageUrlFor('', 'weibo', 'direct')).toBe('')
    expect(stageUrlFor('', 'miyoushe', 'direct')).toBe('')
  })

  it('Bilibili 舞台保持 hdslb 原图：直链不带 @ 缩放后缀、不走 stream=1', () => {
    const direct = stageUrlFor(BILI_ORIGINAL, 'bilibili', 'direct')
    expect(direct).toBe(BILI_ORIGINAL)
    expect(direct).not.toContain('@')
    const proxied = stageUrlFor(BILI_ORIGINAL, 'bilibili', 'proxy')
    expect(upstreamOf(proxied)).toBe(BILI_ORIGINAL)
    expect(proxied).not.toContain('stream=1')
    expect(proxied).not.toContain('@')
    // 网格缩略图仍走 @640w.webp（本次改动不碰网格）
    expect(thumbUrlFor(BILI_ORIGINAL, 'bilibili', 'direct')).toBe(BILI_ORIGINAL + '@640w.webp')
  })
})

describe('withStagePreview：图床形态', () => {
  it('微博各种规格目录都归一成 orj1080，query 原样保留', () => {
    for (const dir of ['large', 'orj480', 'orj1080', 'mw2000', 'mw1024', 'mw720', 'bmiddle', 'thumbnail', 'square']) {
      expect(withStagePreview(`https://wx1.sinaimg.cn/${dir}/pid.jpg`)).toBe(
        'https://wx1.sinaimg.cn/orj1080/pid.jpg'
      )
    }
    expect(withStagePreview('https://wx3.sinaimg.cn/large/pid.jpg?foo=1&bar=a%20b')).toBe(
      'https://wx3.sinaimg.cn/orj1080/pid.jpg?foo=1&bar=a%20b'
    )
    expect(STAGE_PREVIEW_WEIBO_SIZE).toBe('orj1080')
  })

  it('微博动图不降档（压缩会丢动画），其它未知路径也不动', () => {
    const gif = 'https://wx1.sinaimg.cn/large/pid.gif'
    expect(withStagePreview(gif)).toBe(gif)
    // 小规格（thumb300）也升到 orj1080：舞台要的是 1080 宽的预览，不是 300 宽的糊图
    expect(withStagePreview('https://wx1.sinaimg.cn/thumb300/pid.jpg')).toBe(
      'https://wx1.sinaimg.cn/orj1080/pid.jpg'
    )
    // 不是规格目录的路径不动（由其它图床 / 未知来源兜底）
    expect(withStagePreview('https://wx1.sinaimg.cn/custom/pid.jpg')).toBe(
      'https://wx1.sinaimg.cn/custom/pid.jpg'
    )
    expect(withStagePreview('https://example.com/a.jpg')).toBe('https://example.com/a.jpg')
    expect(withStagePreview('blob:http://localhost/abc')).toBe('blob:http://localhost/abc')
  })

  it('森空岛换成 style/thumbnail，已有 x-oss-process 时覆盖不叠加', () => {
    expect(withStagePreview(SKLAND_ORIGINAL)).toBe(SKLAND_PREVIEW)
    expect(withStagePreview(SKLAND_ORIGINAL + '?x-oss-process=image/resize,w_1600')).toBe(
      SKLAND_PREVIEW
    )
    // 上一轮的舞台档（item_style）喂回来时同样覆盖，不会出现两个 x-oss-process
    expect(withStagePreview(SKLAND_ORIGINAL + '?x-oss-process=style/item_style')).toBe(
      SKLAND_PREVIEW
    )
    expect(STAGE_PREVIEW_SKLAND_STYLE).toBe('style/thumbnail')
  })

  it('网格与舞台分档：微博网格 mw1024、森空岛网格与舞台同为 style/thumbnail、米游社仍 x-oss-process', () => {
    expect(withThumb(WEIBO_ORIGINAL)).toBe('https://wx2.sinaimg.cn/mw1024/006PHFZegy1ikfgpvq5nnj325m2vju12.jpg')
    // 森空岛网格与舞台都是 style/thumbnail（15–72 KB，p50 35 KB）：省流量优先，站内两条入口同档
    expect(withThumb(SKLAND_ORIGINAL)).toBe(SKLAND_ORIGINAL + '?x-oss-process=style/thumbnail')
    expect(withStagePreview(SKLAND_ORIGINAL)).toBe(SKLAND_PREVIEW)
    expect(withThumb('https://upload-bbs.miyoushe.com/upload/a.jpg')).toContain('x-oss-process=')
  })

  it('微博 ≤320 宽的小图落 /small/（灯箱氛围底 / 胶片条不再拉网格图）', () => {
    // 进一次微博详情：氛围底 + 胶片条最多 5 张，旧行为是 5 × mw2000 ≈ 10.6 MB
    expect(withThumb(WEIBO_ORIGINAL, 160)).toBe(
      'https://wx2.sinaimg.cn/small/006PHFZegy1ikfgpvq5nnj325m2vju12.jpg'
    )
    expect(withThumb(WEIBO_ORIGINAL, 320)).toContain('/small/')
    // 网格（640）与其它宽度落 mw1024（实测 1024 宽 / p50 292 KB / max 642 KB；mw720 是 p50 110 KB）
    expect(withThumb(WEIBO_ORIGINAL, 640)).toContain('/mw1024/')
    expect(withThumb(WEIBO_ORIGINAL, 480)).toContain('/mw1024/')
    expect(withThumb(WEIBO_ORIGINAL, 640)).not.toContain('/mw2000/')
    expect(withThumb(WEIBO_ORIGINAL, 640)).not.toContain('/mw720/')
  })
})

describe('ZoomLayer：预览档先上，原图到了再换', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })

  it('先显示预览档，原图 probe 载入成功后换成原图', async () => {
    const probes: FakeImage[] = []
    class FakeImage {
      src = ''
      decoding = ''
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor() {
        probes.push(this)
      }
    }
    vi.stubGlobal('Image', FakeImage)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(ZoomLayer, { src: WEIBO_ORIGINAL, previewSrc: WEIBO_PREVIEW, counter: '001 / 020' })
    })
    app.mount(host)
    await nextTick()
    const img = host.querySelector('.zoom__img') as HTMLImageElement
    expect(img.getAttribute('src')).toBe(WEIBO_PREVIEW)
    expect(host.querySelector('.zoom__hint')).toBeTruthy()
    expect(probes).toHaveLength(1)
    expect(probes[0]!.src).toBe(WEIBO_ORIGINAL)
    probes[0]!.onload?.()
    await nextTick()
    expect(img.getAttribute('src')).toBe(WEIBO_ORIGINAL)
    expect(host.querySelector('.zoom__hint')).toBeFalsy()
    app.unmount()
  })

  it('没有预览档（其它 provider）直接用原图，不额外预取', async () => {
    const probes: unknown[] = []
    class FakeImage {
      src = ''
      decoding = ''
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor() {
        probes.push(this)
      }
    }
    vi.stubGlobal('Image', FakeImage)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(ZoomLayer, { src: BILI_ORIGINAL, previewSrc: BILI_ORIGINAL })
    })
    app.mount(host)
    await nextTick()
    const img = host.querySelector('.zoom__img') as HTMLImageElement
    expect(img.getAttribute('src')).toBe(BILI_ORIGINAL)
    expect(probes).toHaveLength(0)
    expect(host.querySelector('.zoom__hint')).toBeFalsy()
    app.unmount()
  })
})

describe('LightboxPane 接线：舞台用预览档，原图入口仍是原图', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })

  it('微博：主图用 orj1080 预览档；#lbOpen 仍指向 /large/ 原图', async () => {
    vi.resetModules()
    vi.doMock('@/api', () => ({
      apiUrl: (path: string, params?: Record<string, unknown>) => {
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
        post_url: 'https://weibo.com/1/a',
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
    vi.doMock('@/lib/download', () => ({
      downloadBlockedReason: () => '',
      downloadImage: async () => 'relay'
    }))
    vi.doMock('@/stores/favorites', () => ({
      useFavoritesStore: () => ({ has: () => false, add: async () => true, remove: async () => true })
    }))
    vi.doMock('@/stores/profile', () => ({
      useProfileStore: () => ({ awardView: () => true, awardFavorite: () => true })
    }))
    const pinia = createPinia()
    setActivePinia(pinia)
    const LightboxPane = (await import('../../src/components/LightboxPane.vue')).default
    const { useViewerStore } = await import('../../src/stores/viewer')
    const { useSettingsStore } = await import('../../src/stores/settings')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(LightboxPane)
    app.use(pinia)
    app.mount(host)
    const viewer = useViewerStore()
    useSettingsStore().save({ autoplay: false })
    viewer.show(
      [
        {
          url: WEIBO_ORIGINAL,
          title: '微博测试帖',
          author: '测试作者',
          post_url: 'https://weibo.com/1/a',
          provider: 'weibo',
          post_id: '5382330291590431',
          game: '原神',
          source: 'hot',
          width: 2048,
          height: 2731,
          index: 1,
          total: 2,
          crumb: '原神 · 热门'
        }
      ],
      0
    )
    await nextTick()
    await nextTick()
    const img = host.querySelector('#lbImg') as HTMLImageElement
    const src = img.getAttribute('src') ?? ''
    expect(src).toContain('stream=1')
    expect(upstreamOf(src)).toBe(WEIBO_PREVIEW)
    // 「原图」新窗口入口（#lbOpen）仍指原图 /large/
    const openLink = host.querySelector('#lbOpen') as HTMLAnchorElement | null
    expect(openLink?.getAttribute('href')).toBe(WEIBO_ORIGINAL)
    app.unmount()
  })
})
