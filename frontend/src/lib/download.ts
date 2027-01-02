import { API_BASE } from '@/api/client'
import { resolveLicense } from '@/lib/governance'
import type { LicenseState } from '@/lib/governance'
import type { PostCopyright } from '@/api'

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
 * 保存原图门禁（T3-3）：只有转载授权判定为 restricted（republish_authorization === 1）才禁用；
 * 授权未知（字段缺失）与 allowed 一律允许。不传 gate 等价于「未知 = 允许」，
 * 所以既有调用方（GalleryView / FavoritesView / LightboxPane）不传第三个参数时行为完全不变。
 */
export interface DownloadGate {
  /** 作品上的版权 / 转载授权字段：FeedImage / FeedPost / 详情响应整对象可直接传 */
  copyright?: PostCopyright | null
  /** 已经判过的三态结果（传了就优先用它，不再重复判 copyright） */
  license?: LicenseState
}

/** 禁用保存原图的原因文案；允许保存返回空串 */
export function downloadBlockedReason(gate?: DownloadGate | null): string {
  if (!gate) return ''
  const state = gate.license ?? resolveLicense(gate)
  return state === 'restricted' ? '该作品禁止转载，仅可浏览' : ''
}

/** 该作品是否禁止保存原图 */
export function isDownloadBlocked(gate?: DownloadGate | null): boolean {
  return downloadBlockedReason(gate) !== ''
}

/** 保存原图被门禁拦下时抛出的错误（message 可直接给 toast 展示） */
export class DownloadBlockedError extends Error {
  readonly code = 'license_restricted'

  constructor(message = '该作品禁止转载，仅可浏览') {
    super(message)
    this.name = 'DownloadBlockedError'
  }
}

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
 * 门禁只拦「保存原图」这个动作：gate 判定为 restricted 时在发任何请求之前直接抛错；
 * /api/download 中转地址与下载分流逻辑本身不改（授权未知 / allowed 与改造前完全一致）。
 */
export async function downloadImage(
  url: string,
  provider: string,
  gate?: DownloadGate | null
): Promise<DownloadMode> {
  const blocked = downloadBlockedReason(gate)
  if (blocked) throw new DownloadBlockedError(blocked)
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
