/**
 * Bilibili 专栏（图文）provider（provider id = 'bilibili'）。
 *
 * 上游事实（实测，2027-01）：
 *   - 游客凭证：GET https://api.bilibili.com/x/frontend/finger/spi -> {code:0,data:{b_3,b_4}}；
 *     拼成 `buvid3=<b_3>; buvid4=<b_4>`，请求时再追加 `b_nut=<unix 秒>`。
 *     缓存 6 小时（StringCache key 'bilibili:guest'）；搜索返回 HTTP 非 2xx、非 JSON、
 *     或 code 为 -352 / -509 / -412（风控）时清缓存重铸并重试一次，仍失败抛 UpstreamError。
 *   - 搜索：GET https://api.bilibili.com/x/web-interface/search/type
 *     ?search_type=article&keyword=<kw>&page=<1..50>&order=<click|pubdate>
 *     hot -> order=click；latest / search -> order=pubdate。pagesize=20，numPages<=50。
 *     请求头：桌面 UA + Referer: https://search.bilibili.com/ + Accept: application/json + Cookie。
 *   - 详情：GET https://www.bilibili.com/read/cv<cv_id>/?from=search（桌面 UA，跟随重定向），
 *     HTML 里 window.__INITIAL_STATE__={...} 的 .detail 即 opus 详情对象；解析失败时用最终 URL
 *     的 opus id 调 opus/detail API 兜底，再退到 x/article/viewinfo（封面级）。
 *   - 图片 CDN：i0..i3.hdslb.com（*.hdslb.com），无需 Referer（有 ACAO + 强缓存），
 *     只需进 lib/images.ts 白名单（stream=1 / download / proxy 场景）。
 *
 * 过滤口径与 X / 微博一致（直接复用 ./x 的 acceptsTweet / buildXSearchQuery）：
 *   预筛选文本 = 清洗后的 title + desc + #话题#；详情拿到后再用 title + desc + 正文 + tags 参与
 *   keywords 二步校验。跳过非 article、无图片、重复 post_id。
 *
 * 分页（与后端完全一致）：
 *   - hot/latest 游标 "{queryIndex}|{page}|{offset}"（初始 null = 0|1|0）；
 *   - search 游标 "{page}|{offset}"（初始 null = 1|0）；offset = 当前搜索结果页内下一个待处理下标；
 *   - 一次 feed 最多打 MAX_REQUESTS_PER_FEED(3) 次搜索；凑够 MIN_PAGE_POSTS(8) 即停，
 *     next_cursor 指向同页剩余 offset；不足则翻下一页 / 换下一个 query，池用尽 next_cursor=null；
 *   - MAX_PAGE=50（B 站搜索上限）；
 *   - 详情 JSON 用注入的 store 缓存（key 'bilibili:detail:<cv>'，TTL 6h）；
 *     详情失败不拖垮整页，降级为搜索结果里的封面 / desc / 标题 / 作者。
 *
 * 上游中转：配置了 env BILI_RELAY_URL + BILI_RELAY_SECRET（经 ProviderOptions 注入）时，
 * api.bilibili.com / www.bilibili.com 的请求统一签名转发给 EdgeOne relay（见 lib/bili-relay.ts），
 * 避免 Cloudflare 出口直连 B 站被 412 风控；未配置时全部直连，行为不变。
 */

import { UpstreamError } from "../lib/errors";
import {
  biliFetch,
  biliRelayConfig,
  isRelayedResponse,
  readSetCookies,
  relayFinalUrl,
  type BiliRelayConfig,
  type BiliRelayOptions
} from "../lib/bili-relay";
import { readJsonSafe, timeoutSignal } from "../lib/http";
import { joinQuery, matchesKeywords, normalizeKeywords } from "../lib/keywords";
import type { StringCache } from "../lib/stringcache";
import {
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
  type Provider,
  type ProviderContext,
  type SourceDescriptor
} from "./base";
import { X_GAMES, X_QUERY_POOLS, acceptsTweet, buildXSearchQuery, decodeHtmlEntities } from "./x";

const SPI_URL = "https://api.bilibili.com/x/frontend/finger/spi";
const HOME_URL = "https://www.bilibili.com/";
const SEARCH_URL = "https://api.bilibili.com/x/web-interface/search/type";
const ARTICLE_PAGE_BASE = "https://www.bilibili.com/read/cv";
const OPUS_DETAIL_URL = "https://api.bilibili.com/x/polymer/web-dynamic/v1/opus/detail";
const VIEWINFO_URL = "https://api.bilibili.com/x/article/viewinfo";
/** 作者名片接口：专栏搜索 / viewinfo 都不带作者头像，只能按 mid 补一次。 */
const CARD_URL = "https://api.bilibili.com/x/web-interface/card";

/** 作者头像缓存 TTL（6 小时）与「上游没给头像」短 TTL（10 分钟）。 */
export const BILIBILI_AVATAR_TTL_SECONDS = 21600;
export const BILIBILI_AVATAR_MISS_TTL_SECONDS = 600;
/** 头像缓存键：bilibili:avatar:<mid>。值 "-" 表示「已知拿不到」（避免反复打名片接口）。 */
export function bilibiliAvatarCacheKey(mid: string): string {
  return `bilibili:avatar:${mid}`;
}

/** 游客 Cookie 缓存键与 TTL（6 小时）。 */
export const BILIBILI_GUEST_CACHE_KEY = "bilibili:guest";
export const BILIBILI_GUEST_TTL_SECONDS = 21600;
/** 详情 JSON 缓存 TTL（6 小时）。 */
export const BILIBILI_DETAIL_TTL_SECONDS = 21600;
/** 详情暂时拿不到时，用搜索结果构造的封面级详情缓存（10 分钟，避免反复打详情页）。 */
export const BILIBILI_FALLBACK_TTL_SECONDS = 600;
/** 详情 JSON 缓存键：bilibili:detail:<cv id>。 */
export function bilibiliDetailCacheKey(cvId: string): string {
  return `bilibili:detail:${cvId}`;
}

/** 一次 /api/feed 最多请求 B 站搜索的次数（凑不够 MIN_PAGE_POSTS 时继续翻）。 */
export const MAX_REQUESTS_PER_FEED = 3;
/** 过滤 / 构造后少于该条数就继续翻页或换下一个 query，避免前端拿到近乎空页。 */
export const MIN_PAGE_POSTS = 8;
/** B 站搜索最多 50 页。 */
export const MAX_PAGE = 50;
/** 搜索接口固定 pagesize。 */
export const PAGE_SIZE = 20;

/** 上游 code：风控 / 凭证失效（清缓存重铸并重试一次）。 */
const RISK_CODES = new Set([-352, -509, -412]);

const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const SEARCH_HEADERS: Record<string, string> = {
  "User-Agent": DESKTOP_UA,
  Accept: "application/json",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  Origin: "https://search.bilibili.com",
  Referer: "https://search.bilibili.com/"
};

const PAGE_HEADERS: Record<string, string> = {
  "User-Agent": DESKTOP_UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  Referer: "https://search.bilibili.com/"
};

const API_HEADERS: Record<string, string> = {
  "User-Agent": DESKTOP_UA,
  Accept: "application/json",
  Referer: "https://www.bilibili.com/"
};

const SOURCES: SourceDescriptor[] = [
  { id: "hot", label: "热门" },
  { id: "latest", label: "最新" },
  { id: "search", label: "搜索" }
];

