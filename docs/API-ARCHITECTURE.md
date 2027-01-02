# Cos 画廊 API 架构总览（API-ARCHITECTURE）

> - 适用对象：开发者、接入方（个人博客 ZZZBlog 等）与运维人员。
> - 契约唯一真源：[API-CONTRACT.md](./API-CONTRACT.md)；中文接口展开与 curl 示例：[API.md](./API.md)；本文专注**整体架构、部署形态、请求链路、缓存、媒体代理与数据源适配原理**。
> - 当前契约版本：`X-API-Version: 1`（v1.3 安全一致性修订 + v1.4 QQ 频道与视频中转 + 米游社 `curated` 下线修订，2026-12-30）。

---

## 1. 架构定位与两种部署形态

Cos 画廊的 API 是一个**公开、只读、无鉴权、无服务端会话状态**的聚合接口层。核心职责是把多个社区（米游社、森空岛、库街区、QQ 频道、HoYoLAB、X）的异构帖子接口统一成同一套 JSON 契约（`FeedResponse` / `PostDetail` / `Meta`），并在服务端提供 JSON 缓存、限流、源健康降级和白名单媒体流式中转。

项目提供**两种行为等价、可独立部署的实现**：

1. **Cloudflare Worker（生产默认）**：`worker/`，基于 Hono 路由，部署在 Cloudflare 边缘。通过 Workers Assets 直接托管 `frontend/dist`（Vue 3 静态前端），与 API **同源**（`/api/*` 走 Worker，非 `/api` 路径走 ASSETS 绑定并回退 `index.html`）。JSON 缓存采用 **Memory（L0）→ Cache API（L1）→ D1 `api_cache` 表（L2）** 三层架构。
2. **FastAPI 后端（参考实现 / 自托管）**：`backend/`，基于 Python + FastAPI，`create_app()` 工厂装配中间件链与 `services.AppContext`。不托管前端静态文件，JSON 缓存落在本地 **SQLite `api_cache` 表**（由 `store.JsonCache` 负责 TTL/SWR/单飞/降级）。Vue 前端独立构建部署，通过 `VITE_API_BASE` 或反向代理跨域访问该后端。

两者共用 [API-CONTRACT.md](./API-CONTRACT.md)，对调用方返回一致的响应结构、参数校验规则、错误模型、缓存状态头和安全响应头。

```mermaid
graph LR
  subgraph Clients["客户端 / 消费方"]
    Web["Web 前端 Vue 3<br/>(frontend/dist · Pinia · hash 路由)"]
    Blog["外部消费方博客 ZZZBlog<br/>(跨域 fetch /api/*)"]
    Curl["脚本 / 第三方调用方<br/>curl · OpenAPI"]
  end

  subgraph Entry["域名与边缘入口"]
    Domain["cos.ailian.kdns.fr<br/>自定义域 / *.workers.dev"]
    Cors["CORS 白名单（CORS_ORIGINS）<br/>放行 ZZZBlog 各部署域名"]
  end

  subgraph WorkerForm["部署形态 A：Cloudflare Worker（生产）"]
    Assets["Workers Assets<br/>托管 frontend/dist 静态前端"]
    Hono["Hono 路由 app.ts<br/>health / meta / feed / posts / media / docs"]
    MW["中间件与上下文<br/>请求上下文(X-Request-ID) · CORS · 限流(/api/health 豁免)<br/>参数归一化 · Header Envelope 安全头/Cache-Control"]
    ProvW["Providers 适配层<br/>miyoushe · skland · kuro · qq · weibo · bilibili · hoyolab · x"]
    CacheW["分层缓存 LayeredCache + CacheService<br/>L0 Memory → L1 Cache API → L2 D1(api_cache)<br/>TTL / SWR / 单飞 inflight / 后台刷新 waitUntil"]
    MediaW["Media 代理 routes/media.ts<br/>/api/image · /api/download · /api/video"]
    Hono --> MW
    MW --> ProvW
    MW --> CacheW
    MW --> MediaW
    Hono -. "非 /api 请求 notFound 回退" .-> Assets
  end

  subgraph PyForm["部署形态 B：FastAPI 后端（自托管/参考）"]
    PyMW["app.py 中间件链（外→内）<br/>_HeaderEnvelopeMiddleware(ASGI 兜底500+安全头)<br/>→ CORSMiddleware → _rate_limit(/api/health 豁免)"]
    PyCtx["services.AppContext<br/>ProviderHealth · JsonCache · build_providers"]
    SQLite[("SQLite CacheStore<br/>api_cache 表")]
    ProvPy["Providers 适配层 (Python)<br/>list_meta/feed · post_detail"]
    MediaPy["Media 流式接口 services.py<br/>/api/image · /api/download · /api/video"]
    PyMW --> PyCtx
    PyCtx --> ProvPy
    PyCtx --> SQLite
    PyCtx --> MediaPy
  end

  Upstream["上游社区与代理<br/>米游社 · 森空岛 · 库街区 · QQ gotrpc · 微博 · Bilibili 专栏 · HoYoLAB(bbs-api-os) · X-Proxy<br/>图片/视频 CDN"]

  Web -- "同源访问 /api/* 或 VITE_API_BASE" --> Domain
  Blog -- "跨源 fetch /api/*" --> Cors
  Curl --> Domain
  Domain --> Hono
  Domain -. "独立自托管 Base URL" .-> PyMW
  Cors --> Hono
  ProvW -- "redirect: manual + 超时控制" --> Upstream
  MediaW -- "manual 重定向 / 去 Referer / Range" --> Upstream
  ProvPy -- "httpx 超时控制" --> Upstream
  MediaPy --> Upstream
  Web -. "静态页面加载 index.html / assets" .-> Assets

  style WorkerForm fill:#eef6ff,stroke:#5b8def
  style PyForm fill:#f4f8ef,stroke:#7aa95c
```

### 1.1 前端数据源可见性与 API 全量能力的关系

- **API 层固定注册 8 个 provider**，顺序严格为：`miyoushe`（米游社）、`skland`（森空岛）、`kuro`（库街区）、`qq`（QQ 频道）、`weibo`（微博）、`bilibili`（Bilibili）、`hoyolab`（HoYoLAB）、`x`（X (Twitter)）。两端 `createProviders()` / `PROVIDER_ORDER` 一致，`/api/meta` 返回全部 8 个。
- **网页前端只展示 7 个数据源**：Vue 前端在 `frontend/src/stores/gallery.ts` 中通过 `HIDDEN_PROVIDER_IDS = new Set(['x'])` 过滤掉 `x`，不渲染 X 数据源入口。**这只是 UI 隐藏**：X 的 provider 代码、上游 X-Proxy 接入与 `provider=x` API 调用全部保留且可用。
- 前端筛选行（游戏、source 列表）严格由 `/api/meta` 返回的 `providers[].games[].sources` 驱动，不硬编码各源能力。

### 1.2 9 个 API 路径总览（与两端 OpenAPI `paths` 一致）

