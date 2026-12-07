/** GET /api/posts/{post_id}：单帖详情（按 provider + post_id 缓存）。 */

import type { Hono } from "hono";
import { postCacheKey } from "../lib/cachekeys";
import { badRequest, notFound } from "../lib/errors";
import { jsonResponse } from "../lib/http";
import { parseFlag, parseProviderId } from "../lib/query";
import type { PostDetail } from "../providers/base";
import type { AppEnv } from "../types";
import { resolveProvider, toUpstreamApiError } from "./shared";

const POST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const NUMERIC_PROVIDERS = new Set(["miyoushe", "kuro"]);

export function registerPostRoutes(app: Hono<AppEnv>): void {
  app.get("/api/posts/:postId", async (c) => {
    const services = c.get("services");
    const provider = resolveProvider(services, parseProviderId(c.req.query("provider")));
    const rawId = (c.req.param("postId") ?? "").trim();
    if (!POST_ID_PATTERN.test(rawId)) {
      throw badRequest("帖子 ID 非法");
    }
    if (NUMERIC_PROVIDERS.has(provider.id) && !/^[0-9]+$/.test(rawId)) {
      throw badRequest("帖子 ID 应为数字");
    }
    const refresh = parseFlag(c.req.query("refresh"));
    const key = await postCacheKey(provider.id, rawId);
    const context = { fetch: services.fetcher, timeoutMs: services.timeoutMs, now: services.now };

    let result;
    try {
      result = await services.cache.load<PostDetail | null>(
        key,
        services.ttl.post,
        async () => {
          const detail = await provider.fetchPost(context, rawId);
          services.health.recordSuccess(provider.id);
          return detail;
        },
        { refresh }
      );
    } catch (error) {
      throw toUpstreamApiError(services, provider, error);
    }

    c.set("cacheState", result.state);
    if (!result.payload) {
      throw notFound("帖子不存在或已删除");
    }
    return jsonResponse({
      ...result.payload,
      cached: result.cached,
      cache: result.state
    });
  });
}
