/**
 * 米游社 provider（bbs-api.mihoyo.com/post/wapi/）。
 * 上游参数与 backend/cosgallery/client.py 保持一致：
 *   hot      -> getForumPostList?forum_id&page_size&is_hot=true      （last_id 翻页）
 *   latest   -> getForumPostList?forum_id&page_size&sort_type=2      （按发布时间倒序，last_id 翻页）
 *   daily/   -> getImagePostList?forum_id&page_size&gids&type=1|2|3  （一次性榜单，仅原神/崩坏3/大别野）
 *   weekly/monthly
 *   search   -> searchPosts?forum_id&size&gids&keyword               （last_id 翻页）
 */

import { UpstreamError } from "../lib/errors";
import { timeoutSignal } from "../lib/http";
import { filterPostsByKeywords, joinQuery, normalizeKeywords } from "../lib/keywords";
import { toUnixSeconds } from "../lib/time";
import {
  aiFlagOf,
  asNumber,
  asString,
  extractTopicNames,
  gameSupportsSource,
  isRecord,
  toAuthorInfo,
  toCopyright,
  toFeedStats,
  toForum,
  toDimension,
  toImageRefs,
  type AuthorInfo,
  type ContentBlock,
  type FeedStats,
  type FeedPage,
  type FeedPost,
  type FeedQuery,
  type GameDescriptor,
  type ImageRef,
  type PostCopyright,
  type PostDetail,
  type PostForum,
  type PostVideo,
  type Provider,
  type ProviderContext,
  type SourceDescriptor,
  stringifyCursor
} from "./base";

const API_BASE = "https://bbs-api.mihoyo.com/post/wapi/";
const PAGE_SIZE = 50;
const SEARCH_SIZE = 50;
/** 列表/榜单来源带 keywords 时回退搜索的固定基础词。 */
const COS_KEYWORD = "cosplay";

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

/**
 * 榜单按各游戏上游实际可用性裁剪（2026-12-30 实测）：
 * - 精品接口 forumGoodPostFullList 已被米游社下线（返回 HTTP 404），全部游戏不再提供 curated；
 * - 星穹铁道 / 绝区零的 getImagePostList 日/周/月榜恒返回空列表（list=[]），不再暴露这三项；
 * - 原神 / 崩坏3 / 大别野保留有数据的日/周/月榜；所有游戏 latest 统一改用 sort_type=2（按发布时间倒序）。
 */
function buildSources(withImageRank: boolean): SourceDescriptor[] {
  const sources: SourceDescriptor[] = [
    { id: "hot", label: "热门" },
    { id: "latest", label: "最新" }
  ];
  if (withImageRank) {
    sources.push(
      { id: "daily", label: "日榜" },
      { id: "weekly", label: "周榜" },
      { id: "monthly", label: "月榜" }
    );
  }
  sources.push({ id: "search", label: "搜索" });
  return sources;
}

/**
 * 米游社五个游戏分区（顺序与 /api/meta 暴露顺序一致）。
 * channels 为每个游戏的静态版块表（2027-01-02 实测上游 forum.name：崩坏3 forum 4 为「同人图」）。
 */
