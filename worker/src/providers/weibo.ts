/**
 * 微博 provider（provider id = 'weibo'）。
 *
 * 上游事实（调研报告 source-research/WEIBO-REPORT.md，2026-12 实测）：
 *   - 游客身份：POST https://visitor.passport.weibo.cn/visitor/genvisitor2
 *     表单 cb/ver/request_id/tid/from/webdriver/rid/return_url，响应是 JSONP 文本，
 *     正则取 "sub"/"subp" 拼成 `SUB=<sub>; SUBP=<subp>`（匿名游客，无需个人账号）。
 *     缓存 6 小时（StringCache key 'weibo:guest'）；遇 ok=-100 说明失效，清缓存重铸并重试一次。
 *   - 搜索：GET https://weibo.com/ajax/statuses/search?q=<kw>&page=<N>[&xsort=hot]
 *     顶层 ok=1 / statuses[]（每页 44~49 条）/ total_number。hot 传 xsort=hot，latest/search 不传。
 *   - 详情：GET https://weibo.com/ajax/statuses/show?id=<纯数字 mid>，顶层就是帖子字段（ok=1）。
 *   - 图片在 pic_infos（dict，key=pid）+ pic_ids（顺序）；视频在 page_info.media_info。
 *   - 媒体防盗链：*.sinaimg.cn / f.video.weibocdn.com 在 Chrome UA + 无 Referer 下 403，
 *     必须带 Referer: https://weibo.com/（见 routes/media.ts 的 weibo 分支）。
 *
 * 过滤口径与 X 源完全一致（直接复用 ./x 的实现）：
 *   matchText = 清洗后的正文 + ' ' + 所有话题标签；acceptsTweet(matchText, game.id)。
 *   跳过 isAd（广告帖）、无任何图片/视频的纯文字帖、重复 post_id。
 *
 * 分页：
 *   - hot/latest 游标 "{queryIndex}|{page}"（"0|2"；初始 null = 0|1）；
 *     当前 query 的 statuses 非空且 page < MAX_PAGE(20) → "{i}|{page+1}"；
 *     否则切下一个 queryIndex "{i+1}|1"；池用尽 next_cursor = null。
 *   - search 游标就是页码字符串（初始 null = 第 1 页）；
 *     statuses 非空且 page < MAX_PAGE → String(page+1)，否则 null。
 *   - 一次 feed 最多打 MAX_REQUESTS_PER_FEED(3) 次上游；过滤后不足 MIN_PAGE_POSTS(8) 就继续翻，
 *     返回前才做二步筛选 keywords 校验（不额外翻页、不改游标），与 X 源一致。
 */

import { UpstreamError } from "../lib/errors";
import { readJsonSafe, timeoutSignal } from "../lib/http";
import { filterPostsByKeywords, joinQuery, normalizeKeywords } from "../lib/keywords";
import type { StringCache } from "../lib/stringcache";
import {
  asBoolean,
  asNumber,
  asString,
  gameSupportsSource,
  isRecord,
  toAuthorInfo,
  toDimension,
  type AuthorInfo,
  type ContentBlock,
  type FeedPage,
  type FeedPost,
  type FeedQuery,
  type GameDescriptor,
  type ImageRef,
  type PostDetail,
  type PostStats,
  type PostVideo,
  type Provider,
  type ProviderContext,
  type SourceDescriptor
} from "./base";
import {
  X_GAMES,
  X_QUERY_POOLS,
  acceptsTweet,
  buildXSearchQuery,
  decodeHtmlEntities
} from "./x";

const GENVISITOR_URL = "https://visitor.passport.weibo.cn/visitor/genvisitor2";
const SEARCH_URL = "https://weibo.com/ajax/statuses/search";
const SHOW_URL = "https://weibo.com/ajax/statuses/show";

/** 游客 Cookie 的缓存键与 TTL（6 小时）。 */
export const WEIBO_GUEST_CACHE_KEY = "weibo:guest";
export const WEIBO_GUEST_TTL_SECONDS = 21600;

/** 一次 /api/feed 最多请求微博上游的次数（过滤后不足 MIN_PAGE_POSTS 时继续翻）。 */
export const MAX_REQUESTS_PER_FEED = 3;
/** 过滤后少于该条数就继续翻页 / 换下一个 query，避免前端拿到近乎空页。 */
export const MIN_PAGE_POSTS = 8;
/** 单个 query 最多翻到第几页（PC 搜索实测 p2 与 p1 零重叠）。 */
export const MAX_PAGE = 20;

