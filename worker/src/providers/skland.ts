/**
 * 森空岛 provider（zonai.skland.com，明日方舟 / 终末地）。
 * 配方见 REFORM-PLAN 附录 C（已实测）：
 *   1) GET /web/v1/auth/refresh 取游客 token（32 位 hex），缓存复用
 *   2) 每次请求签名：
 *        s = path + query + ts + json({platform:"3",timestamp:ts,dId:"",vName:"1.0.0"})
 *        sign = md5( hmac_sha256(token, s) )   # HMAC 取 hex，再 MD5
 *   3) 列表 GET /web/v2/home/index?gameId&cateId&sortType=<1=hot|2=latest>&pageSize<=10&listId&pageToken
 *   4) 详情 GET /web/v2/item?id=<id>
 */

import { UpstreamError } from "../lib/errors";
import { md5Hex } from "../lib/md5";
import { hmacSha256Hex } from "../lib/hmac";
import { timeoutSignal } from "../lib/http";
import type { StringCache } from "../lib/stringcache";
import { MemoryStringCache } from "../lib/stringcache";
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
  type GameDescriptor as Game,
  type PostDetail,
  type Provider,
  type ProviderContext,
  type SourceDescriptor,
  stringifyCursor
} from "./base";

const BASE = "https://zonai.skland.com";
const TOKEN_KEY = "skland:token";
const TOKEN_TTL_SECONDS = 1200;
const PAGE_SIZE = 10;
const ARTICLE_URL = "https://www.skland.com/article?id=";

const BASE_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  Referer: "https://www.skland.com/",
  Origin: "https://www.skland.com"
};

/**
 * 实测映射（2026-12 直连上游核对）：
 *   sortType=1 -> 后端标为「热门」（明日方舟首条「下雪又去拍了图图！」）
 *   sortType=2 -> 后端标为「最新」（明日方舟首条「夕瓜嗔怒」）
 * 两条路径均 200 且返回不同数据，故 hot/latest 都暴露，顺序与后端一致。
 */
const SORT_TYPES: Record<string, number> = { hot: 1, latest: 2 };
const SOURCES: SourceDescriptor[] = [
  { id: "hot", label: "热门" },
  { id: "latest", label: "最新" }
];

export interface SklandGame extends Game {
  gameId: number;
  cateId: number;
}

/** 实测映射（附录 C2③）：明日方舟 gameId=1/cateId=32；终末地 gameId=3/cateId=33。 */
export const SKLAND_GAMES: SklandGame[] = [
  {
    id: "明日方舟",
    name: "明日方舟",
    aliases: ["arknights", "方舟", "舟"],
    gameId: 1,
    cateId: 32,
    sources: SOURCES
  },
  {
    id: "终末地",
    name: "终末地",
    aliases: ["endfield", "终末"],
    gameId: 3,
    cateId: 33,
    sources: SOURCES
  }
];

/** 签名：md5(hmac_sha256(token, path+query+ts+json))。ts 为秒级整数。 */
export async function buildSklandSignature(
  token: string,
  path: string,
  query: string,
  timestamp: number
): Promise<string> {
  const ts = String(Math.floor(timestamp));
  const meta = JSON.stringify({ platform: "3", timestamp: ts, dId: "", vName: "1.0.0" });
  const source = `${path}${query}${ts}${meta}`;
  return md5Hex(await hmacSha256Hex(token, source));
}

/** 构造签名头（测试可直接断言）。 */
export async function buildSklandHeaders(
  token: string,
  path: string,
  query: string,
  timestamp: number
): Promise<Record<string, string>> {
  const ts = String(Math.floor(timestamp));
  const sign = await buildSklandSignature(token, path, query, timestamp);
  return {
    ...BASE_HEADERS,
    sign,
    platform: "3",
    timestamp: ts,
    dId: "",
    vName: "1.0.0",
    cred: token
  };
}

export interface SklandOptions {
  store?: StringCache;
  /** 预置 token（env SKLAND_TOKEN），为空则自动申请游客 token。 */
  seedToken?: string;
}