/** 10 个分区（与 X / 微博完全一致：9 款游戏 + cosplay 综合）。 */
export const BILIBILI_GAMES: GameDescriptor[] = X_GAMES.map((game) => ({
  id: game.id,
  name: game.name,
  aliases: [...game.aliases],
  sources: SOURCES
}));

/** 排序映射：hot -> click（最多点击）；latest -> pubdate；search 固定 pubdate。 */
const ORDERS: Record<string, "click" | "pubdate"> = { hot: "click", latest: "pubdate" };
const SEARCH_ORDER = "pubdate" as const;

export interface BilibiliOptions {
  /** 游客 Cookie 与详情 JSON 的缓存（不传则每次现取 / 不缓存）。 */
  store?: StringCache;
  /** EdgeOne relay 基址（env BILI_RELAY_URL）；空串 = 直连 B 站。 */
  relayUrl?: string;
  /** EdgeOne relay 共享密钥（env BILI_RELAY_SECRET）；空串 = 直连 B 站。 */
  relaySecret?: string;
}

interface PoolCursor {
  queryIndex: number;
  page: number;
  offset: number;
}

interface SearchCursor {
  page: number;
  offset: number;
}

/** 解析后的专栏（详情与降级共用；可 JSON 化后进 StringCache）。 */
export interface BilibiliArticle {
  cv_id: string;
  opus_id: string;
  title: string;
  author: string;
  mid: string;
  /** 作者头像（v1.8）：opus.module_author.face 或名片接口补的 face；空串 = 未知。 */
  avatar: string;
  created_at: number;
  text: string;
  images: ImageRef[];
  cover: ImageRef | null;
  stats: PostStats;
  tags: string[];
}

/** 通过预筛选的搜索结果条目。 */
interface Candidate {
  cvId: string;
  item: Record<string, unknown>;
  title: string;
  desc: string;
  topics: string[];
}

interface SearchResult {
  items: readonly unknown[];
  numPages: number;
}

interface CollectOutcome {
  /** 本页内下一个待处理下标。 */
  offset: number;
  /** 本页是否还有未处理条目。 */
  hasRemaining: boolean;
}

export class BilibiliProvider implements Provider {
  readonly id = "bilibili";
  readonly name = "Bilibili";
  readonly games: GameDescriptor[] = BILIBILI_GAMES;
  /** 图片白名单：i0..i3.hdslb.com + *.hdslb.com（见 lib/images.ts 的 bilibili 分组）。 */
  readonly imageHosts: string[] = ["i0.hdslb.com", "i1.hdslb.com", "i2.hdslb.com", "i3.hdslb.com", "*.hdslb.com"];

  private readonly store: StringCache | null;
  /** EdgeOne relay 配置（URL 或 secret 缺失时为 null = 直连）。 */
  private readonly relay: BiliRelayConfig | null;

  constructor(options: BilibiliOptions = {}) {
    this.store = options.store ?? null;
    this.relay = biliRelayConfig(options.relayUrl, options.relaySecret);
  }

  /**
   * 上游 GET 统一入口：配置了 relay 时把 api.bilibili.com / www.bilibili.com 的请求
   * 签名转发给 EdgeOne relay（见 lib/bili-relay.ts），否则保持直连。
   */
  private fetchUpstream(
    context: ProviderContext,
    url: string,
    init: RequestInit = {},
    options: BiliRelayOptions = {}
  ): Promise<Response> {
    return biliFetch(context, url, init, this.relay, options);
  }

  async fetchFeed(context: ProviderContext, query: FeedQuery): Promise<FeedPage> {
    const game = query.game;
    if (!gameSupportsSource(game, query.source)) {
      throw new UpstreamError(`Bilibili 不支持该来源：${query.source}`, this.id);
    }
    const keywords = normalizeKeywords(query.keywords);
    if (query.source === "search") {
      return this.fetchSearchFeed(context, game, query.keyword, query.cursor, keywords);
    }
    const order = ORDERS[query.source];
    if (!order) {
      throw new UpstreamError(`Bilibili 不支持该来源：${query.source}`, this.id);
    }
    const pool = X_QUERY_POOLS[game.id];
    if (!pool || pool.length === 0) {
      throw new UpstreamError(`Bilibili 暂无该分区的搜索词：${game.id}`, this.id);
    }
    const start = parsePoolCursor(query.cursor, pool.length);
    if (!start) return { posts: [], next_cursor: null, has_more: false };

    let queryIndex = start.queryIndex;
    let page = start.page;
    let offset = start.offset;
    const posts: FeedPost[] = [];
    const seen = new Set<string>();
    const descs = new Map<string, string>();
    let nextCursor: string | null = null;

    for (let attempt = 0; attempt < MAX_REQUESTS_PER_FEED; attempt += 1) {
      const poolQuery = pool[queryIndex]!;
      // 每条 query 池 query 都追加用户关键词（空格连接）；无 keywords 时原样透传。
      const rawQuery = keywords.length > 0 ? joinQuery(poolQuery, keywords) : poolQuery;
      const result = await this.search(context, rawQuery, page, order);
      const outcome = await this.collect(context, result.items, offset, game, posts, seen, descs);
      const target = nextPoolTarget(outcome, {
        queryIndex,
        page,
        poolSize: pool.length,
        numPages: result.numPages
      });
      nextCursor = target ? serializePoolCursor(target) : null;
      if (posts.length >= MIN_PAGE_POSTS || target === null) break;
      if (attempt + 1 >= MAX_REQUESTS_PER_FEED) break;
      queryIndex = target.queryIndex;
      page = target.page;
      offset = target.offset;
    }

    // 返回前校验放在分页循环之后：只丢弃不命中 keywords 的帖子，
    // 不因关键词 0 命中而额外翻页，也不改动 next_cursor / has_more。
    return {
      posts: filterByKeywords(posts, keywords, descs),
      next_cursor: nextCursor,
      has_more: nextCursor !== null
    };
  }