| # | 方法与路径 | 用途 | 服务端缓存 / HTTP Cache-Control |
|---|---|---|---|
| 1 | `GET /api/health` | 进程健康探针（不打上游） | 不缓存；豁免限流；`no-store` |
| 2 | `GET /api/meta` | 元信息（8 provider 的游戏、别名、sources、limits） | 600s；`no-store` |
| 3 | `GET /api/feed` | 按 provider + game + source 拉取列表并展开扁平 `images[]` | 600s（SWR）；`no-store` |
| 4 | `GET /api/posts/{post_id}` | 单帖详情（正文块、原图、标签、视频直链） | 1800s（404 空结果 90s）；`no-store` |
| 5 | `GET /api/image` | 默认 302 到白名单源站 CDN；`stream=1` 时流式透传（拒 SVG） | 不写服务端 JSON 缓存；成功 `public, max-age=86400` |
| 6 | `GET /api/download` | 无 CORS 源单图下载中转（attachment，20MB 强制截断） | 不写服务端 JSON 缓存；成功 `public, max-age=86400` |
| 7 | `GET /api/video`（v1.4） | QQ 视频去 Referer 播放中转，Range 透传 | 不写服务端缓存；成功 `private, max-age=60` |
| 8 | `GET /api/openapi.json` | OpenAPI 3 规范（FastAPI 运行时生成；Worker 内联维护） | 不缓存；`no-store` |
| 9 | `GET /api/docs.md` | Markdown 接口文档原文（与 `docs/API.md` 同源） | 不写服务端缓存；`public, max-age=300` |

---

## 2. 请求生命周期与中间件顺序

### 2.1 中间件栈（从外到内）

**Cloudflare Worker（`worker/src/app.ts`）**

1. **请求上下文与响应信封中间件（`app.use("*")`）**：
   - 读取请求头 `X-Request-ID`，仅当匹配 `^[A-Za-z0-9_-]{1,64}$` 时原样回显，否则生成 16 位随机 hex；初始化 `cacheState="BYPASS"`、`rateLimitHeaders={}`，构造 `services`（绑定 `waitUntil` 供后台缓存提升/SWR 刷新使用）。
   - 调用 `next()` 后执行 `finalize()`：统一写入 `X-Request-ID`、`X-API-Version: 1`、`X-Cache`（若路由未单独设置）、`X-RateLimit-*`、CORS 头、`Cache-Control` 与安全头（`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY`、`Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`）。
2. **CORS 预检中间件**：`OPTIONS` 直接返回 204 与 `Access-Control-Allow-*`（不触发限流）。
3. **限流中间件（`app.use("/api/*")`）**：按 `CF-Connecting-IP` 做 per-IP 令牌桶（默认 `RATE_LIMIT_MAX=120` / `RATE_LIMIT_WINDOW=60s`，isolate 内计数）。**`/api/health` 与 `OPTIONS` 明确豁免**。超限抛 `429 rate_limited`（带 `Retry-After`）。
4. **路由处理**：参数归一化 → 源健康与缓存 → Provider 上游请求 → JSON 响应 → 外层统一补 `finalize` 响应头信封。未捕获异常由 `app.onError` 映射为统一错误体（500 `internal_error` / 502 `upstream_error`）；未知 `/api/*` 返回 404 `not_found`，非 `/api` 路径交给 Workers Assets。

**FastAPI 后端（`backend/cosgallery/app.py`）**

- 注册顺序由外向内为：`_HeaderEnvelopeMiddleware`（纯 ASGI 最外层，负责校验/生成 `X-Request-ID`、兜底未捕获 500、在 `send` 时统一写入 `X-API-Version`、`X-Cache`、`Cache-Control`、安全头）→ `CORSMiddleware`（白名单源、预检放行）→ `_rate_limit`（仅拦截 `/api/*` 且豁免 `/api/health`）→ 路由与 `RequestValidationError`（统一转 400）/ `StarletteHTTPException` 异常处理器 → `AppContext` 服务逻辑。

### 2.2 业务处理链路（以 `/api/feed` 与 `/api/posts/{post_id}` 为例）

```text
请求进入
  │
  ▼
① X-Request-ID 校验（^[A-Za-z0-9_-]{1,64}$，不合规则生成新随机 hex）
  ▼
② 限流（/api/health 豁免；429 带 Retry-After 与 X-RateLimit-*）
  ▼
③ 参数归一化与校验（全部在回源前完成，非法直接 400 bad_request，不计入上游健康失败）：
   - provider：trim + toLowerCase（默认 miyoushe），不在注册表中 → 400
   - game：trim 后按 game.id / aliases 匹配，省略取该源首款游戏；响应与缓存键用规范 game.id
   - source：省略或空串默认取该游戏 meta sources 的第一项（如 HoYoLAB 原神为 topic），不在列表内 → 400
   - keyword：trim，最长 100 字符（超出 400）；仅 source=search 保留，非搜索源归一化为 ""；search 为空 → 400
   - keywords（二步筛选）：逗号/中文逗号分隔，trim、去 #、压缩空白、大小写不敏感去重；最多 20 个、每项 ≤64 字符
   - count：非负整数，0 视同省略（不截断），上限 500
   - cursor：trim；空串或 "null"/"none"/"undefined"（忽略大小写）视为未传；最长 2048；
             再按 provider/source 校验游标语法（如米游社数字 last_id、库街区正整数页码、QQ 可见 ASCII 的 feedAttchInfo 等）
   - refresh：仅接受省略 / "" / "0" / "1"；"true"、"2" 等一律 400
   - post_id（详情接口，不做 trim）：miyoushe/kuro/hoyolab/weibo/bilibili/x 须匹配 ^[0-9]+$；skland/qq 须匹配 ^[A-Za-z0-9_-]{1,64}$
  ▼
④ 源健康检查（ProviderHealth / ProviderHealthRegistry）：
   - 窗口内连续失败达到阈值（默认 60s 内 5 次）判定为 degraded → 后续回源失败返回 503 upstream_unavailable；
   - 回源成功清零失败计数；参数错误不计入上游失败。
   - 注：Worker 当前在回源异常分支（toUpstreamApiError）记录失败并判 503；FastAPI 在回源 loader 前调用 health.check。
  ▼
⑤ 缓存读取 / 单飞（SingleFlight）/ SWR（见 §3）
   - 命中未过期 → HIT；过期在 stale_grace 内 → STALE + 后台刷新（近期失败标记内直接 STALE-ERROR）
   - refresh=1 或 TTL<=0 → 跳过缓存读取（BYPASS）
  ▼
⑥ Provider 上游请求
   - 统一超时控制（Worker 默认 UPSTREAM_TIMEOUT_MS=15000ms）
   - Worker 所有上游 fetch 统一 redirect: "manual"（绝不使用 redirect: "error"，见下方警示）
  ▼
⑦ 响应整形（去重扁平 images[]、回显规范 game/source/keyword/keywords、写入 fetched_at / cached / cache）
  ▼
⑧ 统一响应头信封：X-Request-ID、X-API-Version: 1、X-Cache、Cache-Control、安全头 / CSP、CORS 头
```

> **重大运维警示 —— 禁止使用 `redirect: 'error'`**：
> Worker 上游请求统一使用 `redirect: 'manual'`。在 `worker/wrangler.toml` 配置的 `compatibility_date = "2024-11-01"` 下，Cloudflare Workers 运行时对 `redirect: 'error'` 会直接抛出 **`TypeError: Invalid redirect value`**。这一坑曾导致生产环境的森空岛、库街区、QQ、HoYoLAB 全部返回 502，而米游社因为没写 `redirect: 'error'` 所以正常。需要跟随重定向时，必须由代码显式逐跳读取 `Location` 并重新校验白名单（媒体代理最多 3 跳）。仓库以 `worker/tests/compat-guard.test.ts` 静态扫描守护 `worker/src/` 内不得出现 `redirect: "error"` 或 `redirect: 'error'`。
---

## 3. 缓存架构（SQLite vs 三层分层缓存）

### 3.1 两种实现对比

