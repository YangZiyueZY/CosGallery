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

/** 分区 / 频道枚举项（G-01，B 档兼容加字段）：/api/meta 的 channels 数组元素。 */
export interface ChannelDescriptor {
  /** 分区 / 频道 id（米游社为 forum id；数字型原样保留）。 */
  id: string | number;
  /** 展示名（与 name 同值；前端取 label ?? name ?? id）。 */
  label: string;
  /** 展示名。 */
  name: string;
}

/** 根级 channels 额外带 provider / game 归属（games[].channels 里没有这两个字段）。 */
export interface RootChannelDescriptor extends ChannelDescriptor {
  provider: string;
  game: string;
}

/** 作者档案摘要（author_info；缺失 = 未知，不要当成空字符串）。 */
export interface AuthorInfo {
  uid?: string | number | null;
  nickname?: string | null;
  avatar?: string | null;
  introduce?: string | null;
  certification?: string | null;
  level?: number | null;
}

/** 版权 / 转载授权标记（copyright）；republish_authorization=1 表示禁止转载。 */
export interface PostCopyright {
  is_original?: boolean | null;
  republish_authorization?: number | null;
}

/** feed 帖子的互动统计（stats）：只给拿到的项，缺项不当 0。 */
export interface FeedStats {
  likes?: number | null;
  bookmarks?: number | null;
  comments?: number | null;
  views?: number | null;
}

/** 帖子所属分区（forum）。 */
export interface PostForum {
  id?: string | number | null;
  name?: string | null;
}

export interface GameDescriptor {
  /** 规范名，同时作为对外 id。 */
  id: string;
  name: string;
  aliases: string[];
  sources: SourceDescriptor[];
  /** 该游戏下的分区 / 频道枚举（B 档兼容加字段，/api/meta 的 games[].channels）；无则省略。 */
  channels?: ChannelDescriptor[];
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
  /** 作者档案摘要（B 档兼容加字段；拿不到档案字段时不出现）。 */
  author_info?: AuthorInfo;
  /** 版权 / 转载授权标记（B 档兼容加字段；缺失 = 授权未知）。 */
  copyright?: PostCopyright;
  /** AI 创作标记（只有 true 才判定为 AI；缺失 / null = 未知）。 */
  is_ai?: boolean;
  /** 互动统计（B 档兼容加字段；缺项不要当 0）。 */
  stats?: FeedStats;
  /** 所属分区（B 档兼容加字段；缺失时不展示分区）。 */
  forum?: PostForum;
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
  /** 收藏数（B 档兼容加字段；拿不到收藏数时不出现）。 */
  bookmarks?: number | null;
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
  /** 作者档案摘要（B 档兼容加字段；拿不到档案字段时不出现）。 */
  author_info?: AuthorInfo;
  /** 版权 / 转载授权标记（B 档兼容加字段；缺失 = 授权未知）。 */
  copyright?: PostCopyright;
  /** AI 创作标记（只有 true 才判定为 AI；缺失 / null = 未知）。 */
  is_ai?: boolean;
  /** 所属分区（B 档兼容加字段；缺失时不展示分区）。 */
  forum?: PostForum;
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

// ---------------------------------------------------------------------------
// B 档「兼容加字段」构造小工具（G-01 / G-05 / G-06 / G-08 / G-09）
// 约定：全部可选；拿不到字段时返回 null，调用方不写入该键（缺失 = 未知）。
// ---------------------------------------------------------------------------

function optionalText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function optionalBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value !== 0 : null;
  if (typeof value === "string") {
    const raw = value.trim().toLowerCase();
    if (raw === "1" || raw === "true" || raw === "yes") return true;
    if (raw === "0" || raw === "false" || raw === "no") return false;
  }
  return null;
}

function optionalInt(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
  }
  return null;
}

/** 米游社 ai_content_type → is_ai：缺失/空串 = 未知（null）；NONE = false；其它非空值 = true。 */
export function aiFlagOf(value: unknown): boolean | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  return raw.toUpperCase() !== "AI_CONTENT_TYPE_NONE";
}

/**
 * 构造作者档案摘要：只有拿到「昵称之外」的档案字段（uid / avatar / introduce /
 * certification / level 任一）才返回对象；单有昵称时返回 null（昵称始终在 author 里）。
 */
export function toAuthorInfo(fields: {
  uid?: unknown;
  nickname?: unknown;
  avatar?: unknown;
  introduce?: unknown;
  certification?: unknown;
  level?: unknown;
}): AuthorInfo | null {
  const info: AuthorInfo = {};
  const uid = optionalText(fields.uid);
  if (uid) info.uid = uid;
  const avatar = optionalText(fields.avatar);
  if (avatar) info.avatar = avatar;
  const introduce = optionalText(fields.introduce);
  if (introduce) info.introduce = introduce;
  const certification = optionalText(fields.certification);
  if (certification) info.certification = certification;
  const level = optionalInt(fields.level);
  if (level !== null) info.level = level;
  if (Object.keys(info).length === 0) return null;
  const nickname = optionalText(fields.nickname);
  if (nickname) info.nickname = nickname;
  return info;
}

/** 构造版权 / 转载授权标记：is_original 归一化为布尔，republish_authorization 保留整数。 */
export function toCopyright(fields: {
  is_original?: unknown;
  republish_authorization?: unknown;
}): PostCopyright | null {
  const data: PostCopyright = {};
  const original = optionalBoolean(fields.is_original);
  if (original !== null) data.is_original = original;
  const authorization = optionalInt(fields.republish_authorization);
  if (authorization !== null) data.republish_authorization = authorization;
  return Object.keys(data).length > 0 ? data : null;
}

/** 构造分区对象：{id, name}，缺哪项就不给哪项。 */
export function toForum(fields: { id?: unknown; name?: unknown }): PostForum | null {
  const data: PostForum = {};
  const rawId = optionalText(fields.id);
  if (rawId) {
    data.id = /^[0-9]+$/.test(rawId) && Number.isSafeInteger(Number(rawId)) ? Number(rawId) : rawId;
  }
  const name = optionalText(fields.name);
  if (name) data.name = name;
  return Object.keys(data).length > 0 ? data : null;
}

/** 构造 feed 帖子的互动统计：只给拿到的项，缺项不补 0。 */
export function toFeedStats(fields: {
  likes?: unknown;
  bookmarks?: unknown;
  comments?: unknown;
  views?: unknown;
}): FeedStats | null {
  const data: FeedStats = {};
  for (const key of ["likes", "bookmarks", "comments", "views"] as const) {
    const value = optionalInt(fields[key]);
    if (value !== null) data[key] = value;
  }
  return Object.keys(data).length > 0 ? data : null;
}
