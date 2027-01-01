import { describe, expect, it } from 'vitest'
import { withThumb } from '../../src/lib/thumb'
import { fileNameFromUrl } from '../../src/lib/download'

describe('skland 图床缩略图（OSS 样式）', () => {
  it('bbs.hycdn.cn 原图追加 style/thumbnail 样式', () => {
    const original = 'https://bbs.hycdn.cn/image/common/20261231/662153/abc.webp'
    expect(withThumb(original)).toBe(original + '?x-oss-process=style/thumbnail')
  })

  it('已有 x-oss-process 时覆盖为 style/thumbnail，不重复拼接', () => {
    const original = 'https://bbs.hycdn.cn/image/common/20261231/662153/abc.webp?x-oss-process=style/item_style'
    expect(withThumb(original)).toBe(
      'https://bbs.hycdn.cn/image/common/20261231/662153/abc.webp?x-oss-process=style/thumbnail'
    )
  })

  it('其它源不受影响', () => {
    const miyoushe = withThumb('https://upload-bbs.miyoushe.com/upload/a.jpg')
    expect(miyoushe).toContain('x-oss-process=')
    expect(miyoushe).not.toContain('style%2Fthumbnail')
    expect(miyoushe).not.toContain('style/thumbnail')
  })
})

describe('qq media helpers', () => {
  it('maps qpic original spec to grid compressed spec without encoding !', () => {
    const original = 'https://channel.qpic.cn/psc?/channel/AbC.123!/o=&bo=AAAA&ek=1&tl=1'
    const thumb = withThumb(original)
    expect(thumb).toContain('!/b=')
    expect(thumb).not.toContain('!/o=')
    expect(thumb).toContain('&bo=AAAA')
  })
  it('generates distinct stable filenames for qpic psc urls', () => {
    const a = fileNameFromUrl('https://channel.qpic.cn/psc?/channel/AAA!/o=&bo=1')
    const b = fileNameFromUrl('https://channel.qpic.cn/psc?/channel/BBB!/o=&bo=1')
    expect(a).toMatch(/^qq-cos-.+\.jpg$/)
    expect(a).not.toBe(b)
  })
})