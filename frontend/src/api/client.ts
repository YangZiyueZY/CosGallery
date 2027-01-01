import type { ApiErrorBody } from './types'
import { GRID_THUMB_WIDTH, imageModeFor, providerNeedsStream, withThumb } from '@/lib/thumb'

/**
 * API 基地址：VITE_API_BASE 为空 → 同源（dev / preview 用 vite 代理转发 /api）。
 * 生产静态站部署时把 VITE_API_BASE 指向 Worker / 后端地址。
 */
export const API_BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/+$/, '')

export type QueryValue = string | number | boolean | null | undefined

export interface ApiErrorOptions {
  status: number
  code: string
  requestId?: string
  retryAfter?: number
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly requestId: string
  readonly retryAfter: number

  constructor(message: string, options: ApiErrorOptions) {
    super(message)
    this.name = 'ApiError'
    this.status = options.status
    this.code = options.code
    this.requestId = options.requestId ?? ''
    this.retryAfter = options.retryAfter ?? 0
  }

  /** 给用户看的完整说明：中文 detail + 机器码 + 请求号 */
  get display(): string {
    const bits = [this.message]
    if (this.code) bits.push(`[${this.code}]`)
    if (this.requestId) bits.push(`request_id=${this.requestId}`)
    return bits.join(' ')
  }
}

export function buildQuery(params?: Record<string, QueryValue>): string {
  if (!params) return ''
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '') continue
    search.set(key, String(value))
  }
  const query = search.toString()
  return query ? `?${query}` : ''
}

export function apiUrl(path: string, params?: Record<string, QueryValue>): string {
  return `${API_BASE}${path}${buildQuery(params)}`
}

/** 图片地址：direct 直连源站；proxy 走 /api/image（服务端默认 302 到源站，浏览器直连 CDN） */
export function imageUrl(url: string, mode: 'direct' | 'proxy'): string {
  if (!url) return ''
  if (mode === 'proxy') return apiUrl('/api/image', { url })
  return url
}

/**
 * 需要由 Worker 返回图片字节时（fetch → blob、收藏 IndexedDB 缓存等）使用：加 stream=1 强制流式透传。
 * 普通 <img> 显示用 imageUrl(proxy) 即可，服务端会 302 到源站，省 Worker 流量。
 */
export function imageStreamUrl(url: string): string {
  return apiUrl('/api/image', { url, stream: 1 })
}

/** 列表缩略图的强制流式版本（先按 CDN 能力压成缩略图，再 stream=1 走 Worker 字节流）。 */
export function thumbStreamUrl(url: string, width: number = GRID_THUMB_WIDTH): string {
  return imageStreamUrl(withThumb(url, width))
}

/**
 * 列表/网格用图：先按 CDN 能力压成缩略图，再按图片来源偏好决定直连或中转。
 * 灯箱与下载仍应使用原图地址（走 imageUrl），不要用这个。
 */
export function thumbUrl(
  url: string,
  mode: 'direct' | 'proxy',
  width: number = GRID_THUMB_WIDTH
): string {
  return imageUrl(withThumb(url, width), mode)
}

/**
 * provider-aware 的图片地址：
 *   - weibo：图床（*.sinaimg.cn）有防盗链且无 ACAO → 强制 /api/image?stream=1 透传，
 *     既不能直连也不能用默认 302（浏览器直连必然 403）。
 *   - x：X-Proxy 媒体自带 ACAO 但后端取不到 → 强制直连。
 *   - bilibili：i*.hdslb.com 自带 ACAO: * 与长缓存（1 年），不走 stream=1，
 *     按用户设置直连 / 302，仅网格缩略图加 @640w.webp 后缀。
 *   - 其它：沿用 imageModeFor 的现有行为（用户设置）。
 */
export function imageUrlFor(
  url: string,
  provider: string,
  mode: 'direct' | 'proxy'
): string {
  if (!url) return ''
  if (providerNeedsStream(provider)) return imageStreamUrl(url)
  return imageUrl(url, imageModeFor(provider, mode))
}

/** provider-aware 的缩略图地址（先按 CDN 能力压缩，再按 provider 决定直连 / 流式 / 302）。 */
export function thumbUrlFor(
  url: string,
  provider: string,
  mode: 'direct' | 'proxy',
  width: number = GRID_THUMB_WIDTH
): string {
  if (!url) return ''
  if (providerNeedsStream(provider)) return thumbStreamUrl(url, width)
  return thumbUrl(url, imageModeFor(provider, mode), width)
}

/** 下载中转地址：森空岛图片无 ACAO，必须服务端 attachment 中转 */
export function downloadUrl(url: string): string {
  return apiUrl('/api/download', { url })
}

export async function apiGet<T>(
  path: string,
  params?: Record<string, QueryValue>,
  options: { signal?: AbortSignal } = {}
): Promise<T> {
  let response: Response
  try {
    response = await fetch(apiUrl(path, params), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: options.signal
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new ApiError('无法连接 API 服务，请确认后端已启动', { status: 0, code: 'network_error' })
  }

  const text = await response.text()
  let body: unknown = null
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
  }

  if (!response.ok) {
    const detail = (body ?? {}) as Partial<ApiErrorBody>
    throw new ApiError(detail.detail || `请求失败（HTTP ${response.status}）`, {
      status: response.status,
      code: detail.code || `http_${response.status}`,
      requestId: detail.request_id || response.headers.get('X-Request-ID') || '',
      retryAfter: Number(response.headers.get('Retry-After') || 0)
    })
  }

  return body as T
}
