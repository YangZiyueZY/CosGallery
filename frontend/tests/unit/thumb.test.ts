import { describe, expect, it } from 'vitest'
import { withThumb } from '../../src/lib/thumb'
import { fileNameFromUrl } from '../../src/lib/download'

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