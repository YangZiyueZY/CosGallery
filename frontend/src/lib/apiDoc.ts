import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { safeHttpUrl } from './url'

export interface TocItem {
  id: string
  text: string
  level: number
}

export const API_DOC_FORBID_TAGS = [
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'base',
  'meta',
  'link',
  'svg',
  'math'
]

/** 仅执行 DOMPurify 消毒 + href 二次校验（可在浏览器直接验证原始 HTML 字符串） */
export function sanitizeApiHtml(rawHtml: string): string {
  const clean = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: API_DOC_FORBID_TAGS,
    FORBID_ATTR: ['style']
  })
  const doc = new DOMParser().parseFromString(clean, 'text/html')
  doc.querySelectorAll('a[href]').forEach((anchor) => {
    const rawHref = anchor.getAttribute('href') || ''
    if (rawHref.startsWith('#')) return // 文档内部相对锚点保留
    const safe = safeHttpUrl(rawHref)
    if (safe) {
      anchor.setAttribute('href', safe)
      anchor.setAttribute('target', '_blank')
      anchor.setAttribute('rel', 'noopener noreferrer')
    } else {
      anchor.removeAttribute('href')
      anchor.classList.add('api-doc__deadlink')
    }
  })
  return doc.body.innerHTML
}

/**
 * 用 marked 解析 Markdown → DOMPurify 严格消毒 → 链接校验 → 目录 id 生成。
 */
export function sanitizeApiMarkdown(markdown: string): { html: string; toc: TocItem[] } {
  const raw = marked.parse(markdown, { async: false }) as string
  const cleanHtml = sanitizeApiHtml(raw)
  const doc = new DOMParser().parseFromString(cleanHtml, 'text/html')

  const items: TocItem[] = []
  doc.querySelectorAll('h2, h3').forEach((heading, index) => {
    const id = `api-doc-h${index}`
    heading.id = id
    items.push({
      id,
      text: (heading.textContent || '').trim(),
      level: heading.tagName === 'H2' ? 2 : 3
    })
  })

  return { html: doc.body.innerHTML, toc: items }
}