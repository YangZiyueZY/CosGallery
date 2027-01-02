/**
 * X（Twitter）provider：统一走自建的 X-Proxy（默认 https://x.ailian.kdns.fr）。
 *
 * 上游事实（X-Proxy CONTRACT + 实测，2026-12）：
 *   - 搜索 GET {base}/api/search?q=<raw>&f=latest|top&cursor=<opaque> -> { tweets, cursor, product, source }
 *     单页 20 条；cursor 实测 428 字符（对外仍是不透明串）。
 *   - 详情 GET {base}/api/tweet/{id} -> { tweet, replies }；404 = 帖子不存在。
 *   - 媒体地址是相对路径（/media/pbs.twimg.com/...），必须用 base 拼成绝对地址；
 *     src/poster 已是 http(s) 绝对地址时原样返回。
 *   - 搜索依赖 X-Proxy 侧的登录 Cookie；Cookie 失效时 X-Proxy 直接报错，
 *     这里统一抛 UpstreamError（路由层转 502），不重试、不直连。
 *
 * cosgallery 自身**不直连 x.com、不保存 X Cookie**：Cookie 只存在于 X-Proxy 的部署环境里。
 *
 * 过滤口径（与后端一致）：
 *   - hasCos：cosplay / cosplayer / cos（拉丁词边界）/ コスプレ / コスプレイヤー，大小写不敏感
 *   - 游戏分区：hasCos && 命中该分区任一别名
 *   - cosplay 综合：hasCos && 不含任何一款游戏的别名
 *   - 跳过 sensitive=true、没有媒体的纯文字帖、重复 id
 *
 * 分页：对外游标是复合串 "{queryPoolIndex}|{X cursor}"（空 cursor 写作 "0|"），
 * 每次 feed 最多打 3 次 X-Proxy；过滤后不足 8 条就继续同 query 下一页，cursor 用尽则切下一个 query。
 */

