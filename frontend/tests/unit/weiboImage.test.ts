import { describe, expect, it, vi } from 'vitest'
import { PROVIDER_STREAM_IMAGE, imageModeFor, providerNeedsStream, withThumb } from '../../src/lib/thumb'
import { imageUrlFor, thumbUrlFor } from '../../src/api/client'
import { fileNameFromUrl, downloadImage } from '../../src/lib/download'

const WEIBO_ORIGINAL = 'https://wx1.sinaimg.cn/large/006APoFYly1g1abc.jpg'
const WEIBO_MW1024 = 'https://wx1.sinaimg.cn/mw1024/006APoFYly1g1abc.jpg'
const WEIBO_MW2000 = 'https://wx1.sinaimg.cn/mw2000/006APoFYly1g1abc.jpg'
const WEIBO_SMALL = 'https://wx1.sinaimg.cn/small/006APoFYly1g1abc.jpg'

describe('weibo 图床缩略图（sinaimg 规格目录 → 网格 /mw1024/）', () => {
  // 档位实测（36 张真实微博图）：mw2000 p50 555 KB / max 1467 KB；mw1024 p50 292 KB / max 642 KB / 宽 1024；
  // mw720 p50 110 KB / max 223 KB；mw690 p50 147 KB。
  // 用户口径「清晰度优先」→ 选 mw1024（640 CSS 网格在 DPR 2 屏上只放大 1.25×，mw720 要 1.78×）。
  it('网格缩略图把 /large/ 换成 /mw1024/', () => {
    expect(withThumb(WEIBO_ORIGINAL)).toBe(WEIBO_MW1024)
  })

  it('orj<数字> 规格同样换成 /mw1024/', () => {
    expect(withThumb('https://wx2.sinaimg.cn/orj360/006APoFYly1g.jpg')).toBe(
      'https://wx2.sinaimg.cn/mw1024/006APoFYly1g.jpg'
    )
  })

  it('替换路径时保留其它 query，不做重编码', () => {
    expect(withThumb('https://wx3.sinaimg.cn/large/006APoFYly1g.jpg?foo=1&bar=a%20b')).toBe(
      'https://wx3.sinaimg.cn/mw1024/006APoFYly1g.jpg?foo=1&bar=a%20b'
    )
  })

  it('已是 mw2000 / bmiddle 等规格目录也统一归一成 /mw1024/（首屏不再夹带 1 MB 级图）', () => {
    expect(withThumb(WEIBO_MW2000)).toBe(WEIBO_MW1024)
    expect(withThumb('https://wx1.sinaimg.cn/bmiddle/006APoFYly1g.jpg')).toBe(
      'https://wx1.sinaimg.cn/mw1024/006APoFYly1g.jpg'
    )
    // thumb300 是 300×300 方裁；归一成 mw1024 后拿到的是不裁切的原比例图
    expect(withThumb('https://wx1.sinaimg.cn/thumb300/006APoFYly1g.jpg')).toBe(
      'https://wx1.sinaimg.cn/mw1024/006APoFYly1g.jpg'
    )
  })

  it('不是规格目录的路径原样返回（不认识的路径不动）', () => {
    const custom = 'https://wx1.sinaimg.cn/custom/006APoFYly1g.jpg'
    expect(withThumb(custom)).toBe(custom)
    expect(withThumb('https://wx1.sinaimg.cn/006APoFYly1g.jpg')).toBe(
      'https://wx1.sinaimg.cn/006APoFYly1g.jpg'
    )
  })

  it('其它源缩略图逻辑不受影响', () => {
    const miyoushe = withThumb('https://upload-bbs.miyoushe.com/upload/a.jpg')
    expect(miyoushe).toContain('x-oss-process=')
    expect(withThumb('https://example.com/a.jpg')).toBe('https://example.com/a.jpg')
  })

  it('文件名仍取 URL 末段（大图原图链接可下载）', () => {
    expect(fileNameFromUrl(WEIBO_ORIGINAL)).toBe('006APoFYly1g1abc.jpg')
  })
})

