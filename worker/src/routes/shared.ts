/** 路由共用：provider/游戏/来源解析、错误映射、图片扁平化。 */

import { ApiError, badRequest, upstreamBadGateway, upstreamUnavailable, UpstreamError } from "../lib/errors";
import { defaultGame } from "../providers/catalog";
import { gameSupportsSource, resolveGame, type FeedPost, type GameDescriptor, type Provider } from "../providers/base";
import type { Services } from "../types";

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
