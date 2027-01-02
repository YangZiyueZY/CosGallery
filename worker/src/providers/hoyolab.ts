/**
 * HoYoLAB provider（bbs-api-os.hoyolab.com）。
 *
 * 已实测的口径（2026-12）：
 *   - 公开社区接口，当前**不需要** DS 签名；国内直连被墙，生产由部署方给 FastAPI 配代理
 *     （Worker 跑在境外边缘节点，不需要代理）。
 *   - 搜索 /community/search/wapi/search/post：page_num（1 起）翻页，next_offset 是下一页 page_num，order_type=2 最新
 *   - 话题 /community/painter/wapi/topic/post/new：last_id 字符串游标（/topic/post/list 实测恒空，不用）
 *   - 详情 /community/post/wapi/getPostFull
 *   - 统一校验 payload.retcode === 0
 *   - view_type=5 是 YouTube 视频帖（video.url 是 youtube embed，无法内嵌播放）→ 直接跳过
 *   - 搜索命中词的标题里带高亮标签，形如 "xxx <hoyolab>cosplay</hoyolab> yyy" → 输出前去掉
 *   - 图片 host upload-os-bbs.hoyolab.com 无 ACAO，前端下载走 /api/download 中转
 */

import { ApiError, badRequest, UpstreamError } from "../lib/errors";
import { timeoutSignal } from "../lib/http";
import { filterPostsByKeywords, joinQuery, normalizeKeywords } from "../lib/keywords";
import { toUnixSeconds } from "../lib/time";
import {
  asBoolean,
  asNumber,
  asString,
  extractTopicNames,
  gameSupportsSource,
  isRecord,
  toAuthorInfo,
  toImageRefs,
  stringifyCursor,
  type AuthorInfo,
  type ContentBlock,
  type FeedPage,
  type FeedPost,
  type FeedQuery,
  type GameDescriptor,
  type ImageRef,
  type PostDetail,
  type Provider,
  type ProviderContext,
  type SourceDescriptor
} from "./base";

const BASE = "https://bbs-api-os.hoyolab.com";
const SEARCH_PATH = "/community/search/wapi/search/post";
const TOPIC_PATH = "/community/painter/wapi/topic/post/new";
const POST_PATH = "/community/post/wapi/getPostFull";
const POST_URL_TEMPLATE = "https://www.hoyolab.com/article/{postId}";

const PAGE_SIZE = 20;
const COS_KEYWORD = "cosplay";
/** 一整页都是无图视频帖时，最多再往后翻几页，避免前端拿到空页。 */
const MAX_SKIP_PAGES = 3;
/** YouTube 视频帖（无法内嵌播放）。 */
const VIDEO_VIEW_TYPE = 5;

/** 与 backend constants.DEFAULT_USER_AGENT 保持一致（上游对空 UA 更敏感）。 */
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const UPSTREAM_HEADERS: Record<string, string> = {
  "User-Agent": DEFAULT_USER_AGENT,
  Accept: "application/json",
  Referer: "https://www.hoyolab.com/",
  Origin: "https://www.hoyolab.com",
  "x-rpc-language": "zh-cn"
};

const TOPIC_SOURCE: SourceDescriptor = { id: "topic", label: "Cos 话题" };
const COS_SOURCE: SourceDescriptor = { id: "cos", label: "Cos 搜索" };
const SEARCH_SOURCE: SourceDescriptor = { id: "search", label: "搜索" };

function buildSources(includeTopic: boolean): SourceDescriptor[] {
  const sources: SourceDescriptor[] = [];
  if (includeTopic) sources.push(TOPIC_SOURCE);
  sources.push(COS_SOURCE, SEARCH_SOURCE);
  return sources;
}

export interface HoyolabGame extends GameDescriptor {
  /** HoYoLAB game_id：原神 2 / 星穹铁道 6 / 绝区零 8。 */
  gameId: number;
}

/** 三款游戏（顺序与 /api/meta 一致：原神 / 绝区零 / 星穹铁道）。 */
export const HOYOLAB_GAMES: HoyolabGame[] = [
  { id: "原神", name: "原神", aliases: ["Genshin Impact", "Genshin", "GI", "原"], gameId: 2, sources: buildSources(true) },
  {
    id: "绝区零",
    name: "绝区零",
    aliases: ["Zenless Zone Zero", "ZZZ", "绝"],
    gameId: 8,
    sources: buildSources(false)
  },
  {
    id: "星穹铁道",
    name: "星穹铁道",
    aliases: ["Honkai: Star Rail", "Star Rail", "HSR", "星铁"],
    gameId: 6,
    sources: buildSources(true)
  }
];