| 维度 | FastAPI 后端 | Cloudflare Worker |
|---|---|---|
| 存储介质 | **SQLite `api_cache` 表**（单表一级持久缓存） | **L0 `MemoryCache`**（isolate 内 Map，默认上限 1024 条）→ **L1 `CacheApiStore`**（`caches.default`，按 COLO 缓存，过期后包体保留 7 天供降级）→ **L2 `D1CacheStore`**（Cloudflare D1 `api_cache` 表，跨 COLO 全局共享） |
| 组合方式 | `CacheStore`（SQLite）+ `store.JsonCache` 封装 TTL / SWR / 单飞 | `LayeredCache` 组合 L0/L1/L2：**读取逐级下探，命中低层后通过 `ctx.waitUntil()` 异步回填上层（promotion）**；写入逐层写；单层异常隔离不影响其它层 |
| 表结构 | `cache_key` PK, `payload` TEXT(JSON), `status` INTEGER, `expires_at` INTEGER, `created_at` INTEGER | D1 `api_cache` 表结构完全同构（另有每天 03:10 Cron `purgeExpired` 清理过期超 7 天的行） |
| 缓存内容 | **只缓存 JSON**（帖子元数据、图片直链、meta 目录），绝不缓存图片/视频字节 | 同左 |
| 键编码 | `utils.sha256_key(*parts)` | `cachekeys.ts` `hashCacheKeyParts(parts)`（算法字节级一致） |

### 3.2 TTL 与 v2 防碰撞键编码

| 缓存对象 | 默认 TTL | 说明 |
|---|---|---|
| `feed` 列表 | **600s**（`FEED_TTL`） | 环境变量设为 `<=0` 时**完全不读写缓存**，直接回源并返回 `X-Cache: BYPASS`（仍做单飞去重） |
| `post` 详情 | **1800s**（`POST_TTL`） | 正常详情缓存 1800s |
| 404 空帖子结果 | **90s** | 上游确认帖子不存在/已删除返回空结果时，缓存 TTL 强制压到 `min(ttl, 90)`，避免上游误报导致长期 404 |
| `meta` 元信息 | **600s**（`META_TTL`） | 键带 `meta:v2` 标识与目录指纹（游戏 ID/别名/sources 变化自动换键） |

**键编码 v2（防 `|` 分隔符碰撞）**：

- 传统 `provider|feed|...` 拼接在游标或关键词本身包含 `|`（如 X 游标 `0|...`）时会发生不同请求映射到同一键的碰撞。v2 改为 **UTF-8 字节长度前缀编码**：

  ```text
  encode(parts) = parts.map(p => `${utf8ByteLength(p)}:${p}`).join("")   // 项与项之间无额外分隔符
  cache_key     = sha256Hex("cg2:" + encode(parts))
  ```

  示例：`["a","bc"]` 编码为 `cg2:1:a2:bc`，与 `["ab","c"]` 的 `cg2:2:ab1:c` 完全不同；含中文时长度按 UTF-8 **字节数**（非字符数）计算。
- **精确 `parts` 结构**（两端一致，字段顺序不可调换）：
  - feed：`["v2", "feed", provider, source, game.id, keyword, cursor ?? "", keywordsKey]`
    - 其中 `keyword` 为归一化后的搜索词（非搜索源为空串 `""`）；`cursor` 为归一化游标（无则 `""`）；`keywordsKey` 为归一化后二步筛选关键词数组的紧凑 JSON 字符串（`JSON.stringify(arr)`，无关键词时为 `"[]"`）。
  - post：`["v2", "post", provider, post_id]`
  - meta：目录指纹 + provider 列表 + API 版本，配合 `meta:v2` 前缀隔离旧版缓存（FastAPI 用 `sha256_key("meta:v2", api_version, provider_ids, fingerprint)`，Worker 键形如 `"meta:v2:" + hashCacheKeyParts(["meta", apiVersion, providerIds, catalogFingerprint])`）。

### 3.3 SWR、单飞与故障降级

| 场景 | 行为与 `X-Cache` |
|---|---|
| 未命中（miss） | 同步回源；**同一键并发 miss 只回源一次**（`inflight` Map 复用 Promise），成功写缓存后返回 `MISS` |
| 命中未过期 | 直接返回缓存值，`X-Cache: HIT` |
| 过期但在 `stale_grace` 内（默认 **3600s**，`STALE_GRACE_SECONDS` 可调） | 立即返回旧值 `200` + `X-Cache: STALE`（`cached: true`），同时后台异步刷新（Worker 用 `ctx.waitUntil()`，FastAPI 用 `asyncio` 后台任务；`refreshing` 集合保证同键后台刷新不叠加） |
| 后台刷新失败（120s 失败标记） | 后台刷新异常时记录失败时间戳（有效期 **`BACKGROUND_FAILURE_TTL_SECONDS = 120s`**）。此后 120s 内命中该过期条目直接返回旧值 `200` + `STALE-ERROR`，**暂停重复触发后台刷新**，防止故障上游被反复冲击；标记过期或刷新成功后恢复正常 SWR |
| 过期超过 `stale_grace`（3600s） | 走同步回源（`MISS`）；若同步回源失败但存在旧值，降级返回旧值 `200` + `X-Cache: STALE-ERROR`，不抛 502 丢数据（完全无旧值才返回 502/503） |
| `refresh=1` 回源失败降级 | `refresh=1` 跳过缓存读取直接回源（成功返回 `BYPASS` 并覆盖缓存）；**若回源抛错但本地存在旧值，降级返回 `200` + `X-Cache: STALE-ERROR`**，响应体 `cache="STALE-ERROR"`、`cached=true`；无旧值才返回 502/503 |

---

## 4. 媒体代理：三大接口选型与前端 direct/proxy 模式

服务端**绝不落盘或长期保存媒体文件**。`/api/image` 默认 **302 重定向到源站 CDN**（浏览器直连，Worker/后端不搬运字节），`stream=1` 时才流式透传；`/api/download` 与 `/api/video` 因语义/防盗链原因必须由服务端流式转发（见下方说明）。