describe('weibo / skland 强制流式（不能直连 / 不能 302）', () => {
  it('providerNeedsStream 对 weibo 与 skland 为真，其它源（含 bilibili）为假', () => {
    expect(providerNeedsStream('weibo')).toBe(true)
    expect(providerNeedsStream('skland')).toBe(true)
    for (const provider of ['x', 'miyoushe', 'kuro', 'hoyolab', 'qq', 'bilibili', '']) {
      expect(providerNeedsStream(provider)).toBe(false)
    }
    expect(PROVIDER_STREAM_IMAGE.has('weibo')).toBe(true)
    expect(PROVIDER_STREAM_IMAGE.has('skland')).toBe(true)
    // bilibili 图床自带 ACAO: * 与 1 年强缓存，不能强制流式
    expect(PROVIDER_STREAM_IMAGE.has('bilibili')).toBe(false)
  })

  it('imageUrlFor / thumbUrlFor：skland 也走 stream=1（hycdn 无 Cache-Control）', () => {
    const skland = 'https://bbs.hycdn.cn/image/common/20261231/1/abc.webp'
    for (const mode of ['direct', 'proxy'] as const) {
      const url = imageUrlFor(skland, 'skland', mode)
      expect(url).toContain('/api/image')
      expect(url).toContain('stream=1')
      expect(url).toContain(encodeURIComponent(skland))
    }
    const thumb = thumbUrlFor(skland, 'skland', 'direct')
    expect(thumb).toContain('/api/image')
    expect(thumb).toContain('stream=1')
    expect(thumb).toContain(encodeURIComponent(skland))
  })

  it('imageUrlFor：weibo 无论设置是 direct 还是 proxy 都走 stream=1，且用原图 URL', () => {
    for (const mode of ['direct', 'proxy'] as const) {
      const url = imageUrlFor(WEIBO_ORIGINAL, 'weibo', mode)
      expect(url).toContain('/api/image')
      expect(url).toContain('stream=1')
      expect(url).toContain(encodeURIComponent(WEIBO_ORIGINAL))
    }
  })

  it('thumbUrlFor：weibo 用 mw1024 缩略图 + stream=1', () => {
    const url = thumbUrlFor(WEIBO_ORIGINAL, 'weibo', 'direct')
    expect(url).toContain('/api/image')
    expect(url).toContain('stream=1')
    expect(url).toContain(encodeURIComponent(WEIBO_MW1024))
    expect(url).not.toContain(encodeURIComponent(WEIBO_MW2000))
    // C1 修正：≤320 宽的用途（灯箱氛围底 / 胶片条 160）改走 /small/（200×133，实测 14.5 KB）。
    // 旧行为无视 width 一律大图，进一次微博详情要多下 5 张 mw2000 ≈ 10.6 MB。
    const small = thumbUrlFor(WEIBO_ORIGINAL, 'weibo', 'proxy', 160)
    expect(small).toContain(encodeURIComponent(WEIBO_SMALL))
    expect(small).toContain('stream=1')
    expect(small).not.toContain(encodeURIComponent(WEIBO_MW1024))
  })

  it('imageUrlFor：x 仍然强制直连（不带 /api/image）', () => {
    const xUrl = 'https://x.ailian.kdns.fr/media/pbs.twimg.com/media/abc?format=jpg&name=large'
    expect(imageModeFor('x', 'proxy')).toBe('direct')
    expect(imageUrlFor(xUrl, 'x', 'proxy')).toBe(xUrl)
    const thumb = thumbUrlFor(xUrl, 'x', 'proxy')
    expect(thumb).not.toContain('/api/image')
    expect(thumb).toContain('name=small')
  })

  it('imageUrlFor / thumbUrlFor：其它 provider 沿用用户设置', () => {
    const url = 'https://upload-bbs.miyoushe.com/upload/a.jpg'
    expect(imageUrlFor(url, 'miyoushe', 'direct')).toBe(url)
    const proxied = imageUrlFor(url, 'miyoushe', 'proxy')
    expect(proxied).toContain('/api/image')
    expect(proxied).not.toContain('stream=1')
    expect(thumbUrlFor(url, 'miyoushe', 'direct')).toContain('x-oss-process=')
    expect(thumbUrlFor('', 'weibo', 'direct')).toBe('')
    expect(imageUrlFor('', 'weibo', 'direct')).toBe('')
  })
})

describe('weibo 下载强制走服务端中转', () => {
  it('downloadImage 对 weibo 不发起 fetch，直接 /api/download', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, blob: async () => new Blob(['x']) }))
    vi.stubGlobal('fetch', fetchSpy)
    const created: HTMLAnchorElement[] = []
    // jsdom 里点 <a> 会触发未实现的导航，这里只做记录
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    const appendSpy = vi
      .spyOn(document.body, 'appendChild')
      .mockImplementation((node: Node) => {
        if (node instanceof HTMLAnchorElement) created.push(node)
        return node
      })
    try {
      const mode = await downloadImage(WEIBO_ORIGINAL, 'weibo')
      expect(mode).toBe('relay')
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(created.length).toBe(1)
      expect(created[0].href).toContain('/api/download')
      expect(created[0].href).toContain(encodeURIComponent(WEIBO_ORIGINAL))
      expect(created[0].download).toBe('006APoFYly1g1abc.jpg')
    } finally {
      clickSpy.mockRestore()
      appendSpy.mockRestore()
      vi.unstubAllGlobals()
    }
  })
})
