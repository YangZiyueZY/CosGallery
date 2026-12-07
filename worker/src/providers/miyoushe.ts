/**
 * 米游社 provider（bbs-api.mihoyo.com/post/wapi/）。
 * 上游参数与 backend/cosgallery/client.py 保持一致：
 *   hot      -> getForumPostList?forum_id&page_size&is_hot=true      （last_id 翻页）
 *   latest   -> getForumPostList?forum_id&page_size&sort_type=1      （last_id 翻页）
 *   daily/   -> getImagePostList?forum_id&page_size&gids&type=1|2|3  （一次性榜单）
 *   weekly/monthly
 *   curated  -> forumGoodPostFullList?forum_id&page_size&gids        （一次性榜单）
 *   search   -> searchPosts?forum_id&size&gids&keyword               （last_id 翻页）
 */

import { UpstreamError } from "../lib/errors";
import { timeoutSignal } from "../lib/http";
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
  type PostDetail,
  type Provider,
  type ProviderContext,
  type SourceDescriptor,
  stringifyCursor
} from "./base";

const API_BASE = "https://bbs-api.mihoyo.com/post/wapi/";
const PAGE_SIZE = 50;
const SEARCH_SIZE = 50;

const UPSTREAM_HEADERS: Record<string, string> = {
  "User-Agent": "Mozilla/5.0 (compatible; cosgallery/1.0)",
  Referer: "https://bbs.mihoyo.com/",
  Accept: "application/json, text/plain, */*"
};

const MISSING_RETCODES = new Set([1101, 1102]);
const RANK_TYPES: Record<string, number> = { daily: 1, weekly: 2, monthly: 3 };
const PAGINATED_SOURCES = new Set(["hot", "latest", "search"]);

const POST_URL_TEMPLATE = "https://www.miyoushe.com/{slug}/article/{postId}";

export interface MiyousheGame extends GameDescriptor {
  gids: number;
  forumId: number;
  slug: string;
}

function buildSources(includeCurated: boolean): SourceDescriptor[] {
  const sources: SourceDescriptor[] = [
    { id: "hot", label: "热门" },
    { id: "latest", label: "最新" },
    { id: "daily", label: "日榜" },
    { id: "weekly", label: "周榜" },
    { id: "monthly", label: "月榜" }
  ];
  if (includeCurated) sources.push({ id: "curated", label: "精品" });
  sources.push({ id: "search", label: "搜索" });
  return sources;
}

/** 米游社五个游戏分区（顺序与 /api/meta 暴露顺序一致）。 */
export const MIYOUSHE_GAMES: MiyousheGame[] = [
  // 原神 / 星穹铁道无精品接口（与后端 GOOD_UNSUPPORTED_GAMES 一致）
  { id: "原神", name: "原神", aliases: ["OP", "欧泡", "原", "圆"], gids: 2, forumId: 49, slug: "ys", sources: buildSources(false) },
  { id: "崩坏3", name: "崩坏3", aliases: ["崩崩崩", "崩坏三", "崩三", "崩坏3rd"], gids: 1, forumId: 4, slug: "bh3", sources: buildSources(true) },
  { id: "星穹铁道", name: "星穹铁道", aliases: ["星穹", "崩铁", "铁道", "星铁"], gids: 6, forumId: 62, slug: "sr", sources: buildSources(false) },
  { id: "大别野", name: "大别野", aliases: ["DBY"], gids: 5, forumId: 47, slug: "dby", sources: buildSources(true) },
  { id: "绝区零", name: "绝区零", aliases: ["绝零", "绝区", "0"], gids: 8, forumId: 65, slug: "zzz", sources: buildSources(true) }
];

const FORUM_TO_SLUG = new Map<number, string>(MIYOUSHE_GAMES.map((game) => [game.forumId, game.slug]));
const GIDS_TO_SLUG = new Map<number, string>(MIYOUSHE_GAMES.map((game) => [game.gids, game.slug]));

function postUrl(slug: string | null, postId: string): string {
  if (!slug) return "";
  return POST_URL_TEMPLATE.replace("{slug}", slug).replace("{postId}", postId);
}

