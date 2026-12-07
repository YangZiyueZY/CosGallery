/**
 * 图片缩略图地址。
 *
 * 背景：画廊首屏一次要渲染几十张**原图**，米游社平均 1.8 MB/张、库街区 2.6 MB/张，
 * 一页轻松 100 MB 以上，弱网/低配设备直接卡死。
 *
 * 实测（2026-12）：两家 CDN 都支持 OSS 图片处理参数，按 640px 宽出 webp 后
 *   - 米游社：1011 KB -> 30 KB
 *   - 库街区：1639 KB -> 38 KB
 * 森空岛 bbs.hycdn.cn 对 x-oss-process 返回 403，其余参数被忽略，故保持原图
 * （其图片本身已是 webp，平均 ~300 KB，可接受）。
 */

/** 允许追加 OSS 图片处理参数的主机（精确匹配，避免误伤） */
const RESIZABLE_HOSTS: readonly RegExp[] = [
  /^upload-bbs\.miyoushe\.com$/i,
  /^upload-bbs\.mihoyo\.com$/i,
  /^prod-alicdn-community\.kurobbs\.com$/i
]

/** 画廊网格卡片的目标宽度（覆盖 1440 三列 / 390 两列的高分屏） */
export const GRID_THUMB_WIDTH = 640

/**
 * 把原图 URL 转成缩略图 URL；不支持的源、blob:/data: 一律原样返回。
 */
export function withThumb(url: string, width: number = GRID_THUMB_WIDTH): string {
  if (!url || !/^https?:/i.test(url)) return url
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  if (!RESIZABLE_HOSTS.some((pattern) => pattern.test(parsed.hostname))) return url
  // 已带 x-oss-process 的地址（库街区部分直链自带）会被整体覆盖为新参数
  parsed.searchParams.set('x-oss-process', `image/resize,w_${width}/format,webp`)
  return parsed.toString()
}