  /**
   * 搜索源：用调用方 keyword 走 search/type（order=pubdate），自动补 cosplay 与分区游戏名；
   * 过滤 / 分页口径与 hot、latest 完全相同；游标为 "{page}|{offset}"。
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
    const start = parseSearchCursor(cursor);
    let page = start.page;
    let offset = start.offset;
    const posts: FeedPost[] = [];
    const seen = new Set<string>();
    const descs = new Map<string, string>();
    let nextCursor: string | null = null;

    for (let attempt = 0; attempt < MAX_REQUESTS_PER_FEED; attempt += 1) {
      const result = await this.search(context, rawQuery, page, SEARCH_ORDER);
      const outcome = await this.collect(context, result.items, offset, game, posts, seen, descs);
      const target = nextSearchTarget(outcome, { page, numPages: result.numPages });
      nextCursor = target ? serializeSearchCursor(target) : null;
      if (posts.length >= MIN_PAGE_POSTS || target === null) break;
      if (attempt + 1 >= MAX_REQUESTS_PER_FEED) break;
      page = target.page;
      offset = target.offset;
    }

    return {
      posts: filterByKeywords(posts, keywords, descs),
      next_cursor: nextCursor,
      has_more: nextCursor !== null
    };
  }

  async fetchPost(context: ProviderContext, postId: string): Promise<PostDetail | null> {
    const id = postId.trim();
    if (!/^[0-9]+$/.test(id)) {
      throw new UpstreamError("Bilibili 专栏 ID 应为数字", this.id);
    }
    let failure: unknown = null;
    let article: BilibiliArticle | null = null;
    try {
      article = await this.resolveArticle(context, id, false);
    } catch (error) {
      failure = error;
    }
    if (!article) {
      // 专栏页/opus/viewinfo 都被风控时，用搜索接口按 cv<id> 反查（实测能精确命中该专栏）
      article = await this.fetchArticleFromSearch(context, id);
    }
    if (!article) {
      if (failure) throw failure;
      return null;
    }
    // 详情拿不到作者头像（页面壳 / viewinfo / 搜索兜底）时，按 mid 补一次名片接口
    if (!article.avatar && article.mid) {
      const avatar = await this.avatarForMid(context, article.mid);
      if (avatar) article = { ...article, avatar };
    }
    return articleToDetail(article, this.id);
  }

  /** 详情兜底：search_type=article&keyword=cv<id>（B 站搜索能精确返回该专栏）→ 搜索级详情。 */
  private async fetchArticleFromSearch(context: ProviderContext, cvId: string): Promise<BilibiliArticle | null> {
    try {
      const result = await this.search(context, `cv${cvId}`, 1, "totalrank");
      const item = result.items.find((entry) => isRecord(entry) && digitsOf(entry.id) === cvId);
      if (!item || !isRecord(item)) return null;
      const article = articleFromSearchItem(item, cvId);
      if (article) await this.writeDetail(cvId, article, BILIBILI_FALLBACK_TTL_SECONDS);
      return article;
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // 内部：一页搜索结果 -> 帖子（含详情抓取与降级）
  // -------------------------------------------------------------------------

  /**
   * 从 startOffset 开始处理一页搜索结果，凑够 MIN_PAGE_POSTS 即停（或处理完本页）。
   * 返回下一个待处理下标：凑够 8 条且本页还有剩余时它就是 next_cursor 的 offset。
   */
  private async collect(
    context: ProviderContext,
    items: readonly unknown[],
    startOffset: number,
    game: GameDescriptor,
    posts: FeedPost[],
    seen: Set<string>,
    descs: Map<string, string>
  ): Promise<CollectOutcome> {
    let index = Math.max(0, startOffset);
    while (index < items.length && posts.length < MIN_PAGE_POSTS) {
      const item = items[index]!;
      index += 1;
      const candidate = this.prefilter(item, game.id);
      if (!candidate) continue;
      const post = await this.buildFeedPost(context, candidate, descs);
      if (!post || seen.has(post.post_id)) continue;
      seen.add(post.post_id);
      posts.push(post);
    }
    return { offset: index, hasRemaining: index < items.length };
  }

  /**
   * 搜索结果预筛选：只收 article，且 title + desc + #话题# 必须命中分区口径。
   * 此时还没有正文（详情稍后才取）。
   */
  private prefilter(item: unknown, gameId: string): Candidate | null {
    if (!isRecord(item)) return null;
    const type = asString(item.type).trim().toLowerCase();
    if (type !== "article") return null;
    const cvId = digitsOf(item.id);
    if (!cvId) return null;
    const title = cleanBilibiliTitle(asString(item.title));
    const desc = cleanBilibiliText(asString(item.desc));
    const topics = extractBilibiliTopics(`${title} ${desc}`);
    const matchText = [title, desc, topics.join(" ")].filter((part) => part !== "").join(" ");
    if (!acceptsTweet(matchText, gameId)) return null;
    return { cvId, item, title, desc, topics };
  }

  /** 详情优先；详情拿不到就用搜索结果里的封面 / desc / 标题 / 作者降级构造。 */
  private async buildFeedPost(
    context: ProviderContext,
    candidate: Candidate,
    descs: Map<string, string>
  ): Promise<FeedPost | null> {
    const item = candidate.item;
    const searchImages = normalizeImageList(item.image_urls);
    // 老专栏的搜索结果 image_urls 已带多张正文图：直接使用，免去详情页请求（也降低 B 站风控）。
    // 只有搜索只给 1 张封面（新专栏常见）时才抓详情补正文与多图。
    let article: BilibiliArticle | null = null;
    if (searchImages.length < 2) {
      article = await this.resolveArticle(context, candidate.cvId, true);
    }
    let fallback: BilibiliArticle | null = null;
    if (!article && searchImages.length > 0) {
      fallback = {
        cv_id: candidate.cvId,
        opus_id: "",
        title: candidate.title,
        author: searchAuthor(item),
        mid: digitsOf(item.mid),
        avatar: "",
        created_at: searchCreatedAt(item),
        text: candidate.desc,
        images: searchImages,
        cover: searchImages[0] ?? null,
        stats: {
          likes: statCount(item.like),
          comments: statCount(item.reply),
          views: statCount(item.view)
        },
        tags: candidate.topics
      };
      // 让后续 /api/posts/<id> 也能返回（否则详情 404）；10 分钟后可重试抓完整详情。
      await this.writeDetail(candidate.cvId, fallback, BILIBILI_FALLBACK_TTL_SECONDS);
    }
    const effective = article ?? fallback;
    const images = effective && effective.images.length > 0 ? effective.images : searchImages;
    if (images.length === 0) return null;
    const cover = images[0]!;
    const text = (effective?.text ?? "") || candidate.desc;
    const author = effective?.author || searchAuthor(item);
    const title = pickBilibiliTitle(effective?.title || candidate.title, text, author);
    const tags = mergeBilibiliTags(
      extractBilibiliTopics(`${candidate.title} ${candidate.desc} ${text}`),
      effective?.tags ?? [],
      candidate.topics
    );
    // keywords 二步校验用「title + desc + 正文 + tags」合并文本：desc 不放进 text 字段，
    // 单独记在 descs 里，由 filterPostsByKeywords 合并（与后端口径一致）。
    // keywords 二步校验用「title + desc + 正文 + tags」合并文本：desc 不放进 text 字段，
    // 单独记在 descs 里，由 filterPostsByKeywords 合并（与后端口径一致）。
    descs.set(candidate.cvId, candidate.desc);
    // 作者档案（v1.8）：uid = mid（搜索项 / 详情都有）；头像优先用详情里的 face，
    // 拿不到再按 mid 补一次名片接口（有缓存，同一作者只打一次）。
    const authorMid = (effective?.mid || digitsOf(item.mid)).trim();
    const authorAvatar = effective?.avatar || (authorMid ? await this.avatarForMid(context, authorMid) : "");
    const authorInfo = toAuthorInfo({
      uid: authorMid,
      nickname: author,
      avatar: authorAvatar
    });
    return {
      post_id: candidate.cvId,
      provider: this.id,
      post_url: bilibiliPostUrl(candidate.cvId),
      title,
      author,
      created_at: effective?.created_at || searchCreatedAt(item),
      cover: cover.url,
      images,
      image_count: images.length,
      post_type: 0,
      video: null,
      tags,
      text,
      ...(authorInfo ? { author_info: authorInfo } : {})
    };
  }

  // -------------------------------------------------------------------------
  // 内部：游客 Cookie / 搜索 / 详情
  // -------------------------------------------------------------------------

  /** 取游客 Cookie；forceRefresh=true 时跳过缓存并清掉旧值（风控 / 凭证失效重铸）。 */
  private async guestCookie(context: ProviderContext, forceRefresh: boolean): Promise<string> {
    if (forceRefresh) await this.dropGuest();
    else {
      const cached = await this.readGuest();
      if (cached) return cached;
    }
    const minted = await this.mintGuest(context);
    if (minted) await this.store?.set(BILIBILI_GUEST_CACHE_KEY, minted, BILIBILI_GUEST_TTL_SECONDS);
    return minted;
  }

  private async readGuest(): Promise<string> {
    if (!this.store) return "";
    try {
      const cached = await this.store.get(BILIBILI_GUEST_CACHE_KEY);
      return (cached ?? "").trim();
    } catch {
      return "";
    }
  }

  private async dropGuest(): Promise<void> {
    if (!this.store) return;
    try {
      await this.store.delete?.(BILIBILI_GUEST_CACHE_KEY);
    } catch {
      // 忽略缓存删除失败（后面会直接用新取的 Cookie）
    }
  }

  /**
   * 取匿名游客凭证：finger/spi -> buvid3=<b_3>; buvid4=<b_4>。
   * Cloudflare 出口访问 finger/spi 可能被 B 站返回 412；此时改抓 www.bilibili.com 首页的
   * Set-Cookie（buvid3）兜底，仍拿不到则返回空串让搜索先尝试无 Cookie（部分场景可用）。
   */
  private async mintGuest(context: ProviderContext): Promise<string> {
    try {
      const response = await this.fetchUpstream(context, SPI_URL, {
        headers: SEARCH_HEADERS,
        signal: timeoutSignal(context.timeoutMs)
      });
      const parsed = await readJsonSafe(response);
      const payload = isRecord(parsed) ? parsed : null;
      if (response.ok && payload) {
        const data = isRecord(payload.data) ? payload.data : null;
        const b3 = asString(data?.b_3).trim();
        const b4 = asString(data?.b_4).trim();
        if (codeOf(payload) === 0 && b3) {
          return b4 ? `buvid3=${b3}; buvid4=${b4}` : `buvid3=${b3}`;
        }
        // code=0 但缺少 b_3：上游响应异常，直接失败（测试与契约口径）
        if (codeOf(payload) === 0) {
          throw new UpstreamError("Bilibili 游客凭证解析失败", this.id);
        }
      }
    } catch (error) {
      if (error instanceof UpstreamError) throw error;
      // 网络异常：继续走首页 Set-Cookie 兜底
    }
    return this.mintGuestFromHome(context);
  }

  /** 首页 Set-Cookie 兜底（buvid3；只允许跳 https://www.bilibili.com / https://bilibili.com）。 */
  private async mintGuestFromHome(context: ProviderContext): Promise<string> {
    let current = HOME_URL;
    for (let hop = 0; hop < 3; hop += 1) {
      let response: Response;
      try {
        response = await this.fetchUpstream(context, current, {
          headers: PAGE_HEADERS,
          signal: timeoutSignal(context.timeoutMs),
          redirect: "manual"
        });
      } catch {
        return "";
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location") ?? "";
        try {
          await response.body?.cancel();
        } catch {
          // 忽略取消异常
        }
        if (!location) return "";
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          return "";
        }
        if (next.protocol !== "https:" || !/^(?:www\.)?bilibili\.com$/i.test(next.hostname)) {
          return "";
        }
        current = next.toString();
        continue;
      }
      if (!response.ok) {
        try {
          await response.body?.cancel();
        } catch {
          // 忽略取消异常
        }
        return "";
      }
      // relay 把各跳的 Set-Cookie 收进 x-bili-set-cookie（精简 name=value 数组），优先读它。
      const cookies = readSetCookies(response.headers);
      try {
        await response.body?.cancel();
      } catch {
        // 忽略取消异常
      }
      for (const cookie of cookies) {
        const matched = /(?:^|[\s,])buvid3=([^;\s,]+)/i.exec(cookie);
        if (matched?.[1]) return `buvid3=${matched[1]}`;
      }
      return "";
    }
    return "";
  }

  /**
   * 带游客 Cookie 的 GET：HTTP 非 2xx / 非 JSON / code 为 -352,-509,-412 时
   * 清缓存重铸凭证并重试一次；仍失败抛 UpstreamError。
   */
  private async requestWithGuest(context: ProviderContext, url: string): Promise<Record<string, unknown>> {
    let refreshed = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cookie = await this.guestCookie(context, refreshed);
      const nut = Math.trunc((context.now ? context.now() : Date.now()) / 1000);
      const headers: Record<string, string> = { ...SEARCH_HEADERS };
      if (cookie) headers.Cookie = `${cookie}; b_nut=${nut}`;
      let response: Response;
      try {
        response = await this.fetchUpstream(context, url, {
          headers,
          signal: timeoutSignal(context.timeoutMs)
        });
      } catch (cause) {
        throw new UpstreamError("Bilibili 请求失败，请稍后重试", this.id, cause);
      }
      const parsed = await readJsonSafe(response);
      const payload = isRecord(parsed) ? parsed : null;
      if (response.ok && payload) {
        const code = codeOf(payload);
        if (code === 0) return payload;
        if (RISK_CODES.has(code) && !refreshed) {
          refreshed = true;
          continue;
        }
        throw new UpstreamError(`Bilibili 上游失败（code=${code}）`, this.id);
      }
      if (!refreshed) {
        refreshed = true;
        continue;
      }
      if (!response.ok) {
        throw new UpstreamError(`Bilibili 上游 HTTP ${response.status}`, this.id);
      }
      throw new UpstreamError("Bilibili 返回非 JSON", this.id);
    }
    throw new UpstreamError("Bilibili 上游失败", this.id);
  }

