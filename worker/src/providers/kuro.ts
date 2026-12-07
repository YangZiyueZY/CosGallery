/**
 * 库街区 provider（api.kurobbs.com，鸣潮）。
 * 配方见 REFORM-PLAN 附录 D（已实测）：
 *   - devCode 必须驼峰，与 distinct_id 同值，32 位随机串，服务端接受任意值
 *   - source=h5、version=4.0.0、token 空串、channelId=10
 *   - 列表 POST /forum/list（searchType=3 最新 / 1 推荐）
 *   - 详情 POST /forum/getPostDetail
 * 图片 CDN 带 ACAO:*，前端可直接 blob 下载。
 */

import { UpstreamError } from "../lib/errors";
import { randomAlnum } from "../lib/http";
import { timeoutSignal } from "../lib/http";
import type { StringCache } from "../lib/stringcache";
import { MemoryStringCache } from "../lib/stringcache";
import { toUnixSeconds } from "../lib/time";
import {
  asNumber,
  asString,
  gameSupportsSource,
  isRecord,
  toImageRefs,
  type ContentBlock,
  type FeedPage,
  type FeedPost,
  type FeedQuery,
  type GameDescriptor,
  type GameDescriptor as Game,
  type PostDetail,
  type Provider,
  type ProviderContext,
  type SourceDescriptor,
  stringifyCursor
} from "./base";

const BASE = "https://api.kurobbs.com";
const DEVICE_KEY = "kuro:devcode";
const DEVICE_TTL_SECONDS = 30 * 86400;
const PAGE_SIZE = 20;
const POST_URL_TEMPLATE = "https://www.kurobbs.com/{slug}/post/{postId}";

/** searchType：3 = 最新，1 = 推荐（实测，附录 D3）。 */
const SEARCH_TYPES: Record<string, number> = { latest: 3, hot: 1 };

const SOURCES: SourceDescriptor[] = [
  { id: "hot", label: "热门" },
  { id: "latest", label: "最新" }
];

export interface KuroGame extends Game {
  gameId: number;
  forumId: number;
  slug: string;
}

/** 鸣潮 gameId=3 / forumId=17（对应 /mc/home/17）。 */
export const KURO_GAMES: KuroGame[] = [
  {
    id: "鸣潮",
    name: "鸣潮",
    aliases: ["wuthering waves", "ww", "mc", "鸣"],
    gameId: 3,
    forumId: 17,
    slug: "mc",
    sources: SOURCES
  }
];

const BASE_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
  Origin: "https://www.kurobbs.com",
  Referer: "https://www.kurobbs.com/",
  source: "h5",
  version: "4.0.0",
  token: "",
  channelId: "10"
};

export interface KuroOptions {
  store?: StringCache;
}

export class KuroProvider implements Provider {
  readonly id = "kuro";
  readonly name = "库街区";
  readonly games: GameDescriptor[] = KURO_GAMES;
  readonly imageHosts = ["prod-alicdn-community.kurobbs.com", "*.kurobbs.com"];

  private readonly store: StringCache;
  private memoDeviceCode = "";

  constructor(options: KuroOptions = {}) {
    this.store = options.store ?? new MemoryStringCache();
  }

  /** 复用同一设备串（附录 E1.2）。 */
  async deviceCode(): Promise<string> {
    if (this.memoDeviceCode) return this.memoDeviceCode;
    const stored = await this.store.get(DEVICE_KEY);
    if (stored) {
      this.memoDeviceCode = stored;
      return stored;
    }
    const code = randomAlnum(32);
    this.memoDeviceCode = code;
    await this.store.set(DEVICE_KEY, code, DEVICE_TTL_SECONDS);
    return code;
  }

  async buildHeaders(): Promise<Record<string, string>> {
    const devCode = await this.deviceCode();
    return { ...BASE_HEADERS, devCode, distinct_id: devCode };
  }

  async fetchFeed(context: ProviderContext, query: FeedQuery): Promise<FeedPage> {
    const game = query.game as KuroGame;
    if (!gameSupportsSource(game, query.source)) {
      throw new UpstreamError(`库街区不支持该来源：${query.source}`, this.id);
    }
    const pageIndex = parsePageIndex(query.cursor);
    const form = new URLSearchParams({
      gameId: String(game.gameId),
      forumId: String(game.forumId),
      searchType: String(SEARCH_TYPES[query.source] ?? 3),
      pageIndex: String(pageIndex),
      pageSize: String(PAGE_SIZE)
    });

    const data = await this.postForm(context, "/forum/list", form);
    const rawList = Array.isArray(data.postList) ? data.postList : [];
    const posts = rawList
      .map((item) => this.normalizePost(item, game))
      .filter((post): post is FeedPost => post !== null);

    const hasMore = data.hasNext === true;
    return {
      posts,
      next_cursor: hasMore ? String(pageIndex + 1) : null,
      has_more: hasMore
    };
  }