export class SklandProvider implements Provider {
  readonly id = "skland";
  readonly name = "森空岛";
  readonly games: GameDescriptor[] = SKLAND_GAMES;
  readonly imageHosts = ["bbs.hycdn.cn", "*.hycdn.cn", "assets.skland.com"];

  private readonly store: StringCache;
  private readonly seedToken: string;
  private tokenPromise: Promise<string> | null = null;

  constructor(options: SklandOptions = {}) {
    this.store = options.store ?? new MemoryStringCache();
    this.seedToken = (options.seedToken ?? "").trim();
  }

  async fetchFeed(context: ProviderContext, query: FeedQuery): Promise<FeedPage> {
    const game = query.game as SklandGame;
    if (!gameSupportsSource(game, query.source)) {
      throw new UpstreamError(`森空岛不支持该来源：${query.source}`, this.id);
    }
    const params: Record<string, string> = {
      gameId: String(game.gameId),
      cateId: String(game.cateId),
      sortType: String(SORT_TYPES[query.source] ?? 1),
      pageSize: String(PAGE_SIZE),
      listId: randomListId()
    };
    if (query.cursor) params.pageToken = query.cursor;

    const data = await this.request(context, "/web/v2/home/index", params);
    const list = Array.isArray(data.list) ? data.list : [];
    const posts: FeedPost[] = [];
    for (const entry of list) {
      const item = isRecord(entry) ? entry.item : null;
      const post = this.normalizePost(item);
      if (post) posts.push(post);
    }

    const pageToken = typeof data.pageToken === "string" && data.pageToken.trim() !== "" ? data.pageToken : null;
    const hasMore = data.hasMore === true && pageToken !== null && pageToken !== query.cursor;
    return { posts, next_cursor: hasMore ? pageToken : null, has_more: hasMore };
  }