  /** 搜索一页 article：返回 result 数组与 numPages（缺 numPages 时按 numResults/pagesize 推算）。 */
  private async search(
    context: ProviderContext,
    rawQuery: string,
    page: number,
    order: "click" | "pubdate" | "totalrank"
  ): Promise<SearchResult> {
    const url = new URL(SEARCH_URL);
    url.searchParams.set("search_type", "article");
    // 关键词原样透传（含 # 话题），交给 URLSearchParams 编码。
    url.searchParams.set("keyword", rawQuery);
    url.searchParams.set("page", String(page));
    url.searchParams.set("order", order);
    const payload = await this.requestWithGuest(context, url.toString());
    const data = isRecord(payload.data) ? payload.data : null;
    if (!data) throw new UpstreamError("Bilibili 返回数据异常（缺少 data）", this.id);
    const items = Array.isArray(data.result) ? data.result : [];
    const pagesize = Math.trunc(asNumber(data.pagesize, PAGE_SIZE)) || PAGE_SIZE;
    let numPages = Math.trunc(asNumber(data.numPages, 0));
    if (numPages <= 0) {
      const total = Math.trunc(asNumber(data.numResults, 0));
      numPages = total > 0 ? Math.ceil(total / pagesize) : 0;
    }
    return { items, numPages };
  }

  // -------------------------------------------------------------------------
  // 内部：详情缓存与抓取链（HTML state -> opus/detail -> article/viewinfo）
  // -------------------------------------------------------------------------

  /**
   * 取专栏详情：先查 store 缓存，再走上游抓取链。
   * swallow=true（feed 场景）时上游失败降级为 null；false（/api/posts）时网络错误照常抛出。
   */
  private async resolveArticle(context: ProviderContext, cvId: string, swallow: boolean): Promise<BilibiliArticle | null> {
    const cached = await this.readDetail(cvId);
    if (cached) return cached;
    let article: BilibiliArticle | null = null;
    try {
      article = await this.fetchArticle(context, cvId);
    } catch (error) {
      if (!swallow) throw error;
      return null;
    }
    if (article) await this.writeDetail(cvId, article);
    return article;
  }

