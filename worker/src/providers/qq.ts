/**
 * QQ 频道 provider（pd.qq.com 公开 gotrpc 接口）。
 *   - 列表 GetChannelTimelineFeeds（sortOption 0 热门 / 1 最新）
 *   - 详情 GetFeedDetail（feed 结构与列表项一致）
 * 免登录：固定公开游客 Cookie + x-oidb 头；不提供 search 来源。
 */

import { UpstreamError } from "../lib/errors";
import { readJsonSafe, timeoutSignal } from "../lib/http";
import {
  asBoolean,
  asNumber,
  asString,
  filterPostsByKeywords,
  gameSupportsSource,
  isRecord,
  normalizeKeywords,
  toAuthorInfo,
  toDimension,
  type AuthorInfo,
  type ContentBlock,
  type FeedPage,
  type FeedPost,
  type FeedQuery,
  type FeedVideo,
  type GameDescriptor,
  type ImageRef,
  type PostDetail,
  type PostVideo,
  type Provider,
  type ProviderContext,
  type SourceDescriptor
} from "./base";

const RPC_BASE = "https://pd.qq.com/qunng/guild/gotrpc/noauth/trpc.qchannel.commreader.ComReader";
const TIMELINE_URL = `${RPC_BASE}/GetChannelTimelineFeeds?bkn&_v=1.0.1`;
const DETAIL_URL = `${RPC_BASE}/GetFeedDetail?bkn&_v=1.0.1`;

const OIDB_TIMELINE = JSON.stringify({ uint32_command: "0x10f2", uint32_service_type: 11 });
const OIDB_DETAIL = JSON.stringify({ uint32_command: "0x10f4", uint32_service_type: 14 });

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const SOURCES: SourceDescriptor[] = [
  { id: "hot", label: "热门" },
  { id: "latest", label: "最新" }
];

export interface QqGame extends GameDescriptor {
  slug: string;
  guildId: string;
  channelId: string;
}

export const QQ_GAMES: QqGame[] = [
  {
    id: "原神",
    name: "原神",
    aliases: ["ys"],
    slug: "yuanshen",
    guildId: "89342641637123638",
    channelId: "639769143",
    sources: SOURCES
  },
  {
    id: "绝区零",
    name: "绝区零",
    aliases: ["zzz"],
    slug: "juequling",
    guildId: "648976054002844239",
    channelId: "659682811",
    sources: SOURCES
  },
  {
    id: "蔚蓝档案",
    name: "蔚蓝档案",
    aliases: ["碧蓝档案", "ba"],
    slug: "bluearchive",
    guildId: "588795364019942392",
    channelId: "652757409",
    sources: SOURCES
  },
  {
    id: "鸣潮",
    name: "鸣潮",
    aliases: ["ww"],
    slug: "175g18elhs",
    guildId: "23067561667544296",
    channelId: "41475461",
    sources: SOURCES
  }
];

const KNOWN_SLUGS = new Set(QQ_GAMES.map((game) => game.slug));

function buildHeaders(referer: string, oidb: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": USER_AGENT,
    Origin: "https://pd.qq.com",
    Referer: referer,
    "x-qq-client-appid": "537246381",
    "x-oidb": oidb,
    Cookie: "p_uin=o09000002; uin=o09000002; uuid=o09000002"
  };
}

function extractText(block: unknown): string {
  if (!isRecord(block) || !Array.isArray(block.contents)) return "";
  let out = "";
  for (const item of block.contents) {
    if (!isRecord(item) || !isRecord(item.text_content)) continue;
    out += asString(item.text_content.text);
  }
  return out;
}

function extractTags(feed: Record<string, unknown>): string[] {
  const topics = Array.isArray(feed.topic_contents) ? feed.topic_contents : [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const topic of topics) {
    if (!isRecord(topic)) continue;
    const name = asString(topic.topic_name).replace(/#/g, "").trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      tags.push(name);
    }
  }
  return tags;
}

function isAllowedImageHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "qpic.cn" || host.endsWith(".qpic.cn");
}

