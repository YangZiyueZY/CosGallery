/**
 * 类型定义严格对应 docs/API-CONTRACT.md（v1，已冻结），字段形状不得擅自改动。
 */

export interface SourceOption {
  id: string
  label: string
}

export interface GameOption {
  id: string
  name: string
  aliases: string[]
  sources: SourceOption[]
}

export interface ProviderInfo {
  id: string
  name: string
  games: GameOption[]
}

export interface MetaLimits {
  max_count: number
  default_count: number | null
}

export interface MetaResponse {
  app: string
  version: string
  api_version: string
  providers: ProviderInfo[]
  limits: MetaLimits
}

export interface HealthResponse {
  status: string
  version: string
  api_version: string
  now: string
  uptime: number
}

export interface PostImage {
  url: string
  width?: number | null
  height?: number | null
}

export interface FeedPost {
  post_id: string
  provider: string
  post_url: string
  title: string
  author: string
  created_at: number
  cover: string
  images: PostImage[]
  image_count: number
}

export interface FeedImage {
  url: string
  post_id: string
  post_url: string
  title: string
  author: string
  provider: string
  index: number
  total: number
  width?: number | null
  height?: number | null
}

export interface FeedResponse {
  provider: string
  game: string
  source: string
  keyword: string
  count: number | null
  cursor: string | null
  next_cursor: string | null
  has_more: boolean
  fetched_at: string
  cached: boolean
  cache: string
  posts: FeedPost[]
  images: FeedImage[]
}

export interface PostContentText {
  type: 'text'
  text: string
}

export interface PostContentImage {
  type: 'image'
  url: string
  width?: number | null
  height?: number | null
}

export type PostContent = PostContentText | PostContentImage

export interface PostStats {
  likes: number
  comments: number
  views: number
}

export interface PostDetailResponse {
  post_id: string
  provider: string
  post_url: string
  title: string
  author: string
  created_at: number
  content: PostContent[]
  images: PostImage[]
  stats: PostStats
  cached: boolean
  cache: string
}

/** 统一错误体：{ detail, code, request_id } */
export interface ApiErrorBody {
  detail: string
  code: string
  request_id?: string
}

export interface FeedQuery {
  provider: string
  game: string
  source: string
  keyword?: string
  /** 省略 / 0 = 本页全部，不截断 */
  count?: number | null
  cursor?: string | null
  refresh?: boolean
}
