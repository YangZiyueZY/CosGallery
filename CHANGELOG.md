# 更新记录

## 未发布 — 2026-12-19 · meta 缓存自动换键与缩短 TTL

### 变更

- **meta 缓存键加入目录指纹**：`/api/meta` 缓存键由 API 版本、provider 列表与游戏目录指纹（清单/别名/来源）组成，新增/调整游戏后自动换键，不再被旧的 L0/L1/L2 meta 缓存挡住。
- **缩短 meta 缓存有效期**：默认 `META_TTL` 从 24 小时（86400s）调整为 10 分钟（600s），前后端默认值、`wrangler.toml`、前端设置说明与文档同步更新。

---

## 未发布 — 2026-12-16 · X 源新增白银之城

### 新增

- **X (Twitter) 新增「白银之城」分区**：排在终末地之后、异环之前，支持 `hot` / `latest` / `search`；查询池含 `cosplay` 与白银之城，并覆盖 `Silver Palace` / `白銀の城` / `실버팰리스` 等别名。X 分区从 9 个（8 游戏 + Cosplay 综合）增至 10 个（9 游戏 + Cosplay 综合）。

---

## 未发布 — 2026-12-15 · 二步筛选 / 米游社视频与标签 / 全源搜索

### 新增

- **二步筛选（服务端）**：`GET /api/feed?keywords=` 传入关键词，服务端拼进上游搜索关键词（如 `cosplay` + `kigurumi` → `cosplay kigurumi`），返回前按标题/正文/标签/作者做 AND 校验；列表/话题来源带关键词时改走该源搜索接口并保留游戏/版块过滤；支持多个关键词，标签可点击加入；不新增限流、不改变每页条数。
- **米游社标签**：feed `posts[].tags` 与详情 `tags` 返回 `topics`（如 Cosplay / cos正片 / 坏灭肇始之时 / 安娜丝塔夏）。
- **米游社视频帖**：`view_type=5` + `vod_list` 适配：feed 用封面 + `post_type=2`/`video`，详情返回 1080P mp4 的 `video` 块，灯箱直接播放。
- **搜索全源开放**：森空岛（`/web/v2/search/item`）、库街区（`/forum/search/v2/post`）、X（经 X-Proxy，自动补 cosplay/游戏名并沿用分区过滤）新增 `search` 来源；五家全部支持关键词搜索。
- **feed 增加 `text`**：各源正文纯文本，供二步筛选校验（与 `tags` 一起，兼容加字段）；`/api/feed` 增加 `keywords` 参数与回显、缓存键带上 keywords。

### 修复

- 库街区搜索标题里的 `<em>` 高亮标签清理后再输出。
- 米游社视频帖不再被当成普通图片帖/丢失。

---

## 未发布 — 2026-12 · HoYoLAB / X / 视频帖 / 播放器

### 新增

- **HoYoLAB 数据源**（`hoyolab`）：原神 / 绝区零 / 星穹铁道；来源 `topic`（Cos 话题）/ `cos`（固定关键词）/ `search`，支持话题聚合与 `page_num` 分页。
- **X (Twitter) 数据源**（`x`）：原神 / 绝区零 / 星穹铁道 / 鸣潮 / 终末地 / 异环 / 蔚蓝档案 / 明日方舟 + Cosplay 综合；`hot`（Top）/ `latest`（Latest），多近义/话题查询轮换，服务端按 cos 词 + 游戏别名过滤；图片与视频（mp4）均支持，媒体经 X-Proxy 直连。
- **库街区视频帖**：列表用封面补图，详情经 `refreshPlayCode` + 阿里云 VOD 换 mp4/HLS 直链；HLS 用 hls.js 懒加载播放。
- **自绘视频播放器**：灯箱内进度、时间码、音量、全屏、键盘快捷键、控件自动隐藏，不再使用浏览器默认控件。
- **meta 缓存键带 provider 列表**：新增/下线数据源不会再被旧 meta 缓存挡住。

### 说明

- HoYoLAB API 在国内被地区封锁：FastAPI 需配置 `COS_HOYOLAB_PROXY`（如 `http://127.0.0.1:7897`）；Cloudflare Worker 在境外边缘直连，无需代理。图片 CDN `upload-os-bbs.hoyolab.com` 国内可直连但无 CORS，下载走 `/api/download` 中转。
- HoYoLAB 的 YouTube 视频帖无法内嵌播放，服务端会跳过无图帖。
- X (Twitter) 的 API 与媒体均需代理：统一走独立的 X-Proxy（`COS_X_PROXY_BASE` / Worker `X_PROXY_BASE`），cosgallery 不保存 X Cookie；X 的搜索 Cookie 失效时只有 X 源 502。媒体可单独用 `COS_X_MEDIA_BASE` / `X_MEDIA_BASE` 指向公开 X-Proxy（本地开发 API 走 8787、媒体走线上）。

---

## 1.0.0 — 2026-12-08 · 公开只读站点（三端重构）

> 从「个人后台」改为「公开 Cos 浏览站」：无账号、无写入、无服务端状态。

### 新增