  /** 详情抓取链：cv 页面 state.detail -> opus/detail API（最终 URL 的 opus id）-> article/viewinfo。 */
  private async fetchArticle(context: ProviderContext, cvId: string): Promise<BilibiliArticle | null> {
    const page = await this.fetchArticlePage(context, cvId);
    const state = page.html ? extractInitialState(page.html) : null;
    const detail = state && isRecord(state.detail) ? state.detail : null;
    if (detail) {
      const parsed = parseOpusArticle(detail, cvId);
      if (parsed) return parsed;
    }
    const opusId = opusIdFromUrl(page.finalUrl) || opusIdFromHtml(page.html);
    if (opusId) {
      const item = await this.fetchOpusItem(context, opusId);
      if (item) {
        const parsed = parseOpusArticle(item, cvId);
        if (parsed) return parsed;
      }
    }
    return this.fetchViewInfo(context, cvId);
  }

  /**
   * 抓 cv 页面（桌面 UA + 搜索页 Referer）。
   * Worker 上游 fetch 统一 `redirect: "manual"`（契约 §3 运维必读），手动跟最多 3 跳，
   * 只允许跳到 https://www.bilibili.com / https://bilibili.com；网络异常抛 UpstreamError。
   * 走 EdgeOne relay 时由 relay 自行跟随重定向：最终 URL 取响应头 x-bili-final-url，
   * 不再手动跟跳（仍兼容 relay 意外返回 3xx 的情况）。
   */
  private async fetchArticlePage(context: ProviderContext, cvId: string): Promise<{ html: string; finalUrl: string }> {
    let current = `${ARTICLE_PAGE_BASE}${cvId}/?from=search`;
    const cookie = await this.readGuest();
    const headers: Record<string, string> = { ...PAGE_HEADERS };
    if (cookie) headers.Cookie = cookie;
    for (let hop = 0; hop < 4; hop += 1) {
      let response: Response;
      try {
        response = await this.fetchUpstream(context, current, {
          headers,
          signal: timeoutSignal(context.timeoutMs),
          redirect: "manual"
        });
      } catch (cause) {
        throw new UpstreamError("Bilibili 专栏正文请求失败，请稍后重试", this.id, cause);
      }
      if (isRelayedResponse(response)) {
        // relay 已跟完重定向：最终 URL 以 x-bili-final-url 为准（形如 /opus/<id>）
        const finalUrl = relayFinalUrl(response, current);
        if (!response.ok) {
          try {
            await response.body?.cancel();
          } catch {
            // 忽略取消异常
          }
          return { html: "", finalUrl };
        }
        let html = "";
        try {
          html = await response.text();
        } catch {
          html = "";
        }
        return { html, finalUrl };
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location") ?? "";
        try {
          await response.body?.cancel();
        } catch {
          // 忽略取消异常
        }
        if (!location) return { html: "", finalUrl: current };
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          return { html: "", finalUrl: current };
        }
        if (next.protocol !== "https:" || !/^(?:www\.)?bilibili\.com$/i.test(next.hostname)) {
          return { html: "", finalUrl: current };
        }
        current = next.toString();
        continue;
      }
      if (!response.ok) {
        // 非 2xx（404 / 412 风控壳页等）：丢掉 body，交给后面的兜底链
        try {
          await response.body?.cancel();
        } catch {
          // 忽略取消异常
        }
        return { html: "", finalUrl: current };
      }
      let html = "";
      try {
        html = await response.text();
      } catch {
        html = "";
      }
      return { html, finalUrl: current };
    }
    return { html: "", finalUrl: current };
  }

  /** opus/detail 兜底：返回 data.item（与页面 state.detail 同结构），任何失败都返回 null。 */
  private async fetchOpusItem(context: ProviderContext, opusId: string): Promise<Record<string, unknown> | null> {
    try {
      const url = new URL(OPUS_DETAIL_URL);
      url.searchParams.set("timezone_offset", "-480");
      url.searchParams.set("id", opusId);
      const cookie = await this.readGuest();
      const headers: Record<string, string> = { ...API_HEADERS };
      if (cookie) headers.Cookie = cookie;
      const response = await this.fetchUpstream(context, url.toString(), {
        headers,
        signal: timeoutSignal(context.timeoutMs)
      });
      if (!response.ok) return null;
      const parsed = await readJsonSafe(response);
      const payload = isRecord(parsed) ? parsed : null;
      if (!payload || codeOf(payload) !== 0) return null;
      const data = isRecord(payload.data) ? payload.data : null;
      return data && isRecord(data.item) ? data.item : null;
    } catch {
      return null;
    }
  }

  /** article/viewinfo 兜底：只能构造封面级详情（无正文），失败返回 null。 */
  private async fetchViewInfo(context: ProviderContext, cvId: string): Promise<BilibiliArticle | null> {
    try {
      const url = new URL(VIEWINFO_URL);
      url.searchParams.set("id", cvId);
      const cookie = await this.readGuest();
      const headers: Record<string, string> = { ...API_HEADERS };
      if (cookie) headers.Cookie = cookie;
      const response = await this.fetchUpstream(context, url.toString(), {
        headers,
        signal: timeoutSignal(context.timeoutMs)
      });
      if (!response.ok) return null;
      const parsed = await readJsonSafe(response);
      const payload = isRecord(parsed) ? parsed : null;
      if (!payload || codeOf(payload) !== 0) return null;
      const data = isRecord(payload.data) ? payload.data : null;
      return data ? parseViewInfo(data, cvId) : null;
    } catch {
      return null;
    }
  }

  /**
   * 按作者 mid 取头像（名片接口 x/web-interface/card）。
   * 专栏搜索与 viewinfo 都不带作者头像，只能补这一次请求；结果进 StringCache（6 小时），
   * 上游明确没有头像时缓存 "-" 10 分钟，避免同一作者反复打名片。
   */
  private async avatarForMid(context: ProviderContext, mid: string): Promise<string> {
    const key = digitsOf(mid);
    if (!key) return "";
    if (this.store) {
      try {
        const cached = await this.store.get(bilibiliAvatarCacheKey(key));
        if (cached !== null) return cached === "-" ? "" : cached;
      } catch {
        // 忽略缓存读取失败（现取）
      }
    }
    let avatar = "";
    try {
      const url = new URL(CARD_URL);
      url.searchParams.set("mid", key);
      const cookie = await this.readGuest();
      const headers: Record<string, string> = { ...API_HEADERS };
      if (cookie) headers.Cookie = cookie;
      const response = await this.fetchUpstream(context, url.toString(), {
        headers,
        signal: timeoutSignal(context.timeoutMs)
      });
      if (response.ok) {
        const parsed = await readJsonSafe(response);
        const payload = isRecord(parsed) ? parsed : null;
        if (payload && codeOf(payload) === 0) {
          const data = isRecord(payload.data) ? payload.data : null;
          const card = data && isRecord(data.card) ? data.card : null;
          avatar = asString(card?.face).trim();
        }
      }
    } catch {
      avatar = "";
    }
    if (this.store) {
      try {
        await this.store.set(
          bilibiliAvatarCacheKey(key),
          avatar || "-",
          avatar ? BILIBILI_AVATAR_TTL_SECONDS : BILIBILI_AVATAR_MISS_TTL_SECONDS
        );
      } catch {
        // 忽略缓存写入失败（下次现取）
      }
    }
    return avatar;
  }

  private async readDetail(cvId: string): Promise<BilibiliArticle | null> {
    if (!this.store) return null;
    try {
      const raw = await this.store.get(bilibiliDetailCacheKey(cvId));
      if (!raw) return null;
      return parseCachedArticle(JSON.parse(raw) as unknown, cvId);
    } catch {
      return null;
    }
  }

  private async writeDetail(
    cvId: string,
    article: BilibiliArticle,
    ttlSeconds: number = BILIBILI_DETAIL_TTL_SECONDS
  ): Promise<void> {
    if (!this.store) return;
    try {
      await this.store.set(bilibiliDetailCacheKey(cvId), JSON.stringify(article), ttlSeconds);
    } catch {
      // 忽略缓存写入失败（下次现取）
    }
  }
}

