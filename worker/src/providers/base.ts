/**
 * Provider 协议（三源统一抽象）。
 * kind/source 在协议层归一化为 latest | hot | daily | weekly | monthly | curated | search | topic | cos。
 */

// 二步筛选共享工具（实现见 lib/keywords.ts；此处 re-export，provider 与测试可统一从 base 取）。
export {
  filterPostsByKeywords,
  joinQuery,
  matchesKeywords,
  normalizeKeywords
} from "../lib/keywords";

export type SourceId =
  | "hot"
  | "latest"
  | "daily"
  | "weekly"
  | "monthly"
  | "curated"
  | "search"
  | "topic"
  | "cos";

export const SOURCE_LABELS: Record<SourceId, string> = {
  hot: "热门",
  latest: "最新",
  daily: "日榜",
  weekly: "周榜",
  monthly: "月榜",
  curated: "精品",
  search: "搜索",
  // HoYoLAB：话题精选（Cos 话题）与固定关键词 Cos 搜索
  topic: "Cos 话题",
  cos: "Cos 搜索"
};

export function sourceLabel(id: string): string {
  return SOURCE_LABELS[id as SourceId] ?? id;
}

export interface SourceDescriptor {
  id: SourceId;
  label: string;
}

export interface GameDescriptor {
  /** 规范名，同时作为对外 id。 */
  id: string;
  name: string;
  aliases: string[];
  sources: SourceDescriptor[];
}

export interface ImageRef {
  url: string;
  width: number | null;
  height: number | null;
}

/** 视频元信息（列表里的视频帖只有封面与 id，直链只在单帖详情里解析）。 */
export interface FeedVideo {
  id: string;
  cover: string;
  width: number | null;
  height: number | null;
}

/** 详情里的视频块：url 为空串表示上游暂未解析出可播放直链。 */
export interface PostVideo extends FeedVideo {
  url: string;
  duration: number | null;
}

export interface FeedPost {
  post_id: string;
  provider: string;
  post_url: string;
  title: string;
  author: string;
  /** 秒级 Unix 时间戳。 */
  created_at: number;
  cover: string;
  images: ImageRef[];
  image_count: number;
  /** 上游帖子类型：0 = 图文，2 = 视频（缺省按 0 处理）。 */
  post_type?: number;
  /** 视频帖的元信息；非视频帖为 null。 */
  video?: FeedVideo | null;
  /** 帖子标签 / 话题 / hashtag（二步筛选用；无则空数组）。 */
  tags: string[];
  /** 正文纯文本（二步筛选用；无则空串）。 */
  text: string;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; url: string; width: number | null; height: number | null }
  | {
      type: "video";
      url: string;
      cover: string;
      width: number | null;
      height: number | null;
      duration: number | null;
    };

export interface PostStats {
  likes: number;
  comments: number;
  views: number;
}

export interface PostDetail {
  post_id: string;
  provider: string;
  post_url: string;
  title: string;
  author: string;
  created_at: number;
  content: ContentBlock[];
  images: ImageRef[];
  stats: PostStats;
  /** 视频帖的播放信息；非视频帖为 null。 */
  video?: PostVideo | null;
  /** 帖子标签 / 话题 / hashtag（与 feed 的 tags 同源；无则空数组）。 */
  tags: string[];
}

export interface FeedQuery {
  game: GameDescriptor;
  source: string;
  keyword: string;
  cursor: string | null;
  /**
   * 二步筛选关键词（已归一化；无则省略/空数组）。
   * 各 provider 会把它拼进上游搜索关键词，并在返回前做 AND 校验。
   */
  keywords?: string[];
}

export interface FeedPage {
  posts: FeedPost[];
  next_cursor: string | null;
  has_more: boolean;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ProviderContext {
  fetch: FetchLike;
  timeoutMs: number;
  now?: () => number;
}

export interface Provider {
  id: string;
  name: string;
  games: GameDescriptor[];
  /** 图片域名白名单（文档/管理用；实际校验见 lib/images.ts）。 */
  imageHosts: string[];
  fetchFeed(context: ProviderContext, query: FeedQuery): Promise<FeedPage>;
  fetchPost(context: ProviderContext, postId: string): Promise<PostDetail | null>;
}

// ---------------------------------------------------------------------------
// 解析小工具
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/**
 * 上游布尔字段归一化：true / 1 / "1" / "true" 视为真，其余（含 0 / "0" / false）视为假。
 * 各站上游对 hasNext / hasMore 这类字段并不统一（库街区实测返回数字 1），
 * 直接写 === true 会把"还有下一页"误判成到底。
 */
export function asBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "1" || normalized === "true" || normalized === "yes";
  }
  return false;
}

