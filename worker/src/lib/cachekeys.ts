/**
 * 缓存键（契约第 5 节）：
 *   feed: sha256("provider|feed|source|game|keyword|cursor|keywordsKey")
 *   post: sha256("provider|post|post_id")
 * meta 为本地生成，仍走同一套缓存层，键固定。
 *
 * keywordsKey 为归一化后的二步筛选关键词按 ASCII 逗号 join；无关键词时为空串，
 * 但仍保留第 7 段（末尾多一个 "|"），与后端保持完全一致。
 */

import { sha256Hex } from "./hash";
import { keywordsCacheKey } from "./keywords";

export interface FeedKeyInput {
  provider: string;
  source: string;
  game: string;
  keyword?: string;
  cursor?: string | null;
  keywords?: string | readonly string[] | null;
}

/** 归一化游标：空串/空值表示第一页。 */
export function normalizeCursor(cursor: string | null | undefined): string | null {
  if (typeof cursor !== "string") return null;
  const trimmed = cursor.trim();
  return trimmed === "" ? null : trimmed;
}

/** 归一化关键词：去首尾空白。 */
export function normalizeKeyword(keyword: string | null | undefined): string {
  return typeof keyword === "string" ? keyword.trim() : "";
}

export async function feedCacheKey(input: FeedKeyInput): Promise<string> {
  const keyword = normalizeKeyword(input.keyword);
  const cursor = normalizeCursor(input.cursor);
  const keywordsKey = keywordsCacheKey(input.keywords);
  return sha256Hex(
    `${input.provider}|feed|${input.source}|${input.game}|${keyword}|${cursor ?? ""}|${keywordsKey}`
  );
}

export async function postCacheKey(provider: string, postId: string): Promise<string> {
  return sha256Hex(`${provider}|post|${String(postId).trim()}`);
}

/** meta 是进程内生成；键带 API 版本、provider 列表与游戏目录指纹。 */
export async function metaCacheKey(
  providerIds: string,
  catalogFingerprint: string,
  apiVersion = "1"
): Promise<string> {
  return sha256Hex(`meta|${apiVersion}|${providerIds}|${catalogFingerprint}`);
}
