/**
 * 图片透传：GET /api/image（显示兜底）与 GET /api/download（无 CORS 源的下载，森空岛）。
 * 严格按白名单校验、逐跳校验重定向（最多 3 跳），绝不落盘。
 */

import type { Hono } from "hono";
import { upstreamBadGateway } from "../lib/errors";
import { timeoutSignal } from "../lib/http";
import { MAX_REDIRECT_HOPS, validateImageUrl, type ValidatedImage } from "../lib/images";
import type { AppEnv, Services } from "../types";

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

const IMAGE_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"
};

async function fetchUpstreamImage(
  start: ValidatedImage,
  services: Services,
  hops = 0
): Promise<{ response: Response; url: URL }> {
  let response: Response;
  try {
    response = await services.fetcher(start.url.toString(), {
      headers: IMAGE_HEADERS,
      redirect: "manual",
      signal: timeoutSignal(services.timeoutMs)
    });
  } catch {
    throw upstreamBadGateway("图片拉取失败，请稍后重试");
  }

  if (REDIRECT_STATUS.has(response.status)) {
    if (hops >= MAX_REDIRECT_HOPS) {
      throw upstreamBadGateway("图片重定向次数过多");
    }
    const location = response.headers.get("Location");
    if (!location) {
      throw upstreamBadGateway("图片重定向缺少 Location");
    }
    let nextUrl: URL;
    try {
      nextUrl = new URL(location, start.url);
    } catch {
      throw upstreamBadGateway("图片重定向地址非法");
    }
    let nextValidated: ValidatedImage;
    try {
      nextValidated = validateImageUrl(nextUrl.toString());
    } catch {
      throw upstreamBadGateway("图片重定向到非白名单地址");
    }
    return fetchUpstreamImage(nextValidated, services, hops + 1);
  }

  if (response.status !== 200) {
    throw upstreamBadGateway(`图片上游返回 HTTP ${response.status}`);
  }
  const contentType = (response.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!contentType.startsWith("image/")) {
    throw upstreamBadGateway("上游返回的不是图片");
  }
  return { response, url: start.url };
}

/** 无 Content-Length 时按字节数兜底截断（超限即中断流）。 */
function enforceSizeLimit(body: ReadableStream<Uint8Array>, limit: number): ReadableStream<Uint8Array> {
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

function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function registerMediaRoutes(app: Hono<AppEnv>): void {
  app.get("/api/image", async (c) => {
    const services = c.get("services");
    const validated = validateImageUrl(c.req.query("url"));
    const { response } = await fetchUpstreamImage(validated, services);
    const headers = new Headers({
      "Content-Type": response.headers.get("Content-Type") ?? "image/jpeg",
      "Cache-Control": "public, max-age=86400",
      "X-Cache": "BYPASS"
    });
    const length = response.headers.get("Content-Length");
    if (length) headers.set("Content-Length", length);
    return new Response(response.body, { status: 200, headers });
  });

  app.get("/api/download", async (c) => {
    const services = c.get("services");
    const validated = validateImageUrl(c.req.query("url"));
    const { response } = await fetchUpstreamImage(validated, services);

    const limit = services.imageMaxBytes;
    const lengthHeader = response.headers.get("Content-Length");
    const declaredLength = lengthHeader ? Number(lengthHeader) : Number.NaN;
    if (Number.isFinite(declaredLength) && declaredLength > limit) {
      throw upstreamBadGateway(`图片超过 ${Math.round(limit / (1024 * 1024))} MB 上限`);
    }

    const filename = downloadFilename(validated.url);
    const headers = new Headers({
      "Content-Type": response.headers.get("Content-Type") ?? "application/octet-stream",
      "Content-Disposition": contentDisposition(filename),
      "Content-Length": Number.isFinite(declaredLength) ? String(declaredLength) : "",
      "Cache-Control": "public, max-age=86400",
      "X-Cache": "BYPASS"
    });
    if (!Number.isFinite(declaredLength)) headers.delete("Content-Length");

    let body = response.body;
    if (body && !Number.isFinite(declaredLength)) {
      body = enforceSizeLimit(body, limit);
    }
    return new Response(body, { status: 200, headers });
  });
}
