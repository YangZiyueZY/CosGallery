import { apiGet } from './client'
import type {
  FeedQuery,
  FeedResponse,
  HealthResponse,
  MetaResponse,
  PostDetailResponse
} from './types'

export { ApiError, API_BASE, apiUrl, buildQuery, downloadUrl, imageUrl } from './client'
export type * from './types'

export function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return apiGet<HealthResponse>('/api/health', undefined, { signal })
}

export function fetchMeta(signal?: AbortSignal): Promise<MetaResponse> {
  return apiGet<MetaResponse>('/api/meta', undefined, { signal })
}

/** count 省略 / 0 = 本页全部：参数必须真的不带上 count */
export function fetchFeed(query: FeedQuery, signal?: AbortSignal): Promise<FeedResponse> {
  return apiGet<FeedResponse>(
    '/api/feed',
    {
      provider: query.provider,
      game: query.game,
      source: query.source,
      keyword: query.keyword ?? '',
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