/** 上游 ok 值：1 = 成功；-100 = 游客 Cookie 失效（跳登录）。 */
const OK_SUCCESS = 1;
const OK_NEED_LOGIN = -100;

const SOURCES: SourceDescriptor[] = [
  { id: "hot", label: "热门" },
  { id: "latest", label: "最新" },
  { id: "search", label: "搜索" }
];

/** 10 个分区（与 X 源完全一致：9 款游戏 + cosplay 综合）。 */
export const WEIBO_GAMES: GameDescriptor[] = X_GAMES.map((game) => ({
  id: game.id,
  name: game.name,
  aliases: [...game.aliases],
  sources: SOURCES
}));

const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** 铸造游客 Cookie 的请求头（移动 Safari UA + 微博 visitor 域名 Referer）。 */
const GUEST_HEADERS: Record<string, string> = {
  "User-Agent": MOBILE_UA,
  "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
  Origin: "https://visitor.passport.weibo.cn",
  Referer: "https://visitor.passport.weibo.cn/visitor/visitor?entry=sinawap&a=enter&url=https%3A%2F%2Fm.weibo.cn%2F"
};

/** PC ajax 接口的请求头（Cookie 由调用方按请求拼进去）。 */
const API_HEADERS: Record<string, string> = {
  "User-Agent": DESKTOP_UA,
  Accept: "application/json",
  Referer: "https://weibo.com/"
};

export interface WeiboOptions {
  /** 游客 Cookie 缓存（不传则每次现铸）。 */
  store?: StringCache;
}

interface ParsedCursor {
  queryIndex: number;
  page: number;
}

/** 视频直链与封面（详情里用）。 */
export interface WeiboVideo {
  url: string;
  cover: string;
  width: number | null;
  height: number | null;
  duration: number | null;
}

export class WeiboProvider implements Provider {
  readonly id = "weibo";
  readonly name = "微博";
  readonly games: GameDescriptor[] = WEIBO_GAMES;
  /** 图片白名单：*.sinaimg.cn（见 lib/images.ts 的 weibo 分组）。 */
  readonly imageHosts: string[] = ["*.sinaimg.cn"];

  private readonly store: StringCache | null;

  constructor(options: WeiboOptions = {}) {
    this.store = options.store ?? null;
  }

  async fetchFeed(context: ProviderContext, query: FeedQuery): Promise<FeedPage> {
    const game = query.game;
    if (!gameSupportsSource(game, query.source)) {
      throw new UpstreamError(`微博不支持该来源：${query.source}`, this.id);
    }
    const keywords = normalizeKeywords(query.keywords);
    if (query.source === "search") {
      return this.fetchSearchFeed(context, game, query.keyword, query.cursor, keywords);
    }
    if (query.source !== "hot" && query.source !== "latest") {
      throw new UpstreamError(`微博不支持该来源：${query.source}`, this.id);
    }
    const pool = X_QUERY_POOLS[game.id];
    if (!pool || pool.length === 0) {
      throw new UpstreamError(`微博暂无该分区的搜索词：${game.id}`, this.id);
    }
    const start = parseCursor(query.cursor, pool.length);
    if (!start) return { posts: [], next_cursor: null, has_more: false };
    const hot = query.source === "hot";

    let queryIndex = start.queryIndex;
    let page = start.page;
    const posts: FeedPost[] = [];
    const seen = new Set<string>();
    let nextCursor: string | null = null;

    for (let attempt = 0; attempt < MAX_REQUESTS_PER_FEED; attempt += 1) {
      const poolQuery = pool[queryIndex]!;
      // 每条 query 池 query 都追加用户关键词（空格连接）；无 keywords 时原样透传。
      const rawQuery = keywords.length > 0 ? joinQuery(poolQuery, keywords) : poolQuery;
      const statuses = await this.search(context, rawQuery, page, hot);
      for (const status of statuses) {
        const post = this.normalizePost(status, game.id);
        if (!post || seen.has(post.post_id)) continue;
        seen.add(post.post_id);
        posts.push(post);
      }

      const hasNextPage = statuses.length > 0 && page < MAX_PAGE;
      if (hasNextPage) {
        nextCursor = serializeCursor({ queryIndex, page: page + 1 });
      } else if (queryIndex + 1 < pool.length) {
        nextCursor = serializeCursor({ queryIndex: queryIndex + 1, page: 1 });
      } else {
        nextCursor = null;
      }

      if (posts.length >= MIN_PAGE_POSTS || nextCursor === null) break;
      if (attempt + 1 >= MAX_REQUESTS_PER_FEED) break;
      if (hasNextPage) {
        page += 1;
      } else {
        queryIndex += 1;
        page = 1;
      }
    }

    // 返回前校验放在分页循环之后：只丢弃不命中 keywords 的帖子，
    // 不因关键词 0 命中而额外翻页，也不改动 next_cursor/has_more。
    return {
      posts: filterPostsByKeywords(posts, keywords),
      next_cursor: nextCursor,
      has_more: nextCursor !== null
    };
  }