import { UpstreamError } from "../lib/errors";
import { readJsonSafe, timeoutSignal } from "../lib/http";
import { filterPostsByKeywords, joinQuery, normalizeKeywords } from "../lib/keywords";
import {
  asBoolean,
  asNumber,
  asString,
  gameSupportsSource,
  isRecord,
  stringifyCursor,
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

const SEARCH_PATH = "/api/search";
const TWEET_PATH = "/api/tweet/";

/** 一次 /api/feed 最多请求 X-Proxy 的次数（过滤后不足 MIN_POSTS 时继续翻）。 */
export const MAX_SEARCH_REQUESTS = 3;
/** 过滤后少于该条数就继续翻页 / 换下一个 query，避免前端拿到近乎空页。 */
export const MIN_POSTS_PER_PAGE = 8;

/** 未配置时的固定文案（与后端 Settings.x_proxy_base 缺省报错一致）。 */
export const X_PROXY_NOT_CONFIGURED = "未配置 X-Proxy（COS_X_PROXY_BASE）";

const REQUEST_HEADERS: Record<string, string> = {
  Accept: "application/json"
};

const SOURCES: SourceDescriptor[] = [
  { id: "hot", label: "热门" },
  { id: "latest", label: "最新" },
  { id: "search", label: "搜索" }
];

/** 排序映射：hot -> f=top；latest -> f=latest（实测口径）。 */
const PRODUCTS: Record<string, "top" | "latest"> = { hot: "top", latest: "latest" };

/** cosplay 综合分区的 game id。 */
export const COSPLAY_GAME_ID = "cosplay";

/**
 * 过滤/分类别名（统一小写）。拉丁别名匹配时加词边界，中文/日文别名按去分隔符后的子串匹配。
 */
const GAME_TERMS: Record<string, readonly string[]> = {
  原神: ["原神", "genshin", "genshinimpact", "原神コス", "原神cos"],
  绝区零: ["绝区零", "絕區零", "绝区", "絕區", "zenlesszonezero", "zenless", "zzz", "zzzero", "ゼンレスゾーンゼロ"],
  星穹铁道: ["星穹铁道", "星穹鐵道", "崩坏星穹铁道", "崩壞星穹鐵道", "星铁", "星鐵", "honkaistarrail", "honkaistairail", "starrail", "hsr", "スターレイル"],
  鸣潮: ["鸣潮", "鳴潮", "wutheringwaves", "wuwa"],
  终末地: ["终末地", "終末地", "endfield", "arknightsendfield", "エンドフィールド"],
  白银之城: ["白银之城", "白银城", "白銀之城", "白銀の城", "silverpalace", "silver palace", "실버팰리스", "シルバーパレス"],
  异环: ["异环", "異環", "neverness to everness", "neverness-to-everness", "nte"],
  蔚蓝档案: ["蔚蓝档案", "蔚藍檔案", "碧蓝档案", "碧藍檔案", "bluearchive", "ブルアカ", "ブルーアーカイブ"],
  明日方舟: ["明日方舟", "arknights", "アークナイツ"]
};

/** 9 个游戏分区（cosplay 综合不在其中，用于综合分区的排除判定）。 */
const GAME_IDS: readonly string[] = [
  "原神",
  "绝区零",
  "星穹铁道",
  "鸣潮",
  "终末地",
  "白银之城",
  "异环",
  "蔚蓝档案",
  "明日方舟"
];

/** 每个分区的搜索 query 池（按顺序轮换，支持 #话题 搜索）。 */
export const X_QUERY_POOLS: Record<string, readonly string[]> = {
  原神: ["#cosplay #原神", "cosplay 原神", "#cosplay #GenshinImpact", "GenshinImpact cosplay", "原神 コスプレ"],
  绝区零: ["#cosplay #绝区零", "cosplay 绝区零", "#cosplay #ZenlessZoneZero", "#cosplay #zzzero", "ZenlessZoneZero cosplay", "ゼンレスゾーンゼロ コスプレ"],
  星穹铁道: ["#cosplay #星穹铁道", "cosplay 星穹铁道", "#cosplay #HonkaiStarRail", "HonkaiStarRail cosplay", "スターレイル コスプレ"],
  鸣潮: ["#cosplay #鸣潮", "cosplay 鸣潮", "#cosplay #WutheringWaves", "WutheringWaves cosplay", "鳴潮 コスプレ"],
  终末地: ["#cosplay #终末地", "cosplay 终末地", "#cosplay #ArknightsEndfield", "Endfield cosplay", "エンドフィールド コスプレ"],
  白银之城: ["#cosplay #白银之城", "cosplay 白银之城", "#cosplay #SilverPalace", "SilverPalace cosplay", "#cosplay #白銀の城", "#cosplay #실버팰리스"],
  异环: ["#cosplay #异环", "cosplay 异环", "#cosplay #NTE", "NTE cosplay"],
  蔚蓝档案: ["#cosplay #蔚蓝档案", "cosplay 蔚蓝档案", "#cosplay #BlueArchive", "BlueArchive cosplay", "ブルアカ コスプレ"],
  明日方舟: ["#cosplay #明日方舟", "cosplay 明日方舟", "#cosplay #Arknights", "Arknights cosplay", "アークナイツ コスプレ"],
  cosplay: ["cosplay", "#cosplay", "cos", "#cos #cosplay", "#cosplay cos"]
};

/** 10 个分区（顺序固定，meta 与后端一致）。 */
const GAME_DEFS: ReadonlyArray<readonly [id: string, name: string]> = [
  ["原神", "原神"],
  ["绝区零", "绝区零"],
  ["星穹铁道", "星穹铁道"],
  ["鸣潮", "鸣潮"],
  ["终末地", "终末地"],
  ["白银之城", "白银之城"],
  ["异环", "异环"],
  ["蔚蓝档案", "蔚蓝档案"],
  ["明日方舟", "明日方舟"],
  [COSPLAY_GAME_ID, "Cosplay 综合"]
];

export const X_GAMES: GameDescriptor[] = GAME_DEFS.map(([id, name]) => ({
  id,
  name,
  aliases: id === COSPLAY_GAME_ID ? ["cosplay", "Cosplay 综合", "综合"] : [...(GAME_TERMS[id] ?? [])],
  sources: SOURCES
}));

export interface XOptions {
  /** X-Proxy 基址（后端 COS_X_PROXY_BASE / Worker env X_PROXY_BASE）；为空时请求抛错。 */
  base?: string;
  /** 媒体基址（COS_X_MEDIA_BASE / Worker X_MEDIA_BASE）；为空时跟随 base。 */
  mediaBase?: string;
}

interface SearchPage {
  tweets: readonly unknown[];
  cursor: string | null;
}

/** 解析后的媒体项（地址已绝对化）。 */
interface MediaItem {
  type: "photo" | "video" | "gif";
  src: string;
  poster: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
}

export class XProvider implements Provider {
  readonly id = "x";
  readonly name = "X (Twitter)";
  readonly games: GameDescriptor[] = X_GAMES;
  /** 浏览器直连 X-Proxy 取图，不进 /api/image 白名单。 */
  readonly imageHosts: string[] = [];

  private readonly base: string;
  private readonly mediaBase: string;

  constructor(options: XOptions = {}) {
    this.base = (options.base ?? "").trim().replace(/\/+$/, "");
    const mediaBase = (options.mediaBase ?? "").trim().replace(/\/+$/, "");
    this.mediaBase = mediaBase || this.base;
  }

  async fetchFeed(context: ProviderContext, query: FeedQuery): Promise<FeedPage> {
    const game = query.game;
    if (!gameSupportsSource(game, query.source)) {
      throw new UpstreamError(`X 不支持该来源：${query.source}`, this.id);
    }
    const keywords = normalizeKeywords(query.keywords);
    if (query.source === "search") {
      return this.fetchSearchFeed(context, game, query.keyword, query.cursor, keywords);
    }
    const product = PRODUCTS[query.source];
    if (!product) {
      throw new UpstreamError(`X 不支持该来源：${query.source}`, this.id);
    }
    const pool = X_QUERY_POOLS[game.id];
    if (!pool || pool.length === 0) {
      throw new UpstreamError(`X 暂无该分区的搜索词：${game.id}`, this.id);
    }
    const start = parseCursor(query.cursor, pool.length);
    if (!start) return { posts: [], next_cursor: null, has_more: false };

    let queryIndex = start.queryIndex;
    let xCursor = start.cursor;
    const posts: FeedPost[] = [];
    const seen = new Set<string>();
    let nextCursor: string | null = null;

    for (let attempt = 0; attempt < MAX_SEARCH_REQUESTS; attempt += 1) {
      const poolQuery = pool[queryIndex]!;
      // 每条 query 池 query 都追加用户关键词（空格连接）；无 keywords 时原样透传。
      const rawQuery = keywords.length > 0 ? joinQuery(poolQuery, keywords) : poolQuery;
      const page = await this.search(context, rawQuery, product, xCursor);
      for (const tweet of page.tweets) {
        const post = this.normalizePost(tweet, game.id);
        if (!post || seen.has(post.post_id)) continue;
        seen.add(post.post_id);
        posts.push(post);
      }

      const upstreamCursor = page.cursor;
      if (upstreamCursor !== null) {
        nextCursor = serializeCursor({ queryIndex, cursor: upstreamCursor });
      } else if (queryIndex + 1 < pool.length) {
        nextCursor = serializeCursor({ queryIndex: queryIndex + 1, cursor: null });
      } else {
        nextCursor = null;
      }

      if (posts.length >= MIN_POSTS_PER_PAGE || nextCursor === null) break;
      if (attempt + 1 >= MAX_SEARCH_REQUESTS) break;
      if (upstreamCursor !== null) {
        xCursor = upstreamCursor;
      } else {
        queryIndex += 1;
        xCursor = null;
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
   * 搜索源：用调用方 keyword 走 /api/search（f=latest），自动补 cosplay 与分区游戏名；
   * 过滤规则与 hot/latest 完全相同；游标直接使用 X-Proxy 的原始 cursor。
   * 二步筛选 keywords 追加在用户 keyword 之后，再交给 buildXSearchQuery 补全。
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
    let xCursor = stringifyCursor(cursor);
    let nextCursor: string | null = null;
    let exhausted = true;
    // 单页过滤后为空时继续往后翻，最多 MAX_SEARCH_REQUESTS 页。
    for (let attempt = 0; attempt < MAX_SEARCH_REQUESTS; attempt += 1) {
      const page = await this.search(context, rawQuery, "latest", xCursor);
      for (const tweet of page.tweets) {
        const post = this.normalizePost(tweet, game.id);
        if (!post || seen.has(post.post_id)) continue;
        seen.add(post.post_id);
        posts.push(post);
      }
      // 上游游标没推进时当作到底，避免前端死循环。
      let advanced = page.cursor;
      if (advanced !== null && advanced === xCursor) advanced = null;
      if (posts.length > 0 || advanced === null) {
        nextCursor = advanced;
        exhausted = false;
        break;
      }
      xCursor = advanced;
    }
    // 预算用尽且一直过滤空：把当前上游 cursor 透出，前端还能继续翻。
    if (exhausted) nextCursor = xCursor;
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
      throw new UpstreamError("X 帖子 ID 应为数字", this.id);
    }
    const url = `${this.requireBase()}${TWEET_PATH}${encodeURIComponent(id)}`;
    const result = await this.request(context, url);
    if (result.status === 404) return null;
    if (!isOk(result.status)) {
      throw new UpstreamError(`X-Proxy 上游 HTTP ${result.status}${result.message ? `：${result.message}` : ""}`, this.id);
    }
    if (!result.payload) throw new UpstreamError("X-Proxy 返回非 JSON", this.id);
    const tweet = isRecord(result.payload.tweet) ? result.payload.tweet : null;
    if (!tweet) return null;
    return this.normalizeDetail(tweet, id);
  }

  // -------------------------------------------------------------------------
  // 内部：上游请求
  // -------------------------------------------------------------------------

  private requireBase(): string {
    if (!this.base) throw new UpstreamError(X_PROXY_NOT_CONFIGURED, this.id);
    try {
      void new URL(this.base);
    } catch {
      throw new UpstreamError(`X-Proxy 地址非法：${this.base}`, this.id);
    }
    return this.base;
  }

  private async search(
    context: ProviderContext,
    rawQuery: string,
    product: "top" | "latest",
    cursor: string | null
  ): Promise<SearchPage> {
    const url = new URL(`${this.requireBase()}${SEARCH_PATH}`);
    // 关键词原样透传（含 # 话题），交给 URLSearchParams 编码。
    url.searchParams.set("q", rawQuery);
    url.searchParams.set("f", product);
    if (cursor) url.searchParams.set("cursor", cursor);

    const result = await this.request(context, url.toString());
    if (!isOk(result.status)) {
      throw new UpstreamError(`X-Proxy 上游 HTTP ${result.status}${result.message ? `：${result.message}` : ""}`, this.id);
    }
    if (!result.payload) throw new UpstreamError("X-Proxy 返回非 JSON", this.id);
    const tweets = result.payload.tweets;
    if (!Array.isArray(tweets)) {
      throw new UpstreamError("X-Proxy 返回数据异常（缺少 tweets）", this.id);
    }
    return { tweets, cursor: stringifyCursor(result.payload.cursor) };
  }

  /**
   * 统一 GET：网络异常 / 非 2xx / 非 JSON / 上游 JSON 错误字段 都在这里归一化。
   * 404 交给调用方区分「帖子不存在」与「上游故障」。
   */
  private async request(
    context: ProviderContext,
    url: string
  ): Promise<{ status: number; payload: Record<string, unknown> | null; message: string }> {
    let response: Response;
    try {
      response = await context.fetch(url, {
        headers: REQUEST_HEADERS,
        signal: timeoutSignal(context.timeoutMs)
      });
    } catch (cause) {
      throw new UpstreamError("X-Proxy 请求失败，请稍后重试", this.id, cause);
    }
    const parsed = await readJsonSafe(response);
    const payload = isRecord(parsed) ? parsed : null;
    const message = payload ? errorText(payload) : "";
    if (!response.ok) {
      return { status: response.status, payload, message };
    }
    if (!payload) throw new UpstreamError("X-Proxy 返回非 JSON", this.id);
    // X-Proxy 正常返回是裸 JSON；个别部署/网关会套一层 retcode 或 error 字段，同样按上游失败处理。
    const retcode = payload.retcode;
    if (typeof retcode === "number" && Number.isFinite(retcode) && retcode !== 0) {
      throw new UpstreamError(`X-Proxy 上游失败：${message || "未知错误"}（retcode=${retcode}）`, this.id);
    }
    if (message) throw new UpstreamError(`X-Proxy 上游失败：${message}`, this.id);
    return { status: response.status, payload, message };
  }

  // -------------------------------------------------------------------------
  // 内部：映射
  // -------------------------------------------------------------------------

  private normalizePost(tweet: unknown, gameId: string): FeedPost | null {
    if (!isRecord(tweet)) return null;
    if (asBoolean(tweet.sensitive)) return null;
    const id = stringifyCursor(tweet.id);
    if (!id) return null;
    // 与后端 _text 一致：text 去首尾空白后再参与过滤 / 标题 / tags / text。
    const text = asString(tweet.text).trim();
    if (!acceptsTweet(text, gameId)) return null;

    const media = readMedia(tweet.media, this.mediaBase);
    // 作者档案（v1.8）：tweet.author.{name,screenName,avatar}
    const authorInfo = authorInfoOf(tweet, this.mediaBase);
    const photos = media.filter((item) => item.type === "photo" && item.src !== "");
    const videos = media.filter((item) => item.type !== "photo" && (item.src !== "" || item.poster !== ""));

    // 视频 / GIF 帖：images 只放封面，普通 photo 不混入（避免 flatten 把照片标成 video）。
    if (videos.length > 0) {
      const video = videos[0]!;
      if (!video.poster) return null;
      const image: ImageRef = { url: video.poster, width: video.width, height: video.height };
      return {
        post_id: id,
        provider: this.id,
        post_url: postUrlOf(tweet, id),
        title: tweetTitle(text, tweet),
        author: authorOf(tweet),
        created_at: createdAtSeconds(tweet),
        cover: image.url,
        images: [image],
        image_count: 1,
        post_type: 2,
        video: { id, cover: image.url, width: video.width, height: video.height },
        tags: extractHashtags(text),
        text,
        ...(authorInfo ? { author_info: authorInfo } : {})
      };
    }

    if (photos.length === 0) return null;
    const images: ImageRef[] = photos.map((item) => ({
      url: item.src,
      width: item.width,
      height: item.height
    }));
    return {
      post_id: id,
      provider: this.id,
      post_url: postUrlOf(tweet, id),
      title: tweetTitle(text, tweet),
      author: authorOf(tweet),
      created_at: createdAtSeconds(tweet),
      cover: images[0]!.url,
      images,
      image_count: images.length,
      post_type: 0,
      video: null,
      tags: extractHashtags(text),
      text,
      ...(authorInfo ? { author_info: authorInfo } : {})
    };
  }

  private normalizeDetail(tweet: Record<string, unknown>, id: string): PostDetail {
    const rawText = asString(tweet.text).trim();
    const media = readMedia(tweet.media, this.mediaBase);
    // 作者档案（v1.8）：tweet.author.{name,screenName,avatar}
    const authorInfo = authorInfoOf(tweet, this.mediaBase);
    const photos = media.filter((item) => item.type === "photo" && item.src !== "");
    const videos = media.filter((item) => item.type !== "photo" && (item.src !== "" || item.poster !== ""));

    const images: ImageRef[] = photos.map((item) => ({
      url: item.src,
      width: item.width,
      height: item.height
    }));

    const content: ContentBlock[] = [];
    const text = rawText.trim();
    if (text) content.push({ type: "text", text });
    for (const image of images) {
      content.push({ type: "image", url: image.url, width: image.width, height: image.height });
    }

    const videoMetas = videos.map((item) => videoMeta(item, id));
    for (const meta of videoMetas) {
      content.push({
        type: "video",
        url: meta.url,
        cover: meta.cover,
        width: meta.width,
        height: meta.height,
        duration: meta.duration
      });
    }

    return {
      post_id: id,
      provider: this.id,
      post_url: postUrlOf(tweet, id),
      title: tweetTitle(rawText, tweet),
      author: authorOf(tweet),
      created_at: createdAtSeconds(tweet),
      content,
      images,
      stats: statsOf(tweet),
      video: videoMetas[0] ?? null,
      tags: extractHashtags(rawText),
      ...(authorInfo ? { author_info: authorInfo } : {})
    };
  }
}

// ---------------------------------------------------------------------------
// 游标
// ---------------------------------------------------------------------------

interface ParsedCursor {
  queryIndex: number;
  cursor: string | null;
}

/** 复合游标 "{queryPoolIndex}|{X cursor}"；空 cursor 写作 "0|"。越界视为已用尽。 */
function parseCursor(raw: string | null, poolSize: number): ParsedCursor | null {
  if (!raw) return { queryIndex: 0, cursor: null };
  const separator = raw.indexOf("|");
  if (separator >= 0 && !/^[0-9]+$/.test(raw.slice(0, separator))) {
    throw new UpstreamError("翻页游标无效", "x");
  }
  if (separator < 0 && !/^[0-9]+$/.test(raw)) {
    throw new UpstreamError("翻页游标无效", "x");
  }
  const indexRaw = separator >= 0 ? raw.slice(0, separator) : raw;
  const cursorRaw = separator >= 0 ? raw.slice(separator + 1) : "";
  const parsed = Number.parseInt(indexRaw, 10);
  const queryIndex = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  if (queryIndex >= poolSize) return null;
  const cursor = cursorRaw.trim();
  return { queryIndex, cursor: cursor === "" ? null : cursor };
}

function serializeCursor(value: ParsedCursor): string {
  return `${value.queryIndex}|${value.cursor ?? ""}`;
}

// ---------------------------------------------------------------------------
// 过滤：hasCos + 分区别名
// ---------------------------------------------------------------------------

/** 去分隔符后的文本（用于「去空格/连字符/下划线」两种形式匹配）。 */
interface Squashed {
  lowered: string;
  text: string;
  /** squashed 每个字符对应的原始下标（拉丁别名做词边界判定用）。 */
  indices: number[];
}

const LATIN_ALIAS_RE = /^[a-z0-9]+$/;
const ALNUM_RE = /[a-z0-9]/;
const COS_LATIN_RE = /(^|[^a-z0-9])cos([^a-z0-9]|$)/;

function isSeparator(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\u3000" || ch === "-" || ch === "_";
}

function squashText(raw: string): Squashed {
  const lowered = raw.toLowerCase();
  let text = "";
  const indices: number[] = [];
  for (let i = 0; i < lowered.length; i += 1) {
    const ch = lowered[i]!;
    if (isSeparator(ch)) continue;
    text += ch;
    indices.push(i);
  }
  return { lowered, text, indices };
}

function normalizeTerm(term: string): string {
  let out = "";
  const lowered = term.toLowerCase();
  for (let i = 0; i < lowered.length; i += 1) {
    const ch = lowered[i]!;
    if (isSeparator(ch)) continue;
    out += ch;
  }
  return out;
}

/**
 * 单个别名匹配：中文/日文别名按「去分隔符子串」匹配；
 * 拉丁别名额外要求词边界（避免 nte 命中 ariente、cos 命中 cosplay 之外的词）。
 */
function matchesTerm(hay: Squashed, term: string): boolean {
  const needle = normalizeTerm(term);
  if (!needle) return false;
  const latin = LATIN_ALIAS_RE.test(needle);
  let from = 0;
  for (;;) {
    const position = hay.text.indexOf(needle, from);
    if (position < 0) return false;
    if (!latin) return true;
    const start = hay.indices[position];
    const last = hay.indices[position + needle.length - 1];
    if (start === undefined || last === undefined) return false;
    const before = start > 0 ? hay.lowered[start - 1]! : "";
    const after = last + 1 < hay.lowered.length ? hay.lowered[last + 1]! : "";
    const okBefore = before === "" || !ALNUM_RE.test(before);
    const okAfter = after === "" || !ALNUM_RE.test(after);
    if (okBefore && okAfter) return true;
    from = position + 1;
  }
}

function matchesAnyTerm(hay: Squashed, terms: readonly string[]): boolean {
  return terms.some((term) => matchesTerm(hay, term));
}

/** hasCos：cosplay / cosplayer / cos（拉丁词边界）/ コスプレ / コスプレイヤー，大小写不敏感。 */
export function hasCosText(raw: string): boolean {
  const lowered = raw.toLowerCase();
  // cosplayer ⊃ cosplay、コスプレイヤー ⊃ コスプレ，无需单独判断。
  if (lowered.includes("cosplay") || lowered.includes("コスプレ")) return true;
  return COS_LATIN_RE.test(lowered);
}

/**
 * 搜索词补全：缺 cos 词补 " cosplay"；9 个游戏分区缺该游戏任一别名时末尾补 " {gameId}"；
 * cosplay 综合分区不补游戏名。
 */
export function buildXSearchQuery(gameId: string, keyword: string): string {
  const raw = keyword.trim();
  if (!raw) return "";
  let query = raw;
  if (!hasCosText(query)) query = `${query} cosplay`.trim();
  if (gameId !== COSPLAY_GAME_ID) {
    const terms = GAME_TERMS[gameId] ?? [];
    if (!matchesAnyTerm(squashText(raw), terms)) query = `${query} ${gameId}`.trim();
  }
  return query;
}

/** 正文里的 hashtag：去掉 #，按出现顺序去重。 */
export function extractHashtags(raw: string): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  // 与后端一致：先解 HTML 实体（&#x795E; -> 神）再提取。
  for (const match of decodeHtmlEntities(raw).matchAll(/#([\p{L}\p{N}_]+)/gu)) {
    const tag = match[1] ?? "";
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

/** 按分区过滤（游戏分区 / cosplay 综合排除）。 */
export function acceptsTweet(raw: string, gameId: string): boolean {
  if (!hasCosText(raw)) return false;
  const hay = squashText(raw);
  if (gameId === COSPLAY_GAME_ID) {
    return !GAME_IDS.some((id) => matchesAnyTerm(hay, GAME_TERMS[id] ?? []));
  }
  return matchesAnyTerm(hay, GAME_TERMS[gameId] ?? []);
}

// ---------------------------------------------------------------------------
// 映射小工具
// ---------------------------------------------------------------------------

function isOk(status: number): boolean {
  return status >= 200 && status < 300;
}

function errorText(payload: Record<string, unknown>): string {
  const direct = asString(payload.error).trim();
  if (direct) return direct;
  const message = asString(payload.message).trim();
  if (message) return message;
  return asString(payload.detail).trim();
}

/** 相对媒体路径 -> 绝对地址；已是 http(s) 的原样返回。 */
export function absoluteMediaUrl(raw: unknown, base: string): string {
  const value = asString(raw).trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  const root = base.replace(/\/+$/, "");
  if (!root) return value;
  return `${root}/${value.replace(/^\/+/, "")}`;
}

function readMedia(raw: unknown, base: string): MediaItem[] {
  if (!Array.isArray(raw)) return [];
  const items: MediaItem[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const rawType = asString(entry.type).trim().toLowerCase();
    const type: MediaItem["type"] = rawType === "video" || rawType === "gif" ? rawType : "photo";
    const src = absoluteMediaUrl(entry.src, base);
    const poster = absoluteMediaUrl(entry.poster, base);
    if (type === "photo" && !src) continue;
    if (type !== "photo" && !src && !poster) continue;
    items.push({
      type,
      src,
      poster,
      width: toDimension(entry.width),
      height: toDimension(entry.height),
      durationMs: toDimension(entry.durationMs)
    });
  }
  return items;
}

function videoMeta(item: MediaItem, id: string): PostVideo {
  return {
    id,
    cover: item.poster,
    width: item.width,
    height: item.height,
    url: item.src,
    duration: item.durationMs === null ? null : Math.round(item.durationMs / 1000)
  };
}

function authorOf(tweet: Record<string, unknown>): string {
  const author = isRecord(tweet.author) ? tweet.author : {};
  const name = asString(author.name).trim();
  if (name) return name;
  const screenName = asString(author.screenName).trim();
  return screenName ? `@${screenName}` : "";
}

/**
 * 作者档案（v1.8）：tweet.author.{name,screenName,avatar}。
 * X-Proxy 的 tweet.author 没有数字 uid（不编造），也没有简介与认证文案；
 * avatar 是 X-Proxy 的 /media/* 相对路径，用 absoluteMediaUrl 拼成绝对地址。
 */
function authorInfoOf(tweet: Record<string, unknown>, base: string): AuthorInfo | null {
  const author = isRecord(tweet.author) ? tweet.author : null;
  if (!author) return null;
  return toAuthorInfo({
    nickname: authorOf(tweet),
    avatar: absoluteMediaUrl(author.avatar, base)
  });
}

function screenNameOf(tweet: Record<string, unknown>): string {
  const author = isRecord(tweet.author) ? tweet.author : {};
  const screenName = asString(author.screenName).trim();
  return screenName ? `@${screenName}` : "";
}

function postUrlOf(tweet: Record<string, unknown>, id: string): string {
  const url = asString(tweet.url).trim();
  if (url) return url;
  const screenName = screenNameOf(tweet).replace(/^@/, "");
  return screenName ? `https://x.com/${screenName}/status/${id}` : `https://x.com/i/web/status/${id}`;
}

function createdAtSeconds(tweet: Record<string, unknown>): number {
  const parsed = Date.parse(asString(tweet.createdAt));
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
}

function statsOf(tweet: Record<string, unknown>): PostStats {
  const stats = isRecord(tweet.stats) ? tweet.stats : {};
  return {
    likes: asNumber(stats.likes, 0),
    comments: asNumber(stats.replies, 0),
    views: parseViews(stats.views)
  };
}

/** views 可能是 "64.6K" / "1.2M" / "1,234" 这类字符串。 */
export function parseViews(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value));
  if (typeof value !== "string") return 0;
  const text = value.trim().replace(/[,\s]/g, "");
  if (!text) return 0;
  const matched = /^([0-9]+(?:\.[0-9]+)?)([kmb])?$/i.exec(text);
  if (!matched) return 0;
  const amount = Number(matched[1]);
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  const suffix = (matched[2] ?? "").toUpperCase();
  const multiplier = suffix === "K" ? 1_000 : suffix === "M" ? 1_000_000 : suffix === "B" ? 1_000_000_000 : 1;
  return Math.round(amount * multiplier);
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–"
};

/** 标题里的 HTML 实体解码（&amp; / &#39; / &#x27; 等）。 */
export function decodeHtmlEntities(raw: string): string {
  return raw.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
      return match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** 标题 = 正文第一行（去空白、实体解码）；为空则用 @screenName。 */
function tweetTitle(rawText: string, tweet: Record<string, unknown>): string {
  const decoded = decodeHtmlEntities(rawText).replace(/\r\n?/g, "\n");
  const line = decoded
    .split("\n")
    .map((item) => item.trim())
    .find((item) => item !== "");
  if (line) return line.replace(/\s+/g, " ");
  return screenNameOf(tweet);
}

export function xProvider(options: XOptions = {}): Provider {
  return new XProvider(options);
}
