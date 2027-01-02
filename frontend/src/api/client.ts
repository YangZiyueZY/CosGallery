import type { ApiErrorBody } from './types'
import {
  GRID_THUMB_WIDTH,
  imageModeFor,
  providerNeedsStagePreview,
  providerNeedsStream,
  withStagePreview,
  withThumb
} from '@/lib/thumb'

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

/**
 * provider-aware 的「舞台主图地址」：详情/灯箱主图用。
 *
 * 背景：微博原图 /large/ 实测 136 KB ~ 7.17 MB（2048×2731 那张 7.17 MB），森空岛原图
 * 4333×6500 / 1.8 MB —— 灯箱舞台每帧直接上原图，连播时每张都要等大图才能显示。
 *   - weibo：换成 /orj1080/（36 张实测 23–419 KB、p50 219 KB、宽 1080；原图 136 KB ~ 7.17 MB）；
 *   - skland：换成 ?x-oss-process=style/thumbnail（短边 492、18 张实测 15–72 KB、p50 35 KB；
 *     用户口径「**省流量优先**」：它比全分辨率再编码的 style/item_style（86–1397 KB、p50 690 KB，
 *     中位约 20 倍）和小得多，代价是 682×640 的桌面舞台框上要放大 1.0–1.39×、略软，用户接受；
 *     hycdn 只认 thumbnail / item_style / small 三个样式，没有 492 与全分辨率之间的中间档。
 *     网格同样是 style/thumbnail；下载 / 「原图」入口仍拿裸原图）；
 *   - 两者都仍然走 /api/image?stream=1（微博图床要 Referer 且无 ACAO；hycdn 无 Cache-Control，
 *     都必须服务端透传）；
 *   - 其余 provider（miyoushe / kuro / qq / hoyolab / bilibili / x）：**保持原图**，
 *     与 imageUrlFor 完全一致（bilibili 的 hdslb 直链不带 @ 缩放后缀，ui_check 有断言）。
 *
 * 微博 / 森空岛的**裸原图**仍走 imageUrlFor：下载（lib/download.ts）、#lbOpen 新窗口、
 * ZoomLayer 看原图都用它；档位常量与实测数字见 lib/thumb.ts。
 */
export function stageUrlFor(
  url: string,
  provider: string,
  mode: 'direct' | 'proxy'
): string {
  if (!url) return ''
  if (!providerNeedsStagePreview(provider)) return imageUrlFor(url, provider, mode)
  // weibo / skland 都在 PROVIDER_STREAM_IMAGE 里：预览档同样只能 stream=1（不能直连 / 302）
  return imageStreamUrl(withStagePreview(url))
}

/** 下载中转地址：森空岛图片无 ACAO，必须服务端 attachment 中转 */
export function downloadUrl(url: string): string {
  return apiUrl('/api/download', { url })
}

/* ======================= 内存响应缓存（参考站规范 §7） ======================= */
/**
 * 参考站规范 §7「网络层缓存」：内存 Map + TTL 90s + 上限 120 条 + 同键 in-flight 去重 + 12s 超时。
 * 约定：
 *   - 只缓存**成功响应**；错误一律不缓存，保证「错误横幅 + 重试」语义不变；
 *   - 缓存值是响应体的引用，调用方只能读、不得原地修改（需要改就自己拷一份）；
 *   - `refresh=1` 跳过读缓存（拿到的新结果仍写回缓存），用于用户点「刷新」；
 *   - 每个调用方的 `AbortSignal` 只影响它自己；所有调用方都取消时才取消底层请求。
 */
export const API_CACHE_TTL_MS = 90_000
/** 缓存条目上限；超出按 LRU 淘汰最久未用的一条 */
export const API_CACHE_MAX_ENTRIES = 120
/** 单次请求超时（含读取响应体）；超时归一成 ApiError（code = timeout） */
export const API_TIMEOUT_MS = 12_000

/** 必须实时的接口不进缓存：健康检查是 60s 轮询的探活，缓存会掩盖后端宕机 */
const NO_CACHE_PATHS = new Set(['/api/health'])

interface CacheEntry {
  expiresAt: number
  value: unknown
}

/** URL → 响应缓存；Map 的插入顺序就是 LRU 顺序（命中时 delete + set 移到队尾） */
const responseCache = new Map<string, CacheEntry>()

interface InFlightEntry {
  controller: AbortController
  promise: Promise<unknown>
  /** 仍挂着的调用方数量；归零且是被取消时，底层请求也一起取消 */
  subscribers: number
  settled: boolean
}

/** URL → 在途请求（同键并发只发一次真实请求） */
const inFlight = new Map<string, InFlightEntry>()

