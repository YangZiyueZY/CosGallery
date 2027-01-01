import { API_BASE } from '@/api/client'

/** 已知扩展名：图片 + 视频（视频帖的 mp4 直链也会走这里下载，别被补成 .jpg） */
const EXT_RE = /\.(jpe?g|png|webp|gif|avif|bmp|mp4|m4v|mov|webm)$/i
const SAFE_NAME_RE = /[^\w.\u4e00-\u9fa5-]+/g

/** 文件名取 URL 末段，保证带扩展名 */
export function fileNameFromUrl(url: string): string {
  let base = ''
  try {
    const parsed = new URL(url)
    const segments = parsed.pathname.split('/').filter(Boolean)
    base = decodeURIComponent(segments[segments.length - 1] ?? '')
  } catch {
    base = url.split('?')[0].split('/').filter(Boolean).pop() ?? ''
  }
  base = base.replace(SAFE_NAME_RE, '_').replace(/^_+|_+$/g, '')
  // QQ 图床路径统一是 /psc（文件名在查询参数 token 里），给个基于 URL 的稳定短后缀避免重名
  if (!base || base === 'psc') {
    let hash = 0
    for (let i = 0; i < url.length; i += 1) hash = ((hash << 5) - hash + url.charCodeAt(i)) | 0
    const tag = Math.abs(hash).toString(36).slice(0, 6)
    return base && base !== 'psc' ? base.replace(/^(.*?)(\.[^.]+)?$/, `$1_${tag}$2`) : `qq-cos-${tag}.jpg`
  }
  if (!EXT_RE.test(base)) base = `${base}.jpg`
  return base
}

export function saveBlob(blob: Blob, fileName: string): void {
  const href = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = href
  anchor.download = fileName
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(href), 10_000)
}

export function saveHref(href: string, fileName: string): void {
  const anchor = document.createElement('a')
  anchor.href = href
  anchor.download = fileName
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}

export type DownloadMode = 'blob' | 'relay'

/**
 * 图片 CDN 不带 Access-Control-Allow-Origin 的 provider：
 *   - skland：bbs.hycdn.cn 无 ACAO
 *   - hoyolab：upload-os-bbs.hoyolab.com 无 ACAO（浏览器 fetch 会被 CORS 拦掉）
 *   - weibo：*.sinaimg.cn 无 ACAO，且不带 Referer: https://weibo.com/ 直接 403
 * 这些直接走中转，省掉一次必然失败的 fetch。
 * bilibili（i0~i3.hdslb.com）带 ACAO: * 与强缓存，默认 fetch → blob，失败才回落中转。
 */
const RELAY_ONLY_PROVIDERS: ReadonlySet<string> = new Set(['skland', 'hoyolab', 'weibo'])

/**
 * 单图下载：
 *   - miyoushe / kuro / bilibili 图片 CDN 带 ACAO:* → fetch → blob → a[download]
 *   - skland / hoyolab 图片无 ACAO → 走 ${API_BASE}/api/download?url= 直接 a 标签（服务端 attachment）
 * 直连失败时自动回落到服务端中转，保证「点了就能下」。
 */
export async function downloadImage(url: string, provider: string): Promise<DownloadMode> {
  const fileName = fileNameFromUrl(url)
  if (!RELAY_ONLY_PROVIDERS.has(provider)) {
    try {
      const response = await fetch(url, {
        mode: 'cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer'
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const blob = await response.blob()
      if (!blob.size) throw new Error('内容为空')
      saveBlob(blob, fileName)
      return 'blob'
    } catch {
      /* 回落服务端中转 */
    }
  }
  saveHref(`${API_BASE}/api/download?url=${encodeURIComponent(url)}`, fileName)
  return 'relay'
}
