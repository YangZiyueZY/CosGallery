/**
 * 缓存键（契约 v1.3 第 5 节）：
 *   编码规则：encode(parts) = parts.map(p => utf8ByteLen(p) + ":" + p).join("")
 *   sha256("cg2:" + encode(parts)) 的 hex。
 *
 * feed parts：["v2","feed",provider,source,game.id,keyword,cursor??"",keywordsKey]
 *   keywordsKey 为归一化后的关键词紧凑 JSON 数组字符串（无则 "[]"）。
 * post parts：["v2","post",provider,post_id]
 * meta 键带 "meta:v2" 前缀，避免跨版本旧条目干扰。
 */

import { sha256Hex } from "./hash";
import { badRequest } from "./errors";
import { normalizeKeywords } from "./keywords";

export interface FeedKeyInput {
  provider: string;
  source: string;
  game: string;
  keyword?: string;
  cursor?: string | null;
  keywords?: string | readonly string[] | null;
}

const encoder = new TextEncoder();
const NULL_CURSOR_TOKENS = new Set(["null", "none", "undefined"]);
export const MAX_CURSOR_LENGTH = 2048;
export const MAX_KEYWORD_LENGTH = 100;

/** UTF-8 字节长度前缀编码（无额外分隔符，可唯一解码，防 "|" 拼接碰撞）。 */
export function encodeCacheKeyParts(parts: readonly string[]): string {
  let out = "";
  for (const part of parts) {
    const text = String(part);
    out += encoder.encode(text).byteLength + ":" + text;
  }
  return "cg2:" + out;
}

export async function hashCacheKeyParts(parts: readonly string[]): Promise<string> {
  return sha256Hex(encodeCacheKeyParts(parts));
}

/** 归一化游标：空串/"null"/"none"/"undefined"（忽略大小写）→ null；超 2048 → 400。 */
export function normalizeCursor(cursor: string | null | undefined): string | null {
  if (typeof cursor !== "string") return null;
  const trimmed = cursor.trim();
  if (trimmed === "" || NULL_CURSOR_TOKENS.has(trimmed.toLowerCase())) return null;
  if (trimmed.length > MAX_CURSOR_LENGTH) {
    throw badRequest(`翻页游标过长（上限 ${MAX_CURSOR_LENGTH} 字符）`);
  }
  return trimmed;
}

/** 归一化搜索关键词：去首尾空白，最长 100 字符。 */
export function normalizeKeyword(keyword: string | null | undefined): string {
  const trimmed = typeof keyword === "string" ? keyword.trim() : "";
  if ([...trimmed].length > MAX_KEYWORD_LENGTH) {
    throw badRequest(`keyword 长度不能超过 ${MAX_KEYWORD_LENGTH} 个字符`);
  }
  return trimmed;
}

export function keywordsJsonKey(keywords: string | readonly string[] | null | undefined): string {
  return JSON.stringify(normalizeKeywords(keywords));
}

export async function feedCacheKey(input: FeedKeyInput): Promise<string> {
  const keyword = normalizeKeyword(input.keyword);
  const cursor = normalizeCursor(input.cursor);
  return hashCacheKeyParts([
    "v2",
    "feed",
    input.provider,
    input.source,
    input.game,
    keyword,
    cursor ?? "",
    keywordsJsonKey(input.keywords)
  ]);
}

export async function postCacheKey(provider: string, postId: string): Promise<string> {
  return hashCacheKeyParts(["v2", "post", provider, String(postId).trim()]);
}

/** meta 是进程内生成；键带 meta:v2 前缀与 API 版本、provider 列表、游戏目录指纹。 */
export async function metaCacheKey(
  providerIds: string,
  catalogFingerprint: string,
  apiVersion = "1"
): Promise<string> {
  return "meta:v2:" + (await hashCacheKeyParts(["meta", apiVersion, providerIds, catalogFingerprint]));
}