export class MiyousheProvider implements Provider {
  readonly id = "miyoushe";
  readonly name = "米游社";
  readonly games: GameDescriptor[] = MIYOUSHE_GAMES;
  readonly imageHosts = ["upload-bbs.miyoushe.com", "upload-bbs.mihoyo.com", "*.miyoushe.com", "*.mihoyo.com"];

  async fetchFeed(context: ProviderContext, query: FeedQuery): Promise<FeedPage> {
    const game = query.game as MiyousheGame;
    if (!gameSupportsSource(game, query.source)) {
      throw new UpstreamError(`米游社不支持该来源：${query.source}`, this.id);
    }

    const cursor = query.cursor;
    const paginated = PAGINATED_SOURCES.has(query.source);
    let path: string;
    const params: Record<string, string> = {};

    if (query.source === "search") {
      path = "searchPosts";
      params.forum_id = String(game.forumId);
      params.size = String(SEARCH_SIZE);
      params.gids = String(game.gids);
      params.keyword = query.keyword;
    } else if (query.source === "hot") {
      path = "getForumPostList";
      params.forum_id = String(game.forumId);
      params.page_size = String(PAGE_SIZE);
      params.is_hot = "true";
    } else if (query.source === "latest") {
      path = "getForumPostList";
      params.forum_id = String(game.forumId);
      params.page_size = String(PAGE_SIZE);
      params.sort_type = "1";
    } else if (query.source in RANK_TYPES) {
      path = "getImagePostList";
      params.forum_id = String(game.forumId);
      params.page_size = String(PAGE_SIZE);
      params.gids = String(game.gids);
      params.type = String(RANK_TYPES[query.source]);
    } else if (query.source === "curated") {
      path = "forumGoodPostFullList";
      params.forum_id = String(game.forumId);
      params.page_size = String(PAGE_SIZE);
      params.gids = String(game.gids);
    } else {
      throw new UpstreamError(`米游社未知来源：${query.source}`, this.id);
    }

    if (paginated && cursor) params.last_id = cursor;

    const data = await this.getData(context, path, params, query.source);

    const rawList = query.source === "search" ? data.posts : data.list;
    const items = Array.isArray(rawList) ? rawList : [];
    const posts = items
      .map((item) => this.normalizePost(item, game))
      .filter((post): post is FeedPost => post !== null);

    if (!paginated) {
      return { posts, next_cursor: null, has_more: false };
    }

    const nextCursor = stringifyCursor(data.last_id);
    const advanced = nextCursor !== null && nextCursor !== cursor;
    const hasMore = advanced && data.is_last !== true;
    return { posts, next_cursor: hasMore ? nextCursor : null, has_more: hasMore };
  }

  async fetchPost(context: ProviderContext, postId: string): Promise<PostDetail | null> {
    const pid = postId.trim();
    if (!/^[0-9]+$/.test(pid)) {
      throw new UpstreamError("帖子 ID 应为数字", this.id);
    }
    const url = this.buildUrl("getPostFull", { post_id: pid, read: "1" });
    const response = await context.fetch(url, {
      headers: UPSTREAM_HEADERS,
      signal: timeoutSignal(context.timeoutMs)
    });
    if (response.status === 404) return null;
    if (response.status !== 200) {
      throw new UpstreamError(`米游社单帖详情 HTTP ${response.status}`, this.id);
    }
    const payload = await this.readJson(response);
    const retcode = asNumber(payload.retcode, -1);
    if (MISSING_RETCODES.has(retcode)) return null;
    if (retcode !== 0) {
      throw new UpstreamError(`米游社单帖详情 retcode=${retcode}`, this.id);
    }
    const data = isRecord(payload.data) ? payload.data : {};
    const outer = isRecord(data.post) ? data.post : null;
    if (!outer) return null;
    return this.normalizeDetail(outer, pid);
  }

  // -------------------------------------------------------------------------
  // 内部
  // -------------------------------------------------------------------------

