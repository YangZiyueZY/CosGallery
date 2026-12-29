/** GET /api/feed：按「数据源 + 游戏 + 来源」取一页帖子并展开图片。 */

import type { Hono } from "hono";
import { feedCacheKey, normalizeCursor, normalizeKeyword } from "../lib/cachekeys";
import { CacheService } from "../lib/cache";
import { badRequest } from "../lib/errors";
import { jsonResponse } from "../lib/http";
import { parseKeywords } from "../lib/keywords";
import { parseCount, parseFlag, parseProviderId } from "../lib/query";
import type { FeedPage } from "../providers/base";
import type { AppEnv } from "../types";
import {
  ensureSource,
  ensureValidCursor,
  flattenImages,
  resolveProvider,
  resolveRequestedGame,
  toUpstreamApiError
} from "./shared";

export function registerFeedRoutes(app: Hono<AppEnv>): void {
  app.get("/api/feed", async (c) => {
    const services = c.get("services");
    const provider = resolveProvider(services, parseProviderId(c.req.query("provider")));
    const game = resolveRequestedGame(provider, c.req.query("game"));
    const rawSource = c.req.query("source");
    const source = rawSource === undefined || rawSource.trim() === "" ? (game.sources[0]?.id ?? "hot") : rawSource.trim();
    ensureSource(game, source);

    const rawKeyword = normalizeKeyword(c.req.query("keyword"));
    const keyword = source === "search" ? rawKeyword : "";
    if (source === "search" && !keyword) {
      throw badRequest("搜索需要提供 keyword");
    }
    // 二步筛选关键词：逗号/中文逗号分隔，归一化 + 上限校验（超限 400，发生在回源之前）。
    const keywords = parseKeywords(c.req.query("keywords"));
    const count = parseCount(c.req.query("count"));
    const cursor = normalizeCursor(c.req.query("cursor"));
    ensureValidCursor(provider.id, source, cursor, {
      topicSearch: source === "topic" && keywords.length > 0,
      gameId: game.id
    });
    const refresh = parseFlag(c.req.query("refresh"));

    const key = await feedCacheKey({
      provider: provider.id,
      source,
      game: game.id,
      keyword,
      cursor,
      keywords
    });
    const context = { fetch: services.fetcher, timeoutMs: services.timeoutMs, now: services.now };

    let result;
    try {
      result = await services.cache.load<FeedPage>(
        key,
        services.ttl.feed,
        async () => {
          const page = await provider.fetchFeed(context, {
            game,
            source,
            keyword,
            cursor,
            keywords
          });
          services.health.recordSuccess(provider.id);
          return page;
        },
        { refresh }
      );
    } catch (error) {
      throw toUpstreamApiError(services, provider, error);
    }

    c.set("cacheState", result.state);
    const page = result.payload;
    return jsonResponse({
      provider: provider.id,
      game: game.id,
      source,
      keyword,
      keywords,
      count,
      cursor,
      next_cursor: page.next_cursor,
      has_more: page.has_more,
      fetched_at: CacheService.fetchedAt(result.entry),
      cached: result.cached,
      cache: result.state,
      posts: page.posts,
      images: flattenImages(page.posts, count)
    });
  });
}