  async fetchPost(context: ProviderContext, postId: string): Promise<PostDetail | null> {
    const id = postId.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      throw new UpstreamError("帖子 ID 非法", this.id);
    }
    const result = await this.send(context, "/web/v2/item", { id });
    if (result.status !== 200) {
      throw new UpstreamError(`森空岛单帖详情 HTTP ${result.status}`, this.id);
    }
    const code = asNumber(result.payload.code, 0);
    if (code !== 0) {
      if (looksNotFound(result.payload)) return null;
      throw new UpstreamError(`森空岛单帖详情 code=${code}`, this.id);
    }
    const data = isRecord(result.payload.data) ? result.payload.data : {};
    const item = isRecord(data.item) ? data.item : null;
    if (!item) return null;
    return this.normalizeDetail(item, id);
  }

  // -------------------------------------------------------------------------
  // 内部：token / 请求
  // -------------------------------------------------------------------------

  private async token(context: ProviderContext): Promise<string> {
    const stored = await this.store.get(TOKEN_KEY);
    if (stored) return stored;
    if (this.seedToken) {
      await this.store.set(TOKEN_KEY, this.seedToken, TOKEN_TTL_SECONDS);
      return this.seedToken;
    }
    if (!this.tokenPromise) {
      this.tokenPromise = this.refreshToken(context).finally(() => {
        this.tokenPromise = null;
      });
    }
    return this.tokenPromise;
  }

  private async refreshToken(context: ProviderContext): Promise<string> {
    let response: Response;
    try {
      response = await context.fetch(`${BASE}/web/v1/auth/refresh`, {
        headers: BASE_HEADERS,
        signal: timeoutSignal(context.timeoutMs)
      });
    } catch (error) {
      throw new UpstreamError("森空岛游客 token 申请失败", this.id, error);
    }
    if (response.status !== 200) {
      throw new UpstreamError(`森空岛游客 token 申请 HTTP ${response.status}`, this.id);
    }
    const payload = await readJson(response);
    const data = isRecord(payload.data) ? payload.data : {};
    const token = asString(data.token).trim();
    if (!token) {
      throw new UpstreamError("森空岛游客 token 为空", this.id);
    }
    await this.store.set(TOKEN_KEY, token, TOKEN_TTL_SECONDS);
    return token;
  }

  private async invalidateToken(): Promise<void> {
    await this.store.set(TOKEN_KEY, "", 0);
  }

  /** 发请求（401 时刷新 token 重试一次）。 */
  private async send(
    context: ProviderContext,
    path: string,
    params: Record<string, string>,
    retried = false
  ): Promise<{ status: number; payload: Record<string, unknown> }> {
    const token = await this.token(context);
    const ts = Math.floor((context.now?.() ?? Date.now()) / 1000);
    const query = new URLSearchParams(params).toString();
    const headers = await buildSklandHeaders(token, path, query, ts);
    const url = `${BASE}${path}${query ? `?${query}` : ""}`;

    let response: Response;
    try {
      response = await context.fetch(url, { headers, signal: timeoutSignal(context.timeoutMs) });
    } catch (error) {
      throw new UpstreamError("森空岛请求失败，请稍后重试", this.id, error);
    }
    const payload = response.status === 200 ? await readJson(response) : {};
    const code = asNumber(payload.code, 0);
    if ((response.status === 401 || code === 401) && !retried) {
      await this.invalidateToken();
      return this.send(context, path, params, true);
    }
    return { status: response.status, payload };
  }

  private async request(
    context: ProviderContext,
    path: string,
    params: Record<string, string>
  ): Promise<Record<string, unknown>> {
    const result = await this.send(context, path, params);
    if (result.status !== 200) {
      throw new UpstreamError(`森空岛上游 HTTP ${result.status}，请稍后重试`, this.id);
    }
    const code = asNumber(result.payload.code, -1);
    if (code !== 0) {
      throw new UpstreamError(`森空岛上游 code=${code}，请稍后重试`, this.id);
    }
    return isRecord(result.payload.data) ? result.payload.data : {};
  }

  // -------------------------------------------------------------------------
  // 内部：归一化
  // -------------------------------------------------------------------------

  private normalizePost(item: unknown): FeedPost | null {
    if (!isRecord(item)) return null;
    const id = stringifyCursor(item.id);
    if (!id) return null;
    const images = toImageRefs(item.imageList, item.imageList);
    return {
      post_id: id,
      provider: this.id,
      post_url: `${ARTICLE_URL}${id}`,
      title: asString(item.title),
      author: authorOf(item.user),
      created_at: toUnixSeconds(item.createAt ?? item.createdAt ?? item.publishTime),
      cover: images[0]?.url ?? "",
      images,
      image_count: images.length
    };
  }

  private normalizeDetail(item: Record<string, unknown>, id: string): PostDetail {
    const images = toImageRefs(item.imageList, item.imageList);
    const content: ContentBlock[] = [];
    const text = asString(item.content ?? item.summary ?? "").trim();
    if (text) content.push({ type: "text", text });
    for (const image of images) {
      content.push({ type: "image", url: image.url, width: image.width, height: image.height });
    }
    return {
      post_id: id,
      provider: this.id,
      post_url: `${ARTICLE_URL}${id}`,
      title: asString(item.title),
      author: authorOf(item.user),
      created_at: toUnixSeconds(item.createAt ?? item.createdAt ?? item.publishTime),
      content,
      images,
      stats: {
        likes: asNumber(item.likeCount ?? item.likeNum, 0),
        comments: asNumber(item.commentCount ?? item.commentNum, 0),
        views: asNumber(item.viewCount ?? item.viewNum, 0)
      }
    };
  }
}

function authorOf(user: unknown): string {
  if (!isRecord(user)) return "";
  return asString(user.nickname ?? user.name ?? user.userName ?? "");
}

function looksNotFound(payload: Record<string, unknown>): boolean {
  const code = asNumber(payload.code, 0);
  const message = asString(payload.message ?? payload.msg);
  return code === 1 || /不存在|未找到|nots*found/i.test(message);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const payload = (await response.json()) as unknown;
    return isRecord(payload) ? payload : {};
  } catch {
    throw new UpstreamError("森空岛返回非 JSON", "skland");
  }
}

function randomListId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) out += alphabet.charAt(bytes[i]! % alphabet.length);
  return out;
}

export function sklandProvider(options: SklandOptions = {}): Provider {
  return new SklandProvider(options);
}
