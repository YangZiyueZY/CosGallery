/** Hono 应用：中间件（请求 ID / CORS / 限流 / 响应头）与错误模型。 */

import { Hono } from "hono";
import type { Env } from "./env";
import { ApiError, UpstreamError, internalError, rateLimited } from "./lib/errors";
import { jsonResponse, randomHex, envStr } from "./lib/http";
import { log } from "./lib/log";
import { rateLimitHeaders } from "./lib/ratelimit";
import { buildServices, clientIp, resolveLimiter, type AppDeps } from "./services";
import type { AppContext, AppEnv } from "./types";
import { registerDocsRoutes } from "./routes/docs";
import { registerFeedRoutes } from "./routes/feed";
import { registerHealthRoutes } from "./routes/health";
import { registerMediaRoutes } from "./routes/media";
import { registerMetaRoutes } from "./routes/meta";
import { registerPostRoutes } from "./routes/posts";

function envOf(c: AppContext): Env {
  return (c.env ?? {}) as Env;
}

function corsAllowOrigin(c: AppContext): string | null {
  const configured = String(envOf(c).CORS_ORIGINS ?? "*");
  const list = configured
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (list.length === 0 || list.includes("*")) return "*";
  const origin = c.req.header("Origin");
  if (origin && list.includes(origin)) return origin;
  return null;
}

const EXPOSE_HEADERS =
  "X-Request-ID, X-API-Version, X-Cache, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After";

function applyCors(c: AppContext, headers: Headers): void {
  const allow = corsAllowOrigin(c);
  if (!allow) return;
  headers.set("Access-Control-Allow-Origin", allow);
  if (allow !== "*") headers.append("Vary", "Origin");
  headers.set("Access-Control-Expose-Headers", EXPOSE_HEADERS);
}

/** 统一补齐响应头：X-Request-ID / X-API-Version / X-Cache / X-RateLimit-* / CORS。 */
function finalize(c: AppContext, response: Response): Response {
  const headers = new Headers(response.headers);
  const requestId = c.get("requestId");
  if (requestId) headers.set("X-Request-ID", requestId);
  headers.set("X-API-Version", envStr(envOf(c).API_VERSION, "1"));
  if (!headers.has("X-Cache")) {
    headers.set("X-Cache", c.get("cacheState") ?? "BYPASS");
  }
  const rateHeaders = c.get("rateLimitHeaders");
  if (rateHeaders) {
    for (const [key, value] of Object.entries(rateHeaders)) headers.set(key, value);
  }
  if (!headers.has("Cache-Control")) {
    // 契约：公开只读接口可被 CDN 缓存；错误与探针不缓存。
    const cacheable = response.status < 400 && c.req.path !== "/api/health";
    headers.set("Cache-Control", cacheable ? "public, max-age=60" : "no-store");
  }
  applyCors(c, headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function errorResponse(c: AppContext, error: unknown): Response {
  const requestId = c.get("requestId") ?? randomHex(8);
  if (error instanceof ApiError) {
    return finalize(
      c,
      jsonResponse(
        { detail: error.message, code: error.code, request_id: requestId },
        { status: error.status, headers: error.headers }
      )
    );
  }
  if (error instanceof UpstreamError) {
    return finalize(
      c,
      jsonResponse(
        { detail: error.detail, code: "upstream_error", request_id: requestId },
        { status: 502 }
      )
    );
  }
  log.error("unhandled_exception", {
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined
  });
  const fallback = internalError();
  return finalize(
    c,
    jsonResponse(
      { detail: fallback.message, code: fallback.code, request_id: requestId },
      { status: fallback.status }
    )
  );
}

export function createApp(deps: AppDeps = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // 请求上下文：request_id + services + 默认响应头状态
  app.use("*", async (c, next) => {
    const env = envOf(c);
    c.set("requestId", c.req.header("X-Request-ID")?.trim() || randomHex(8));
    c.set("cacheState", "BYPASS");
    c.set("rateLimitHeaders", {});
    const waitUntil = (promise: Promise<unknown>): void => {
      try {
        c.executionCtx.waitUntil(promise);
      } catch {
        void promise.catch(() => undefined);
      }
    };
    c.set("services", buildServices(env, deps, waitUntil));
    await next();
    c.res = finalize(c, c.res);
  });

  // CORS 预检
  app.use("*", async (c, next) => {
    if (c.req.method !== "OPTIONS") {
      await next();
      return;
    }
    c.res = finalize(
      c,
      new Response(null, {
        status: 204,
        headers: {
          Allow: "GET, OPTIONS",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": c.req.header("Access-Control-Request-Headers") || "*",
          "Access-Control-Max-Age": "86400"
        }
      })
    );
  });

  // per-IP 令牌桶限流（CF-Connecting-IP）
  app.use("/api/*", async (c, next) => {
    if (c.req.method !== "GET") {
      await next();
      return;
    }
    const limiter = resolveLimiter(envOf(c), deps);
    const verdict = limiter.check(clientIp(c));
    const headers = rateLimitHeaders(verdict);
    c.set("rateLimitHeaders", headers);
    if (!verdict.allowed) {
      throw rateLimited("请求过于频繁，请稍后再试", headers);
    }
    await next();
  });

  registerHealthRoutes(app);
  registerMetaRoutes(app);
  registerFeedRoutes(app);
  registerPostRoutes(app);
  registerMediaRoutes(app);
  registerDocsRoutes(app);

  app.notFound(async (c) => {
    const path = new URL(c.req.url).pathname;
    // 非 /api 路径：交给静态资源绑定（SPA 深链接回退到 index.html）
    const assets = c.env?.ASSETS;
    if (!path.startsWith("/api") && assets) {
      return assets.fetch(new Request(new URL("/", c.req.url), c.req.raw));
    }
    return finalize(
      c,
      jsonResponse(
        { detail: "接口不存在", code: "not_found", request_id: c.get("requestId") ?? randomHex(8) },
        { status: 404 }
      )
    );
  });

  app.onError((error, c) => errorResponse(c, error));

  return app;
}