export const MIYOUSHE_GAMES: MiyousheGame[] = [
  { id: "原神", name: "原神", aliases: ["OP", "欧泡", "原", "圆"], gids: 2, forumId: 49, slug: "ys", sources: buildSources(true), channels: [channelOf(49, "COS")] },
  { id: "崩坏3", name: "崩坏3", aliases: ["崩崩崩", "崩三", "崩坏3rd"], gids: 1, forumId: 4, slug: "bh3", sources: buildSources(true), channels: [channelOf(4, "同人图")] },
  { id: "星穹铁道", name: "星穹铁道", aliases: ["星穹", "崩铁", "铁道", "星铁"], gids: 6, forumId: 62, slug: "sr", sources: buildSources(false), channels: [channelOf(62, "COS")] },
  { id: "大别野", name: "大别野", aliases: ["DBY"], gids: 5, forumId: 47, slug: "dby", sources: buildSources(true), channels: [channelOf(47, "COS")] },
  { id: "绝区零", name: "绝区零", aliases: ["绝零", "绝区", "0"], gids: 8, forumId: 65, slug: "zzz", sources: buildSources(false), channels: [channelOf(65, "COS")] }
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
    // 二步筛选：source=search 用「用户搜索词 + keywords」；其它来源带 keywords 时改走
    // searchPosts（基础词 cosplay + keywords），分页/游标沿用搜索接口的 last_id。
    const keywords = normalizeKeywords(query.keywords);
    const isSearchSource = query.source === "search";
    const useSearch = isSearchSource || keywords.length > 0;
    const paginated = useSearch || PAGINATED_SOURCES.has(query.source);
    let path: string;
    const params: Record<string, string> = {};

    if (useSearch) {
      path = "searchPosts";
      params.forum_id = String(game.forumId);
      params.size = String(SEARCH_SIZE);
      params.gids = String(game.gids);
      const base = isSearchSource ? query.keyword : COS_KEYWORD;
      // keywords 为空时保持原样透传（source=search 的既有行为）。
      params.keyword = keywords.length > 0 ? joinQuery(base, keywords) : base;
    } else if (query.source === "hot") {
      path = "getForumPostList";
      params.forum_id = String(game.forumId);
      params.page_size = String(PAGE_SIZE);
      params.is_hot = "true";
    } else if (query.source === "latest") {
      path = "getForumPostList";
      params.forum_id = String(game.forumId);
      params.page_size = String(PAGE_SIZE);
      // 官方枚举 BY_CREATE="2" 为按发布时间倒序（"1" 为回复排序，会与热门重复）
      params.sort_type = "2";
    } else if (query.source in RANK_TYPES) {
      path = "getImagePostList";
      params.forum_id = String(game.forumId);
      params.page_size = String(PAGE_SIZE);
      params.gids = String(game.gids);
      params.type = String(RANK_TYPES[query.source]);

    } else {
      throw new UpstreamError(`米游社未知来源：${query.source}`, this.id);
    }

    if (paginated && cursor) params.last_id = cursor;

    const data = await this.getData(context, path, params, useSearch ? "search" : query.source);

    const rawList = useSearch ? data.posts : data.list;
    const items = Array.isArray(rawList) ? rawList : [];
    const mapped = items
      .map((item) => this.normalizePost(item, game))
      .filter((post): post is FeedPost => post !== null);
    // 返回前校验：只丢弃不命中的帖子，不改变游标/不额外翻页。
    const posts = filterPostsByKeywords(mapped, keywords);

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
      redirect: "manual",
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
        redirect: "manual",
        signal: timeoutSignal(context.timeoutMs)
      });
    } catch (error) {
      throw new UpstreamError("米游社请求失败，请稍后重试", this.id, error);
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
    const user = isRecord(item.user) ? item.user : {};
    const extras = compatExtras(item, post);
    const common = {
      post_id: postId,
      provider: this.id,
      post_url: postUrl(game.slug, postId),
      title: asString(post.subject),
      author: asString(user.nickname),
      created_at: toUnixSeconds(post.created_at),
      tags: extractTopicNames(item, post),
      text: extractText(post.content),
      ...extras
    };

    const vod = findVod(item, post);
    if (isVideoPost(vod, item, post)) {
      const resolution = pickResolution(vod);
      const coverRef = firstImageRef(item, post);
      const cover = videoCover(vod, item, post);
      const dimensions = videoDimensions(resolution, coverRef);
      // 封面图沿用自身尺寸（来自 image_list）；video 元信息的宽高取所选 resolution。
      const images: ImageRef[] = cover
        ? [{ url: cover, width: coverRef?.width ?? null, height: coverRef?.height ?? null }]
        : [];
      return {
        ...common,
        cover,
        images,
        image_count: images.length,
        post_type: VIDEO_POST_TYPE,
        video: {
          id: postId,
          cover,
          width: dimensions.width,
          height: dimensions.height
        }
      };
    }

    const images = toImageRefs(post.images, post.image_list);
    const cover = asString(post.cover);
    return {
      ...common,
      cover: cover || (images[0]?.url ?? ""),
      images,
      image_count: images.length,
      post_type: 0,
      video: null
    };
  }

  private normalizeDetail(outer: Record<string, unknown>, postId: string): PostDetail {
    const post = isRecord(outer.post) ? outer.post : {};
    const forum = isRecord(outer.forum) ? outer.forum : {};
    const user = isRecord(outer.user) ? outer.user : {};
    const stat = isRecord(outer.stat) ? outer.stat : {};
    const tags = extractTopicNames(outer, post);

    const forumId = asNumber(post.f_forum_id ?? forum.id, 0);
    const slug = FORUM_TO_SLUG.get(forumId) ?? GIDS_TO_SLUG.get(asNumber(post.game_id, 0)) ?? null;

    const stats = {
      likes: asNumber(stat.like_num, 0),
      comments: asNumber(stat.reply_num, 0),
      views: asNumber(stat.view_num, 0)
    };
    const bookmarks = toIntOrNull(stat.bookmark_num);
    const extras = compatExtras(outer, post);
    const detailExtras: {
      author_info?: AuthorInfo;
      copyright?: PostCopyright;
      is_ai?: boolean;
      forum?: PostForum;
    } = {};
    if (extras.author_info) detailExtras.author_info = extras.author_info;
    if (extras.copyright) detailExtras.copyright = extras.copyright;
    if (extras.is_ai !== undefined) detailExtras.is_ai = extras.is_ai;
    if (extras.forum) detailExtras.forum = extras.forum;

    const vod = findVod(outer, post);
    if (isVideoPost(vod, outer, post)) {
      const text = extractText(post.content);
      const resolution = pickResolution(vod);
      const coverRef = firstImageRef(outer, post);
      const cover = videoCover(vod, outer, post);
      const dimensions = videoDimensions(resolution, coverRef);
      const duration = durationSeconds(vod?.duration);
      const video: PostVideo = {
        id: postId,
        cover,
        width: dimensions.width,
        height: dimensions.height,
        url: resolution ? asString(resolution.url) : "",
        duration
      };
      const content: ContentBlock[] = [];
      if (text) content.push({ type: "text", text });
      content.push({
        type: "video",
        url: video.url,
        cover: video.cover,
        width: video.width,
        height: video.height,
        duration: video.duration
      });
      return {
        post_id: postId,
        provider: this.id,
        post_url: postUrl(slug, postId),
        title: asString(post.subject),
        author: asString(user.nickname),
        created_at: toUnixSeconds(post.created_at),
        content,
        // 视频帖的封面只作为 video.cover / 播放器封面，不再混进 images（避免被当普通图）。
        images: [],
        stats: bookmarks === null ? stats : { ...stats, bookmarks },
        video,
        tags,
        ...detailExtras
      };
    }

    const imageList = Array.isArray(outer.image_list) ? outer.image_list : post.image_list;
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
      stats: bookmarks === null ? stats : { ...stats, bookmarks },
      video: null,
      tags,
      ...detailExtras
    };
  }
}

