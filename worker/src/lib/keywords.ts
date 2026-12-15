/**
 * 二步筛选关键词（服务端）。
 *
 * 契约（与后端 / 文档一致）：
 *   - 用户输入 keywords（逗号 / 中文逗号分隔）或已拆好的列表；
 *   - normalizeKeywords：trim → 去前导 #/＃ → 压缩空白 → 去空 → 大小写不敏感去重；
 *   - 上限：归一化后最多 20 个、每个 ≤64 字符（超限由 parseKeywords 抛 400）；
 *   - joinQuery：把用户关键词空格拼进上游搜索关键词（base + keywords）；
 *   - matchesKeywords / filterPostsByKeywords：返回前校验，用户关键词全部 AND、
 *     大小写不敏感子串，匹配 title + text + tags（去前导 #）+ author。
 *
 * 注意：校验只针对用户 keywords，不包含各源固定的 base 词（cosplay / 用户搜索词）。
 */

import { badRequest } from "./errors";

export const MAX_KEYWORDS = 20;
export const MAX_KEYWORD_LENGTH = 64;

/** 归一化后的 keywords 在缓存键里的 join 分隔符（ASCII 逗号，与后端一致）。 */
export const KEYWORDS_CACHE_SEPARATOR = ",";

const KEYWORD_SEPARATOR = /[,，]/;
const LEADING_HASHES = /^[#＃]+/;

/** 帖子里参与校验的字段（FeedPost 天然满足）。 */
export interface KeywordTarget {
  title: string;
  text: string;
  tags: readonly string[];
  author: string;
}

function normalizeToken(raw: string): string {
  return raw
    .trim()
    .replace(LEADING_HASHES, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 归一化关键词：支持原始查询串（逗号 / 中文逗号分隔）或已拆分的列表。
 * 列表元素里若带逗号也会再拆一次，保证从任何入口进来的结果一致。
 */
export function normalizeKeywords(raw: string | readonly string[] | null | undefined): string[] {
  const parts: string[] = [];
  if (typeof raw === "string") {
    parts.push(...raw.split(KEYWORD_SEPARATOR));
  } else if (raw) {
    for (const item of raw) parts.push(...String(item).split(KEYWORD_SEPARATOR));
  }

  const result: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const token = normalizeToken(part);
    if (!token) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(token);
  }
  return result;
}

/** 缓存键里的 keywordsKey（归一化后 join；无关键词为空串）。 */
export function keywordsCacheKey(keywords: string | readonly string[] | null | undefined): string {
  return normalizeKeywords(keywords).join(KEYWORDS_CACHE_SEPARATOR);
}

/**
 * 解析并校验查询参数 keywords：归一化后最多 20 个、每个 ≤64 字符（按 Unicode 码点计）。
 * 超限 / 非法抛 400 bad_request；空串返回 []。
 */
export function parseKeywords(raw: string | readonly string[] | null | undefined): string[] {
  const keywords = normalizeKeywords(raw);
  if (keywords.length > MAX_KEYWORDS) {
    throw badRequest(`关键词数量不能超过 ${MAX_KEYWORDS} 个`);
  }
  for (const keyword of keywords) {
    if ([...keyword].length > MAX_KEYWORD_LENGTH) {
      throw badRequest(`关键词长度不能超过 ${MAX_KEYWORD_LENGTH} 个字符`);
    }
  }
  return keywords;
}

/**
 * 把用户关键词追加到基础搜索词后面（空格连接）。
 * base 为空时只返回 keywords；keywords 为空时只返回 trim 后的 base。
 */
export function joinQuery(
  base: string | null | undefined,
  keywords: string | readonly string[] | null | undefined
): string {
  const parts: string[] = [];
  const baseText = typeof base === "string" ? base.trim() : "";
  if (baseText) parts.push(baseText);
  parts.push(...normalizeKeywords(keywords));
  return parts.join(" ");
}

/** 校验单个帖子：keywords 全部命中（AND），大小写不敏感子串。 */
export function matchesKeywords(
  post: KeywordTarget,
  keywords: string | readonly string[] | null | undefined
): boolean {
  return matchesNormalized(post, normalizeKeywords(keywords));
}

/** 批量过滤（保持原顺序）；keywords 为空时原样返回（浅拷贝）。 */
export function filterPostsByKeywords<T extends KeywordTarget>(
  posts: readonly T[],
  keywords: string | readonly string[] | null | undefined
): T[] {
  const normalized = normalizeKeywords(keywords);
  if (normalized.length === 0) return [...posts];
  return posts.filter((post) => matchesNormalized(post, normalized));
}

function matchesNormalized(post: KeywordTarget, keywords: readonly string[]): boolean {
  if (keywords.length === 0) return true;
  // 逐字段判断（不把字段拼成一个串）：任一字段命中即该关键词命中；keywords 全部 AND。
  const fields = matchFields(post);
  return keywords.every((keyword) => fields.some((field) => field.includes(keyword.toLowerCase())));
}

/** title / text / author / 每个 tag（先 trim 再去前导所有 #/＃，内部空白不压缩）。 */
function matchFields(post: KeywordTarget): string[] {
  const tags = Array.isArray(post.tags) ? post.tags : [];
  return [
    String(post.title ?? "").toLowerCase(),
    String(post.text ?? "").toLowerCase(),
    ...tags.map((tag) => String(tag).trim().replace(LEADING_HASHES, "").toLowerCase()),
    String(post.author ?? "").toLowerCase()
  ];
}
