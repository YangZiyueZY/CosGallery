import { describe, expect, it } from 'vitest'
import { sanitizeApiHtml, sanitizeApiMarkdown } from '../../src/lib/apiDoc'

describe('sanitizeApiMarkdown', () => {
  it('剥掉 svg/math、xlink:href、script、事件属性与危险链接', () => {
    const md = [
      '# 标题',
      '## 接口 A',
      '<svg><a xlink:href="javascript:alert(1)">svg-link</a></svg>',
      '外链纯文本 <a href="javascript:alert(2)">js-link</a> 与 [相对死链](./API-CONTRACT.md)',
      '<img src="x" onerror="alert(3)" />',
      '<form action="https://evil.example"><input value="x" /><button>go</button></form>',
      '<script>alert(4)</script>',
      '[外链](https://example.com/docs)',
      '[锚点](#接口-a)',
      '### 子标题'
    ].join('\n\n')
    const { html, toc } = sanitizeApiMarkdown(md)
    expect(html).not.toContain('xlink:href')
    expect(html).not.toMatch(/<svg[\s>]/i)
    expect(html).not.toMatch(/<math[\s>]/i)
    expect(html).not.toMatch(/<script/i)
    expect(html).not.toMatch(/<form/i)
    expect(html).not.toMatch(/<input/i)
    expect(html).not.toMatch(/<button/i)
    expect(html).not.toContain('onerror')
    expect(html).not.toContain('javascript:')

    const container = document.createElement('div')
    container.innerHTML = html
    const dead = container.querySelector('.api-doc__deadlink')
    expect(dead?.textContent).toBe('相对死链')
    expect(dead?.getAttribute('href')).toBeNull()
    const jsAnchor = Array.from(container.querySelectorAll('a')).find((a) => a.textContent === 'js-link')
    expect(jsAnchor?.getAttribute('href')).toBeNull()
    const ext = Array.from(container.querySelectorAll('a')).find((a) => a.textContent === '外链')
    expect(ext?.getAttribute('href')).toBe('https://example.com/docs')
    expect(ext?.getAttribute('target')).toBe('_blank')
    expect(ext?.getAttribute('rel')).toContain('noopener')
    const anchor = Array.from(container.querySelectorAll('a')).find((a) => a.textContent === '锚点')
    expect(decodeURIComponent(anchor?.getAttribute('href') || '')).toBe('#接口-a')
    expect(toc.length).toBe(2)
    expect(toc[0].id).toBe('api-doc-h0')
    expect(container.querySelector('#api-doc-h0')?.textContent).toContain('接口 A')
  })

  it('sanitizeApiHtml 对 svg xlink:href 与相对死链的处理', () => {
    const out = sanitizeApiHtml('<svg><a xlink:href="javascript:alert(1)">x</a></svg><a href="javascript:1">bad</a><a href="./API.md">rel</a><a href="#ok">ok</a>')
    expect(out).not.toContain('xlink:href')
    expect(out).not.toContain('javascript:')
    expect(out).toContain('href="#ok"')
    const div = document.createElement('div')
    div.innerHTML = out
    expect(div.querySelectorAll('.api-doc__deadlink').length).toBe(1)
    expect(div.querySelector('a:not([href])')?.textContent).toBe('bad')
  })
})