/**
 * keywords 二步校验：用「title + desc + 正文 + tags」的合并文本（规格 2.2）。
 * desc 不写进 post.text 字段，匹配时再拼上（避免污染对外正文）；keywords 为空时原样返回。
 */
function filterByKeywords(
  posts: readonly FeedPost[],
  keywords: readonly string[],
  descs: Map<string, string>
): FeedPost[] {
  if (keywords.length === 0) return [...posts];
  return posts.filter((post) => {
    const desc = descs.get(post.post_id) ?? "";
    const text = desc && !post.text.includes(desc) ? `${desc} ${post.text}` : post.text;
    return matchesKeywords({ title: post.title, text, tags: post.tags, author: post.author }, keywords);
  });
}

export function bilibiliProvider(options: BilibiliOptions = {}): Provider {
  return new BilibiliProvider(options);
}

// ---------------------------------------------------------------------------
// 游标
// ---------------------------------------------------------------------------

const POOL_CURSOR_RE = /^([0-9]+)\|([1-9][0-9]*)\|([0-9]+)$/;
const SEARCH_CURSOR_RE = /^([1-9][0-9]*)\|([0-9]+)$/;

/** hot/latest 游标 "{queryIndex}|{page}|{offset}"；queryIndex 越界视为已用尽。 */
function parsePoolCursor(raw: string | null, poolSize: number): PoolCursor | null {
  if (!raw) return { queryIndex: 0, page: 1, offset: 0 };
  const matched = POOL_CURSOR_RE.exec(raw);
  if (!matched) throw new UpstreamError("翻页游标无效", "bilibili");
  const queryIndex = Number.parseInt(matched[1]!, 10);
  const page = Number.parseInt(matched[2]!, 10);
  const offset = Number.parseInt(matched[3]!, 10);
  if (!Number.isSafeInteger(queryIndex) || !Number.isSafeInteger(page) || !Number.isSafeInteger(offset)) {
    throw new UpstreamError("翻页游标无效", "bilibili");
  }
  if (queryIndex >= poolSize) return null;
  return { queryIndex, page, offset };
}

function serializePoolCursor(value: PoolCursor): string {
  return `${value.queryIndex}|${value.page}|${value.offset}`;
}

/** search 游标 "{page}|{offset}"（初始 null = 1|0）。 */
function parseSearchCursor(raw: string | null): SearchCursor {
  if (!raw) return { page: 1, offset: 0 };
  const matched = SEARCH_CURSOR_RE.exec(raw);
  if (!matched) throw new UpstreamError("翻页游标无效", "bilibili");
  const page = Number.parseInt(matched[1]!, 10);
  const offset = Number.parseInt(matched[2]!, 10);
  if (!Number.isSafeInteger(page) || !Number.isSafeInteger(offset)) {
    throw new UpstreamError("翻页游标无效", "bilibili");
  }
  return { page, offset };
}

function serializeSearchCursor(value: SearchCursor): string {
  return `${value.page}|${value.offset}`;
}

/**
 * 下一次请求的目标游标：本页还有剩余就停在同一页的 offset；
 * 否则翻下一页（未到 numPages 与 MAX_PAGE）；再否则切下一个 query；都没有则 null。
 */
function nextPoolTarget(
  outcome: CollectOutcome,
  state: { queryIndex: number; page: number; poolSize: number; numPages: number }
): PoolCursor | null {
  if (outcome.hasRemaining) {
    return { queryIndex: state.queryIndex, page: state.page, offset: outcome.offset };
  }
  if (state.page < Math.min(state.numPages, MAX_PAGE)) {
    return { queryIndex: state.queryIndex, page: state.page + 1, offset: 0 };
  }
  if (state.queryIndex + 1 < state.poolSize) {
    return { queryIndex: state.queryIndex + 1, page: 1, offset: 0 };
  }
  return null;
}

function nextSearchTarget(outcome: CollectOutcome, state: { page: number; numPages: number }): SearchCursor | null {
  if (outcome.hasRemaining) return { page: state.page, offset: outcome.offset };
  if (state.page < Math.min(state.numPages, MAX_PAGE)) return { page: state.page + 1, offset: 0 };
  return null;
}

// ---------------------------------------------------------------------------
// 映射：opus 详情 -> BilibiliArticle
// ---------------------------------------------------------------------------

const ZERO_WIDTH_RE = /[\u200b-\u200f\u180e\u202a-\u202e\u2060-\u2064\ufeff]/g;
const TITLE_SUFFIX_RE = /\s*-\s*哔哩哔哩$/u;

/** 去零宽字符 + 折叠空白 + 去首尾空白。 */
export function cleanBilibiliText(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]*>/g, ""))
    .replace(ZERO_WIDTH_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 标题清洗：去高亮标签（<em class="keyword">）、解 HTML 实体、去 ' - 哔哩哔哩' 后缀。 */
export function cleanBilibiliTitle(raw: string): string {
  return cleanBilibiliText(raw).replace(TITLE_SUFFIX_RE, "").trim();
}

const BILIBILI_TOPIC_RE = /#([^#\s]{1,30})#/g;
const TOPIC_SUFFIX_RE = /\[超话\]$/u;

/** B 站 #话题#：trim、去尾部 [超话]、去空、去重、保序（与微博一致，不用 X 的 #word）。 */
export function extractBilibiliTopics(raw: string): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const matched of raw.matchAll(BILIBILI_TOPIC_RE)) {
    const value = (matched[1] ?? "").trim().replace(TOPIC_SUFFIX_RE, "").trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    tags.push(value);
  }
  return tags;
}

/** 合并多组标签（去空、去重、保序）。 */
export function mergeBilibiliTags(...groups: ReadonlyArray<readonly string[]>): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const raw of group) {
      const value = raw.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      tags.push(value);
    }
  }
  return tags;
}

