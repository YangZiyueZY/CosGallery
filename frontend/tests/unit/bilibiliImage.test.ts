import { describe, expect, it, vi } from 'vitest'
import { GRID_THUMB_WIDTH, PROVIDER_STREAM_IMAGE, providerNeedsStream, withThumb } from '../../src/lib/thumb'
import { imageUrlFor, thumbUrlFor } from '../../src/api/client'
import { downloadImage, fileNameFromUrl } from '../../src/lib/download'

const BILI_ORIGINAL = 'https://i0.hdslb.com/bfs/new_dyn/6f1c2b3d4e5f6a7b8c9d0e1f2a3b4c5d.jpg'
const BILI_GRID = BILI_ORIGINAL + '@640w.webp'
const BILI_FILENAME = '6f1c2b3d4e5f6a7b8c9d0e1f2a3b4c5d.jpg'

describe('bilibili 图床缩略图（hdslb 后缀 @640w.webp）', () => {
  it('无后缀原图追加 @640w.webp（默认宽度即 GRID_THUMB_WIDTH）', () => {
    expect(GRID_THUMB_WIDTH).toBe(640)
    expect(withThumb(BILI_ORIGINAL)).toBe(BILI_GRID)
  })

  it('i0~i3 及 *.hdslb.com 子域同样处理', () => {
    for (const host of ['i0.hdslb.com', 'i1.hdslb.com', 'i2.hdslb.com', 'i3.hdslb.com', 'i9.hdslb.com']) {
      expect(withThumb('https://' + host + '/bfs/article/a.jpg')).toBe('https://' + host + '/bfs/article/a.jpg@640w.webp')
    }
  })

  it('已有 @ 后缀时替换而不是叠加', () => {
    expect(withThumb(BILI_ORIGINAL + '@100w.webp')).toBe(BILI_GRID)
    expect(withThumb(BILI_ORIGINAL + '@640w_1e_1c.webp')).toBe(BILI_GRID)
    expect(withThumb(BILI_ORIGINAL + '@320w_200h_1c.png')).toBe(BILI_GRID)
    // 已是目标后缀：幂等
    expect(withThumb(BILI_GRID)).toBe(BILI_GRID)
  })

  it('保留 query 且不做重编码', () => {
    expect(withThumb(BILI_ORIGINAL + '?foo=1&bar=a%20b')).toBe(BILI_GRID + '?foo=1&bar=a%20b')
    expect(withThumb(BILI_ORIGINAL + '@100w.webp?foo=1&bar=a%20b')).toBe(BILI_GRID + '?foo=1&bar=a%20b')
  })

  it('宽度可调（灯箱胶片 160w），不改变其它源', () => {
    expect(withThumb(BILI_ORIGINAL, 160)).toBe(BILI_ORIGINAL + '@160w.webp')
    expect(withThumb(BILI_ORIGINAL, 320)).toBe(BILI_ORIGINAL + '@320w.webp')
    const miyoushe = withThumb('https://upload-bbs.miyoushe.com/upload/a.jpg')
    expect(miyoushe).toContain('x-oss-process=')
    expect(miyoushe).not.toContain('@640w.webp')
  })

  it('形似域名与普通域名不受影响', () => {
    expect(withThumb('https://evil-hdslb.com/a.jpg')).toBe('https://evil-hdslb.com/a.jpg')
    expect(withThumb('https://example.com/a.jpg')).toBe('https://example.com/a.jpg')
    expect(withThumb('/local/a.jpg')).toBe('/local/a.jpg')
  })
})

describe('bilibili 不强制流式（hdslb 有 ACAO + 1 年强缓存）', () => {
  it('providerNeedsStream / PROVIDER_STREAM_IMAGE 不含 bilibili', () => {
    expect(providerNeedsStream('bilibili')).toBe(false)
    expect(PROVIDER_STREAM_IMAGE.has('bilibili')).toBe(false)
  })

  it('imageUrlFor：灯箱/下载用原图（不带 @ 后缀），proxy 模式走 /api/image 但不带 stream=1', () => {
    expect(imageUrlFor(BILI_ORIGINAL, 'bilibili', 'direct')).toBe(BILI_ORIGINAL)
    const proxied = imageUrlFor(BILI_ORIGINAL, 'bilibili', 'proxy')
    expect(proxied).toContain('/api/image')
    expect(proxied).not.toContain('stream=1')
    expect(proxied).toContain(encodeURIComponent(BILI_ORIGINAL))
    expect(proxied).not.toContain(encodeURIComponent('@640w.webp'))
  })

  it('thumbUrlFor：网格用 @640w.webp，直连与 302 中转都不带 stream=1', () => {
    expect(thumbUrlFor(BILI_ORIGINAL, 'bilibili', 'direct')).toBe(BILI_GRID)
    const proxied = thumbUrlFor(BILI_ORIGINAL, 'bilibili', 'proxy')
    expect(proxied).toContain('/api/image')
    expect(proxied).not.toContain('stream=1')
    expect(proxied).toContain(encodeURIComponent(BILI_GRID))
    // 已带 @ 后缀的原图不会叠加成两个后缀
    expect(thumbUrlFor(BILI_ORIGINAL + '@100w.webp', 'bilibili', 'direct')).toBe(BILI_GRID)
    expect(thumbUrlFor(BILI_ORIGINAL, 'bilibili', 'direct', 160)).toBe(BILI_ORIGINAL + '@160w.webp')
  })

  it('fileNameFromUrl 取原图末段（下载文件名）', () => {
    expect(fileNameFromUrl(BILI_ORIGINAL)).toBe(BILI_FILENAME)
  })
})

describe('bilibili 下载：先 fetch → blob，失败回落 /api/download', () => {
  async function runDownload(fetchImpl: () => Promise<unknown>) {
    const fetchSpy = vi.fn(fetchImpl)
    vi.stubGlobal('fetch', fetchSpy)
    const created: HTMLAnchorElement[] = []
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    const appendSpy = vi.spyOn(document.body, 'appendChild').mockImplementation((node: Node) => {
      if (node instanceof HTMLAnchorElement) created.push(node)
      return node
    })
    const createSpy = vi.fn(() => 'blob:bilibili')
    Object.defineProperty(URL, 'createObjectURL', { value: createSpy, configurable: true, writable: true })
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true, writable: true })
    try {
      const mode = await downloadImage(BILI_ORIGINAL, 'bilibili')
      return { mode, fetchSpy, created }
    } finally {
      clickSpy.mockRestore()
      appendSpy.mockRestore()
      vi.unstubAllGlobals()
    }
  }

  it('CDN 带 ACAO：downloadImage 走 fetch → blob 直连', async () => {
    const { mode, fetchSpy, created } = await runDownload(async () => ({
      ok: true,
      blob: async () => new Blob(['x'], { type: 'image/jpeg' })
    }))
    expect(mode).toBe('blob')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(String((fetchSpy.mock.calls[0] as unknown[])[0])).toBe(BILI_ORIGINAL)
    expect(created.length).toBe(1)
    expect(created[0].href).toBe('blob:bilibili')
    expect(created[0].download).toBe(BILI_FILENAME)
  })

  it('直连失败时回落 /api/download 服务端中转', async () => {
    const { mode, created } = await runDownload(async () => {
      throw new Error('cors')
    })
    expect(mode).toBe('relay')
    expect(created.length).toBe(1)
    expect(created[0].href).toContain('/api/download')
    expect(created[0].href).toContain(encodeURIComponent(BILI_ORIGINAL))
    expect(created[0].download).toBe(BILI_FILENAME)
  })
})