  /**
   * 搜索源：用调用方 keyword 走 PC 搜索接口（默认按时间），自动补 cosplay 与分区游戏名；
   * 过滤规则与 hot/latest 完全相同；游标就是页码字符串。
   */
  private async fetchSearchFeed(
    context: ProviderContext,
    game: GameDescriptor,
    keyword: string,
    cursor: string | null,
    keywords: readonly string[] = []
  ): Promise<FeedPage> {
    const base = keywords.length > 0 ? joinQuery(keyword, keywords) : keyword;
    const rawQuery = buildXSearchQuery(game.id, base);
    if (!rawQuery) throw new UpstreamError("请指定搜索内容", this.id);

    const posts: FeedPost[] = [];
    const seen = new Set<string>();
    let page = parseSearchCursor(cursor);
    let nextCursor: string | null = null;
    let exhausted = true;
    // 单页过滤后为空时继续往后翻，最多 MAX_REQUESTS_PER_FEED 页。
    for (let attempt = 0; attempt < MAX_REQUESTS_PER_FEED; attempt += 1) {
      const statuses = await this.search(context, rawQuery, page, false);
      for (const status of statuses) {
        const post = this.normalizePost(status, game.id);
        if (!post || seen.has(post.post_id)) continue;
        seen.add(post.post_id);
        posts.push(post);
      }
      const advanced = statuses.length > 0 && page < MAX_PAGE ? page + 1 : null;
      if (posts.length > 0 || advanced === null) {
        nextCursor = advanced === null ? null : String(advanced);
        exhausted = false;
        break;
      }
      page = advanced;
    }
    // 预算用尽且一直过滤空：把下一页页码透出，前端还能继续翻。
    if (exhausted) nextCursor = String(page);
    // 返回前校验放在分页循环之后：不因关键词 0 命中而额外翻页/改游标。
    return {
      posts: filterPostsByKeywords(posts, keywords),
      next_cursor: nextCursor,
      has_more: nextCursor !== null
    };
  }

  async fetchPost(context: ProviderContext, postId: string): Promise<PostDetail | null> {
    const id = postId.trim();
    if (!/^[0-9]+$/.test(id)) {
      throw new UpstreamError("微博帖子 ID 应为数字", this.id);
    }
    const url = new URL(SHOW_URL);
    url.searchParams.set("id", id);
    const status = await this.show(context, url.toString());
    if (!status) return null;
    return this.normalizeDetail(status, id);
  }

  // -------------------------------------------------------------------------
  // 内部：游客 Cookie / 上游请求
  // -------------------------------------------------------------------------

  /** 取游客 Cookie；forceRefresh=true 时跳过缓存并清掉旧值（ok=-100 重铸）。 */
  private async guestCookie(context: ProviderContext, forceRefresh: boolean): Promise<string> {
    if (forceRefresh) await this.dropGuest();
    else {
      const cached = await this.readGuest();
      if (cached) return cached;
    }
    const minted = await this.mintGuest(context);
    await this.store?.set(WEIBO_GUEST_CACHE_KEY, minted, WEIBO_GUEST_TTL_SECONDS);
    return minted;
  }

  private async readGuest(): Promise<string> {
    if (!this.store) return "";
    try {
      const cached = await this.store.get(WEIBO_GUEST_CACHE_KEY);
      return (cached ?? "").trim();
    } catch {
      return "";
    }
  }

  private async dropGuest(): Promise<void> {
    if (!this.store) return;
    try {
      await this.store.delete?.(WEIBO_GUEST_CACHE_KEY);
    } catch {
      // 忽略缓存删除失败（后面会直接用新铸的 Cookie）
    }
  }

