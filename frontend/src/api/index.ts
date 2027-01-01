import { apiGet } from './client'
import type {
  FeedQuery,
  FeedResponse,
  HealthResponse,
  MetaResponse,
  PostDetailResponse
} from './types'

export { ApiError, API_BASE, apiUrl, buildQuery, downloadUrl, imageStreamUrl, imageUrl, imageUrlFor, thumbStreamUrl, thumbUrlFor } from './client'
export type * from './types'

export function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return apiGet<HealthResponse>('/api/health', undefined, { signal })
}

export function fetchMeta(signal?: AbortSignal): Promise<MetaResponse> {
  return apiGet<MetaResponse>('/api/meta', undefined, { signal })
}

/**
 * count 省略 / 0 = 本页全部：参数必须真的不带上 count。
 * 二步筛选关键词非空时拼成一个半角逗号分隔的 keywords 参数；空数组 / 全空串不发送。
 * 逗号与中文等字符的 URL 编码交给 buildQuery（URLSearchParams）处理。
 */
export function fetchFeed(query: FeedQuery, signal?: AbortSignal): Promise<FeedResponse> {
  const keywords = (query.keywords ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  return apiGet<FeedResponse>(
    '/api/feed',
    {
      provider: query.provider,
      game: query.game,
      source: query.source,
      keyword: query.keyword ?? '',
      keywords: keywords.length ? keywords.join(',') : undefined,
      count: query.count && query.count > 0 ? query.count : undefined,
      cursor: query.cursor ?? undefined,
      refresh: query.refresh ? 1 : undefined
    },
    { signal }
  )
}

export function fetchPost(
  postId: string,
  provider: string,
  signal?: AbortSignal
): Promise<PostDetailResponse> {
  return apiGet<PostDetailResponse>(
    `/api/posts/${encodeURIComponent(postId)}`,
    { provider },
    { signal }
  )
}
