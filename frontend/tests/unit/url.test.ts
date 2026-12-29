import { describe, expect, it } from 'vitest'
import { safeHttpUrl } from '../../src/lib/url'

describe('safeHttpUrl', () => {
  it('接受合法 https/http 并规范化', () => {
    expect(safeHttpUrl('HTTPS://Example.COM/path?q=1')).toBe('https://example.com/path?q=1')
    expect(safeHttpUrl('http://127.0.0.1:8080/a.jpg')).toBe('http://127.0.0.1:8080/a.jpg')
    expect(safeHttpUrl('  https://cdn.example.com/x.png  ')).toBe('https://cdn.example.com/x.png')
  })

  it('拒绝危险协议与非 http 链接', () => {
    expect(safeHttpUrl('javascript:alert(1)')).toBe('')
    expect(safeHttpUrl('JaVaScRiPt:alert(1)')).toBe('')
    expect(safeHttpUrl('data:text/html,<script>alert(1)</script>')).toBe('')
    expect(safeHttpUrl('vbscript:msgbox(1)')).toBe('')
    expect(safeHttpUrl('ftp://example.com/a')).toBe('')
    expect(safeHttpUrl('/relative/path')).toBe('')
    expect(safeHttpUrl('//evil.com/x')).toBe('')
    expect(safeHttpUrl('https://')).toBe('')
    expect(safeHttpUrl('')).toBe('')
    expect(safeHttpUrl(null)).toBe('')
    expect(safeHttpUrl(undefined)).toBe('')
    expect(safeHttpUrl(123)).toBe('')
    expect(safeHttpUrl({ toString: () => 'https://example.com' })).toBe('')
  })
})