  /** 铸匿名游客 Cookie：POST genvisitor2，JSONP 文本里取 sub/subp。 */
  private async mintGuest(context: ProviderContext): Promise<string> {
    const stamp = String(Math.trunc(context.now ? context.now() : Date.now()));
    const body = new URLSearchParams({
      cb: "visitor_gray_callback",
      ver: "20250916",
      request_id: stamp,
      tid: "",
      from: "weibo",
      webdriver: "false",
      rid: stamp,
      return_url: "https://m.weibo.cn/"
    }).toString();

    let response: Response;
    try {
      response = await context.fetch(GENVISITOR_URL, {
        method: "POST",
        headers: GUEST_HEADERS,
        body,
        signal: timeoutSignal(context.timeoutMs)
      });
    } catch (cause) {
      throw new UpstreamError("微博游客凭证获取失败，请稍后重试", this.id, cause);
    }
    if (!response.ok) {
      throw new UpstreamError(`微博游客凭证获取失败（HTTP ${response.status}）`, this.id);
    }
    let text = "";
    try {
      text = await response.text();
    } catch (cause) {
      throw new UpstreamError("微博游客凭证响应读取失败", this.id, cause);
    }
    const sub = /"sub"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? "";
    const subp = /"subp"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? "";
    if (!sub) throw new UpstreamError("微博游客凭证解析失败", this.id);
    return subp ? `SUB=${sub}; SUBP=${subp}` : `SUB=${sub}`;
  }