export function toDimension(value: unknown): number | null {
  const parsed = asNumber(value, 0);
  return parsed > 0 ? Math.trunc(parsed) : null;
}

export function isHttpsUrl(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("https://");
}

/**
 * 把上游两种形态（纯 URL 数组 / {url,width,height} 对象数组）归一化为 ImageRef[]。
 * 只保留 https 地址并按 URL 去重；尺寸缺失时为 null。
 */
export function toImageRefs(urls: unknown, details?: unknown): ImageRef[] {
  const dims = new Map<string, { width: number | null; height: number | null }>();
  if (Array.isArray(details)) {
    for (const item of details) {
      if (!isRecord(item) || !isHttpsUrl(item.url)) continue;
      dims.set(item.url, {
        width: toDimension(item.width ?? item.imgWidth),
        height: toDimension(item.height ?? item.imgHeight)
      });
    }
  }

  const result: ImageRef[] = [];
  const seen = new Set<string>();

  const push = (url: unknown, width?: unknown, height?: unknown): void => {
    if (!isHttpsUrl(url) || seen.has(url)) return;
    seen.add(url);
    const size = dims.get(url);
    result.push({
      url,
      width: toDimension(width) ?? size?.width ?? null,
      height: toDimension(height) ?? size?.height ?? null
    });
  };

  if (Array.isArray(urls)) {
    for (const item of urls) {
      if (isRecord(item)) push(item.url, item.width ?? item.imgWidth, item.height ?? item.imgHeight);
      else push(item);
    }
  }
  if (Array.isArray(details)) {
    for (const item of details) {
      if (isRecord(item)) push(item.url);
    }
  }
  return result;
}

/**
 * 从上游记录（含 topics 数组）中取第一个非空 topics[].name。
 * 米游社 / HoYoLAB 的 topics 可能挂在列表项外层或 post 内层，按传入顺序兜底。
 */
export function extractTopicNames(...records: unknown[]): string[] {
  for (const record of records) {
    if (!isRecord(record)) continue;
    const topics = record.topics;
    if (!Array.isArray(topics)) continue;
    const names: string[] = [];
    const seen = new Set<string>();
    for (const topic of topics) {
      if (!isRecord(topic)) continue;
      const name = asString(topic.name).trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
    if (names.length > 0) return names;
  }
  return [];
}

/**
 * 从上游记录（含 tags 数组）中取第一个非空 tags[].name（也兼容纯字符串数组）。
 * 森空岛的标签挂在列表项外层或 item 内层，按传入顺序兜底。
 */
export function extractTagNames(...records: unknown[]): string[] {
  for (const record of records) {
    if (!isRecord(record)) continue;
    const tags = record.tags;
    if (!Array.isArray(tags)) continue;
    const names: string[] = [];
    const seen = new Set<string>();
    for (const tag of tags) {
      const name = isRecord(tag) ? asString(tag.name).trim() : typeof tag === "string" ? tag.trim() : "";
      if (name && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
    if (names.length > 0) return names;
  }
  return [];
}

/** 按名称/别名解析游戏（大小写不敏感）。 */
export function resolveGame(provider: Provider, name: string | null | undefined): GameDescriptor | null {
  if (!name) return null;
  const needle = name.trim().toLowerCase();
  if (!needle) return null;
  for (const game of provider.games) {
    if (game.id.toLowerCase() === needle || game.name.toLowerCase() === needle) return game;
    if (game.aliases.some((alias) => alias.toLowerCase() === needle)) return game;
  }
  return null;
}

/** 该游戏是否支持某 source。 */
export function gameSupportsSource(game: GameDescriptor, source: string | null | undefined): boolean {
  if (!source) return false;
  return game.sources.some((item) => item.id === source);
}

/** 构造统一游标（数字游标安全 + 字符串原样）。 */
export function stringifyCursor(value: unknown): string | null {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }
  return null;
}