/**
 * Cos 话题（实测）：358 "Cosplay"（原神，4 万帖）、942 "coser的日常"（原神，200 帖，含视频帖）、
 * 418333 "cosplay"（星穹铁道，1259 帖）。绝区零没有专属 cos 话题，只做搜索类来源。
 */
export const HOYOLAB_TOPIC_IDS: Record<string, readonly number[]> = {
  原神: [358, 942],
  星穹铁道: [418333]
};

interface TopicCursor {
  /** HOYOLAB_TOPIC_IDS[game][index]。 */
  index: number;
  /** 该话题内的 last_id 游标；"0" 表示话题首页。 */
  lastId: string;
}

export class HoyolabProvider implements Provider {
  readonly id = "hoyolab";
  readonly name = "HoYoLAB";
  readonly games: GameDescriptor[] = HOYOLAB_GAMES;
  readonly imageHosts = ["upload-os-bbs.hoyolab.com", "*.hoyolab.com"];

  async fetchFeed(context: ProviderContext, query: FeedQuery): Promise<FeedPage> {
    const game = query.game as HoyolabGame;
    if (!gameSupportsSource(game, query.source)) {
      throw new UpstreamError(`HoYoLAB 不支持该来源：${query.source}`, this.id);
    }
    const keywords = normalizeKeywords(query.keywords);
    if (query.source === "topic") {
      // 话题来源带 keywords：改走搜索接口（cosplay + keywords、保留 game_id），游标沿用 page_num。
      if (keywords.length > 0) {
        const page = await this.fetchSearchFeed(
          context,
          game,
          joinQuery(COS_KEYWORD, keywords),
          query.cursor
        );
        return { ...page, posts: filterPostsByKeywords(page.posts, keywords) };
      }
      return this.fetchTopicFeed(context, game, query.cursor);
    }
    if (query.source === "cos" || query.source === "search") {
      // cos 源固定关键词；search 用调用方关键词（缺省回退 cosplay，避免空 keyword 上游报错）。
      const base =
        query.source === "cos" ? COS_KEYWORD : asString(query.keyword).trim() || COS_KEYWORD;
      // keywords 为空时上游 keyword 与原来完全一致；非空时追加「base + keywords」。
      const upstreamKeyword = keywords.length > 0 ? joinQuery(base, keywords) : base;
      const page = await this.fetchSearchFeed(context, game, upstreamKeyword, query.cursor);
      return { ...page, posts: filterPostsByKeywords(page.posts, keywords) };
    }
    throw new UpstreamError(`HoYoLAB 未知来源：${query.source}`, this.id);
  }

  async fetchPost(context: ProviderContext, postId: string): Promise<PostDetail | null> {
    const id = postId.trim();
    if (!/^[0-9]+$/.test(id)) {
      throw badRequest("HoYoLAB 帖子 ID 应为数字");
    }
    let data: Record<string, unknown>;
    try {
      data = await this.getData(context, POST_PATH, { post_id: id });
    } catch (error) {
      if (isPostNotFoundError(error)) return null;
      throw error;
    }
    const outer = isRecord(data.post) ? data.post : null;
    if (!outer) return null;

    const post = isRecord(outer.post) ? outer.post : {};
    const user = isRecord(outer.user) ? outer.user : {};
    const stat = isRecord(outer.stat) ? outer.stat : {};

    const rawList = Array.isArray(outer.image_list) ? outer.image_list : post.image_list;
    let images = toImageRefs(rawList, rawList);
    if (images.length === 0) images = toImageRefs(post.images);

    const content: ContentBlock[] = [];
    const text = extractContentText(post.content);
    if (text) content.push({ type: "text", text });
    for (const image of images) {
      content.push({ type: "image", url: image.url, width: image.width, height: image.height });
    }
    const authorInfo = authorInfoOf(user);

    return {
      post_id: id,
      provider: this.id,
      post_url: POST_URL_TEMPLATE.replace("{postId}", id),
      title: stripHoyolabTags(asString(post.subject)),
      author: asString(user.nickname),
      created_at: toUnixSeconds(post.created_at),
      content,
      images,
      stats: {
        likes: asNumber(stat.like_num, 0),
        comments: asNumber(stat.reply_num, 0),
        views: asNumber(stat.view_num, 0)
      },
      video: null,
      tags: extractTopicNames(outer, post),
      ...(authorInfo ? { author_info: authorInfo } : {})
    };
  }

  // -------------------------------------------------------------------------
  // 内部
  // -------------------------------------------------------------------------