  /**
   * 带游客 Cookie 的 GET：网络异常 / 非 2xx / 非 JSON 都归一化；
   * ok=-100（游客 Cookie 失效）时清缓存重铸并重试一次，仍失败抛 UpstreamError。
   */
  private async requestWithGuest(context: ProviderContext, url: string): Promise<Record<string, unknown>> {
    let refreshed = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cookie = await this.guestCookie(context, refreshed);
      let response: Response;
      try {
        response = await context.fetch(url, {
          headers: { ...API_HEADERS, Cookie: cookie },
          signal: timeoutSignal(context.timeoutMs)
        });
      } catch (cause) {
        throw new UpstreamError("微博请求失败，请稍后重试", this.id, cause);
      }
      const parsed = await readJsonSafe(response);
      const payload = isRecord(parsed) ? parsed : null;
      if (!response.ok) {
        throw new UpstreamError(`微博上游 HTTP ${response.status}`, this.id);
      }
      if (!payload) throw new UpstreamError("微博返回非 JSON", this.id);
      const ok = okOf(payload);
      if (ok === OK_SUCCESS) return payload;
      if (ok === OK_NEED_LOGIN && !refreshed) {
        refreshed = true;
        continue;
      }
      throw new UpstreamError(`微博上游失败（ok=${ok}）`, this.id);
    }
    throw new UpstreamError("微博上游失败", this.id);
  }

  /** 搜索：返回 statuses 数组（缺字段按上游异常处理）。 */
  private async search(
    context: ProviderContext,
    rawQuery: string,
    page: number,
    hot: boolean
  ): Promise<readonly unknown[]> {
    const url = new URL(SEARCH_URL);
    // 关键词原样透传（含 # 话题），交给 URLSearchParams 编码。
    url.searchParams.set("q", rawQuery);
    url.searchParams.set("page", String(page));
    if (hot) url.searchParams.set("xsort", "hot");
    const payload = await this.requestWithGuest(context, url.toString());
    const statuses = payload.statuses;
    if (!Array.isArray(statuses)) {
      throw new UpstreamError("微博返回数据异常（缺少 statuses）", this.id);
    }
    return statuses;
  }

  /**
   * 详情：ok=1 但缺帖子字段 → 帖子不存在（null）；ok=0（实测「该微博不存在」/「参数错误」，
   * 后者是 HTTP 400）也按帖子不存在处理；ok=-100 重铸重试一次；其它错误抛 UpstreamError。
   */
  private async show(context: ProviderContext, url: string): Promise<Record<string, unknown> | null> {
    let refreshed = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cookie = await this.guestCookie(context, refreshed);
      let response: Response;
      try {
        response = await context.fetch(url, {
          headers: { ...API_HEADERS, Cookie: cookie },
          signal: timeoutSignal(context.timeoutMs)
        });
      } catch (cause) {
        throw new UpstreamError("微博请求失败，请稍后重试", this.id, cause);
      }
      if (response.status === 404) return null;
      const parsed = await readJsonSafe(response);
      const payload = isRecord(parsed) ? parsed : null;
      const explicitOk = payload && payload.ok !== undefined && payload.ok !== null ? asNumber(payload.ok, 0) : null;
      if (explicitOk === OK_SUCCESS) return statusId(payload!) ? payload! : null;
      // ok=0：该微博不存在 / 参数错误（HTTP 400）→ 一律按「帖子不存在」返回 null（路由 404）。
      if (explicitOk === 0) return null;
      if (explicitOk === OK_NEED_LOGIN && !refreshed) {
        refreshed = true;
        continue;
      }
      if (!response.ok) {
        throw new UpstreamError(`微博上游 HTTP ${response.status}`, this.id);
      }
      if (!payload) throw new UpstreamError("微博返回非 JSON", this.id);
      // 没返回 ok 字段但 HTTP 200：按成功处理，缺帖子字段即不存在。
      if (explicitOk === null) return statusId(payload) ? payload : null;
      throw new UpstreamError(`微博上游失败（ok=${explicitOk}）`, this.id);
    }
    throw new UpstreamError("微博上游失败", this.id);
  }

  // -------------------------------------------------------------------------
  // 内部：映射
  // -------------------------------------------------------------------------

  private normalizePost(status: unknown, gameId: string): FeedPost | null {
    if (!isRecord(status)) return null;
    if (asBoolean(status.isAd)) return null;
    const id = statusId(status);
    if (!id) return null;

    const content = weiboContent(status);
    // 与 X 源口径一致：清洗后的正文 + 所有话题标签一起参与分区判定。
    const matchText = content.tags.length > 0 ? `${content.text} ${content.tags.join(" ")}` : content.text;
    if (!acceptsTweet(matchText, gameId)) return null;

    const title = weiboTitle(content.text, status);
    const author = authorOf(status);
    const postUrl = postUrlOf(status, id);
    // 作者档案（v1.8）：uid + 昵称 + 头像（微博没有简介 / 认证标签 / 等级）
    const authorInfo = authorInfoOf(status);

    // 视频帖：images 只放封面一张（避免 flatten 把多张照片误标成视频）。
    if (content.video) {
      const video = content.video;
      if (!video.cover) return null;
      const cover: ImageRef = { url: video.cover, width: video.width, height: video.height };
      return {
        post_id: id,
        provider: this.id,
        post_url: postUrl,
        title,
        author,
        created_at: createdAtSeconds(status),
        cover: cover.url,
        images: [cover],
        image_count: 1,
        post_type: 2,
        video: { id, cover: cover.url, width: video.width, height: video.height },
        tags: content.tags,
        text: content.text,
        ...(authorInfo ? { author_info: authorInfo } : {})
      };
    }

    if (content.images.length === 0) return null;
    return {
      post_id: id,
      provider: this.id,
      post_url: postUrl,
      title,
      author,
      created_at: createdAtSeconds(status),
      cover: content.images[0]!.url,
      images: content.images,
      image_count: content.images.length,
      post_type: 0,
      video: null,
      tags: content.tags,
      text: content.text,
      ...(authorInfo ? { author_info: authorInfo } : {})
    };
  }

  private normalizeDetail(status: Record<string, unknown>, id: string): PostDetail {
    const content = weiboContent(status);
    const authorInfo = authorInfoOf(status);
    const images: ImageRef[] = content.images;

    const blocks: ContentBlock[] = [];
    if (content.text) blocks.push({ type: "text", text: content.text });
    for (const image of images) {
      blocks.push({ type: "image", url: image.url, width: image.width, height: image.height });
    }
    const video: PostVideo | null = content.video
      ? {
          id,
          cover: content.video.cover,
          width: content.video.width,
          height: content.video.height,
          url: content.video.url,
          duration: content.video.duration
        }
      : null;
    if (video) {
      blocks.push({
        type: "video",
        url: video.url,
        cover: video.cover,
        width: video.width,
        height: video.height,
        duration: video.duration
      });
    }

    return {
      post_id: id,
      provider: this.id,
      post_url: postUrlOf(status, id),
      title: weiboTitle(content.text, status),
      author: authorOf(status),
      created_at: createdAtSeconds(status),
      content: blocks,
      images,
      stats: statsOf(status),
      video,
      tags: content.tags,
      ...(authorInfo ? { author_info: authorInfo } : {})
    };
  }
}

export function weiboProvider(options: WeiboOptions = {}): Provider {
  return new WeiboProvider(options);
}

// ---------------------------------------------------------------------------
// 游标
// ---------------------------------------------------------------------------

/** hot/latest 复合游标 "{queryIndex}|{page}"；越界视为已用尽。 */
function parseCursor(raw: string | null, poolSize: number): ParsedCursor | null {
  if (!raw) return { queryIndex: 0, page: 1 };
  const matched = /^([0-9]+)\|([1-9][0-9]*)$/.exec(raw);
  if (!matched) throw new UpstreamError("翻页游标无效", "weibo");
  const queryIndex = Number.parseInt(matched[1]!, 10);
  const page = Number.parseInt(matched[2]!, 10);
  if (!Number.isSafeInteger(queryIndex) || !Number.isSafeInteger(page)) {
    throw new UpstreamError("翻页游标无效", "weibo");
  }
  if (queryIndex >= poolSize) return null;
  return { queryIndex, page };
}