  private buildUrl(path: string, params: Record<string, string>): string {
    const url = new URL(API_BASE + path);
    for (const [key, value] of Object.entries(params)) {
      if (value === "") continue;
      url.searchParams.set(key, value);
    }
    return url.toString();
  }

  private async readJson(response: Response): Promise<Record<string, unknown>> {
    try {
      const payload = (await response.json()) as unknown;
      return isRecord(payload) ? payload : {};
    } catch {
      throw new UpstreamError("米游社返回非 JSON", this.id);
    }
  }

  private async getData(
    context: ProviderContext,
    path: string,
    params: Record<string, string>,
    source: string
  ): Promise<Record<string, unknown>> {
    const url = this.buildUrl(path, params);
    let response: Response;
    try {
      response = await context.fetch(url, {
        headers: UPSTREAM_HEADERS,
        signal: timeoutSignal(context.timeoutMs)
      });
    } catch (error) {
      throw new UpstreamError("米游社请求失败，请稍后重试", this.id, error);
    }
    if (response.status === 404 && source === "curated") {
      throw new UpstreamError("精品接口暂不可用", this.id);
    }
    if (response.status !== 200) {
      throw new UpstreamError(`米游社上游 HTTP ${response.status}，请稍后重试`, this.id);
    }
    const payload = await this.readJson(response);
    const retcode = asNumber(payload.retcode, -1);
    if (retcode !== 0) {
      throw new UpstreamError(`米游社上游 retcode=${retcode}，请稍后重试`, this.id);
    }
    return isRecord(payload.data) ? payload.data : {};
  }

  private normalizePost(item: unknown, game: MiyousheGame): FeedPost | null {
    if (!isRecord(item)) return null;
    const post = isRecord(item.post) ? item.post : null;
    if (!post) return null;
    const postId = String(asNumber(post.post_id, 0));
    if (!postId || postId === "0") return null;
    const images = toImageRefs(post.images, post.image_list);
    const cover = asString(post.cover);
    const user = isRecord(item.user) ? item.user : {};
    return {
      post_id: postId,
      provider: this.id,
      post_url: postUrl(game.slug, postId),
      title: asString(post.subject),
      author: asString(user.nickname),
      created_at: toUnixSeconds(post.created_at),
      cover: cover || (images[0]?.url ?? ""),
      images,
      image_count: images.length
    };
  }

  private normalizeDetail(outer: Record<string, unknown>, postId: string): PostDetail {
    const post = isRecord(outer.post) ? outer.post : {};
    const forum = isRecord(outer.forum) ? outer.forum : {};
    const user = isRecord(outer.user) ? outer.user : {};
    const stat = isRecord(outer.stat) ? outer.stat : {};
    const imageList = Array.isArray(outer.image_list) ? outer.image_list : post.image_list;

    const forumId = asNumber(post.f_forum_id ?? forum.id, 0);
    const slug = FORUM_TO_SLUG.get(forumId) ?? GIDS_TO_SLUG.get(asNumber(post.game_id, 0)) ?? null;

    const images = toImageRefs(post.images, imageList);

    const content: ContentBlock[] = [];
    const text = extractText(post.content);
    if (text) content.push({ type: "text", text });
    for (const image of images) {
      content.push({ type: "image", url: image.url, width: image.width, height: image.height });
    }

    return {
      post_id: postId,
      provider: this.id,
      post_url: postUrl(slug, postId),
      title: asString(post.subject),
      author: asString(user.nickname),
      created_at: toUnixSeconds(post.created_at),
      content,
      images,
      stats: {
        likes: asNumber(stat.like_num, 0),
        comments: asNumber(stat.reply_num, 0),
        views: asNumber(stat.view_num, 0)
      }
    };
  }
}

/** 米游社正文是 JSON 字符串（describe 字段）或纯文本，统一取文本。 */
function extractText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const text = raw.trim();
  if (!text) return "";
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (isRecord(parsed)) return asString(parsed.describe).trim();
    } catch {
      return "";
    }
    return "";
  }
  return text;
}

export function miyousheProvider(): Provider {
  return new MiyousheProvider();
}