function normalizePicUrl(raw: unknown): string | null {
  const text = typeof raw === "string" ? raw : isRecord(raw) ? asString(raw.picUrl) : "";
  const value = text.trim();
  if (!value) return null;
  const url = value.includes("!/b=") ? value.replace("!/b=", "!/o=") : value;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !isAllowedImageHost(parsed.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

function extractImages(feed: Record<string, unknown>): ImageRef[] {
  const rawImages = Array.isArray(feed.images) ? feed.images : [];
  const images: ImageRef[] = [];
  const seen = new Set<string>();
  for (const item of rawImages) {
    if (!isRecord(item)) continue;
    const url = normalizePicUrl(item.picUrl);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    images.push({
      url,
      width: toDimension(item.width),
      height: toDimension(item.height)
    });
  }
  return images;
}

/** videos 上游可能返回数组、单个对象或按 key 索引的对象。 */
function extractFirstVideo(feed: Record<string, unknown>): Record<string, unknown> | null {
  const raw = feed.videos;
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (isRecord(raw)) {
    list = "fileId" in raw || "playUrl" in raw ? [raw] : Object.values(raw);
  }
  for (const entry of list) {
    if (isRecord(entry)) return entry;
  }
  return null;
}

function extractVideoParts(feed: Record<string, unknown>, postId: string): { video: FeedVideo; playUrl: string; duration: number | null } | null {
  const v = extractFirstVideo(feed);
  if (!v) return null;
  const coverRecord = isRecord(v.cover) ? v.cover : null;
  const feedCover = feed.cover;
  const cover =
    normalizePicUrl(coverRecord?.picUrl) ??
    normalizePicUrl(v.coverUrl) ??
    normalizePicUrl(feedCover) ??
    "";
  const rawDuration = Number(v.duration);
  const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration / 1000) : null;
  return {
    video: {
      id: asString(v.fileId) || postId,
      cover,
      width: toDimension(v.width) ?? (coverRecord ? toDimension(coverRecord.width) : null),
      height: toDimension(v.height) ?? (coverRecord ? toDimension(coverRecord.height) : null)
    },
    playUrl: asString(v.playUrl),
    duration
  };
}

function resolveSlug(feed: Record<string, unknown>, fallbackSlug: string): string {
  const channelInfo = isRecord(feed.channelInfo) ? feed.channelInfo : null;
  const guildNumber = channelInfo ? asString(channelInfo.guild_number) : "";
  return KNOWN_SLUGS.has(guildNumber) ? guildNumber : fallbackSlug;
}

function postUrl(slug: string, postId: string): string {
  return `https://pd.qq.com/g/${slug}/post/${postId}`;
}

export class QqProvider implements Provider {
  readonly id = "qq";
  readonly name = "QQ 频道";
  readonly games: GameDescriptor[] = QQ_GAMES;
  // 发帖人头像（author_info.avatar）另有两个主机：thirdqq.qlogo.cn 与 qqchannel-profile-*.file.myqcloud.com
  // （见 lib/images.ts 的 qq 分组白名单）
  readonly imageHosts = [
    "channel.qpic.cn",
    "channelr.photo.store.qq.com",
    "thirdqq.qlogo.cn",
    "qqchannel-profile-1251316161.file.myqcloud.com",
    "*.qpic.cn"
  ];

  async fetchFeed(context: ProviderContext, query: FeedQuery): Promise<FeedPage> {
    const game = this.resolveGameConfig(query.game);
    if (!gameSupportsSource(game, query.source)) {
      throw new UpstreamError(`QQ 频道不支持该来源：${query.source}`, this.id);
    }
    const data = await this.postRpc(
      context,
      TIMELINE_URL,
      {
        count: 10,
        from: 7,
        guild_number: game.slug,
        channelSign: { guild_id: game.guildId, channel_id: game.channelId },
        feedAttchInfo: query.cursor ?? "",
        sortOption: query.source === "hot" ? 0 : 1,
        need_top_info: true,
        render_sticker: true
      },
      `https://pd.qq.com/g/${game.slug}?subc=${game.channelId}&type=7`,
      OIDB_TIMELINE,
      false
    );

    const rawList = isRecord(data) && Array.isArray(data.vecFeed) ? data.vecFeed : [];
    const posts: FeedPost[] = [];
    for (const item of rawList) {
      if (isRecord(item) && asBoolean(item.is_deleted)) continue;
      const post = this.normalizePost(item, game.slug);
      if (post) posts.push(post);
    }

    const nextRaw = isRecord(data) ? data.feedAttchInfo : undefined;
    const next = typeof nextRaw === "string" ? nextRaw : "";
    const isFinish = isRecord(data) ? asNumber(data.isFinish, 0) : 0;
    const hasMore = posts.length > 0 && isFinish !== 1 && Boolean(next);
    const keywords = normalizeKeywords(query.keywords);
    return {
      posts: filterPostsByKeywords(posts, keywords),
      next_cursor: next || null,
      has_more: hasMore
    };
  }

  async fetchPost(context: ProviderContext, postId: string): Promise<PostDetail | null> {
    const defaultGame = QQ_GAMES[0]!;
    const data = await this.postRpc(
      context,
      DETAIL_URL,
      { feedId: postId, from: 2, detail_type: 1, content_type: 2 },
      `https://pd.qq.com/g/${defaultGame.slug}?subc=${defaultGame.channelId}&type=7`,
      OIDB_DETAIL,
      true
    );
    if (!data || !isRecord(data.feed)) return null;
    const feed = data.feed;
    if (asBoolean(feed.is_deleted) || !asString(feed.id)) return null;
    return this.normalizeDetail(feed, postId);
  }

  private resolveGameConfig(game: GameDescriptor): QqGame {
    const found = QQ_GAMES.find((item) => item.id === game.id || item.slug === (game as Partial<QqGame>).slug);
    return found ?? (game as QqGame);
  }

  private normalizePost(item: unknown, fallbackSlug: string): FeedPost | null {
    if (!isRecord(item)) return null;
    const id = asString(item.id) || (typeof item.id === "number" ? String(item.id) : "");
    if (!id) return null;
    const text = extractText(item.contents);
    const rawTitle = extractText(item.title).trim();
    const title =
      rawTitle && rawTitle !== "分享图片"
        ? rawTitle
        : text.trim().slice(0, 40) || "QQ 频道帖子";
    let images = extractImages(item);
    const videoParts = extractVideoParts(item, id);
    let video: FeedVideo | null = null;
    if (videoParts) {
      const cover = videoParts.video.cover || images[0]?.url || "";
      const width = videoParts.video.width ?? images[0]?.width ?? null;
      const height = videoParts.video.height ?? images[0]?.height ?? null;
      if (images.length === 0 && cover) {
        images = [{ url: cover, width, height }];
      }
      video = { id: videoParts.video.id, cover, width, height };
    }
    const poster = isRecord(item.poster) ? item.poster : null;
    const authorInfo = authorInfoOf(poster);
    const slug = resolveSlug(item, fallbackSlug);
    return {
      post_id: id,
      provider: this.id,
      post_url: postUrl(slug, id),
      title,
      author: poster ? asString(poster.nick) : "",
      created_at: asNumber(item.createTime, 0),
      cover: images[0]?.url ?? video?.cover ?? "",
      images,
      image_count: images.length,
      post_type: video ? 2 : 0,
      video,
      tags: extractTags(item),
      ...(authorInfo ? { author_info: authorInfo } : {}),
      text
    };
  }

  private normalizeDetail(feed: Record<string, unknown>, fallbackId: string): PostDetail {
    const id = asString(feed.id) || fallbackId;
    const text = extractText(feed.contents);
    const rawTitle = extractText(feed.title).trim();
    const title =
      rawTitle && rawTitle !== "分享图片"
        ? rawTitle
        : text.trim().slice(0, 40) || "QQ 频道帖子";
    let images = extractImages(feed);
    const videoParts = extractVideoParts(feed, id);
    if (videoParts && images.length === 0 && videoParts.video.cover) {
      images = [{ url: videoParts.video.cover, width: videoParts.video.width, height: videoParts.video.height }];
    }
    const blocks: ContentBlock[] = [];
    if (text.trim()) blocks.push({ type: "text", text });
    for (const image of images) {
      blocks.push({ type: "image", url: image.url, width: image.width, height: image.height });
    }

    let video: PostVideo | null = null;
    if (videoParts) {
      video = {
        id: videoParts.video.id,
        cover: videoParts.video.cover || images[0]?.url || "",
        width: videoParts.video.width ?? images[0]?.width ?? null,
        height: videoParts.video.height ?? images[0]?.height ?? null,
        url: videoParts.playUrl,
        duration: videoParts.duration
      };
      blocks.push({
        type: "video",
        url: video.url,
        cover: video.cover,
        width: video.width,
        height: video.height,
        duration: video.duration
      });
    }

    const poster = isRecord(feed.poster) ? feed.poster : null;
    const authorInfo = authorInfoOf(poster);
    const totalLike = feed.total_like;
    const likes = isRecord(totalLike)
      ? asNumber(totalLike.like_count, 0)
      : asNumber(totalLike ?? feed.likeCount ?? feed.like_count, 0);
    const visitorInfo = isRecord(feed.visitorInfo) ? feed.visitorInfo : null;
    const views = visitorInfo
      ? asNumber(visitorInfo.viewCount ?? visitorInfo.view_count, 0)
      : asNumber(feed.viewCount ?? feed.view_count, 0);
    const slug = resolveSlug(feed, QQ_GAMES[0]!.slug);

    return {
      post_id: id,
      provider: this.id,
      post_url: postUrl(slug, id),
      title,
      author: poster ? asString(poster.nick) : "",
      created_at: asNumber(feed.createTime, 0),
      content: blocks,
      images,
      stats: {
        likes,
        comments: asNumber(feed.commentCount ?? feed.comment_count, 0),
        views
      },
      ...(authorInfo ? { author_info: authorInfo } : {}),
      video,
      tags: extractTags(feed)
    };
  }

  /**
   * 请求 gotrpc JSON 接口；网络错误 / 超时 / HTTP 非 200 / 非 JSON（EdgeOne 挑战）最多重试 1 次。
   * 详情 retcode=10000 或其它非 0 业务码返回 null（映射 404）。
   */
  private async postRpc(
    context: ProviderContext,
    url: string,
    body: Record<string, unknown>,
    referer: string,
    oidb: string,
    allowNotFound: boolean
  ): Promise<Record<string, unknown> | null> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let response: Response;
      try {
        response = await context.fetch(url, {
          method: "POST",
          headers: buildHeaders(referer, oidb),
          body: JSON.stringify(body),
          redirect: "manual",
          signal: timeoutSignal(context.timeoutMs)
        });
      } catch (error) {
        lastError = error;
        continue;
      }
      if (response.status !== 200) {
        lastError = new Error(`HTTP ${response.status}`);
        continue;
      }
      const payload = await readJsonSafe(response);
      if (!isRecord(payload)) {
        lastError = new Error("non-JSON response");
        continue;
      }
      const retcode = asNumber(payload.retcode, -1);
      if (retcode === 0) {
        return isRecord(payload.data) ? payload.data : {};
      }
      if (allowNotFound) return null;
      throw new UpstreamError(`QQ 频道上游错误（retcode=${retcode}）`, this.id);
    }
    throw new UpstreamError("QQ 频道上游请求失败或触发安全校验", this.id, lastError);
  }
}


/**
 * 作者档案（v1.8）：poster.{nick,id,icon.iconUrl}。
 * QQ 频道只有这三项：没有简介、认证标签与等级（poster.icon 里 iconUrl140/640 线上多为 null，回退）。
 */
function authorInfoOf(poster: Record<string, unknown> | null): AuthorInfo | null {
  if (!poster) return null;
  const icon = isRecord(poster.icon) ? poster.icon : {};
  return toAuthorInfo({
    uid: poster.id,
    nickname: poster.nick,
    avatar: icon.iconUrl ?? icon.iconUrl640 ?? icon.iconUrl140
  });
}