function serializeCursor(value: ParsedCursor): string {
  return `${value.queryIndex}|${value.page}`;
}

/** search 游标就是页码字符串（初始 null = 第 1 页）。 */
function parseSearchCursor(raw: string | null): number {
  if (!raw) return 1;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new UpstreamError("翻页游标无效", "weibo");
  const page = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(page)) throw new UpstreamError("翻页游标无效", "weibo");
  return page;
}

// ---------------------------------------------------------------------------
// 映射小工具
// ---------------------------------------------------------------------------

/** ok 字段：缺省按成功处理（个别部署不返回 ok），其余按数值判定。 */
function okOf(payload: Record<string, unknown>): number {
  const raw = payload.ok;
  if (raw === undefined || raw === null) return OK_SUCCESS;
  return asNumber(raw, 0);
}

/** 帖子 id：idstr / mid / id 里第一个纯数字（不转 Number，微博 mid 超过安全整数）。 */
export function statusId(status: Record<string, unknown>): string {
  for (const key of ["idstr", "mid", "id"]) {
    const value = status[key];
    if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
    const text = asString(value).trim();
    if (text && /^[0-9]+$/.test(text)) return text;
  }
  return "";
}

const ZERO_WIDTH_RE = /[\u200b-\u200f\u180e\u202a-\u202e\u2060-\u2064\ufeff]/g;

/** 去零宽字符 + 去首尾空白。 */
function cleanTextValue(value: string): string {
  return value.replace(ZERO_WIDTH_RE, "").trim();
}

/** 正文：优先 text_raw（PC 侧纯文本）；没有则清洗 text（去标签 / br→换行 / 解码实体）。 */
export function weiboText(status: Record<string, unknown>): string {
  const raw = asString(status.text_raw);
  if (raw.trim() !== "") return cleanTextValue(raw);
  const html = asString(status.text);
  if (!html.trim()) return "";
  return cleanTextValue(stripHtml(html));
}

/** HTML 正文清洗：br → 换行、剥标签、再解码实体（先剥标签保证 &lt;tag&gt; 保持字面量）。 */
export function stripHtml(html: string): string {
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n");
  const stripped = withBreaks.replace(/<[^>]*>/g, "");
  return decodeHtmlEntities(stripped);
}

const WEIBO_HASHTAG_RE = /#([^#\s]{1,30})#/g;

/** 话题标签：topic_struct[].topic_title + 正文 #话题# 提取（去尾部 [超话]，去重、去空）。 */
export function extractWeiboTopics(status: Record<string, unknown>, text: string): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const value = raw.trim().replace(/\[超话\]$/u, "").trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    tags.push(value);
  };
  if (Array.isArray(status.topic_struct)) {
    for (const item of status.topic_struct) {
      if (isRecord(item)) push(asString(item.topic_title));
    }
  }
  for (const matched of text.matchAll(WEIBO_HASHTAG_RE)) push(matched[1] ?? "");
  return tags;
}

const SINA_IMAGE_SUFFIX = ".sinaimg.cn";
const SINA_IMAGE_HOST = "sinaimg.cn";

