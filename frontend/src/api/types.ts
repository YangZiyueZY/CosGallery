/**
 * 类型定义严格对应 docs/API-CONTRACT.md（v1，已冻结），字段形状不得擅自改动。
 */

/**
 * ============ B 档「兼容加字段」公共类型（灰度期新增） ============
 * 下面这些字段一律**可选**：后端只在响应里兼容加字段（不改 path、不改参数、不改旧字段语义），
 * 且缓存键不含字段版本（feed 最长 600s、详情 1800s、SWR 宽限 3600s），灰度期内旧缓存里可能
 * 完全没有新字段；大多数数据源也没有对应的上游字段。
 * **调用方必须按「可能缺失」处理**：缺失 = 未知（不得当作 0 / false / 默认可转载），
 * 也不得因字段缺失而报错或丢弃内容；需要立刻拿到新字段时只能带 `refresh=1` 重拉。
 */

/** 作者档案摘要（G-06）。与既有必填 `author: string`（昵称）并存，兼容期写法：`author_info?.nickname ?? author` */
export interface AuthorSummary {
  uid?: string | number | null
  nickname?: string | null
  avatar?: string | null
  introduce?: string | null
  certification?: string | null
  level?: number | null
}

/** 版权 / 转载授权标记（G-05）。目前仅部分源提供；`republish_authorization === 1`（FORBIDDEN）表示禁止转载 */
export interface PostCopyright {
  is_original?: boolean | number | null
  republish_authorization?: number | null
}

/** feed 帖子的互动统计（G-08）。各源填充度不同：缺项是「缺失」而不是 0，展示时不要补 0 充数 */
export interface PostFeedStats {
  likes?: number | null
  bookmarks?: number | null
  comments?: number | null
  views?: number | null
}

/** 帖子所属分区（G-01）。目前仅米游社透出 */
export interface PostForum {
  id?: number | string | null
  name?: string | null
}

/** 分区 / 频道枚举项（G-01）。`label` 与 `name` 二选一即可，前端取 `label ?? name ?? id` */
export interface ChannelOption {
  id?: string | number | null
  label?: string | null
  name?: string | null
}

/**
 * `/api/meta` 的 channels 形状未冻结（后端可能是数组，也可能是 `{id: 项}` / `{分区名: 项}` 的字典），
 * 这里用宽松联合类型承接；**后端未返回时必须降级**为不展示分区行（现有 provider / game / source 三段照旧）。
 */
export type ChannelsField = ChannelOption[] | Record<string, ChannelOption | string | null>

export interface SourceOption {
  id: string
  label: string
}

export interface GameOption {
  id: string
  name: string
  aliases: string[]
  sources: SourceOption[]
  /** 该游戏支持的分区 / 频道枚举（G-01，计划口径 `games[].channels[]`）；未返回时必须降级，不要报错 */
  channels?: ChannelsField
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
  /** 分区 / 频道枚举（G-01，B 档兼容加字段）；**后端未返回时前端必须降级**，形状见 ChannelsField */
  channels?: ChannelsField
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

/** 视频帖的封面元信息（feed 里没有播放直链，直链只在详情里） */
export interface FeedVideo {
  id: string
  cover?: string | null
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
  /** 0 = 图文帖，2 = 视频帖（老接口可能没有该字段） */
  post_type?: number
  /** 视频帖的封面元信息；非视频帖为 null / 缺失 */
  video?: FeedVideo | null
  /** 帖子标签（后端归一化后的短标签）；老接口 / 未打标的帖子为缺失或空数组 */
  tags?: string[]
  /** 帖子正文纯文本（服务端二步筛选的匹配字段之一）；老接口缺失 */
  text?: string
  /** 作者档案摘要（B 档加字段，可能整体缺失）；缺失时沿用上面的 `author` 昵称 */
  author_info?: AuthorSummary | null
  /** 版权 / 转载授权标记（B 档加字段，可能整体缺失）；缺失 = 授权未知，不要当成可转载 */
  copyright?: PostCopyright | null
  /** AI 创作标记（B 档加字段，可能整体缺失）；只有 `true` 才判定为 AI，缺失 / null = 未知（宁漏杀不错杀） */
  is_ai?: boolean | null
  /** 互动统计（B 档加字段）；feed 里可能整体缺失，缺项不要当 0 */
  stats?: PostFeedStats | null
  /** 所属分区（B 档加字段）；缺失时不要展示分区 */
  forum?: PostForum | null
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
  /** 非空 = 这张「封面图」属于视频帖，值是视频 id */
  video_id?: string | null
  post_type?: number
  /** 作者档案摘要（B 档加字段）；后端未必在扁平图列表里透出，缺失时沿用上面的 `author` 昵称 */
  author_info?: AuthorSummary | null
  /** 版权 / 转载授权标记（B 档加字段）；缺失 = 授权未知，不要当成可转载 */
  copyright?: PostCopyright | null
  /** AI 创作标记（B 档加字段）；只有 `true` 才判定为 AI，缺失 / null = 未知 */
  is_ai?: boolean | null
  /** 所属分区（B 档加字段）；缺失时不要展示分区 */
  forum?: PostForum | null
}

export interface FeedResponse {
  provider: string
  game: string
  source: string
  keyword: string
  /** 服务端实际生效的二步筛选关键词（归一化、去重、保序）；老接口缺失时前端以本次请求为准 */
  keywords?: string[]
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

export interface PostContentVideoBlock {
  type: 'video'
  url: string
  cover?: string | null
  width?: number | null
  height?: number | null
  duration?: number | null
}

export type PostContent = PostContentText | PostContentImage | PostContentVideoBlock

export interface PostStats {
  likes: number
  comments: number
  views: number
  /** 收藏数（B 档加字段，G-08）；可能缺失，缺失时不要显示为 0 */
  bookmarks?: number | null
}

/** 详情里的视频：url 是可直接播放的直链（mp4 或 m3u8），空串表示上游解析失败 */
export interface PostContentVideo {
  id?: string
  url: string
  cover?: string | null
  width?: number | null
  height?: number | null
  duration?: number | null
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
  /** 视频帖才有；图文帖为 null / 缺失 */
  video?: PostContentVideo | null
  /** 帖子标签；未打标 / 老接口为缺失或空数组 */
  tags?: string[]
  /** 作者档案摘要（B 档加字段，可能整体缺失）；缺失时沿用上面的 `author` 昵称 */
  author_info?: AuthorSummary | null
  /** 版权 / 转载授权标记（B 档加字段，可能整体缺失）；缺失 = 授权未知，不要当成可转载 */
  copyright?: PostCopyright | null
  /** AI 创作标记（B 档加字段，可能整体缺失）；只有 `true` 才判定为 AI，缺失 / null = 未知 */
  is_ai?: boolean | null
  /** 所属分区（B 档加字段）；缺失时不要展示分区 */
  forum?: PostForum | null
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
  /** 二步筛选关键词（服务端 AND 匹配）；非空时以半角逗号连接成 keywords 查询参数，空数组不发送 */
  keywords?: string[]
  /** 省略 / 0 = 本页全部，不截断 */
  count?: number | null
  cursor?: string | null
  refresh?: boolean
}
