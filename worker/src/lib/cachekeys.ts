/**
 * 缓存键（契约第 5 节）：
 *   feed: sha256("provider|feed|source|game|keyword|cursor")
 *   post: sha256("provider|post|post_id")
 * meta 为本地生成，仍走同一套缓存层，键固定。
 */

import { sha256Hex } from "./hash";

export interface FeedKeyInput {
  provider: string;
  source: string;
  game: string;
  keyword?: string;
  cursor?: string | null;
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
  return sha256Hex(
    `${input.provider}|feed|${input.source}|${input.game}|${keyword}|${cursor ?? ""}`
  );
}

export async function postCacheKey(provider: string, postId: string): Promise<string> {
  return sha256Hex(`${provider}|post|${String(postId).trim()}`);
}

/** meta 是进程内生成，键固定（便于观测同一份 JSON 的命中率）。 */
export async function metaCacheKey(): Promise<string> {
  return sha256Hex("meta|meta|meta|||");
}
