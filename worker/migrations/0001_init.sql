-- 服务端缓存表（与 backend 同构，见 REFORM-PLAN 附录 A3）
-- 只缓存 JSON（帖子元数据 + 图片直链），绝不缓存图片字节。
CREATE TABLE IF NOT EXISTS api_cache (
  cache_key   TEXT PRIMARY KEY,   -- sha256(provider|feed|source|game|keyword|cursor) 或 sha256(provider|post|post_id)
  payload     TEXT NOT NULL,      -- 已整形的 JSON（不含图片字节）
  status      INTEGER NOT NULL DEFAULT 200,
  expires_at  INTEGER NOT NULL,   -- unix 秒
  created_at  INTEGER NOT NULL    -- unix 秒（最近一次成功回源时间 = fetched_at）
);

CREATE INDEX IF NOT EXISTS idx_api_cache_expires ON api_cache (expires_at);