| 对比项 | `GET /api/image` | `GET /api/download` | `GET /api/video`（v1.4 新增） |
|---|---|---|---|
| **定位** | 图片**显示兜底**：默认 302 到源站 CDN（浏览器直连，省流量）；`stream=1` 时服务端流式透传（供 `fetch→blob` / 收藏缓存等需 CORS 的场景） | 图片**保存到本地**下载中转：解决无 CORS 源无法 `fetch → blob` 的问题 | **QQ 视频跨源播放**中转：绕过 QQ 视频 CDN 对第三方 Referer 的 404 防盗链 |
| **典型调用方** | 前端 `imageMode=proxy` 时的画廊卡片与灯箱图片；微博与森空岛图片强制走本接口流式 | 前端下载按钮（森空岛/HoYoLAB/微博直接调用；其它源直连 blob 失败时回退） | Vue 前端灯箱 `LightboxPane.vue` 中 `provider === "qq"` 或 `provider === "weibo"` 的视频播放源 |
| **域名白名单** | 按 provider 分组匹配图片域名：`miyoushe`（`*.miyoushe.com`/`*.mihoyo.com` 等）、`skland`（`bbs.hycdn.cn`/`*.hycdn.cn`/`assets.skland.com`）、`kuro`（`*.kurobbs.com`）、`hoyolab`（`upload-os-bbs.hoyolab.com`/`*.hoyolab.com`）、`qq`（`channel.qpic.cn`/`channelr.photo.store.qq.com`/`*.qpic.cn`）、`weibo`（`wx1~wx4.sinaimg.cn`/`*.sinaimg.cn`）、`bilibili`（`i0~i3.hdslb.com`/`*.hdslb.com`）。可选参数 `provider` 限定分组，省略取并集（**不含 `x`**） | 与 `/api/image` 完全相同的图片白名单与可选 `provider` 参数 | `qchannelvideo.photo.qq.com`（QQ，不带 Referer）与 `f.video.weibocdn.com`（微博，带 `Referer: https://weibo.com/`）（精确主机匹配） |
| **URL 基础校验（不过 → 400 `bad_request`）** | 仅 `https:`；端口仅 443（或省略）；禁止 userinfo；长度 ≤2048；拒绝反斜杠 `\` 与控制字符；hostname 转小写并剥离末尾单个 `.` 后匹配白名单 | 同 `/api/image` | 同左基础校验（https / 443 / 无 userinfo / ≤2048 / 无反斜杠控制符），hostname 须在视频白名单内 |
| **上游请求与重定向** | 默认 302：**不请求上游**，仅白名单校验后 `Location` 指向源站，响应带 `Referrer-Policy: no-referrer`；`stream=1` 时 `redirect: manual`，遇 301/302/303/307/308 逐跳校验 `Location`（新地址必须同样过白名单与分组校验，Worker 先 `cancel()` 上一跳 body），**最多 3 跳**，超跳返回 502 | 与 `/api/image` 完全相同（manual 逐跳校验 ≤3 跳） | `redirect: manual` 逐跳校验（同样最多 3 跳且每跳过视频白名单）；**上游请求头不携带 `Referer`**（并带 `Accept-Encoding: identity`） |
| **Range / 流控制** | 默认 302（空 body，不搬运字节）；`stream=1` 时全量流式返回（200），不缓冲全图 | `Content-Disposition: attachment; filename="..."; filename*=UTF-8''...`；**20MB 上限强制流式字节计数截断**（有无 `Content-Length` 都校验；不透传上游 `Content-Length`），超限中止流并返回 502 | **透传客户端单一 Range**：仅当匹配 `bytes=\d+-\d*`（长度 ≤64）时转发给上游；透传上游 `200`/`206` 状态码、`Content-Range`、`Content-Length`，并返回 `Accept-Ranges: bytes` |
| **Content-Type 校验** | 仅 `stream=1` 请求上游：须为非空 `image/*` 且**拒绝 `image/svg+xml`**；响应只给净化基础类型（如 `image/jpeg`）+ `X-Content-Type-Options: nosniff`；非图片/SVG 返回 **502**。302 模式不读上游 Content-Type | 与 `/api/image` 相同（拒非 `image/*` 与 SVG，净化基础类型 + `nosniff`） | 允许 `video/*` 基础类型（兼容 `application/octet-stream`）；拒绝非视频类型返回 502；带 `nosniff` |
| **Cache-Control** | 302 与 `stream=1` 的 200 均 `public, max-age=86400`；错误 `no-store` | 成功 `public, max-age=86400`；错误 `no-store` | **`private, max-age=60`**（仅浏览器私有缓存，禁止共享 CDN 缓存；错误 `no-store`） |
| **X-Cache** | `BYPASS`（不写服务端 JSON 缓存） | `BYPASS` | `BYPASS` |

### 4.1 前端 `direct` / `proxy` 模式如何选择

- **`direct`（默认）**：图片 `<img src="上游直链" referrerpolicy="no-referrer">` 直连上游 CDN。优点是不消耗 Worker/后端出口带宽、无服务端限流压力；适合大多数网络环境。米游社、库街区、HoYoLAB、QQ、Bilibili 图片均按此直连展示（QQ 图片靠 `no-referrer` 过防盗链；Bilibili 有 `ACAO:*` + 长缓存，网格缩略图追加 `@640w.webp`）；森空岛因 CDN 缺少缓存响应头固定走流式（见下）。
- **`proxy`**：用户在设置页把「图片来源」切到 `proxy`（`settings.imageMode = 'proxy'`）后，`frontend/src/api/client.ts` 的 `imageUrl()` 会把图片地址改写为 `/api/image?url=<encoded>`。服务端默认返回 **302** 到校验通过的源站 CDN，浏览器直连图片，**不消耗 Worker 带宽**；只有收藏页缓存缩略图等 `fetch → blob` 场景才用 `thumbStreamUrl()` 加 `stream=1` 由 Worker 返回字节流。
- **HoYoLAB 特殊情况**：其 API（`bbs-api-os.hoyolab.com`）国内被墙，数据由 Worker 代理回源；但图片 CDN（`upload-os-bbs.hoyolab.com`）国内可直连，因此图片显示默认直连，`proxy` 模式下也是 302 到源站，不经过 Worker 搬运；下载因 CDN 无 CORS 仍走 `/api/download` 流式 attachment。
- **两种模式下的强制例外**：
  - **微博强制流式**：`*.sinaimg.cn` 无 Referer 返回 403 且无 ACAO，前端对 `weibo` 图片始终走 `/api/image?url=...&stream=1`（不直连、不 302），网格缩略图换 `/mw1024/`（`width ≤ 320` 的用途落 `/small/`；36 张实测 p50 292 KB / max 642 KB，用户口径「清晰度优先」）、灯箱舞台换 `/orj1080/`（`stageUrlFor()`）；视频走 `/api/video`；下载走 `/api/download`。服务端对命中 `*.sinaimg.cn` 的 URL 也强制流式并带 `Referer: https://weibo.com/`。
  - **森空岛强制流式**：`bbs.hycdn.cn` 响应缺少 `Cache-Control`（只有 ETag / `Vary: Origin`），回看时浏览器可能重新请求；前端对 `skland` 图片也始终走 `/api/image?url=...&stream=1`，由服务端返回 `Cache-Control: public, max-age=86400`，使 Service Worker Cache Storage 与局域网 HTTP 下的浏览器 HTTP 缓存都能命中。网格与灯箱 / 详情舞台都用官方样式 `style/thumbnail`（短边 492，18 张实测 15–72 KB、p50 35 KB）—— 用户口径「**省流量优先**」：上一轮舞台用的 `style/item_style` 是与原图同尺寸再编码（86–1397 KB、p50 690 KB，中位约 20 倍、最贵 1.40 MB），而 `style/thumbnail` 在 682×640 的桌面舞台框上要放大 1.0–1.39×、略软，用户接受；hycdn 只认 `thumbnail` / `item_style` / `small`，`image/resize,*` 403，没有中间档。
  - **Bilibili 缩略图**：`i0~i3.hdslb.com` 支持 URL 后缀缩放 `@640w.webp`（实测 1080×1920/348KB → 640×1138/45KB，WebP）；`frontend/src/lib/thumb.ts` 对 `*.hdslb.com` 网格图追加/替换该后缀（已有 `@...` 时覆盖），灯箱与下载仍取原图。
  - **图片三档（网格 / 灯箱舞台 / 原图）**：`withThumb`（网格：微博 `/mw1024/`（清晰度优先，36 张实测 p50 292 KB / max 642 KB）、`width ≤ 320` 落 `/small/`、森空岛 `style/thumbnail`、B 站 `@640w.webp`、OSS 四家 `image/resize,w_640,h_960/format,webp/quality,q_60`、X `name=small`、QQ `!/b=`）/ `withStagePreview`（灯箱舞台：只微博 `/orj1080/` 与森空岛 `style/thumbnail`（省流量优先，15–72 KB / p50 35 KB）降档，其余源即原图）/ `imageUrlFor`（原图：下载、`#lbOpen` 新窗口、缩放层「原图」）。动图与视频不降档；`frontend/tests/perf_check.mjs` 的 B7 对微博单独一档预算（`thumbBytesMaxWeibo`：strict 768 KB / loose 1.2 MB，按 `/mw1024/` 实测 max 642 KB 留余量）。
  - **`x` 强制直连**：X 的图片/视频地址本身就是 X-Proxy 的 `/media/*` 公开地址（自带 `ACAO: *` 与无 Referer 限制），`frontend/src/lib/thumb.ts` 对 `provider === 'x'` 强制返回 `direct`，即使设置 `proxy` 也不会走 `/api/image`。
  - **下载策略独立于显示策略**（`frontend/src/lib/download.ts`）：`skland` / `hoyolab` / `weibo` 因 CDN 无 `Access-Control-Allow-Origin` 直接走 `/api/download`；其它 provider 先尝试 `fetch(url, { mode: "cors", referrerPolicy: "no-referrer" })` 拿 blob，一旦失败（如 QQ 图床防盗链或 CORS 拦截）**自动回退 `/api/download`**。
  - **视频播放策略**：库街区/米游社视频直链带 `ACAO: *` 直接播放；QQ 视频直链（`qchannelvideo.photo.qq.com`）对第三方 Referer 返回 404（Chromium 对 `<video>` 即使带 `referrerpolicy="no-referrer"` 仍会发送 Referer），因此灯箱自动包装为 `/api/video?url=...` 播放（不依赖 `imageMode` 开关）。
  - **为什么不能全部 302**：`/api/download` 若 302，`<a download>` 在跨域跳转后会丢失 `download` 属性与文件名，变成内联打开图片；`/api/video` 若 302，浏览器直连 QQ 视频 CDN 会因 Referer 返回 404。实测确认后两者保留服务端流式转发。
---

## 5. 数据源架构与 Provider 接口规范

### 5.1 统一 Provider 接口

所有数据源实现同一套适配器协议，对上层路由完全屏蔽上游字段差异：

| 能力 | Cloudflare Worker（`worker/src/providers/base.ts`） | FastAPI（`backend/cosgallery/providers/base.py`） | 职责 |
|---|---|---|---|
| 元数据目录 | `readonly games: GameDescriptor[]`（`id`、`name`、`aliases`、`sources[]`、可选 `channels[]`） | `list_meta() -> ProviderMeta` | 驱动 `/api/meta`，声明该源支持的游戏与每个游戏实际支持的 `sources`（前端唯一筛选依据）；v1.7 起可附带静态 `channels` 分区枚举 |
| 列表获取 | `fetchFeed(context, query: FeedQuery): Promise<FeedPage>` | `feed(game, source, *, keyword="", cursor=None, keywords=None) -> FeedPage` | 拉取一页帖子，归一化为 `PostSummary[]`（含 `tags`、`text`、`post_type`、`video` 元信息）与 `next_cursor` / `has_more` |
| 单帖详情 | `fetchPost(context, postId): Promise<PostDetail \| null>` | `post_detail(post_id) -> dict \| None` | 返回正文块 `content[]`、扁平 `images[]`、`stats`、`tags`、可播放 `video.url`（`duration` 秒）与 `fetched_at`；确认不存在返回 `null`（上层映射 404） |
| 图片域名白名单 | `readonly imageHosts: string[]`（X 为 `[]`） | 配置/安全模块白名单（`security.validate_image_url`） | 限制 `/api/image` 与 `/api/download` 可访问的主机范围 |

路由层统一用 `flattenImages(posts, limit)` 把 `posts[].images` 按 URL **去重**后展平，并按 `count` 截断生成响应的 `images[]`（`count` 省略/0 时不截断）。`post_id` 只在同一 provider 内唯一，跨源唯一性需配合 `provider`。

### 5.2 各源真实目录（games × sources）

以下已与两端 `list_meta` / `games` 代码逐一核对（2026-12-30）：

| 顺序 | provider id（名称） | 游戏（顺序）与支持的 `sources` |
|---|---|---|
| 1 | `miyoushe`（米游社） | 共 5 个游戏分区：<br/>• `原神`、`崩坏3`、`大别野`：`hot, latest, daily, weekly, monthly, search`（6 个）<br/>• `星穹铁道`、`绝区零`：`hot, latest, search`（3 个；上游 `getImagePostList` 对这两个分区恒返回空列表，故不开放榜单）<br/>**所有游戏均不提供 `curated`**（上游精品接口 `forumGoodPostFullList` 于 2026-12 被官方下线，HTTP 404，已从目录彻底移除）。 |
| 2 | `skland`（森空岛） | `明日方舟`、`终末地`：`hot, latest, search`（3 个） |
| 3 | `kuro`（库街区） | `鸣潮`：`hot, latest, search`（3 个） |
| 4 | `qq`（QQ 频道） | 按代码顺序：`原神`、`绝区零`、`蔚蓝档案`、`鸣潮`：`hot, latest`（2 个，**均无 `search`**） |
| 5 | `weibo`（微博） | 9 个游戏分区（`原神`、`绝区零`、`星穹铁道`、`鸣潮`、`终末地`、`白银之城`、`异环`、`蔚蓝档案`、`明日方舟`）+ `cosplay`（`Cosplay 综合`）= **10 个分区**，均为 `hot, latest, search`（3 个） |
| 6 | `bilibili`（Bilibili） | 9 个游戏分区（`原神`、`绝区零`、`星穹铁道`、`鸣潮`、`终末地`、`白银之城`、`异环`、`蔚蓝档案`、`明日方舟`）+ `cosplay`（`Cosplay 综合`）= **10 个分区**，均为 `hot, latest, search`（3 个） |
| 7 | `hoyolab`（HoYoLAB） | `原神`：`topic, cos, search`（3 个）<br/>`绝区零`：`cos, search`（2 个）<br/>`星穹铁道`：`topic, cos, search`（3 个） |
| 8 | `x`（X (Twitter)） | 9 个游戏分区（`原神`、`绝区零`、`星穹铁道`、`鸣潮`、`终末地`、`白银之城`、`异环`、`蔚蓝档案`、`明日方舟`）+ `cosplay`（`Cosplay 综合`）= **10 个分区**，均为 `hot, latest, search`（3 个）。**API 开放（`provider=x` 可调），网页前端通过 `HIDDEN_PROVIDER_IDS` 暂时隐藏。** |

### 5.3 上游鉴权、接口与特殊机制差异

| provider | 上游接口与鉴权机制 | 榜单/搜索与分页要点 | 媒体与防盗链注意 |
|---|---|---|---|
| **米游社 `miyoushe`** | **公开 GET 接口**（`https://bbs-api.miyoushe.com/post/wapi/...`），无需 Cookie 或 DS 签名，带常规浏览器 UA 即可 | • `hot`：`getForumPostList` + `is_hot=true`<br/>• `latest`：`getForumPostList` + `sort_type=2`（官方枚举 `BY_CREATE`，**按发布时间倒序**；`sort_type=1` 为回复排序易与热门混淆）<br/>• `daily/weekly/monthly`：`getImagePostList`（`type=1/2/3`），一次性榜单不支持游标翻页<br/>• `search` / 带 `keywords` 的列表源：`searchPosts`<br/>• 游标 `cursor` 为上游返回的 `last_id`（数字帖子 ID 字符串） | 图片 CDN（`upload-bbs.miyoushe.com` 等）带 `ACAO: *`，可直接显示与 blob 下载。视频取 `vod_list[].resolutions` 的 mp4（优先 1080P） |
| **森空岛 `skland`** | **游客 token + HMAC-SHA256 签名 + MD5**：<br/>1. `GET /web/v1/auth/refresh` 获取 32 位 hex 游客 token（或预置 `SKLAND_TOKEN`），复用缓存于 StringCache（Memory + Cache API 分层）；<br/>2. 每次请求构造 `s = path + query + ts + JSON({platform:"3",timestamp:ts,dId:"",vName:"1.0.0"})`（ts 为秒级），计算 **`sign = md5(hmac_sha256_hex(token, s))`** 并放入签名请求头（上游 fetch 统一 `redirect: "manual"`） | • `hot`：`/web/v2/home/index` `sortType=1`；`latest`：`sortType=2`（`pageSize<=10`）<br/>• `search`：`/web/v2/search/item`（`sortType=2`、`pageSize=10`）<br/>• 游标为上游 `pageToken`（非空白文本） | 图片 CDN `bbs.hycdn.cn` **无 CORS (`ACAO` 缺失)** 且**无 `Cache-Control`**：前端图片统一走 `/api/image?stream=1` 以获得可缓存响应头（SW / HTTP 缓存），下载走 `/api/download`；网格缩略图用官方 OSS 样式 `?x-oss-process=style/thumbnail`（原图 4590×4590 / 511 KB → 492×492 / 29 KB）；灯箱 / 详情舞台用 `?x-oss-process=style/item_style`（与原图同尺寸再编码，18 张实测 86–1397 KB、p50 690 KB，比裸原图小 13–22%，最贵 4333×6500 = 1.40 MB；`style/thumbnail` 短边只有 492，桌面舞台框 682×640 要放大 1.0–1.39× 偏软；hycdn 只有 `thumbnail` / `item_style` / `small` 三个样式名）；下载 / 「原图」入口仍拿裸原图 |
| **库街区 `kuro`** | **devCode 设备码**：生成 32 位随机字母数字串作为 `devCode` 与 `distinct_id` 请求头，无需登录；设备码缓存在 StringCache 中复用。**失效换码重试**：当上游返回设备码失效/风控错误码时，`resetDeviceCode()` 清除缓存并生成新设备码重试一次 | 鸣潮固定 `gameId=3, forumId=17`；`search` 走 `/forum/search/v2/post`（`pageIndex` 页码翻页，清理标题高亮标签）；游标为正整数页码字符串 | 图片 `*.kurobbs.com` 带 `ACAO: *`；视频用上游 `playAuth`（含 STS 临时凭证）向阿里云 VOD 换取带签名 MP4（含 HMAC-SHA1 RPC 签名逻辑） |
| **QQ 频道 `qq`** | **公开 gotrpc POST + 固定游客 Cookie**：<br/>• 列表 `POST GetChannelTimelineFeeds`（`x-oidb` JSON 头：`uint32_service_type=11`、`uint32_command="0x10f2"`）<br/>• 详情 `GetFeedDetail`（`uint32_service_type=14`、`uint32_command="0x10f4"`）<br/>• 固定 Cookie：`p_uin=o09000002`（代码同时带 `uin=o09000002; uuid=o09000002`），免登录、无需 EdgeOne JS 挑战<br/>• 子频道映射（`slug / channelId`）：原神 `yuanshen / 639769143`、绝区零 `juequling / 659682811`、蔚蓝档案 `bluearchive / 652757409`、鸣潮 `175g18elhs / 41475461`（频道内版块名「Cos专区」） | • 仅 `hot`（`sortOption=0`）与 `latest`（`sortOption=1`）。**无 `search`**：QQ 频道内搜索需登录态，调用返回 `retcode=4000`，故 meta 不声明 `search`。<br/>• **二步筛选 `keywords`**：不拼进上游搜索词，只在当前时间线本页结果上按标题/正文/标签/作者 AND 过滤。<br/>• 游标 `feedAttchInfo` **原样透传**（含 `&`、`=`，校验为 `^[\x21-\x7e]+$` 可见 ASCII，客户端须 URL 编码回传） | • 图片 `picUrl` 把 **`!/b=` 改写为 `!/o=`** 获取高清原图，域名 `channel.qpic.cn` 有防盗链：`<img>` 必须 `referrerpolicy="no-referrer"`。<br/>• 视频 `playUrl`（`qchannelvideo.photo.qq.com`）拒绝第三方 Referer（返回 404），前端播放自动改走 `/api/video` 中转（§4） |
| **微博 `weibo`** | **匿名游客 Cookie + 公开 PC Ajax 接口**：<br/>1. `POST https://visitor.passport.weibo.cn/visitor/genvisitor2`（固定表单）铸造游客 `SUB` / `SUBP`，缓存 6h（Worker StringCache / FastAPI 内存 + asyncio.Lock 单飞）；<br/>2. 请求头带桌面 UA、`Referer: https://weibo.com/`、`Cookie: SUB=...; SUBP=...`；遇 `ok=-100` 清缓存重铸并重试一次 | • 搜索 `/ajax/statuses/search?q=&page=[&xsort=hot]`（每页约 44~49 条），`hot` 传 `xsort=hot`，`latest`/`search` 默认按时间；查询池与 X 源一致，`search` 自动补 `cosplay` 与分区游戏名；过滤规则同 X（hasCos + 游戏别名，跳过广告/无媒体/重复）；标签取 `topic_struct[].topic_title` 与正文 `#话题#`<br/>• 游标：`hot/latest` 为 `{queryIndex}|{page}`，`search` 为页码；一次 feed 最多 3 次上游请求，过滤后 <8 条继续翻页 | 图片 `*.sinaimg.cn` 必须带 `Referer: https://weibo.com/` 才 200（无 Referer 403），无 ACAO → 强制 `/api/image?stream=1`（不 302），网格缩略图 `/mw1024/`（36 张实测 `/mw2000/` p50 555 KB → `/mw1024/` p50 292 KB / max 642 KB，清晰度优先；`width ≤ 320` 落 `/small/`）、灯箱舞台 `/orj1080/`（23–419 KB）；视频 `f.video.weibocdn.com` 走 `/api/video`（带 Referer）；下载走 `/api/download`（仍拿裸原图 `/large/`） |
| **Bilibili `bilibili`** | **匿名游客 Cookie + B 站专栏搜索**（生产 Worker 经 EdgeOne relay：`BILI_RELAY_URL` + `BILI_RELAY_SECRET`，HMAC 签名转发 `api.bilibili.com`/`www.bilibili.com`；未配置/relay infra 失败回退直连；412 不回退直连）：<br/>1. `GET https://api.bilibili.com/x/frontend/finger/spi` 取 `b_3/b_4` → Cookie `buvid3/buvid4`（缓存 6h，Worker StringCache / FastAPI 内存 + 锁）；<br/>2. 搜索 `GET https://api.bilibili.com/x/web-interface/search/type?search_type=article&keyword=&page=&order=`（`hot=click`、`latest/search=pubdate`，每页 20 条、最多 50 页） | • 查询池/过滤与 X 一致（10 分区、hasCos + 游戏别名、标签取 `#话题#`）；<br/>• 详情 `GET https://www.bilibili.com/read/cv<id>/?from=search`（跳转 `/opus/<id>`，解析 `window.__INITIAL_STATE__.detail`，解析失败用 opus/detail API 兜底，再失败用搜索封面 + desc）；正文图片取 `MODULE_TYPE_CONTENT` 的 `pic.pics`；<br/>• 游标：`hot/latest` 为 `{queryIndex}|{page}|{offset}`、`search` 为 `{page}|{offset}`；每次 feed 最多 3 个搜索页，凑够 8 条即停（剩余同页用 offset 续读） | 图片 `i0~i3.hdslb.com` 有 `ACAO: *` 与 `Cache-Control: max-age=31536000`，无需 Referer，默认直连/302；网格缩略图用 `@640w.webp`（1080×1920/348KB → 640×1138/45KB），灯箱/下载原图；`/api/image?stream=1` 用于收藏缩略图与下载兜底 |
| **HoYoLAB `hoyolab`** | 公共社区接口（当前无需 DS 签名），宿主 **`https://bbs-api-os.hoyolab.com`**。真实路径：<br/>• 话题：`/community/painter/wapi/topic/post/new`（旧 `/topic/post/list` 实测恒空，不用）<br/>• 搜索：`/community/search/wapi/search/post`（`page_num` 1 起，`order_type=2`）<br/>• 详情：`/community/post/wapi/getPostFull`<br/>**地区封锁与代理**：该 API 域名在中国大陆被封锁，无法直连，自托管/本地需配置 `COS_HOYOLAB_PROXY`（Worker 部署在境外边缘网络可直接访问）。图片 CDN `upload-os-bbs.hoyolab.com` 国内可直连但无 CORS | • `topic`：服务端聚合预设 Cos 话题 ID（原神 `[358, 942]`，星穹铁道 `[418333]`），游标为 `话题序号:内部游标`；绝区零无 `topic`<br/>• `cos`：固定关键词 `cosplay` 搜索（无需 `keyword`）<br/>• `search`：使用 `keyword` 搜索<br/>• 跳过无图的 YouTube embed 视频帖 | 图片 `upload-os-bbs.hoyolab.com` 可直连显示但无 `ACAO`，下载走 `/api/download` |
| **X `x`** | 统一经自建 **X-Proxy** 只读代理（`COS_X_PROXY_BASE` / Worker `X_PROXY_BASE`），Worker/后端**不直连 `x.com`、不保存 X Cookie**（搜索所需的 Cookie 托管在 X-Proxy 侧） | • `hot` = X-Proxy 上游 `Top` 搜索，`latest` = `Latest` 搜索，`search` 走 X-Proxy `/api/search`（`f=latest`）。<br/>• 按 10 个分区的查询词池（`X_QUERY_POOLS`）轮询补 `cosplay` 与游戏词，游标 `"{queryPoolIndex}|{上游cursor}"`（最长 2048 字符） | 不直连 `pbs.twimg.com`；`images[].url` 与视频 `url` 指向 X-Proxy 的 `/media/*`（带 `ACAO:*`、支持 Range）。前端对 `x` 强制媒体直连，不走 `/api/image` 白名单 |

### 5.4 v1.7 兼容加字段（B 档）的落点与双端一致性

全部为**响应可选字段**：不新增 path、不改查询参数 / 游标、不改缓存键与 TTL、不改既有字段语义。

| 字段 | 后端（FastAPI）落点 | Worker 落点 | 数据来源 |
|---|---|---|---|
| `author_info` | `providers/base.py` 的 `make_author_info`，8 个 provider 各自填：`miyoushe.py` / `weibo.py` / `skland.py` / `kuro.py` / `qq.py` / `hoyolab.py` / `bilibili.py`（另加 `avatar_for_mid` 名片补头像 + `bilibili:avatar:<mid>` 缓存）/ `x.py` | `providers/base.ts` 的 `toAuthorInfo`，各源 provider 同款（`StringCache` 缓存 `bilibili:avatar:<mid>`） | 米游社 `user.{uid,nickname,avatar_url,introduce,certification.label,level_exp.level}`；weibo `user.{idstr,avatar_hd/avatar_large/profile_image_url}`；skland `user.{id,avatar,profile}`；kuro `userId`/`userHeadUrl`/`userLevel`；qq `poster.{id,icon.iconUrl}`；hoyolab `user.{uid,avatar_url}` + `certification.desc` + `level_exp.level`；bilibili `module_author.face`（缺失用名片接口补）；x `author.avatar`（无 uid） |
| `copyright` | `make_copyright` + miyoushe `_compat_fields` | `toCopyright` + miyoushe `compatExtras` | 米游社 `post.{is_original,republish_authorization}`（`is_original` 归一化为布尔；授权值保留整数，1 = 禁止转载） |
| `is_ai` | `ai_flag` + miyoushe `_compat_fields` | `aiFlagOf` + miyoushe `compatExtras` | 米游社 `post.ai_content_type`（缺失/空串 = 未知；`AI_CONTENT_TYPE_NONE` = false；其它非空值 = true） |
| `stats`（feed） / `stats.bookmarks`（详情） | `make_feed_stats` / `make_detail` 的 stats | `toFeedStats` / miyoushe `normalizeDetail` | 米游社 `stat.{like_num,bookmark_num,reply_num,view_num}` |
| `forum` | `make_forum` + miyoushe `_forum` | `toForum` + miyoushe `forumOf` | 米游社 `forum.{id,name}`（缺对象时回退 `post.f_forum_id`） |
| `/api/meta` 的 `channels`（根级 + `games[]`） | `GameSpec.channels`（`ChannelSpec`）+ `AppContext.meta_payload` 聚合根级 | `GameDescriptor.channels` + `buildMetaPayload` 聚合根级 | 静态表（米游社每个游戏 1 个 forum；不发上游请求） |

**双端一致规则**：

1. **缺失不写键**：拿不到字段时返回对象里**不出现**该键（不是 `null`、不是 0、不是 `false`）——调用方按「缺失 = 未知」处理；旧客户端与旧缓存条目天然兼容。
2. **不重复昵称**：`author_info` 只在拿到昵称之外的档案字段（uid / avatar / introduce / certification / level 任一）时才输出（昵称始终在既有的 `author` 字符串里）。
3. **扁平 `images[]` 不变**：新增字段只挂在 `posts[]` 与详情上；`flatten_images` / `flattenImages` 维持 13 键（前端按 `post_id` 关联 `posts[]`），避免每张图重复档案对象撑大响应。
4. **缓存**：feed/post 缓存键不变（旧条目在 TTL / SWR 宽限内没有新字段）；meta 缓存键含目录指纹，`channels` 进入 `providers` 后自动换键。需要立刻拿到新字段只能带 `refresh=1`。
5. **覆盖范围**：`author_info` 已覆盖 8 个源（米游社 / 微博 / 森空岛 / 库街区 / QQ 频道 / HoYoLAB / Bilibili / X；X 无 uid，档案件数看 `docs/API.md` 的「各源字段可用性」表）；`copyright` / `is_ai` / `forum` / `stats` 目前仍只有米游社上游提供，其它源按「缺失不写键」处理。后续逐源接入属于兼容加字段，不改契约。
6. **契约与文档**：`docs/API-CONTRACT.md` §4.2/§4.3/§4.4/§4.8、`docs/API.md` 对应章节与本文件同步更新；`paths` 仍为 9 个（`test_contract_parity.py` 断言继续成立）。Worker 手写 OpenAPI（`routes/docs.ts`）的 `POST_SCHEMA` / `POST_DETAIL_SCHEMA` / `META_SCHEMA` 已补对应可选属性。

---

## 6. 错误模型与错误码表

所有非 2xx 的 JSON 错误响应统一形状：

```json
{ "detail": "中文可读说明（文案可能微调，勿按它分支）", "code": "machine_readable_code", "request_id": "与 X-Request-ID 相同" }
```

调用方应**按 `code` 分支**（`detail` 仅用于展示）。v1 只定义以下 **6 个稳定错误码**：

| HTTP 状态码 | `code` 字符串 | 触发场景 | 客户端建议处置 |
|---|---|---|---|
| **400** | `bad_request` | 不支持的 `provider`/`game`/`source`（含已下线的 `curated`）；`source=search` 缺 `keyword` 或 `keyword` >100 字符；`keywords` 超 20 个或单项 >64 字符；`count` 非整数/超 500；`cursor` 超 2048 或不符合该源格式；`refresh` 非 0/1；`post_id` 非 ASCII 格式；媒体 `url` 非 https、非 443、含 userinfo、超 2048 或不在白名单 | 参数错误，修正请求前**不要重试**。这些校验发生在回源前，不计入源健康失败 |
| **404** | `not_found` | 帖子不存在或已删除（空结果服务端只缓存 90s）；或请求了不存在的 `/api/*` 路径（非 `/api` 静态路径在 Worker 下回退 SPA `index.html`） | 提示「内容不存在」；返回列表刷新 |
| **429** | `rate_limited` | 触发 per-IP 限流（`/api/health` 豁免） | 读取响应头 `Retry-After` 秒数退避后再重试，避免并发重试风暴 |
| **500** | `internal_error` | 服务内部未捕获异常（由最外层中间件/onError 兜底并补齐 `X-Request-ID` 等头） | 记录 `request_id` 上报排查，避免无节制自动重试 |
| **502** | `upstream_error` | 上游社区/代理请求失败、超时、返回非预期状态或格式；或媒体上游非图片/SVG、下载超 20MB、媒体重定向超过 3 跳、视频上游非视频/拉取失败 | 瞬时故障可指数退避重试 1~2 次；若持续失败且缓存有旧数据，缓存层通常已降级为 `200 STALE-ERROR` |
| **503** | `upstream_unavailable` | 某 provider 在统计窗口（默认 60s）内连续失败达到阈值（默认 5 次），进入降级保护状态 | 稍后重试或切换其它 provider；前端提示「数据源暂不可用」 |

---

## 7. OpenAPI 与文档同步机制

### 7.1 `/api/docs.md` 的唯一真源与同步链

```text
                      docs/API.md   （Markdown 唯一真源，入库维护）
                              │
          ┌───────────────────┴────────────────────┐
          │ 手动执行同步脚本（改完 API.md 必做）       │
          ▼                                        ▼
 python3 backend/scripts/sync_docs.py      cd worker && node scripts/sync-docs.mjs
          │                                        │
          ▼                                        ▼
 backend/cosgallery/data/API.md           worker/src/generated/api-doc.ts
 （打包进 Python 包的资源文件）             （export const API_DOC_MD = "<转义全文>"）
          │                                        │
          ▼                                        ▼
 FastAPI GET /api/docs.md                  Worker GET /api/docs.md
 routes.py 读包内 data/API.md              docs.ts 直接返回 API_DOC_MD
 （回退仓库 docs/API.md）                   （Worker 无文件系统，构建期内联）
          │                                        │
          └───────────────────┬────────────────────┘
                              ▼
        Content-Type: text/markdown; charset=utf-8
        Cache-Control: public, max-age=300
                              │
                              ▼
   前端设置页「API 参考」 frontend/src/components/ApiReference.vue
   fetch(apiUrl("/api/docs.md")) → marked 解析 Markdown（GFM 表格）
   → DOMPurify 严格消毒（USE_PROFILES html、禁 form/input/svg/math 等标签与 style 属性）
   → safeHttpUrl 二次校验链接 href（非法链接去 href 标记 deadlink，安全外链加 noopener noreferrer）
   → 自动为 h2/h3 生成目录锚点并渲染
```

**运维与开发纪律**：

1. **只改源头 `docs/API.md`**（契约边界变更同时改 `docs/API-CONTRACT.md` 与代码），然后**必须执行两个同步命令**，否则线上 `/api/docs.md` 与设置页「API 参考」仍是旧内容：
   ```bash
   python3 backend/scripts/sync_docs.py
   cd worker && node scripts/sync-docs.mjs
   ```
   两个生成物（`backend/cosgallery/data/API.md` 与 `worker/src/generated/api-doc.ts`）由脚本生成，**不要手工编辑**。
2. 前端 `ApiReference.vue` 之所以必须经过 DOMPurify 消毒，是因为 Markdown 来自公开接口 `/api/docs.md`；即使文档本身可信，也强制禁掉表单、脚本向量、SVG/MathML 与内联 `style`，并对所有链接 `href` 做二次白名单校验。

### 7.2 OpenAPI 规范的生成与一致性

| 端 | `/api/openapi.json` 来源 | 说明 |
|---|---|---|
| FastAPI 后端 | `app.openapi()`（依据 `routes.py` 装饰器、`Query` 声明、Pydantic `ErrorResponse` 与 `OPENAPI_TAGS` 运行时生成，并经 `app.py::_custom_openapi` 展平 `count` 的 `anyOf`） | `app.py` 中的 `API_DESCRIPTION` 字符串作为 `info.description`；`docs_url`/`redoc_url` 关闭，统一走 JSON |
| Worker | `worker/src/routes/docs.ts` 中 `buildOpenApi(version)` 内联对象 | 手写但与契约对齐，共 9 个 `paths` 键；`info.description` 说明 7 provider 及前端隐藏 `x` 的事实 |

- 两端 `paths` 都恰好包含 9 个接口路径：`/api/health`、`/api/meta`、`/api/feed`、`/api/posts/{post_id}`、`/api/image`、`/api/download`、`/api/video`、`/api/openapi.json`、`/api/docs.md`。
- 注意：Worker OpenAPI 的 `source` schema `enum` 为了描述 v1 历史词表保留了 `curated` 字面量，但**运行时 `/api/meta` 不再返回任何 `curated`，请求 `source=curated` 会被运行时参数校验以 400 拒绝**。调用方务必以 `/api/meta` 返回的 `sources` 为准。

---

## 8. 关键配置项速查（Worker / FastAPI）

| 环境变量（Worker） | 环境变量（FastAPI `COS_` 前缀） | 默认值 | 作用 |
|---|---|---|---|
| `FEED_TTL` / `POST_TTL` / `META_TTL` | `COS_FEED_TTL` / `COS_POST_TTL` / `COS_META_TTL` | `600` / `1800` / `600` | JSON 缓存 TTL（秒）；`<=0` 不读写缓存 |
| `STALE_GRACE_SECONDS`（兼容 `CACHE_STALE_GRACE`） | `stale_grace` 配置项 | `3600` | SWR 宽限期（秒） |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW` | `COS_RATE_LIMIT_CAPACITY` / `COS_RATE_LIMIT_REFILL` | `120` / `60`；`60` / `1.0` | Worker 窗口配额 / FastAPI 令牌桶容量与每秒回填 |
| `UPSTREAM_TIMEOUT_MS` | 上游超时配置项 | `15000`（ms） | 上游请求超时控制 |
| `IMAGE_MAX_BYTES` | 下载大小上限配置 | `20971520`（20MB） | `/api/download` 强制截断阈值 |
| `CORS_ORIGINS` | `COS_CORS_ORIGINS` | Worker 生产配置含本站与 ZZZBlog 各部署域 | 跨域白名单（逗号分隔，Worker 支持 `*`） |
| `SKLAND_TOKEN` | 森空岛预置 token 配置 | 空（自动申请游客 token） | 森空岛预置 token |
| `X_PROXY_BASE` / `X_MEDIA_BASE` | `COS_X_PROXY_BASE` / `COS_X_MEDIA_BASE` | 生产指向 X-Proxy 域名 | X 数据源 API 与媒体基址 |
| `BILI_RELAY_URL` / `BILI_RELAY_SECRET` | 无（后端本地直连/走代理） | `https://bilibili-proxy.sumuxi.cfd` + 密钥 | B 站 EdgeOne 中转（HMAC 签名，仅 `api.bilibili.com`/`www.bilibili.com`）；未配置或 relay 不可用时回退直连 |

更完整的部署命令、nginx 反代与 Cloudflare 面板配置参见 [DEPLOY.md](./DEPLOY.md) 与 [cloudflare-worker.md](./cloudflare-worker.md)。
