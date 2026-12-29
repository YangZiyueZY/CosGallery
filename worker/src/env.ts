/** Worker 绑定与 vars（见 wrangler.toml）。 */

export interface Env {
  /** D1 绑定（api_cache 表）。 */
  DB?: D1Database;
  APP_NAME?: string;
  APP_VERSION?: string;
  API_VERSION?: string;
  FEED_TTL?: string;
  POST_TTL?: string;
  META_TTL?: string;
  STALE_GRACE_SECONDS?: string;
  CACHE_STALE_GRACE?: string;
  CORS_ORIGINS?: string;
  RATE_LIMIT_MAX?: string;
  RATE_LIMIT_WINDOW?: string;
  UPSTREAM_TIMEOUT_MS?: string;
  IMAGE_MAX_BYTES?: string;
  /** 可选的森空岛预置游客 token。 */
  SKLAND_TOKEN?: string;
  /** X-Proxy API 基址（搜索/详情）；未配置时 X provider 请求报错。 */
  X_PROXY_BASE?: string;
  /** X 媒体（图片/视频）基址；为空时跟随 X_PROXY_BASE。 */
  X_MEDIA_BASE?: string;
  /** 静态资源绑定（wrangler.toml 的 [assets]），用于 SPA 深链接回退。 */
  ASSETS?: Fetcher;
}