const VIDEO_VIEW_TYPE = 5;
const VIDEO_POST_TYPE = 2;
/** 优先 1080P；2K/4K 文件太大（移动端画质过剩），永不选。 */
const PREFERRED_DEFINITION = "1080P";
const EXCLUDED_DEFINITIONS = new Set(["2K", "4K", "1440P", "2160P"]);

/** 取 vod_list 里的第一条 vod；没有 vod_list 时返回 null。 */
function findVod(...records: unknown[]): Record<string, unknown> | null {
  for (const record of records) {
    if (!isRecord(record) || !Array.isArray(record.vod_list)) continue;
    // 与后端一致：跳过空对象，取第一条非空 vod。
    const found = record.vod_list.find((entry) => isRecord(entry) && Object.keys(entry).length > 0);
    if (isRecord(found)) return found;
  }
  return null;
}

/**
 * 视频帖判定：view_type=5 或带 vod_list（个别响应缺 view_type）。
 * view_type / vod_list 在列表项与 post、详情外层与 post 内层都出现过，逐层兜底。
 */
function isVideoPost(vod: Record<string, unknown> | null, ...records: unknown[]): boolean {
  if (vod !== null) return true;
  return records.some(
    (record) => isRecord(record) && asNumber(record.view_type, 0) === VIDEO_VIEW_TYPE
  );
}

/** 候选分辨率：有 MP4 时只从 MP4 里挑（没有则退回全部）；排除 2K/4K；优先 1080P，否则取最高可用。 */
function pickResolution(vod: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!vod) return null;
  const raw = Array.isArray(vod.resolutions) ? vod.resolutions : [];
  const available: Record<string, unknown>[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    if (asString(entry.url).trim() === "") continue;
    available.push(entry);
  }
  if (available.length === 0) return null;
  const mp4 = available.filter((entry) => definitionFormat(entry) === "MP4");
  const allowed = (mp4.length > 0 ? mp4 : available).filter(
    (entry) => !EXCLUDED_DEFINITIONS.has(definitionOf(entry))
  );
  if (allowed.length === 0) return null;
  const preferred = allowed.find((entry) => definitionOf(entry) === PREFERRED_DEFINITION);
  if (preferred) return preferred;
  let best = allowed[0]!;
  for (const candidate of allowed.slice(1)) {
    if (resolutionOrder(candidate, best) > 0) best = candidate;
  }
  return best;
}

function definitionOf(entry: Record<string, unknown>): string {
  return asString(entry.definition).trim().toUpperCase();
}