  async fetchPost(context: ProviderContext, postId: string): Promise<PostDetail | null> {
    const id = postId.trim();
    if (!/^[0-9]+$/.test(id)) {
      throw new UpstreamError("帖子 ID 应为数字", this.id);
    }
    const form = new URLSearchParams({
      postId: id,
      isOnlyPublisher: "0",
      showOrderType: "2"
    });
    let data: Record<string, unknown>;
    try {
      data = await this.postForm(context, "/forum/getPostDetail", form);
    } catch (error) {
      if (error instanceof UpstreamError && /不存在|已删除|nots*found/i.test(error.detail)) {
        return null;
      }
      throw error;
    }
    const detail = isRecord(data.postDetail) ? data.postDetail : null;
    if (!detail) return null;
    return this.normalizeDetail(detail, id);
  }

  // -------------------------------------------------------------------------
  // 内部
  // -------------------------------------------------------------------------

  private async postForm(
    context: ProviderContext,
    path: string,
    form: URLSearchParams
  ): Promise<Record<string, unknown>> {
    const headers = await this.buildHeaders();
    let response: Response;
    try {
      response = await context.fetch(`${BASE}${path}`, {
        method: "POST",
        headers,
        body: form.toString(),
        signal: timeoutSignal(context.timeoutMs)
      });
    } catch (error) {
      throw new UpstreamError("库街区请求失败，请稍后重试", this.id, error);
    }
    let payload: Record<string, unknown> = {};
    try {
      const parsed = (await response.json()) as unknown;
      payload = isRecord(parsed) ? parsed : {};
    } catch {
      throw new UpstreamError("库街区返回非 JSON", this.id);
    }

    const code = asNumber(payload.code, 0);
    const success = payload.success;
    const ok = success === true || code === 200 || code === 0;
    if (response.status !== 200 || !ok) {
      const message = asString(payload.msg ?? payload.message) || `HTTP ${response.status}`;
      throw new UpstreamError(`库街区上游失败：${message}`, this.id);
    }
    return isRecord(payload.data) ? payload.data : {};
  }

  private normalizePost(item: unknown, game: KuroGame): FeedPost | null {
    if (!isRecord(item)) return null;
    const id = stringifyCursor(item.postId ?? item.post_id ?? item.id);
    if (!id) return null;
    const rawImages = item.imgContent ?? item.imageContent ?? item.images;
    const images = toImageRefs(rawImages, rawImages);
    const author = asString(item.userName ?? (isRecord(item.user) ? item.user.userName : ""));
    return {
      post_id: id,
      provider: this.id,
      post_url: POST_URL_TEMPLATE.replace("{slug}", game.slug).replace("{postId}", id),
      title: asString(item.postTitle ?? item.title ?? item.subject),
      author,
      created_at: toUnixSeconds(item.createShowTimestamp ?? item.createTimestamp ?? item.createTime),
      cover: images[0]?.url ?? asString(item.postCover ?? ""),
      images,
      image_count: images.length
    };
  }

  private normalizeDetail(detail: Record<string, unknown>, id: string): PostDetail {
    const post = isRecord(detail.post) ? detail.post : detail;
    const contentList = Array.isArray(post.postContent)
      ? post.postContent
      : Array.isArray(detail.postContent)
        ? detail.postContent
        : [];

    const blocks: ContentBlock[] = [];
    const imageUrls: unknown[] = [];
    for (const entry of contentList) {
      if (!isRecord(entry)) continue;
      const contentType = asNumber(entry.contentType, -1);
      if (contentType === 2 && typeof entry.url === "string") {
        imageUrls.push(entry);
      } else if (contentType === 1) {
        const text = asString(entry.textContent ?? entry.content ?? entry.text).trim();
        if (text) blocks.push({ type: "text", text });
      }
    }

    const fallbackImages = post.imgContent ?? post.imageContent;
    const images = toImageRefs(imageUrls.length > 0 ? imageUrls : fallbackImages, fallbackImages);
    for (const image of images) {
      blocks.push({ type: "image", url: image.url, width: image.width, height: image.height });
    }

    return {
      post_id: id,
      provider: this.id,
      post_url: POST_URL_TEMPLATE.replace("{slug}", "mc").replace("{postId}", id),
      title: asString(post.postTitle ?? detail.postTitle ?? post.title),
      author: asString(post.userName ?? (isRecord(post.user) ? post.user.userName : "")),
      created_at: toUnixSeconds(post.createTimestamp ?? post.createShowTimestamp ?? post.createTime),
      content: blocks,
      images,
      stats: {
        likes: asNumber(post.likeCount ?? post.likeNum, 0),
        comments: asNumber(post.commentCount ?? post.commentNum, 0),
        views: asNumber(post.viewCount ?? post.viewNum, 0)
      }
    };
  }
}

function parsePageIndex(cursor: string | null): number {
  if (!cursor) return 1;
  const parsed = Number.parseInt(cursor, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

export function kuroProvider(options: KuroOptions = {}): Provider {
  return new KuroProvider(options);
}