- **三源接入**：米游社（原神 / 崩坏3 / 星穹铁道 / 大别野 / 绝区零）、森空岛（明日方舟 / 终末地，游客 token + HMAC/MD5 签名，`pageSize<=10`）、库街区（鸣潮，随机 `devCode`），共 8 款游戏。
- **Provider 适配器**：`backend/cosgallery/providers/` 与 `worker/src/providers/` 同构；每源自带游戏目录、可用 source、图片域名白名单。
- **两级持久缓存**：Cache API（Worker L1）+ D1/SQLite `api_cache`（L2），另有 isolate/进程内 L0 快取；TTL feed 600s / post 1800s / meta 86400s；SWR + 单键并发去重 + `STALE-ERROR` 降级；**只缓存 JSON，不缓存图片字节**。
- **Vue 3 前端**（`frontend/`）：画廊 / 灯箱 / 收藏 / 设置；收藏用 IndexedDB（含导出/导入/清空），设置用 localStorage（默认游戏、默认来源、每页张数、图片来源）。
- **Cloudflare Worker API**（`worker/`）：Hono + D1，与 FastAPI 同一份契约；`/api/download` 中转森空岛图片（`attachment`，20 MB 上限）。
- **限流**：per-IP 令牌桶，429 + `Retry-After` + `X-RateLimit-*`；`refresh=1` 更严格。
- **文档**：`docs/API-CONTRACT.md`（冻结）、`docs/API.md`、`docs/ARCHITECTURE.md`、`docs/DEPLOY.md`、`docs/cloudflare-worker.md`。

### 变更

- 包名 / 入口统一为 `cosgallery`（`python -m cosgallery`）；仓库拆为 `backend/`、`frontend/`、`worker/`、`docs/` 单仓多端。
- 后端不再挂载静态站点（`StaticFiles` 与 `backend/web/` 依赖移除），只服务 `/api/*`；CORS 收紧为站点域名白名单。
- 错误模型统一为 `{detail, code, request_id}`，错误码稳定；响应头统一 `X-Request-ID` / `X-API-Version` / `X-Cache`。
- OpenAPI 改为**生成物**（运行时 `/api/openapi.json`），不再手写提交。

### 移除

- 多图下载 / 下载任务队列 / 归档 / `/media`（含 `DownloadManager`、downloads 表、相关接口与页面）。
- 定时任务（`Scheduler`、schedules 表、`/api/schedules` ×5）。
- 服务端收藏（favorites 表、`/api/favorites` ×4）→ 迁移到浏览器 IndexedDB。
- 服务端设置写接口 `PUT /api/config` 与 `/api/stats`。
- 服务端令牌鉴权（`COS_API_TOKEN`）——公开只读站点改为限流防滥用。

### 安全

- 修复图片代理 SSRF：仅 https、白名单主机、仅 443、拒绝 userinfo、URL ≤2048、逐跳校验重定向（≤3 跳）、响应必须 `image/*`。
- `/api/download` 增加 20 MB 上限；图片字节不落盘。
- 增加安全响应头（CSP / `X-Content-Type-Options` / `Referrer-Policy`）；移除 `/media` 未鉴权目录。

### 验证

- 后端：`python3 -m pytest -q`（重构前基线 127 项，本次用例随裁剪同步重写）。
- Worker：`pnpm test` + `pnpm typecheck`。
- 前端：`pnpm typecheck` + `pnpm build`，并用 `tests/ui_check.mjs`（CDP）回归交互。
- 三源接口均已实测可用（详见 `REFORM-PLAN.md` 附录 C/D/E）。

### 已知限制

- 森空岛图片 CDN 无 `Access-Control-Allow-Origin`，单图下载必须经服务端 `/api/download`。
- 逆向接口可能变更或加签，属长期维护成本；平台风控可能限制服务器 IP。
- Cloudflare 免费档 CPU 10 ms 对冷缓存请求偏紧，生产建议 Workers Paid（$5/月）。

---

## 0.4.0 — 2026-10-18 · NoneBot 插件时期（历史）

- 使用 Alconna 统一命令解析，兼容无前缀、配置前缀、旧搜索格式、游戏别名和数量参数。
- 使用 LocalStore 管理默认下载目录和订阅，自动迁移旧订阅配置，保留原文件。
- 合并重复爬虫实现，复用异步 HTTP 连接池，一次请求同时提取帖子标题和图片。
- 按 64 KiB 流式下载，跳过已有图片，失败继续下载，取消时清理临时文件。
- 清理过期冷却记录；定时清理在事件循环执行，避免线程池与消息处理并发修改字典。
- 订阅绑定机器人、群及游戏，原子写盘，修复重复遍历推送与多机器人路由。
- 修复合并转发节点内容格式，统一使用消息数组，覆盖普通合并转发及每日推送。
- 移除未使用的依赖与同步爬虫接口，统一 uv.lock、Ruff 和 CI。
- 修复 DeepSource 指出的导出与测试辅助代码问题，保证优化模式下测试插件仍会加载。

### 升级提示

- 最低 Python 版本由 3.9 调整为 3.10。
- 旧图片不自动搬移；可通过 cos_path 继续使用原目录。
- 多机器人环境的旧订阅需由目标机器人重新开启以绑定。
- 外部脚本若直接使用已移除的同步爬虫类，需要改用 HoyoClient。

### 验证与限制

- 81 项插件回归测试、122 项真实 OneBot V11 WebSocket 黑盒用例通过。
- 服务重启后订阅恢复及实际 APScheduler 调度推送通过。
- 发布前检查标签与包版本一致，运行 Ruff、pytest、构建和 Twine 元数据检查，再上传 PyPI。
- 真实精品上游接口在 2026-10-18 返回 HTTP 404，暂无法获取线上精品图片。
- Matcha 0.4.8 不支持发送合并转发扩展 API；相关成功路径使用支持该扩展的协议测试端验证。
- 固定数据测试结果不等同于真实 QQ 平台风控及展示验证，也不代表整个机器人进程常驻内存下降。
