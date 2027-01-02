/**
 * 图片缩略图地址。
 *
 * 背景：画廊首屏一次要渲染几十张**原图**，米游社平均 1.8 MB/张、库街区 2.6 MB/张，
 * 一页轻松 100 MB 以上，弱网/低配设备直接卡死。
 *
 * 实测（2026-12）：以下四家 CDN 都支持 OSS 图片处理参数，按 640px 宽出 webp 后
 *   - 米游社：1011 KB -> 30 KB
 *   - 库街区：1639 KB -> 38 KB
 *   - HoYoLAB（upload-os-bbs.hoyolab.com）：757 KB -> 47 KB
 *
 * 2027-01 补充（首屏单图 ≤ 80 KB 预算）：只限宽度对**长竖图**不够。米游社 cos 竖图
 * 原图 2000×3556 / 3.9 MB，w_640 出 webp 仍有 135 KB（远超 80 KB）→ 追加高度上限
 * h_960（宽 × 1.5，2:3 竖图保持原尺寸、9:16 长图被压到 1.5:1）后 108 KB，再叠
 * quality,q_60 后 74 KB；横图 / 方图不受 h 上限影响（仍只按宽度缩）。
 * 森空岛 bbs.hycdn.cn 的 OSS 只允许**样式**（x-oss-process=style/...），image/resize
 * 会返回 403；官方前端用 style/thumbnail：实测 4590x4590 / 511 KB -> 492x492 / 29 KB。
 *
 * Bilibili 图床（*.hdslb.com，i0~i3）走阿里云 OSS 风格的 URL **后缀**缩放：
 * 实测 https://i0.hdslb.com/bfs/static/jinkela/long/images/512.png 40 KB PNG
 *   -> 追加 `@640w.webp` 后 11 KB WebP；已有 `@...` 后缀时覆盖，不叠加。
 */

/** 允许追加 OSS 图片处理参数的主机（精确匹配，避免误伤） */
const RESIZABLE_HOSTS: readonly RegExp[] = [
  /^upload-bbs\.miyoushe\.com$/i,
  /^upload-bbs\.mihoyo\.com$/i,
  /^prod-alicdn-community\.kurobbs\.com$/i,
  // HoYoLAB 社区图床（实测 x-oss-process 生效：757 KB -> 47 KB）
  /^upload-os-bbs\.hoyolab\.com$/i
]

/** 画廊网格卡片的目标宽度（覆盖 1440 三列 / 390 两列的高分屏） */
export const GRID_THUMB_WIDTH = 640

/**
 * OSS 缩略图的高度上限（相对宽度的倍率）与 webp 质量。
 *
 * 只限宽度时，9:16 长竖图在 w_640 下仍可达 135 KB（首屏单图预算 80 KB）。
 * h = width × 1.5：2:3 以内的竖图与所有横图保持原缩放，超长竖图被压到 1.5:1；
 * quality,q_60 是网格缩略图档的常识取值（640 宽 → 540×960 时 108 KB → 74 KB）。
 * 注意：hdslb（B 站 @640w.webp）/ hycdn（style/thumbnail）/ weibo（/mw2000/）
 * 的规格由各自图床决定，且被验收脚本按现有形态识别，不改。
 */
const OSS_THUMB_HEIGHT_RATIO = 1.5
const OSS_THUMB_QUALITY = 60

/** 阿里云 OSS 图片处理参数：限宽 + 限高（防超长竖图）+ webp + 质量 */
function ossThumbProcess(width: number): string {
  const height = Math.round(width * OSS_THUMB_HEIGHT_RATIO)
  return `image/resize,w_${width},h_${height}/format,webp/quality,q_${OSS_THUMB_QUALITY}`
}

/**
 * 某个 provider 实际该用的图片来源模式。
 *
 * X 的图片 / 视频海报 URL 是 **X-Proxy 地址**（线上 https://x.ailian.kdns.fr/media/...，
 * 本地 http://127.0.0.1:8787/media/...），X-Proxy 媒体自带 Access-Control-Allow-Origin: *，
 * 浏览器可直接加载；而 /api/image?url= 在本地 / 白名单部署上取不到 X-Proxy（会 4xx），
 * 所以对 provider === 'x' 强制 direct，其余 provider 一律沿用用户设置。
 */
export function imageModeFor(
  provider: string,
  mode: 'direct' | 'proxy'
): 'direct' | 'proxy' {
  return provider === 'x' ? 'direct' : mode
}

/**
 * 微博图床：*.sinaimg.cn。
 * 实测：Chrome UA + 无 Referer（或第三方 Referer）直接请求返回 403，必须带
 * `Referer: https://weibo.com/` 才 200，且响应没有 Access-Control-Allow-Origin。
 * 因此微博图片既不能直连，也不能走 /api/image 默认的 302，只能 stream=1 由服务端透传。
 */