function definitionFormat(entry: Record<string, unknown>): string {
  return asString(entry.format).trim().toUpperCase();
}

function resolutionOrder(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const heightDiff = asNumber(a.height, 0) - asNumber(b.height, 0);
  if (heightDiff !== 0) return heightDiff;
  return asNumber(a.width, 0) - asNumber(b.width, 0);
}

function firstImageRef(...records: unknown[]): ImageRef | null {
  for (const record of records) {
    if (!isRecord(record)) continue;
    const refs = toImageRefs(record.image_list, record.image_list);
    if (refs.length > 0) return refs[0]!;
  }
  return null;
}

/** 视频封面：image_list[0] → 记录上的 cover → vod_list[].cover（与后端一致）。 */
function videoCover(vod: Record<string, unknown> | null, ...records: unknown[]): string {
  const ref = firstImageRef(...records);
  if (ref) return ref.url;
  for (const record of records) {
    if (!isRecord(record)) continue;
    const cover = asString(record.cover);
    if (cover) return cover;
  }
  return vod ? asString(vod.cover) : "";
}

/** 封面宽高用所选 resolution 的 width/height；任一分量缺失时退回封面图自身尺寸。 */
function videoDimensions(
  resolution: Record<string, unknown> | null,
  coverRef: ImageRef | null
): { width: number | null; height: number | null } {
  const width = resolution ? toDimension(resolution.width) : null;
  const height = resolution ? toDimension(resolution.height) : null;
  if (resolution && width !== null && height !== null) return { width, height };
  return { width: coverRef?.width ?? null, height: coverRef?.height ?? null };
}

/** 时长（上游 vod_list[].duration 是毫秒）→ 四舍五入的整数秒；缺失/非法为 null。 */
function durationSeconds(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value / 1000);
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

function channelOf(id: number, name: string): { id: number; label: string; name: string } {
  return { id, label: name, name };
}

// ---------------------------------------------------------------------------
// B 档兼容加字段（G-01 / G-05 / G-06 / G-08 / G-09）：只透出上游已有的字段
// ---------------------------------------------------------------------------
function compatExtras(
  container: Record<string, unknown>,
  post: Record<string, unknown>
): {
  author_info?: AuthorInfo;
  copyright?: PostCopyright;
  is_ai?: boolean;
  forum?: PostForum;
  stats?: FeedStats;
} {
  const extras: {
    author_info?: AuthorInfo;
    copyright?: PostCopyright;
    is_ai?: boolean;
    forum?: PostForum;
    stats?: FeedStats;
  } = {};
  const authorInfo = authorInfoOf(container.user);
  if (authorInfo) extras.author_info = authorInfo;
  const copyright = toCopyright({
    is_original: post.is_original,
    republish_authorization: post.republish_authorization
  });
  if (copyright) extras.copyright = copyright;
  const isAi = aiFlagOf(post.ai_content_type);
  if (isAi !== null) extras.is_ai = isAi;
  const forum = forumOf(container.forum, post.f_forum_id);
  if (forum) extras.forum = forum;
  const stats = feedStatsOf(container.stat);
  if (stats) extras.stats = stats;
  return extras;
}

function authorInfoOf(user: unknown): AuthorInfo | null {
  if (!isRecord(user)) return null;
  const levelExp = isRecord(user.level_exp) ? user.level_exp : null;
  return toAuthorInfo({
    uid: user.uid,
    nickname: user.nickname,
    avatar: asString(user.avatar_url).trim() || asString(user.avatar).trim(),
    introduce: user.introduce,
    certification: certificationLabel(user),
    level: levelExp?.level ?? user.level
  });
}

function certificationLabel(user: Record<string, unknown>): string {
  const raw = user.certification;
  if (isRecord(raw)) {
    const label = asString(raw.label).trim();
    if (label) return label;
  }
  const list = Array.isArray(user.certifications) ? user.certifications : [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const label = asString(entry.label).trim() || asString(entry.name).trim();
    if (label) return label;
  }
  return "";
}

function forumOf(forum: unknown, fallbackId: unknown): PostForum | null {
  if (isRecord(forum)) {
    const data = toForum({ id: forum.id ?? fallbackId, name: forum.name });
    if (data) return data;
  }
  return toForum({ id: fallbackId });
}

function feedStatsOf(stat: unknown): FeedStats | null {
  if (!isRecord(stat)) return null;
  return toFeedStats({
    likes: stat.like_num,
    bookmarks: stat.bookmark_num,
    comments: stat.reply_num,
    views: stat.view_num
  });
}

function toIntOrNull(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
  }
  return null;
}
