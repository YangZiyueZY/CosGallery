/**
 * Cos 画廊图片缓存 Service Worker。
 * 只拦截图片 GET 请求（/api/image 与常见图片 CDN 的 .jpg/.jpeg/.png/.webp/.gif/.avif/.bmp），
 * 使用 Cache Storage 做 cache-first：滚动回看/刷新时命中本地缓存，不再重复下载。
 * 只缓存完整 200 响应（含跨域 opaque 响应）；不缓存视频、JSON、HTML 与 206 分片。
 *
 * 版本记录：
 *   v1 —— 图片缓存首版。
 *   v2 —— 品牌资产换新（图标文件名全部换新、删除旧 /favicon.svg），缓存版本号随之上调，
 *         旧版本缓存在 activate 阶段统一清理。本 SW 没有预缓存清单（只按图片请求实时入缓存），
 *         因此旧 favicon 不会被预缓存；LRU / 字节统计等策略调整不在本版范围内。
 */
const CACHE_NAME = 'cosgallery-images-v2'
const MAX_ENTRIES = 600
const IMAGE_PATH_RE = /\.(jpe?g|png|webp|gif|avif|bmp)(?:$|\?)/i

function isImageRequest(url) {
  if (url.pathname === '/api/image' || url.pathname.startsWith('/api/image/')) return true
  if (url.pathname.startsWith('/api/')) return false
  return IMAGE_PATH_RE.test(url.pathname)
}

async function trimCache(cache) {
  try {
    const keys = await cache.keys()
    if (keys.length <= MAX_ENTRIES) return
    for (const key of keys.slice(0, keys.length - MAX_ENTRIES)) await cache.delete(key)
  } catch {
    /* 清理失败不影响正常响应 */
  }
}

self.addEventListener('install', (event) => {
  self.skipWaiting()
  event.waitUntil(Promise.resolve())
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // 清理旧版本图片缓存（如 cosgallery-images-v1），保证 v2 品牌资产/图标请求不吃旧缓存
      const keys = await caches.keys()
      await Promise.all(keys.filter((name) => name.startsWith('cosgallery-images-') && name !== CACHE_NAME).map((name) => caches.delete(name)))
      await self.clients.claim()
    })().catch(() => undefined)
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  let url
  try {
    url = new URL(request.url)
  } catch {
    return
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return
  if (!isImageRequest(url)) return

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME)
      let cached = await cache.match(request).catch(() => undefined)
      // 跨域 <img> 的 opaque 缓存不能给 CORS fetch 使用（downloadImage 需要可读字节），
      // 遇到这种情况回源网络并让 CORS 响应覆盖缓存。
      if (cached && cached.type === 'opaque' && request.mode !== 'no-cors') cached = undefined
      if (cached) return cached
      try {
        const response = await fetch(request)
        const cacheable =
          response.status === 200 || (response.type === 'opaque' && response.status === 0)
        if (cacheable) {
          const copy = response.clone()
          event.waitUntil(
            cache.put(request, copy).then(() => trimCache(cache)).catch(() => undefined)
          )
        }
        return response
      } catch (error) {
        // 网络失败且无缓存时按正常失败返回，不制造虚假响应
        throw error
      }
    })()
  )
})