  /** 搜索 / cos 源：page_num 翻页，next_offset 即下一页页码。 */
  private async fetchSearchFeed(
    context: ProviderContext,
    game: HoyolabGame,
    keyword: string,
    cursor: string | null
  ): Promise<FeedPage> {
    let page = parsePageNumber(cursor);
    let skipped = 0;
    for (;;) {
      const data = await this.getData(context, SEARCH_PATH, {
        keyword,
        game_id: String(game.gameId),
        page_size: String(PAGE_SIZE),
        page_num: String(page),
        scene: "SCENE_GENERAL",
        order_type: "2"
      });
      const posts = this.normalizeList(data.list, game, false);
      const isLast = asBoolean(data.is_last);
      const next = isLast ? null : nextPageCursor(data.next_offset, page);
      if (posts.length > 0 || next === null || skipped >= MAX_SKIP_PAGES) {
        return { posts, next_cursor: next, has_more: next !== null };
      }
      page = Number(next);
      skipped += 1;
    }
  }

  /** topic 源：游标 "topicIndex:lastId"，is_last 时切换到下一个话题。 */
  private async fetchTopicFeed(
    context: ProviderContext,
    game: HoyolabGame,
    cursor: string | null
  ): Promise<FeedPage> {
    const topics = HOYOLAB_TOPIC_IDS[game.id] ?? [];
    if (topics.length === 0) {
      throw new UpstreamError(`HoYoLAB 暂无 Cos 话题：${game.id}`, this.id);
    }
    let state = parseTopicCursor(cursor, topics.length);
    let skipped = 0;
    for (;;) {
      if (state.index >= topics.length) {
        return { posts: [], next_cursor: null, has_more: false };
      }
      const data = await this.getData(context, TOPIC_PATH, {
        topic_id: String(topics[state.index]!),
        page_size: String(PAGE_SIZE),
        last_id: state.lastId
      });
      // 话题可能混入其他游戏帖（以及无图视频帖），按 game_id 兜底过滤。
      const posts = this.normalizeList(data.list, game, true);
      const isLast = asBoolean(data.is_last);
      const nextLastId = stringifyCursor(data.last_id);
      const advanced = nextLastId !== null && nextLastId !== state.lastId;

      const next: TopicCursor | null =
        !isLast && advanced
          ? { index: state.index, lastId: nextLastId }
          : state.index + 1 < topics.length
            ? { index: state.index + 1, lastId: "0" }
            : null;

      if (posts.length > 0 || next === null || skipped >= MAX_SKIP_PAGES) {
        return { posts, next_cursor: next === null ? null : serializeTopicCursor(next), has_more: next !== null };
      }
      state = next;
      skipped += 1;
    }
  }

  private normalizeList(raw: unknown, game: HoyolabGame, filterGame: boolean): FeedPost[] {
    const items = Array.isArray(raw) ? raw : [];
    const posts: FeedPost[] = [];
    for (const item of items) {
      const post = this.normalizePost(item, game, filterGame);
      if (post) posts.push(post);
    }
    return posts;
  }

  private normalizePost(item: unknown, game: HoyolabGame, filterGame: boolean): FeedPost | null {
    if (!isRecord(item)) return null;
    const post = isRecord(item.post) ? item.post : null;
    if (!post) return null;
    // YouTube 视频帖无法内嵌播放，整帖跳过。
    if (asNumber(post.view_type, 0) === VIDEO_VIEW_TYPE) return null;
    const postId = stringifyCursor(post.post_id);
    if (!postId) return null;
    if (filterGame) {
      const upstreamGameId = asNumber(post.game_id, 0);
      if (upstreamGameId > 0 && upstreamGameId !== game.gameId) return null;
    }
    const images = listImages(item, post);
    if (images.length === 0) return null;
    const user = isRecord(item.user) ? item.user : {};
    const authorInfo = authorInfoOf(user);
    return {
      post_id: postId,
      provider: this.id,
      post_url: POST_URL_TEMPLATE.replace("{postId}", postId),
      title: stripHoyolabTags(asString(post.subject)),
      author: asString(user.nickname),
      created_at: toUnixSeconds(post.created_at),
      cover: images[0]!.url,
      images,
      image_count: images.length,
      post_type: 0,
      video: null,
      tags: extractTopicNames(item, post),
      text: extractContentText(post.content),
      ...(authorInfo ? { author_info: authorInfo } : {})
    };
  }