/** 读缓存：命中顺带刷新 LRU 顺序；过期的当场删除 */
function readCache(url: string): { hit: boolean; value: unknown } {
  const entry = responseCache.get(url)
  if (!entry) return { hit: false, value: null }
  if (entry.expiresAt <= Date.now()) {
    responseCache.delete(url)
    return { hit: false, value: null }
  }
  responseCache.delete(url)
  responseCache.set(url, entry)
  return { hit: true, value: entry.value }
}

/** 写缓存并做 LRU 淘汰（超过上限删队头最久未用的） */
function writeCache(url: string, value: unknown): void {
  responseCache.delete(url)
  responseCache.set(url, { expiresAt: Date.now() + API_CACHE_TTL_MS, value })
  while (responseCache.size > API_CACHE_MAX_ENTRIES) {
    const oldest = responseCache.keys().next()
    if (oldest.done) break
    responseCache.delete(oldest.value)
  }
}

/** 清空响应缓存（单测 / 用户手动刷新全站时用） */
export function clearApiCache(): void {
  responseCache.clear()
}

/** 当前缓存条目数（单测与调试用） */
export function apiCacheSize(): number {
  return responseCache.size
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

function timeoutError(): ApiError {
  const seconds = Math.round(API_TIMEOUT_MS / 1000)
  return new ApiError(`请求超时（超过 ${seconds} 秒），请稍后重试`, { status: 0, code: 'timeout' })
}

/**
 * 把一个调用方挂到在途请求上。
 * 调用方自己的 signal 中断只让**它自己**拿到 AbortError，同键的其他调用方继续等待；
 * 所有调用方都取消且请求还没结束 → 才真的取消底层 fetch。
 */
function joinInFlight<T>(entry: InFlightEntry, signal?: AbortSignal): Promise<T> {
  entry.subscribers += 1
  let released = false
  const release = (aborted: boolean): void => {
    if (released) return
    released = true
    if (entry.subscribers > 0) entry.subscribers -= 1
    if (aborted && entry.subscribers === 0 && !entry.settled) entry.controller.abort()
  }
  if (!signal) {
    return entry.promise.then(
      (value) => {
        release(false)
        return value as T
      },
      (error) => {
        release(false)
        throw error
      }
    )
  }
  if (signal.aborted) {
    release(true)
    return Promise.reject(abortError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      release(true)
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    entry.promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        release(false)
        resolve(value as T)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        release(false)
        reject(error)
      }
    )
  })
}

/** 真正发一次 GET：超时、错误归一（ApiError / AbortError）与 X-Request-ID 读取都只在这里 */
async function requestJson(url: string, controller: AbortController): Promise<unknown> {
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, API_TIMEOUT_MS)
  try {
    let response: Response
    let text: string
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal
      })
      text = await response.text()
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        // 超时是我们自己发的中止 → 归一成 ApiError；调用方主动取消则原样抛出 AbortError
        throw timedOut ? timeoutError() : error
      }
      throw new ApiError('无法连接 API 服务，请确认后端已启动', { status: 0, code: 'network_error' })
    }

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

    return body
  } finally {
    clearTimeout(timer)
  }
}

export interface ApiGetOptions {
  signal?: AbortSignal
  /** 是否读写内存缓存（默认 true）；false = 直连网络，既不读也不写 */
  cache?: boolean
}

export async function apiGet<T>(
  path: string,
  params?: Record<string, QueryValue>,
  options: ApiGetOptions = {}
): Promise<T> {
  const url = apiUrl(path, params)
  const cacheable = options.cache !== false && !NO_CACHE_PATHS.has(path)
  const refresh = params?.refresh
  const fresh = refresh !== null && refresh !== undefined && refresh !== '' && refresh !== false
  // 缓存键**不含 refresh**：refresh=1 只是「这次别读缓存」，拿到的结果要能被后续普通请求命中
  const cacheKey = params && refresh !== undefined ? apiUrl(path, { ...params, refresh: undefined }) : url
  if (cacheable && !fresh) {
    const cached = readCache(cacheKey)
    if (cached.hit) return cached.value as T
  }

  // 在途去重按完整 URL（含 refresh）算：带 refresh=1 的请求不搭普通请求的便车
  const pending = inFlight.get(url)
  if (pending) return joinInFlight<T>(pending, options.signal)

  const controller = new AbortController()
  const entry: InFlightEntry = {
    controller,
    subscribers: 0,
    settled: false,
    promise: Promise.resolve()
  }
  entry.promise = (async () => {
    try {
      const value = await requestJson(url, controller)
      if (cacheable) writeCache(cacheKey, value)
      return value
    } finally {
      entry.settled = true
      if (inFlight.get(url) === entry) inFlight.delete(url)
    }
  })()
  // 调用方全部提前取消时这个 promise 没人等，挂个空 catch 免掉 unhandledRejection
  entry.promise.catch(() => undefined)
  inFlight.set(url, entry)
  return joinInFlight<T>(entry, options.signal)
}
