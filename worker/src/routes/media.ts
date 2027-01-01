/**
 * 媒体接口：
 * - GET /api/image：默认 302 重定向到校验通过的源站图片（浏览器直连 CDN，省 Worker 流量）；
 *   传 stream=1 时改为 Worker 流式透传（供 fetch→blob / 收藏缓存等需要 CORS 的场景）。
 * - GET /api/download：Worker 流式 attachment（302 会丢失强制下载与文件名语义，故始终流式）。
 * - GET /api/video：QQ 视频必须由 Worker 去 Referer + 透传 Range 流式转发（CDN 对第三方 Referer 返回 404）。
 * 严格按白名单校验、provider 分组限定、逐跳校验重定向（最多 3 跳）并取消上一跳响应流，绝不落盘。
 */

import type { Hono } from "hono";
import { ApiError, upstreamBadGateway } from "../lib/errors";
import { timeoutSignal } from "../lib/http";
import { MAX_REDIRECT_HOPS, validateImageUrl, type ValidatedImage } from "../lib/images";
import { parseProviderId } from "../lib/query";
import type { AppEnv, Services } from "../types";

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/** stream：仅省略 / "" / "0" / "1" 合法，其余 → 400。 */
function parseStreamFlag(raw: string | undefined): boolean {
  const text = (raw ?? "").trim();
  if (text === "" || text === "0") return false;
  if (text === "1") return true;
  throw new ApiError(400, "stream 仅支持 0 或 1", "bad_request");
}

const IMAGE_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"
};

/** 微博图床/视频 CDN 的防盗链 Referer（Chrome UA + 无 Referer 会 403）。 */
const WEIBO_REFERER = "https://weibo.com/";

/** 图片上游请求头：weibo 分组必须带 Referer（每一跳都保持）。 */
function imageUpstreamHeaders(providerId: string | undefined, start: ValidatedImage): Record<string, string> {
  if (providerId === "weibo" || start.provider === "weibo") {
    return { ...IMAGE_HEADERS, Referer: WEIBO_REFERER };
  }
  return IMAGE_HEADERS;
}

async function cancelBody(response: Response | null | undefined): Promise<void> {
  try {
    await response?.body?.cancel().catch(() => undefined);
  } catch {
    // 忽略取消异常
  }
}

function sanitizeContentType(raw: string | null): string {
  const base = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base || !base.startsWith("image/") || base === "image/svg+xml") {
    throw upstreamBadGateway("上游返回的不是安全图片");
  }
  return base;
}

export async function fetchUpstreamImage(
  start: ValidatedImage,
  services: Services,
  providerId?: string,
  hops = 0
): Promise<{ response: Response; url: URL; contentType: string }> {
  let response: Response;
  try {
    response = await services.fetcher(start.url.toString(), {
      headers: imageUpstreamHeaders(providerId, start),
      redirect: "manual",
      signal: timeoutSignal(services.timeoutMs)
    });
  } catch {
    throw upstreamBadGateway("图片拉取失败，请稍后重试");
  }

  if (REDIRECT_STATUS.has(response.status)) {
    const location = response.headers.get("Location");
    if (hops >= MAX_REDIRECT_HOPS || !location) {
      await cancelBody(response);
      throw upstreamBadGateway(hops >= MAX_REDIRECT_HOPS ? "图片重定向次数过多" : "图片重定向缺少 Location");
    }
    let nextUrl: URL;
    try {
      nextUrl = new URL(location, start.url);
    } catch {
      await cancelBody(response);
      throw upstreamBadGateway("图片重定向地址非法");
    }
    let nextValidated: ValidatedImage;
    try {
      nextValidated = validateImageUrl(nextUrl.toString(), providerId);
    } catch {
      await cancelBody(response);
      throw upstreamBadGateway("图片重定向到非白名单地址");
    }
    await cancelBody(response);
    return fetchUpstreamImage(nextValidated, services, providerId, hops + 1);
  }

  if (response.status !== 200) {
    await cancelBody(response);
    throw upstreamBadGateway(`图片上游返回 HTTP ${response.status}`);
  }
  let contentType: string;
  try {
    contentType = sanitizeContentType(response.headers.get("Content-Type"));
  } catch (error) {
    await cancelBody(response);
    throw error;
  }
  return { response, url: start.url, contentType };
}