const WEIBO_IMAGE_HOST_RE = /(?:^|\.)sinaimg\.cn$/i

/** 森空岛图床：bbs.hycdn.cn（阿里云 OSS，只允许 style 样式处理） */
const SKLAND_IMAGE_HOST_RE = /(?:^|\.)hycdn\.cn$/i

/** Bilibili 图床：*.hdslb.com（i0~i3），OSS 风格 URL 后缀缩放（@640w.webp） */
const BILIBILI_IMAGE_HOST_RE = /(?:^|\.)hdslb\.com$/i

/** 必须强制流式中转（/api/image?stream=1）的 provider */
// weibo：图床有 Referer 防盗链且无 CORS；skland：hycdn 无 Cache-Control（易被浏览器反复重新请求），统一流式以拿到可缓存的响应头
// bilibili 不在其中：i*.hdslb.com 响应自带 Access-Control-Allow-Origin: * 与 Cache-Control: max-age=31536000，
// 浏览器可直接加载并强缓存，无需中转。
export const PROVIDER_STREAM_IMAGE: ReadonlySet<string> = new Set(['weibo', 'skland'])

/** 某个 provider 的图片是否必须走 /api/image?stream=1（不能直连、不能 302） */
export function providerNeedsStream(provider: string): boolean {
  return PROVIDER_STREAM_IMAGE.has(provider)
}

/** X-Proxy 媒体路径前缀：<host>/media/pbs.twimg.com/... */
const X_PROXY_PBS_PREFIX = '/media/pbs.twimg.com/'

/**
 * 把原图 URL 转成缩略图 URL；不支持的源、blob:/data: 一律原样返回。
 *
 * X-Proxy 的 pbs 图片支持 name=large / small / medium 三档，网格里把 name=large
 * 改成 name=small（实测 320 KB -> 50 KB）。灯箱 / 详情不用本函数，仍拿 name=large。
 */
export function withThumb(url: string, width: number = GRID_THUMB_WIDTH): string {
  if (!url || !/^https?:/i.test(url)) return url
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  // X-Proxy：网格缩略图降到 small 档（不改格式 / 不追加 OSS 参数）
  if (parsed.pathname.startsWith(X_PROXY_PBS_PREFIX) && parsed.searchParams.get('name') === 'large') {
    parsed.searchParams.set('name', 'small')
    return parsed.toString()
  }
  // QQ 频道图床（channel.qpic.cn）：不支持 x-oss-process；原图规格 !/o= 较大，
  // 网格缩略图直接做字符串规格替换为 !/b=（避免 URLSearchParams 对 ! 和 / 的重编码）
  if (parsed.hostname === 'channel.qpic.cn' || parsed.hostname.endsWith('.qpic.cn')) {
    return url.replace(/!(?:%2F|\/)(o|m|c)=/i, '!/b=')
  }
  // 微博图床：原图规格 /large/ 或 /orj<数字>/ 换成网格用的 /mw2000/（路径字符串替换，
  // 其它 query 原样保留，避免 URLSearchParams 重编码）
  if (WEIBO_IMAGE_HOST_RE.test(parsed.hostname)) {
    const origin = parsed.origin
    const rest = url.startsWith(origin) ? url.slice(origin.length) : parsed.pathname + parsed.search
    const next = rest.replace(/^\/(?:large|orj\d+)\//, '/mw2000/')
    return next === rest ? url : `${origin}${next}`
  }
  // 森空岛图床：只支持 OSS 样式（官方前端同样用 style/thumbnail），
  // 原图常为 4000px+ 的大 webp，网格直接加载会解码出上百 MB，必须换成缩略图样式。
  if (SKLAND_IMAGE_HOST_RE.test(parsed.hostname)) {
    const base = url.split('?x-oss-process')[0]
    return base ? `${base}?x-oss-process=style/thumbnail` : url
  }
  // Bilibili 图床：OSS 风格 URL 后缀缩放。后缀挂在**路径末尾**（@ 后面是处理参数），
  // 已有 @... 时替换而不是叠加；query 原样保留（避免 URLSearchParams 重编码）。
  // 灯箱 / 下载不走本函数，仍拿不带后缀的原图 URL。
  if (BILIBILI_IMAGE_HOST_RE.test(parsed.hostname)) {
    const path = parsed.pathname
    const slash = path.lastIndexOf('/')
    const at = path.lastIndexOf('@')
    const base = at > slash ? path.slice(0, at) : path
    return `${parsed.origin}${base}@${width}w.webp${parsed.search}`
  }
  if (!RESIZABLE_HOSTS.some((pattern) => pattern.test(parsed.hostname))) return url
  // 已带 x-oss-process 的地址（库街区部分直链自带）会被整体覆盖为新参数
  parsed.searchParams.set('x-oss-process', ossThumbProcess(width))
  return parsed.toString()
}
