/**
 * 库街区 provider（api.kurobbs.com，鸣潮）。
 * 配方见 REFORM-PLAN 附录 D（已实测）：
 *   - devCode 必须驼峰，与 distinct_id 同值，32 位随机串，服务端接受任意值
 *   - source=h5、version=4.0.0、token 空串、channelId=10
 *   - 列表 POST /forum/list（searchType=3 最新 / 1 推荐）
 *   - 详情 POST /forum/getPostDetail
 * 图片 CDN 带 ACAO:*，前端可直接 blob 下载。
 */

import { UpstreamError, badRequest } from "../lib/errors";
import { randomAlnum } from "../lib/http";
import { timeoutSignal } from "../lib/http";
import { filterPostsByKeywords, joinQuery, normalizeKeywords } from "../lib/keywords";
import { log } from "../lib/log";
import type { StringCache } from "../lib/stringcache";
import { MemoryStringCache } from "../lib/stringcache";
import { toUnixSeconds } from "../lib/time";
import {
  asBoolean,
  asNumber,
  asString,
  gameSupportsSource,
  isRecord,
  toAuthorInfo,
  toImageRefs,
  type AuthorInfo,
  type ContentBlock,
  type FeedPage,
  type FeedPost,
  type FeedQuery,
  type GameDescriptor,
  type GameDescriptor as Game,
  type ImageRef,
  type PostDetail,
  type PostVideo,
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

const SEARCH_PATH = "/forum/search/v2/post";
/** 列表来源带 keywords 时回退搜索的固定基础词。 */
const COS_KEYWORD = "cosplay";
const SOURCES: SourceDescriptor[] = [
  { id: "hot", label: "热门" },
  { id: "latest", label: "最新" },
  { id: "search", label: "搜索" }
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

  private async resetDeviceCode(): Promise<void> {
    this.memoDeviceCode = "";
    if (this.store.delete) await this.store.delete(DEVICE_KEY);
    else await this.store.set(DEVICE_KEY, "", 0);
  }

  async fetchFeed(context: ProviderContext, query: FeedQuery): Promise<FeedPage> {
    const game = query.game as KuroGame;
    if (!gameSupportsSource(game, query.source)) {
      throw new UpstreamError(`库街区不支持该来源：${query.source}`, this.id);
    }
    const pageIndex = parsePageIndex(query.cursor);
    // 二步筛选：source=search 用「用户搜索词 + keywords」；其它来源带 keywords 时改走
    // /forum/search/v2/post（基础词 cosplay + keywords），分页/游标沿用搜索接口的 pageIndex。
    const keywords = normalizeKeywords(query.keywords);
    const isSearchSource = query.source === "search";
    const useSearch = isSearchSource || keywords.length > 0;
    let data: Record<string, unknown>;
    if (useSearch) {
      const base = isSearchSource ? query.keyword.trim() : COS_KEYWORD;
      if (!base) throw new UpstreamError("请指定搜索内容", this.id);
      const keyword = keywords.length > 0 ? joinQuery(base, keywords) : base;
      const form = new URLSearchParams({
        keyword,
        gameId: String(game.gameId),
        forumId: String(game.forumId),
        pageSize: String(PAGE_SIZE),
        pageIndex: String(pageIndex)
      });
      data = await this.postForm(context, SEARCH_PATH, form);
    } else {
      const form = new URLSearchParams({
        gameId: String(game.gameId),
        forumId: String(game.forumId),
        searchType: String(SEARCH_TYPES[query.source] ?? 3),
        pageIndex: String(pageIndex),
        pageSize: String(PAGE_SIZE)
      });
      data = await this.postForm(context, "/forum/list", form);
    }

    const rawList = Array.isArray(data.postList) ? data.postList : [];
    const mapped = rawList
      .map((item) => this.normalizePost(item, game))
      .filter((post): post is FeedPost => post !== null);
    // 无图帖不进画廊（视频帖有封面兜底，不受影响）；feed 与 search 口径一致。
    const posts = mapped.filter((post) => post.images.length > 0);

    // 上游 hasNext 是 0/1 数字（不是布尔 true），必须宽松归一化，
    // 否则第一页之后就会被判成"没有下一页"，前端只能拿到 20 条。
    // 空列表也直接收尾，避免 hasNext 恒为 1 时无限翻页。
    // has_more 在 keywords 校验之前按原有逻辑计算：校验只丢帖子，不改游标、不额外翻页。
    const hasMore = posts.length > 0 && asBoolean(data.hasNext);
    return {
      posts: filterPostsByKeywords(posts, keywords),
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
      data = await this.postForm(context, "/forum/getPostDetail", form, false, true);
    } catch (error) {
      if (error instanceof UpstreamError && /不存在|已删除|nots*found/i.test(error.detail)) {
        return null;
      }
      throw error;
    }
    const detail = isRecord(data.postDetail) ? data.postDetail : null;
    if (!detail) return null;
    return this.normalizeDetail(context, detail, id);
  }

  // -------------------------------------------------------------------------
  // 内部
  // -------------------------------------------------------------------------

  private async postForm(
    context: ProviderContext,
    path: string,
    form: URLSearchParams,
    retried = false,
    allowNotFound = false
  ): Promise<Record<string, unknown>> {
    const headers = await this.buildHeaders();
    let response: Response;
    try {
      response = await context.fetch(`${BASE}${path}`, {
        method: "POST",
        headers,
        body: form.toString(),
        redirect: "manual",
        signal: timeoutSignal(context.timeoutMs)
      });
    } catch (error) {
      throw new UpstreamError("库街区请求失败，请稍后重试", this.id, error);
    }
    let payload: Record<string, unknown> = {};
    try {
      const parsed = (await response.json()) as unknown;
      payload = isRecord(parsed) ? parsed : {};
    } catch {}

    const code = asNumber(payload.code, -1);
    if (!retried && (response.status === 401 || response.status === 403 || code === 102 || code === 220)) {
      await this.resetDeviceCode();
      return this.postForm(context, path, form, true, allowNotFound);
    }
    const success = payload.success;
    const ok = (code === 200 || code === 0) && (success === undefined || success === true);
    if (allowNotFound && (code === 10000 || code === 404)) {
      throw new UpstreamError("库街区帖子不存在或已删除", this.id);
    }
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
    let images = toImageRefs(rawImages, rawImages);
    // 上游 postType 取值不统一（正常帖可能是 1）；输出统一成 0 图文 / 2 视频。
    const rawPostType = asNumber(item.postType, 0);
    const videoId = asString(item.videoId);
    const isVideo = rawPostType === 2 || videoId !== "";
    // 视频帖 imgContent 恒为空，只有 coverImages；不补封面它们会从画廊里整帖消失。
    const covers = item.coverImages;
    const coverRefs = toImageRefs(covers, covers);
    if (images.length === 0 && isVideo && coverRefs.length > 0) {
      images = [coverRefs[0]!];
    }
    const cover = images[0]?.url ?? coverRefs[0]?.url ?? asString(item.postCover ?? "");
    // 没有 videoId 时无法生成可用的 video 元信息（post_type 仍按视频帖归一化为 2）。
    const video =
      isVideo && videoId !== ""
        ? {
            id: videoId,
            cover,
            width: asPositiveNumber(item.videoWidth) ?? images[0]?.width ?? null,
            height: asPositiveNumber(item.videoHeight) ?? images[0]?.height ?? null
          }
        : null;
    const author = asString(item.userName ?? (isRecord(item.user) ? item.user.userName : ""));
    const authorInfo = authorInfoOf(item);
    return {
      post_id: id,
      provider: this.id,
      post_url: POST_URL_TEMPLATE.replace("{slug}", game.slug).replace("{postId}", id),
      // 搜索结果标题带 <em> 高亮标签，统一清理所有 HTML 标签。
      title: stripHighlightTags(asString(item.postTitle ?? item.title ?? item.subject)).replace(/\s+/g, " ").trim(),
      author,
      created_at: toUnixSeconds(item.createShowTimestamp ?? item.createTimestamp ?? item.createTime),
      cover,
      images,
      image_count: images.length,
      post_type: isVideo ? 2 : 0,
      video,
      tags: kuroTags(item),
      text: stripHighlightTags(asString(item.postContent)).trim(),
      ...(authorInfo ? { author_info: authorInfo } : {})
    };
  }

  private async normalizeDetail(
    context: ProviderContext,
    detail: Record<string, unknown>,
    id: string
  ): Promise<PostDetail> {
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
        const text = stripHighlightTags(
          asString(entry.textContent ?? entry.content ?? entry.text)
        ).trim();
        if (text) blocks.push({ type: "text", text });
      }
    }

    const fallbackImages = post.imgContent ?? post.imageContent;
    const images = toImageRefs(imageUrls.length > 0 ? imageUrls : fallbackImages, fallbackImages);
    for (const image of images) {
      blocks.push({ type: "image", url: image.url, width: image.width, height: image.height });
    }

    const videoId = asString(detail.videoId ?? post.videoId);
    const video = videoId ? await this.resolveVideo(context, detail, post, images, videoId) : null;
    // 作者档案（v1.8）：详情里同义字段是 headCodeUrl / postUserId
    const authorInfo = authorInfoOf(post) ?? authorInfoOf(detail);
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
      post_url: POST_URL_TEMPLATE.replace("{slug}", "mc").replace("{postId}", id),
      title: stripHighlightTags(asString(post.postTitle ?? detail.postTitle ?? post.title)).replace(/\s+/g, " ").trim(),
      author: asString(post.userName ?? (isRecord(post.user) ? post.user.userName : "")),
      created_at: toUnixSeconds(post.createTimestamp ?? post.createShowTimestamp ?? post.createTime),
      content: blocks,
      images,
      stats: {
        likes: asNumber(post.likeCount ?? post.likeNum, 0),
        comments: asNumber(post.commentCount ?? post.commentNum, 0),
        views: asNumber(post.viewCount ?? post.viewNum, 0)
      },
      video,
      tags: kuroTags(post, detail),
      ...(authorInfo ? { author_info: authorInfo } : {})
    };
  }

  /**
   * 解析视频直链：refreshPlayCode 换 playAuth（内含 STS 凭证）→ 阿里云 VOD GetPlayInfo。
   * 任何一步失败都降级为「没有直链」，不影响详情本身返回。
   */
  private async resolveVideo(
    context: ProviderContext,
    detail: Record<string, unknown>,
    post: Record<string, unknown>,
    images: ImageRef[],
    videoId: string
  ): Promise<PostVideo> {
    const rawCovers = detail.coverImages ?? post.coverImages;
    const covers = toImageRefs(rawCovers, rawCovers);
    const fallbackCover = covers[0]?.url ?? images[0]?.url ?? "";
    const fallback: PostVideo = {
      id: videoId,
      cover: fallbackCover,
      width: asPositiveNumber(detail.videoWidth ?? post.videoWidth) ?? covers[0]?.width ?? null,
      height: asPositiveNumber(detail.videoHeight ?? post.videoHeight) ?? covers[0]?.height ?? null,
      url: "",
      duration: null
    };
    try {
      const auth = await this.postForm(
        context,
        "/forum/video/refreshPlayCode",
        new URLSearchParams({ videoId })
      );
      const playAuth = asString(auth.playAuth);
      if (!playAuth) return fallback;
      const info = parsePlayAuth(playAuth);
      if (!info) return fallback;
      const meta = isRecord(info.VideoMeta) ? info.VideoMeta : {};
      // 约两成视频只转码出了 HLS：mp4 取不到时再要 m3u8（前端用 hls.js 播）。
      const play =
        (await fetchAliyunPlayInfo(context, info, videoId, "mp4")) ??
        (await fetchAliyunPlayInfo(context, info, videoId, "hls"));
      if (!play) return fallback;
      return {
        id: videoId,
        cover: fallbackCover || asString(meta.CoverURL),
        width: play.width ?? fallback.width,
        height: play.height ?? fallback.height,
        url: play.url,
        duration: durationSeconds(play.duration ?? asPositiveNumber(meta.Duration))
      };
    } catch (error) {
      log.warn("kuro_video_play_url_failed", {
        videoId,
        error: error instanceof Error ? error.message : String(error)
      });
      return fallback;
    }
  }
}