/** 只接受 https 的 *.hdslb.com 地址（// 开头与 http:// 统一升为 https）。 */
export function isHdslbImageUrl(raw: string): boolean {
  if (!raw.startsWith("https://")) return false;
  let host = "";
  try {
    host = new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  return host === "hdslb.com" || host.endsWith(".hdslb.com");
}

/** 归一化图片地址：//i0.hdslb.com/x.jpg / http://... -> https://...；非 hdslb 域返回空串。 */
export function normalizeBilibiliImageUrl(raw: unknown): string {
  const value = asString(raw).trim();
  if (!value) return "";
  let candidate = value;
  if (candidate.startsWith("//")) candidate = `https:${candidate}`;
  else if (candidate.startsWith("http://")) candidate = `https://${candidate.slice("http://".length)}`;
  if (!candidate.startsWith("https://")) return "";
  return isHdslbImageUrl(candidate) ? candidate : "";
}

/** 图片列表归一化（去重、保序；尺寸缺失为 null）。 */
export function normalizeImageList(raw: unknown): ImageRef[] {
  const list = Array.isArray(raw) ? raw : [];
  const images: ImageRef[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const url = normalizeBilibiliImageUrl(isRecord(entry) ? entry.url : entry);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    images.push({
      url,
      width: isRecord(entry) ? toDimension(entry.width) : null,
      height: isRecord(entry) ? toDimension(entry.height) : null
    });
  }
  return images;
}

export function bilibiliPostUrl(cvId: string): string {
  return `https://www.bilibili.com/read/cv${cvId}`;
}

const STATE_MARKER = "window.__INITIAL_STATE__=";

/** 从 HTML 里取 window.__INITIAL_STATE__ 的 JSON 对象（括号配对，尊重字符串与转义）。 */
export function extractInitialState(html: string): Record<string, unknown> | null {
  const marker = html.indexOf(STATE_MARKER);
  if (marker < 0) return null;
  const start = html.indexOf("{", marker + STATE_MARKER.length);
  if (start < 0) return null;
  const json = scanJsonObject(html, start);
  if (!json) return null;
  return parseStateJson(json);
}

/** 从 start（必须是 '{'）开始做括号配对，返回完整 JSON 对象文本。 */
export function scanJsonObject(text: string, start: number): string | null {
  if (text[start] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** state JSON 解析：容忍 undefined 字面量（页面 state 偶尔带非标准 JSON）。 */
function parseStateJson(source: string): Record<string, unknown> | null {
  const relaxed = source.replace(/(?<=[:,\[])\s*undefined(?=[,}\]])/g, "null");
  for (const candidate of [source, relaxed]) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      // 换下一个候选
    }
  }
  return null;
}

/** 最终 URL（/opus/<id>）里的 opus id。 */
export function opusIdFromUrl(raw: string): string {
  const matched = /\/opus\/([0-9]+)/.exec(raw);
  return matched?.[1] ?? "";
}

/** HTML 的 canonical / og:url 里的 opus id（state 解析失败时的兜底线索）。 */
export function opusIdFromHtml(html: string): string {
  if (!html) return "";
  const patterns = [
    /<link[^>]+rel=["']canonical["'][^>]*href=["'][^"']*\/opus\/([0-9]+)/i,
    /<meta[^>]+property=["']og:url["'][^>]*content=["'][^"']*\/opus\/([0-9]+)/i,
    /<meta[^>]+content=["'][^"']*\/opus\/([0-9]+)[^"']*["'][^>]*property=["']og:url["']/i
  ];
  for (const pattern of patterns) {
    const matched = pattern.exec(html);
    if (matched?.[1]) return matched[1];
  }
  return "";
}

/** opus 详情对象（state.detail 或 opus/detail 的 data.item）-> BilibiliArticle。 */
export function parseOpusArticle(item: Record<string, unknown>, fallbackCvId: string): BilibiliArticle | null {
  const basic = isRecord(item.basic) ? item.basic : null;
  const cvId = digitsOf(basic?.rid_str) || digitsOf(basic?.comment_id_str) || fallbackCvId;
  const opusId = digitsOf(item.id_str);
  const modules = Array.isArray(item.modules) ? item.modules : [];

  let title = "";
  let author = "";
  let mid = "";
  let avatar = "";
  let createdAt = 0;
  let cover: ImageRef | null = null;
  let stats: PostStats = { likes: 0, comments: 0, views: 0 };
  const topicTags: string[] = [];
  const textParts: string[] = [];
  const contentImages: ImageRef[] = [];

  for (const rawModule of modules) {
    if (!isRecord(rawModule)) continue;
    const type = asString(rawModule.module_type).trim().toUpperCase();
    if (type === "MODULE_TYPE_TITLE") {
      const module = isRecord(rawModule.module_title) ? rawModule.module_title : null;
      const text = cleanBilibiliTitle(asString(module?.text));
      if (text) title = text;
    } else if (type === "MODULE_TYPE_AUTHOR") {
      const module = isRecord(rawModule.module_author) ? rawModule.module_author : null;
      if (module) {
        const name = asString(module.name).trim();
        if (name) author = name;
        mid = digitsOf(module.mid) || mid;
        // module_author.face 就是作者头像（拿不到时由调用方按 mid 补名片接口）
        avatar = asString(module.face).trim() || avatar;
        createdAt = secondsOf(module.pub_ts) || createdAt;
      }
    } else if (type === "MODULE_TYPE_TOP") {
      const module = isRecord(rawModule.module_top) ? rawModule.module_top : null;
      const display = module && isRecord(module.display) ? module.display : null;
      const album = display && isRecord(display.album) ? display.album : null;
      const pics = normalizeImageList(album?.pics);
      if (pics.length > 0) cover = pics[0]!;
    } else if (type === "MODULE_TYPE_CONTENT") {
      const module = isRecord(rawModule.module_content) ? rawModule.module_content : null;
      const paragraphs = module && Array.isArray(module.paragraphs) ? module.paragraphs : [];
      for (const rawParagraph of paragraphs) {
        if (!isRecord(rawParagraph)) continue;
        const paraType = Math.trunc(asNumber(rawParagraph.para_type, 0));
        if (paraType === 1) {
          const textNode = isRecord(rawParagraph.text) ? rawParagraph.text : null;
          const nodes = textNode && Array.isArray(textNode.nodes) ? textNode.nodes : [];
          let line = "";
          for (const rawNode of nodes) {
            if (!isRecord(rawNode)) continue;
            const word = isRecord(rawNode.word) ? rawNode.word : null;
            line += asString(word?.words);
          }
          if (line.trim() !== "") textParts.push(line);
        } else if (paraType === 2) {
          const picNode = isRecord(rawParagraph.pic) ? rawParagraph.pic : null;
          for (const image of normalizeImageList(picNode?.pics)) contentImages.push(image);
        }
      }
    } else if (type === "MODULE_TYPE_STAT") {
      const module = isRecord(rawModule.module_stat) ? rawModule.module_stat : null;
      if (module) {
        stats = {
          likes: statCount(module.like),
          comments: statCount(module.comment),
          views: statCount(module.view)
        };
      }
    } else if (type === "MODULE_TYPE_TOPIC") {
      for (const name of readTopicModule(rawModule)) topicTags.push(name);
    }
  }

  const fallbackTitle = cleanBilibiliTitle(asString(basic?.title));
  const text = textParts.join("\n").trim();
  const uniqueImages = dedupeImages(contentImages);
  const images = uniqueImages.length > 0 ? uniqueImages : cover ? [cover] : [];
  if (!title && !fallbackTitle && images.length === 0 && text === "") return null;
  const tags = mergeBilibiliTags(extractBilibiliTopics(text), topicTags);
  return {
    cv_id: cvId || fallbackCvId,
    opus_id: opusId,
    title: title || fallbackTitle,
    author,
    mid,
    avatar,
    created_at: createdAt,
    text,
    images,
    cover: cover ?? images[0] ?? null,
    stats,
    tags
  };
}

/** article/viewinfo 的 data -> 封面级 BilibiliArticle（无正文）。 */
export function parseViewInfo(data: Record<string, unknown>, cvId: string): BilibiliArticle | null {
  let images = normalizeImageList(data.image_urls);
  if (images.length === 0) images = normalizeImageList(data.origin_image_urls);
  const title = cleanBilibiliTitle(asString(data.title));
  if (!title && images.length === 0) return null;
  const stats = isRecord(data.stats) ? data.stats : null;
  return {
    cv_id: digitsOf(data.id) || cvId,
    opus_id: "",
    title,
    author: asString(data.author_name).trim(),
    mid: digitsOf(data.mid),
    // viewinfo 不带作者头像（只有封面级信息），头像由调用方按 mid 补名片
    avatar: "",
    created_at: secondsOf(data.ctime) || secondsOf(data.publish_time),
    text: "",
    images,
    cover: images[0] ?? null,
    stats: {
      likes: statCount(stats?.like),
      comments: statCount(stats?.reply),
      views: statCount(stats?.view)
    },
    tags: []
  };
}

/** 搜索结果条目 -> 搜索级 BilibiliArticle（详情页/opus 都不可用时的兜底）。 */
export function articleFromSearchItem(item: Record<string, unknown>, cvId: string): BilibiliArticle | null {
  const images = normalizeImageList(item.image_urls);
  if (images.length === 0) return null;
  const title = cleanBilibiliTitle(asString(item.title));
  const desc = cleanBilibiliText(asString(item.desc));
  const topics = extractBilibiliTopics(`${title} ${desc}`);
  return {
    cv_id: cvId,
    opus_id: "",
    title,
    author: searchAuthor(item),
    mid: digitsOf(item.mid),
    // 专栏搜索结果只给 author / mid，没有头像
    avatar: "",
    created_at: searchCreatedAt(item),
    text: desc,
    images,
    cover: images[0] ?? null,
    stats: {
      likes: statCount(item.like),
      comments: statCount(item.reply),
      views: statCount(item.view)
    },
    tags: topics
  };
}

/** 缓存里的详情 JSON -> BilibiliArticle（形状不合法返回 null）。 */
export function parseCachedArticle(raw: unknown, cvId: string): BilibiliArticle | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.title !== "string" && !Array.isArray(raw.images)) return null;
  const images = normalizeImageList(raw.images);
  const stats = isRecord(raw.stats) ? raw.stats : null;
  const tags = Array.isArray(raw.tags) ? raw.tags.map((tag) => asString(tag).trim()).filter((tag) => tag !== "") : [];
  return {
    cv_id: cvId,
    opus_id: asString(raw.opus_id),
    title: cleanBilibiliTitle(asString(raw.title)),
    author: asString(raw.author).trim(),
    mid: digitsOf(raw.mid),
    avatar: asString(raw.avatar).trim(),
    created_at: Math.max(0, Math.trunc(asNumber(raw.created_at, 0))),
    text: asString(raw.text),
    images,
    cover: images[0] ?? null,
    stats: {
      likes: statCount(stats?.likes),
      comments: statCount(stats?.comments),
      views: statCount(stats?.views)
    },
    tags
  };
}