  private async getData(
    context: ProviderContext,
    path: string,
    params: Record<string, string>
  ): Promise<Record<string, unknown>> {
    const url = new URL(BASE + path);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    let response: Response;
    try {
      response = await context.fetch(url.toString(), {
        headers: UPSTREAM_HEADERS,
        redirect: "manual",
        signal: timeoutSignal(context.timeoutMs)
      });
    } catch (error) {
      throw new UpstreamError("HoYoLAB 请求失败，请稍后重试", this.id, error);
    }
    let payload: Record<string, unknown> = {};
    try {
      const parsed = (await response.json()) as unknown;
      payload = isRecord(parsed) ? parsed : {};
    } catch {
      throw new UpstreamError("HoYoLAB 返回非 JSON", this.id);
    }
    const retcode = asNumber(payload.retcode, -1);
    if (response.status !== 200 || retcode !== 0) {
      const message = asString(payload.message).trim();
      throw new UpstreamError(
        `HoYoLAB 上游失败${message ? `：${message}` : ""}（retcode=${retcode}）`,
        this.id
      );
    }
    return isRecord(payload.data) ? payload.data : {};
  }
}

// ---------------------------------------------------------------------------
// 解析小工具
// ---------------------------------------------------------------------------

/** 列表图片：优先顶层 image_list（带 width/height），退回 post.images（纯 URL 数组）。 */
function listImages(item: Record<string, unknown>, post: Record<string, unknown>): ImageRef[] {
  const fromList = toImageRefs(item.image_list, item.image_list);
  if (fromList.length > 0) return fromList;
  return toImageRefs(post.images);
}

/** 搜索结果标题里的高亮标签：<hoyolab>cosplay</hoyolab>。 */
function stripHoyolabTags(title: string): string {
  return title
    .replace(/<\/?hoyolab>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 正文是 JSON 字符串（{"describe":"...","imgs":[...]}）：优先取 describe；
 * JSON 解析失败时按原文处理，两种情况都去掉 HTML 标签。
 */
function extractContentText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const text = raw.trim();
  if (!text) return "";
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (isRecord(parsed)) return stripHtml(asString(parsed.describe)).trim();
    } catch {
      // 非 JSON：落到下面的原文分支
    }
  }
  return stripHtml(text).trim();
}

function stripHtml(text: string): string {
  return text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function parsePageNumber(cursor: string | null): number {
  if (!cursor) return 1;
  const text = cursor.trim();
  if (!/^[1-9][0-9]*$/.test(text)) throw badRequest("翻页游标无效");
  const parsed = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(parsed)) throw badRequest("翻页游标无效");
  return parsed;
}

function isPostNotFoundError(error: unknown): boolean {
  if (error instanceof ApiError && error.status === 404) return true;
  if (error instanceof UpstreamError) {
    return /retcode=(10102|1034|10400)\b/.test(error.detail) || /帖子不存在|文章不存在|已删除|已移除/.test(error.detail);
  }
  return false;
}

/** 下一页 page_num：优先 next_offset，缺失/异常时退回 page + 1。 */
function nextPageCursor(nextOffset: unknown, page: number): string {
  const parsed = Number.parseInt(asString(nextOffset).trim() || "0", 10);
  return String(Number.isFinite(parsed) && parsed > page ? parsed : page + 1);
}

function parseTopicCursor(cursor: string | null, topicCount?: number): TopicCursor {
  if (!cursor) return { index: 0, lastId: "0" };
  const match = /^([0-9]+):([0-9A-Za-z_-]+)$/.exec(cursor.trim());
  if (!match) throw badRequest("翻页游标无效");
  const index = Number(match[1]);
  if (!Number.isSafeInteger(index) || (topicCount !== undefined && index >= topicCount)) {
    throw badRequest("翻页游标无效");
  }
  return { index, lastId: match[2]! };
}

function serializeTopicCursor(cursor: TopicCursor): string {
  return `${cursor.index}:${cursor.lastId}`;
}

/**
 * 作者档案（v1.8）：user.{uid,nickname,avatar_url,introduce,certification.desc,level_exp.level}。
 * 头像只认 avatar_url（avatar 字段线上是 "-1" 这种哨兵值，不是地址）；等级 0 视为未评级不输出。
 */
function authorInfoOf(user: Record<string, unknown>): AuthorInfo | null {
  const levelExp = isRecord(user.level_exp) ? user.level_exp : null;
  const rawLevel = levelExp?.level;
  let level: number | null = null;
  if (typeof rawLevel === "number" && Number.isFinite(rawLevel)) level = Math.trunc(rawLevel);
  else if (typeof rawLevel === "string" && /^[0-9]+$/.test(rawLevel.trim())) level = Number(rawLevel.trim());
  const certification = isRecord(user.certification) ? user.certification : null;
  return toAuthorInfo({
    uid: user.uid,
    nickname: user.nickname,
    avatar: user.avatar_url,
    introduce: user.introduce,
    certification: certification ? certification.desc : null,
    level: level !== null && level > 0 ? level : null
  });
}

export function hoyolabProvider(): Provider {
  return new HoyolabProvider();
}