/** 只接受 https 的 *.sinaimg.cn 地址。 */
export function isSinaImageUrl(raw: string): boolean {
  if (!raw.startsWith("https://")) return false;
  let host = "";
  try {
    host = new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  return host === SINA_IMAGE_HOST || host.endsWith(SINA_IMAGE_SUFFIX);
}

const PIC_SPECS = ["largest", "original", "large", "mw2000"] as const;

/** 按 pic_ids 顺序取 pic_infos[pid]，优先 largest，其次 original/large/mw2000。 */
export function readImages(status: Record<string, unknown>): ImageRef[] {
  const infos = isRecord(status.pic_infos) ? status.pic_infos : null;
  const ids = Array.isArray(status.pic_ids) ? status.pic_ids : [];
  const images: ImageRef[] = [];
  const seen = new Set<string>();
  if (!infos) return images;
  for (const rawPid of ids) {
    const pid = typeof rawPid === "string" ? rawPid.trim() : typeof rawPid === "number" ? String(rawPid) : "";
    if (!pid) continue;
    const entry = infos[pid];
    if (!isRecord(entry)) continue;
    for (const spec of PIC_SPECS) {
      const node = entry[spec];
      if (!isRecord(node)) continue;
      const url = asString(node.url).trim();
      if (!isSinaImageUrl(url) || seen.has(url)) continue;
      seen.add(url);
      images.push({ url, width: toDimension(node.width), height: toDimension(node.height) });
      break;
    }
  }
  return images;
}

const VIDEO_URL_KEYS = ["mp4_hd_url", "stream_url_hd", "stream_url", "mp4_sd_url"] as const;

/** 播放直链：mp4_hd_url > stream_url_hd > stream_url > mp4_sd_url，http:// 提升为 https://。 */
export function videoUrlOf(media: Record<string, unknown> | null): string {
  if (!media) return "";
  for (const key of VIDEO_URL_KEYS) {
    const raw = asString(media[key]).trim();
    if (!raw) continue;
    const normalized = raw.startsWith("http://") ? `https://${raw.slice("http://".length)}` : raw;
    if (normalized.startsWith("https://")) return normalized;
  }
  return "";
}

/** 页面封面：page_info.page_pic 可能是字符串或 { url, width, height }。 */
function pagePicOf(pageInfo: Record<string, unknown>): { url: string; width: number | null; height: number | null } {
  const raw = pageInfo.page_pic;
  if (typeof raw === "string") {
    const url = raw.trim();
    return { url: raw.startsWith("https://") || !url ? url : "", width: null, height: null };
  }
  if (isRecord(raw)) {
    const url = asString(raw.url).trim();
    return { url, width: toDimension(raw.width), height: toDimension(raw.height) };
  }
  return { url: "", width: null, height: null };
}

/** 视频帖：page_info 存在且（media_info 对象 / object_type==='video' / type===11 或 'video'）。 */
export function readVideo(status: Record<string, unknown>): WeiboVideo | null {
  const pageInfo = isRecord(status.page_info) ? status.page_info : null;
  if (!pageInfo) return null;
  const media = isRecord(pageInfo.media_info) ? pageInfo.media_info : null;
  const objectType = asString(pageInfo.object_type).trim().toLowerCase();
  const typeRaw = pageInfo.type;
  const typeNum = asNumber(typeRaw, 0);
  const typeStr = asString(typeRaw).trim().toLowerCase();
  const isVideo = media !== null || objectType === "video" || typeNum === 11 || typeStr === "video";
  if (!isVideo) return null;

  const pic = pagePicOf(pageInfo);
  const cover = pic.url && pic.url.startsWith("https://") ? pic.url : "";
  const durationRaw = media ? asNumber(media.duration, 0) : 0;
  return {
    url: videoUrlOf(media),
    cover,
    width: pic.width,
    height: pic.height,
    duration: durationRaw > 0 ? Math.trunc(durationRaw) : null
  };
}

interface WeiboContent {
  text: string;
  tags: string[];
  images: ImageRef[];
  video: WeiboVideo | null;
}

/**
 * 内容展开（列表与详情共用）：
 * 外层有媒体就用外层；外层没有媒体而 retweeted_status 有，则展开内层媒体，
 * 正文拼接「外层 // @原博主: 原正文」、tags 合并；post_id / post_url / author 仍保留外层。
 */
export function weiboContent(status: Record<string, unknown>): WeiboContent {
  const outerText = weiboText(status);
  const outerImages = readImages(status);
  const outerVideo = readVideo(status);
  const outerTags = extractWeiboTopics(status, outerText);
  const retweeted = isRecord(status.retweeted_status) ? status.retweeted_status : null;
  const hasOuterMedia = outerImages.length > 0 || outerVideo !== null;

  if (hasOuterMedia || !retweeted) {
    return finalizeContent(outerText, outerTags, outerImages, outerVideo, status);
  }

  const innerText = weiboText(retweeted);
  const innerImageList = readImages(retweeted);
  const innerVideo = readVideo(retweeted);
  const innerTags = extractWeiboTopics(retweeted, innerText);
  const mergedTags = [...outerTags];
  for (const tag of innerTags) {
    if (!mergedTags.includes(tag)) mergedTags.push(tag);
  }
  let text = outerText;
  if (innerText) {
    const innerAuthor = screenNameOf(retweeted);
    const quoted = innerAuthor ? `// @${innerAuthor}: ${innerText}` : `// ${innerText}`;
    text = outerText ? `${outerText} ${quoted}` : quoted;
  }
  return finalizeContent(text, mergedTags, innerImageList, innerVideo, retweeted);
}

/**
 * 视频帖的封面兜底：page_info.page_pic 缺失（或不是 https）时用内层/外层第一张图。
 */
function finalizeContent(
  text: string,
  tags: string[],
  images: ImageRef[],
  video: WeiboVideo | null,
  mediaSource: Record<string, unknown>
): WeiboContent {
  if (!video) return { text, tags, images, video: null };
  let cover = video.cover;
  let width = video.width;
  let height = video.height;
  if (!cover) {
    const fallback = images[0] ?? readImages(mediaSource)[0];
    if (fallback) {
      cover = fallback.url;
      width = fallback.width;
      height = fallback.height;
    }
  }
  return {
    text,
    tags,
    images,
    video: { ...video, cover, width, height }
  };
}

// ---------------------------------------------------------------------------
// 字段映射
// ---------------------------------------------------------------------------

function screenNameOf(status: Record<string, unknown>): string {
  const user = isRecord(status.user) ? status.user : {};
  return asString(user.screen_name).trim();
}

function authorOf(status: Record<string, unknown>): string {
  return screenNameOf(status);
}

/** 作者头像：avatar_hd > avatar_large > profile_image_url（统一成 https，非 https 丢弃）。 */
export function avatarUrlOf(status: Record<string, unknown>): string {
  const user = userOf(status);
  for (const key of ["avatar_hd", "avatar_large", "profile_image_url"]) {
    let url = asString(user[key]).trim();
    if (!url) continue;
    if (url.startsWith("//")) url = `https:${url}`;
    else if (url.startsWith("http://")) url = `https://${url.slice("http://".length)}`;
    if (url.startsWith("https://")) return url;
  }
  return "";
}

/** 作者档案（v1.8）：uid（idstr）/ 昵称 / 头像（微博上游没有简介、认证文案与等级数值）。 */
function authorInfoOf(status: Record<string, unknown>): AuthorInfo | null {
  const user = userOf(status);
  const rawId = user.idstr ?? user.id;
  return toAuthorInfo({
    uid: typeof rawId === "number" && Number.isFinite(rawId) ? String(Math.trunc(rawId)) : rawId,
    nickname: screenNameOf(status),
    avatar: avatarUrlOf(status)
  });
}

function userOf(status: Record<string, unknown>): Record<string, unknown> {
  return isRecord(status.user) ? status.user : {};
}

/** post_url：https://weibo.com/{user.id}/{mblogid}；mblogid 缺失则 /detail/{id}。 */
export function postUrlOf(status: Record<string, unknown>, id: string): string {
  const mblogid = asString(status.mblogid).trim();
  const user = userOf(status);
  const uidRaw = user.id;
  const uid = typeof uidRaw === "number" && Number.isFinite(uidRaw) ? String(Math.trunc(uidRaw)) : asString(uidRaw).trim();
  if (mblogid && uid) return `https://weibo.com/${uid}/${mblogid}`;
  return `https://weibo.com/detail/${id}`;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12
};

/**
 * created_at（如 'Fri Jan 01 10:00:58 +0800 2027'）→ Unix 秒。
 * 不依赖 Date.parse 对非标准格式的隐式解析：显式解析后按 UTC 换算时区偏移。
 */
export function parseCreatedAt(raw: string): number {
  const text = raw.trim();
  if (!text) return 0;
  const matched = /^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+([+-])(\d{2})(\d{2})\s+(\d{4})$/.exec(
    text
  );
  if (!matched) {
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
  }
  const month = MONTHS[matched[1]!.toLowerCase()] ?? 0;
  const day = Number(matched[2]);
  const hour = Number(matched[3]);
  const minute = Number(matched[4]);
  const second = Number(matched[5]);
  const offsetMinutes = (matched[6] === "-" ? -1 : 1) * (Number(matched[7]) * 60 + Number(matched[8]));
  const year = Number(matched[9]);
  if (!month) return 0;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60_000;
  return Number.isFinite(utcMs) ? Math.floor(utcMs / 1000) : 0;
}

function createdAtSeconds(status: Record<string, unknown>): number {
  return parseCreatedAt(asString(status.created_at));
}

/** 标题 = 清洗后正文第一行（截断 80 字符）；为空则 @screen_name。 */
export function weiboTitle(text: string, status: Record<string, unknown>): string {
  const line = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((item) => item.trim())
    .find((item) => item !== "");
  if (line) {
    const collapsed = line.replace(/\s+/g, " ");
    return [...collapsed].slice(0, 80).join("");
  }
  const screenName = screenNameOf(status);
  return screenName ? `@${screenName}` : "";
}

function statsOf(status: Record<string, unknown>): PostStats {
  return {
    likes: Math.max(0, Math.trunc(asNumber(status.attitudes_count, 0))),
    comments: Math.max(0, Math.trunc(asNumber(status.comments_count, 0))),
    views: 0
  };
}