/** playAuth：base64(JSON)，含 STS 凭证 / Region / PlayDomain / VideoMeta。 */
function parsePlayAuth(raw: string): Record<string, unknown> | null {
  try {
    const text = base64ToUtf8(raw);
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface PlayInfo {
  url: string;
  width: number | null;
  height: number | null;
  duration: number | null;
}

/** 用 playAuth 里的 STS 凭证签名调用阿里云 VOD GetPlayInfo（RPC 风格，HMAC-SHA1）。 */
async function fetchAliyunPlayInfo(
  context: ProviderContext,
  info: Record<string, unknown>,
  videoId: string,
  formats: "mp4" | "hls"
): Promise<PlayInfo | null> {
  const accessKeyId = asString(info.AccessKeyId);
  const accessKeySecret = asString(info.AccessKeySecret);
  const securityToken = asString(info.SecurityToken);
  if (!accessKeyId || !accessKeySecret || !securityToken) return null;
  const region = asString(info.Region) || "cn-shanghai";
  const params: Record<string, string> = {
    AccessKeyId: accessKeyId,
    Action: "GetPlayInfo",
    Format: "JSON",
    SignatureMethod: "HMAC-SHA1",
    SignatureNonce: crypto.randomUUID(),
    SignatureVersion: "1.0",
    Timestamp: utcTimestamp(context.now?.() ?? Date.now()),
    Version: "2017-03-21",
    VideoId: videoId,
    SecurityToken: securityToken,
    ResultType: "Multiple",
    Formats: formats,
    StreamType: "video"
  };
  const canonical = Object.keys(params)
    .sort()
    .map((key) => `${percentEncode(key)}=${percentEncode(params[key]!)}`)
    .join("&");
  const signature = await hmacSha1Base64(`${accessKeySecret}&`, `GET&%2F&${percentEncode(canonical)}`);
  const url = `https://vod.${region}.aliyuncs.com/?Signature=${percentEncode(signature)}&${canonical}`;
  let response: Response;
  try {
    response = await context.fetch(url, { signal: timeoutSignal(context.timeoutMs) });
  } catch {
    return null;
  }
  if (response.status !== 200) return null;
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  const list = isRecord(payload.PlayInfoList) ? payload.PlayInfoList.PlayInfo : null;
  const entries = Array.isArray(list) ? list : isRecord(list) ? [list] : [];
  const expected = formats === "hls" ? "m3u8" : "mp4";
  let best: PlayInfo | null = null;
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const format = asString(entry.Format).toLowerCase();
    const playUrl = asString(entry.PlayURL);
    if (!playUrl || (format && format !== expected)) continue;
    const width = asPositiveNumber(entry.Width);
    const height = asPositiveNumber(entry.Height);
    const duration = asPositiveNumber(entry.Duration);
    const candidate: PlayInfo = { url: playUrl, width, height, duration };
    if (!best || (candidate.width ?? 0) * (candidate.height ?? 0) > (best.width ?? 0) * (best.height ?? 0)) {
      best = candidate;
    }
  }
  return best;
}

/** RFC 3986 百分号编码（阿里云签名要求）。 */
function percentEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/** HMAC-SHA1 → base64（WebCrypto，Worker/Node 均可用）。 */
async function hmacSha1Base64(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return base64FromBytes(new Uint8Array(signature));
}

/** base64 -> 原始字节 -> UTF-8 文本（playAuth 里有中文标题）。 */
function base64ToUtf8(value: string): string {
  const normalized = value.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function base64FromBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** UTC ISO8601（阿里云 Timestamp 格式：2026-12-13T02:09:47Z）。 */
function utcTimestamp(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * 作者档案（v1.8）：userName / userId / userHeadUrl / userLevel。
 * 列表项用 userHeadUrl + userId，详情里同义字段是 headCodeUrl + postUserId；
 * 等级 0 表示未评级，不输出（与后端一致）。
 */
function authorInfoOf(source: unknown): AuthorInfo | null {
  if (!isRecord(source)) return null;
  const rawLevel = source.userLevel;
  let level: number | null = null;
  if (typeof rawLevel === "number" && Number.isFinite(rawLevel)) level = Math.trunc(rawLevel);
  else if (typeof rawLevel === "string" && /^[0-9]+$/.test(rawLevel.trim())) level = Number(rawLevel.trim());
  return toAuthorInfo({
    uid: source.userId ?? source.postUserId,
    nickname: source.userName,
    avatar: source.userHeadUrl ?? source.headCodeUrl,
    level: level !== null && level > 0 ? level : null
  });
}

function asPositiveNumber(value: unknown): number | null {
  const parsed = asNumber(value, 0);
  return parsed > 0 ? parsed : null;
}

/** 去掉上游搜索高亮等 HTML 标签并解码常见实体（<em>COS</em> -> COS）。 */
function stripHighlightTags(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

/** 库街区标签：topicList[].topicName（详情若带 topicList 同样适用）。 */
function kuroTags(...records: unknown[]): string[] {
  for (const record of records) {
    if (!isRecord(record)) continue;
    const list = Array.isArray(record.topicList) ? record.topicList : [];
    const names: string[] = [];
    const seen = new Set<string>();
    for (const entry of list) {
      if (!isRecord(entry)) continue;
      const name = asString(entry.topicName ?? entry.name).trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
    if (names.length > 0) return names;
  }
  return [];
}

/** 时长统一为整数秒（与 FastAPI 后端一致，避免两端小数口径不同）。 */
function durationSeconds(value: number | null): number | null {
  return value === null || !Number.isFinite(value) ? null : Math.round(value);
}

function parsePageIndex(cursor: string | null): number {
  if (!cursor) return 1;
  const text = cursor.trim();
  // 非法游标抛 400（不静默回退第 1 页、不计入上游健康失败）。
  if (!/^[1-9][0-9]*$/.test(text)) throw badRequest("翻页游标无效");
  const parsed = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(parsed)) throw badRequest("翻页游标无效");
  return parsed;
}

export function kuroProvider(options: KuroOptions = {}): Provider {
  return new KuroProvider(options);
}
