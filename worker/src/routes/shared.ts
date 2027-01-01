/** 路由共用：provider/游戏/来源解析、错误映射、图片扁平化。 */

import { ApiError, badRequest, upstreamBadGateway, upstreamUnavailable, UpstreamError } from "../lib/errors";
import { defaultGame } from "../providers/catalog";
import { gameSupportsSource, resolveGame, type FeedPost, type GameDescriptor, type Provider } from "../providers/base";
import type { Services } from "../types";
import { HOYOLAB_TOPIC_IDS } from "../providers/hoyolab";

export interface FlatImage {
  url: string;
  post_id: string;
  post_url: string;
  title: string;
  author: string;
  provider: string;
  /** 在本帖内的序号（1 起）。 */
  index: number;
  /** 本帖图片总数。 */
  total: number;
  width: number | null;
  height: number | null;
  /** 视频帖标记：非 null 表示这张"图"其实是视频封面，点开走视频播放。 */
  video_id: string | null;
  /** 上游帖子类型：0 = 图文，2 = 视频。 */
  post_type: number;
}

export function resolveProvider(services: Services, providerId: string): Provider {
  const provider = services.providerById.get(providerId);
  if (!provider) {
    throw badRequest(`不支持的数据源：${providerId}`);
  }
  return provider;
}

export function resolveRequestedGame(provider: Provider, raw: string | null | undefined): GameDescriptor {
  const name = (raw ?? "").trim();
  if (!name) return defaultGame(provider);
  const game = resolveGame(provider, name);
  if (!game) {
    throw badRequest(`${provider.name}暂不支持该游戏：${name}`);
  }
  return game;
}

export function ensureSource(game: GameDescriptor, source: string): void {
  if (!gameSupportsSource(game, source)) {
    throw badRequest(`${game.id}不支持该来源：${source}`);
  }
}

/**
 * 按 provider 校验归一化后的游标语法（非法抛 400，不进上游、不计入源健康失败）。
 */
export function ensureValidCursor(
  providerId: string,
  source: string,
  cursor: string | null,
  options: { topicSearch?: boolean; gameId?: string } = {}
): void {
  if (cursor === null) return;
  switch (providerId) {
    case "miyoushe": {
      // 米游社 next_cursor 来自 last_id（数字帖子 ID 字符串）
      if (!/^[0-9]+$/.test(cursor)) throw badRequest("翻页游标无效");
      return;
    }
    case "kuro": {
      // 库街区 next_cursor 为正整数页码（pageIndex + 1）
      if (!/^[1-9][0-9]*$/.test(cursor) || Number(cursor) > Number.MAX_SAFE_INTEGER) {
        throw badRequest("翻页游标无效");
      }
      return;
    }
    case "hoyolab": {
      if (source === "topic" && !options.topicSearch) {
        const match = /^([0-9]+):([0-9A-Za-z_-]+)$/.exec(cursor);
        if (!match) throw badRequest("翻页游标无效");
        const index = Number(match[1]);
        const topicCount = HOYOLAB_TOPIC_IDS[options.gameId ?? ""]?.length ?? 0;
        if (topicCount > 0 && index >= topicCount) throw badRequest("翻页游标无效");
        return;
      }
      if (!/^[1-9][0-9]*$/.test(cursor) || Number(cursor) > Number.MAX_SAFE_INTEGER) {
        throw badRequest("翻页游标无效");
      }
      return;
    }
    case "skland": {
      // pageToken 为非空不透明文本（无空白与控制字符）
      if (!cursor || /[\s\u0000-\u001f\u007f]/.test(cursor)) throw badRequest("翻页游标无效");
      return;
    }
    case "qq": {
      // feedAttchInfo 为含 '=' '&' 的非空白、非控制字符 ASCII 字符串
      if (!cursor || !/^[\x21-\x7e]+$/.test(cursor)) throw badRequest("翻页游标无效");
      return;
    }
    case "weibo": {
      // hot/latest："{queryIndex}|{page}"；search：正整数页码
      if (source === "search") {
        if (!/^[1-9][0-9]*$/.test(cursor)) throw badRequest("翻页游标无效");
        return;
      }
      if (!/^[0-9]+\|[1-9][0-9]*$/.test(cursor)) throw badRequest("翻页游标无效");
      return;
    }
    case "bilibili": {
      // hot/latest："{queryIndex}|{page}|{offset}"；search："{page}|{offset}"
      if (source === "search") {
        if (!/^[1-9][0-9]*\|[0-9]+$/.test(cursor)) throw badRequest("翻页游标无效");
        return;
      }
      if (!/^[0-9]+\|[1-9][0-9]*\|[0-9]+$/.test(cursor)) throw badRequest("翻页游标无效");
      return;
    }
    case "x": {
      // hot/latest："{queryPoolIndex}|{X cursor}"；search：X-Proxy 原始游标
      if (/^[0-9]+\|[\x21-\x7e]*$/.test(cursor)) {
        const index = Number(cursor.slice(0, cursor.indexOf("|")));
        if (Number.isSafeInteger(index)) return;
      }
      if (/^[A-Za-z0-9_=%+:.,~-]+$/.test(cursor)) return;
      throw badRequest("翻页游标无效");
    }
    default:
      return;
  }
}

/** 上游异常 -> 契约错误（连续失败时 503 降级）。 */
export function toUpstreamApiError(services: Services, provider: Provider, error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  const detail = error instanceof UpstreamError ? error.detail : "上游请求失败，请稍后重试";
  if (error instanceof UpstreamError || error instanceof Error) {
    services.health.recordFailure(provider.id);
  }
  if (services.health.isDegraded(provider.id)) {
    return upstreamUnavailable();
  }
  return upstreamBadGateway(detail);
}

/** posts[].images -> 画廊扁平列表（按 URL 去重，可按 count 截断）。 */
export function flattenImages(posts: FeedPost[], limit: number | null): FlatImage[] {
  const seen = new Set<string>();
  const images: FlatImage[] = [];
  for (const post of posts) {
    const total = post.images.length;
    const videoId = post.video?.id ? post.video.id : null;
    for (let index = 0; index < total; index += 1) {
      const image = post.images[index]!;
      if (seen.has(image.url)) continue;
      seen.add(image.url);
      images.push({
        url: image.url,
        post_id: post.post_id,
        post_url: post.post_url,
        title: post.title,
        author: post.author,
        provider: post.provider,
        index: index + 1,
        total,
        width: image.width,
        height: image.height,
        video_id: videoId,
        post_type: post.post_type ?? 0
      });
      if (limit !== null && images.length >= limit) return images;
    }
  }
  return images;
}