export function articleToDetail(article: BilibiliArticle, providerId: string): PostDetail {
  const content: ContentBlock[] = [];
  if (article.text) content.push({ type: "text", text: article.text });
  for (const image of article.images) {
    content.push({ type: "image", url: image.url, width: image.width, height: image.height });
  }
  const authorInfo = bilibiliAuthorInfo(article);
  return {
    post_id: article.cv_id,
    provider: providerId,
    post_url: bilibiliPostUrl(article.cv_id),
    title: pickBilibiliTitle(article.title, article.text, article.author),
    author: article.author,
    created_at: article.created_at,
    content,
    images: article.images,
    stats: article.stats,
    video: null,
    tags: article.tags,
    ...(authorInfo ? { author_info: authorInfo } : {})
  };
}

/** 作者档案（v1.8）：uid = mid、昵称、头像；缺字段就不写那一项。 */
export function bilibiliAuthorInfo(article: BilibiliArticle): AuthorInfo | null {
  return toAuthorInfo({
    uid: article.mid,
    nickname: article.author,
    avatar: article.avatar
  });
}

// ---------------------------------------------------------------------------
// 映射小工具
// ---------------------------------------------------------------------------

/** 上游 code：缺失按 -1（失败）处理。 */
function codeOf(payload: Record<string, unknown>): number {
  const raw = payload.code;
  if (raw === undefined || raw === null) return -1;
  const parsed = asNumber(raw, -1);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : -1;
}

/** 纯数字 id（number 或字符串）；不是纯数字返回空串。 */
export function digitsOf(raw: unknown): string {
  if (typeof raw === "number" && Number.isFinite(raw)) return String(Math.trunc(raw));
  const text = asString(raw).trim();
  return /^[0-9]+$/.test(text) ? text : "";
}

/** 秒级时间戳（number / 数字字符串）；非法返回 0。 */
function secondsOf(raw: unknown): number {
  const parsed = asNumber(raw, 0);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  // 防御毫秒级时间戳（上游偶尔给 13 位）。
  return parsed > 1e12 ? Math.trunc(parsed / 1000) : Math.trunc(parsed);
}

/** 统计字段：{count:n} / 数字 / 数字字符串。 */
function statCount(node: unknown): number {
  if (isRecord(node)) return Math.max(0, Math.trunc(asNumber(node.count, 0)));
  if (typeof node === "number") return Number.isFinite(node) ? Math.max(0, Math.trunc(node)) : 0;
  const text = asString(node).trim();
  if (text === "") return 0;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0;
}

/** MODULE_TYPE_TOPIC 的主题名（形状不定，宽容提取）。 */
function readTopicModule(module: Record<string, unknown>): string[] {
  const node = isRecord(module.module_topic) ? module.module_topic : null;
  if (!node) return [];
  const names: string[] = [];
  const push = (raw: unknown): void => {
    const value = asString(raw).trim().replace(/^#+|#+$/g, "").trim();
    if (value) names.push(value);
  };
  push(node.name);
  push(node.topic_name);
  push(node.title);
  for (const key of ["topics", "topic_list", "items"]) {
    const list = node[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (isRecord(entry)) {
        push(entry.name);
        push(entry.topic_name);
        push(entry.title);
      } else push(entry);
    }
  }
  return names;
}

function dedupeImages(images: readonly ImageRef[]): ImageRef[] {
  const out: ImageRef[] = [];
  const seen = new Set<string>();
  for (const image of images) {
    if (seen.has(image.url)) continue;
    seen.add(image.url);
    out.push(image);
  }
  return out;
}

/** 搜索结果里的作者名。 */
function searchAuthor(item: Record<string, unknown>): string {
  return asString(item.author).trim();
}

/** 搜索结果里的发布时间（秒级 Unix 时间戳）。 */
function searchCreatedAt(item: Record<string, unknown>): number {
  return secondsOf(item.pubdate) || secondsOf(item.pub_time) || secondsOf(item.senddate);
}

const TITLE_MAX_CODEPOINTS = 80;

/** 标题：clean title（截断 80 码点）；空则正文第一行；再空则 @author（与微博一致）。 */
export function pickBilibiliTitle(rawTitle: string, text: string, author: string): string {
  const title = cleanBilibiliTitle(rawTitle);
  if (title) return truncateCodepoints(title, TITLE_MAX_CODEPOINTS);
  const line = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((item) => item.trim())
    .find((item) => item !== "");
  if (line) return truncateCodepoints(line.replace(/\s+/g, " "), TITLE_MAX_CODEPOINTS);
  return author ? `@${author}` : "";
}

function truncateCodepoints(text: string, limit: number): string {
  const points = [...text];
  return points.length <= limit ? text : points.slice(0, limit).join("");
}