/** 按实际流字节数截断（无论有无 Content-Length 都挂；超限即取消上游流并报错）。 */
export function enforceSizeLimit(body: ReadableStream<Uint8Array>, limit: number): ReadableStream<Uint8Array> {
  let total = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > limit) {
          controller.error(new Error("download exceeds size limit"));
          return;
        }
        controller.enqueue(chunk);
      },
      flush() {
        // 正常结束
      }
    })
  );
}

function sanitizeFilename(value: string): string {
  return value.replace(/[^\w.\-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80);
}

function stableSuffix(url: URL): string {
  let hash = 5381;
  const input = url.pathname + url.search;
  for (let i = 0; i < input.length; i += 1) {
    hash = ((hash << 5) + hash + input.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16);
}

function downloadFilename(url: URL): string {
  let raw = "";
  try {
    raw = decodeURIComponent(url.pathname.split("/").pop() ?? "");
  } catch {
    raw = url.pathname.split("/").pop() ?? "";
  }
  const base = sanitizeFilename(raw);
  if (!base) return `cosgallery-${stableSuffix(url)}.jpg`;
  if (!/\.[A-Za-z0-9]{2,5}$/.test(base)) return `${base}.jpg`;
  return base;
}


const VIDEO_HOSTS = new Set(["qchannelvideo.photo.qq.com", "f.video.weibocdn.com"]);

/** 需要带 Referer: https://weibo.com/ 的视频主机（微博视频 CDN 无 Referer 返回 403）。 */
const WEIBO_VIDEO_HOSTS = new Set(["f.video.weibocdn.com"]);

/** 视频上游请求头：按当前跳的主机判定（微博视频加 Referer，其它保持）。 */
function videoUpstreamHeaders(url: URL, base: Record<string, string>): Record<string, string> {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (WEIBO_VIDEO_HOSTS.has(host)) return { ...base, Referer: WEIBO_REFERER };
  return base;
}

function validateVideoUrl(raw: string | undefined): URL {
  const text = (raw ?? "").trim();
  if (!text || text.length > 2048 || text.includes("\\") || /[\s\u0000-\u001f\u007f]/.test(text)) {
    throw new ApiError(400, "视频地址不合法", "bad_request");
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ApiError(400, "视频地址不合法", "bad_request");
  }
  if (
    url.protocol !== "https:" ||
    (url.port && url.port !== "443") ||
    url.username ||
    url.password ||
    !VIDEO_HOSTS.has(url.hostname.toLowerCase().replace(/\.$/, ""))
  ) {
    throw new ApiError(400, "视频地址不在白名单内", "bad_request");
  }
  return url;
}

function sanitizeVideoContentType(raw: string | null): string {
  const base = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base || !(base.startsWith("video/") || base === "application/octet-stream")) {
    throw upstreamBadGateway("上游返回的不是视频内容");
  }
  return base;
}

async function fetchUpstreamVideo(
  startUrl: URL,
  services: Services,
  rangeHeader: string | undefined
): Promise<{ response: Response; contentType: string }> {
  const baseHeaders: Record<string, string> = {
    "User-Agent": IMAGE_HEADERS["User-Agent"] ?? "Mozilla/5.0",
    Accept: "*/*",
    "Accept-Encoding": "identity"
  };
  if (rangeHeader && /^bytes=\d+-\d*$/.test(rangeHeader.trim()) && rangeHeader.trim().length <= 64) {
    baseHeaders.Range = rangeHeader.trim();
  }
  let current = startUrl;
  for (let hop = 0; ; hop += 1) {
    try {
      const response = await services.fetcher(current.toString(), {
        headers: videoUpstreamHeaders(current, baseHeaders),
        redirect: "manual",
        signal: timeoutSignal(services.timeoutMs)
      });
      if (REDIRECT_STATUS.has(response.status)) {
        const location = response.headers.get("Location");
        await cancelBody(response);
        if (!location || hop >= MAX_REDIRECT_HOPS) {
          throw upstreamBadGateway("视频重定向次数过多");
        }
        current = validateVideoUrl(new URL(location, current).toString());
        continue;
      }
      if (response.status !== 200 && response.status !== 206) {
        await cancelBody(response);
        throw upstreamBadGateway("视频拉取失败（HTTP " + response.status + "）");
      }
      const contentType = sanitizeVideoContentType(response.headers.get("Content-Type"));
      return { response, contentType };
    } catch (err) {
      if (err && typeof err === "object" && "status" in err) throw err;
      throw upstreamBadGateway("视频拉取失败，请稍后重试");
    }
  }
}

function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function registerMediaRoutes(app: Hono<AppEnv>): void {
  app.get("/api/image", async (c) => {
    const services = c.get("services");
    const providerParam = c.req.query("provider");
    const providerId =
      providerParam !== undefined && providerParam.trim() !== "" ? parseProviderId(providerParam) : undefined;
    const stream = parseStreamFlag(c.req.query("stream"));
    const validated = validateImageUrl(c.req.query("url"), providerId);
    // 微博图床（*.sinaimg.cn）在浏览器直连/302 跳转下会 403，强制走流式透传
    // （不传 provider 参数时靠 URL 命中 *.sinaimg.cn → validated.provider === 'weibo'）。
    const forceStream = validated.provider === "weibo" || providerId === "weibo";

    if (!stream && !forceStream) {
      // 默认 302：浏览器按自身策略直连源站 CDN（Referrer-Policy 在重定向响应上显式置为 no-referrer，
      // 避免 QQ 图床等带防盗链的 CDN 因 Referer 拒绝；<img> 也带 referrerpolicy="no-referrer"）。
      const headers = new Headers({
        Location: validated.url.toString(),
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "X-Cache": "BYPASS"
      });
      return new Response(null, { status: 302, headers });
    }

    const { response, contentType } = await fetchUpstreamImage(validated, services, providerId);
    const headers = new Headers({
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
      "X-Cache": "BYPASS"
    });
    return new Response(response.body, { status: 200, headers });
  });

  app.get("/api/download", async (c) => {
    const services = c.get("services");
    const providerParam = c.req.query("provider");
    const providerId =
      providerParam !== undefined && providerParam.trim() !== "" ? parseProviderId(providerParam) : undefined;
    const validated = validateImageUrl(c.req.query("url"), providerId);
    const { response, contentType } = await fetchUpstreamImage(validated, services, providerId);

    const limit = services.imageMaxBytes;
    const lengthHeader = response.headers.get("Content-Length");
    const declaredLength = lengthHeader ? Number(lengthHeader) : Number.NaN;
    if (Number.isFinite(declaredLength) && declaredLength > limit) {
      await cancelBody(response);
      throw upstreamBadGateway(`图片超过 ${Math.round(limit / (1024 * 1024))} MB 上限`);
    }

    const filename = downloadFilename(validated.url);
    const headers = new Headers({
      "Content-Type": contentType,
      "Content-Disposition": contentDisposition(filename),
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
      "X-Cache": "BYPASS"
    });

    let body = response.body;
    if (body) {
      body = enforceSizeLimit(body, limit);
    }
    return new Response(body, { status: 200, headers });
  });

  app.get("/api/video", async (c) => {
    const services = c.get("services");
    const url = validateVideoUrl(c.req.query("url"));
    const { response, contentType } = await fetchUpstreamVideo(url, services, c.req.header("Range"));
    const headers = new Headers({
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=60",
      "X-Content-Type-Options": "nosniff",
      "X-Cache": "BYPASS"
    });
    for (const h of ["Content-Length", "Content-Range"]) {
      const v = response.headers.get(h);
      if (v) headers.set(h, v);
    }
    return new Response(response.body, { status: response.status, headers });
  });
}
