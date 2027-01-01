# 架构说明（cosgallery）

> 目标：一个**公开、只读、无账号**的 Cos 作品浏览站，聚合米游社 / 森空岛 / 库街区 / QQ 频道 / 微博 / Bilibili / HoYoLAB / X (Twitter) 八家社区（网页前端当前展示前 7 家），覆盖 9 款游戏 + Cosplay 综合。
> 本文说明**为什么这样拆**、**数据怎么流**、**哪些不变量不能破**。接口字段以 [API-CONTRACT.md](./API-CONTRACT.md) 为准。

---

## 1. 定位与不变量

| 不变量 | 含义 | 破了会怎样 |
|---|---|---|
| 公开只读 | 没有任何写接口、没有账号体系 | 需要鉴权/风控/合规，成本翻倍 |
| 无服务端状态 | API 不依赖会话；收藏/设置都在浏览器 | 无法水平扩容，缓存难做 |
| 图片不进服务端 | 服务端只搬运 JSON（帖子元数据 + 图片直链） | 带宽/存储/版权风险全部上来 |
| 契约唯一 | 三端共用 [API-CONTRACT.md](./API-CONTRACT.md) | 前端/后端/Worker 各写一套，必然漂移 |
| 上游可降级 | 任何一家挂掉，站点其余部分可用 | 一个平台风控就整站 5xx |

产品侧已确认的裁剪（不要再加回来）：
多图下载/下载队列/归档/`/media`、定时任务、服务端收藏、服务端设置 `PUT /api/config`、`/api/stats`。
收藏 → 浏览器 IndexedDB；设置 → 纯前端 localStorage（默认游戏、默认来源、每页张数、图片来源）；收藏管理（导出/导入/清空）是收藏页上的操作，不是服务端配置。

---

## 2. 单仓多端结构

```
cosgallery/
├── backend/                 # FastAPI + Python 3.13（参考实现 / 自托管后端）
│   ├── cosgallery/
│   │   ├── app.py           # create_app() 工厂：中间件、CORS、错误处理、路由挂载
│   │   ├── routes.py        # /api/* 路由（薄层：参数校验 + 调 provider + 整形）
│   │   ├── providers/       # 数据源适配器（见 §4）
│   │   │   ├── base.py      # Provider 协议 + 数据类型
│   │   │   ├── miyoushe.py  # 米游社
│   │   │   ├── skland.py    # 森空岛（游客 token + HMAC/MD5 签名）
│   │   │   ├── kuro.py      # 库街区（devCode）
│   │   │   ├── hoyolab.py   # HoYoLAB（公开接口；国内需代理）
│   │   │   ├── x.py         # X (Twitter)，经 X-Proxy 只读代理
│   │   │   └── catalog.py   # 游戏/来源目录（meta 的数据来源）
│   │   ├── store.py         # 缓存存取（SQLite api_cache）+ TTL / SWR / 单飞 / 降级
│   │   ├── security.py      # 图片 URL 白名单 / SSRF 校验
│   │   ├── ratelimit.py     # 令牌桶
│   │   ├── config.py        # 环境变量 + 默认值（不再有 config.json 写接口）
│   │   └── errors.py        # 统一错误体与错误码
│   ├── tests/               # pytest 契约测试（用例随裁剪同步）
│   ├── pyproject.toml
│   └── run.sh
├── frontend/                # Vue 3 + Vite + TS 静态站（唯一前端）
│   ├── src/
│   │   ├── api/             # API 客户端（fetch 封装、VITE_API_BASE、类型）
│   │   ├── stores/          # Pinia：favorites / settings / gallery / viewer / toast
│   │   ├── router/          # hash 路由（#/gallery、#/favorites、#/settings）
│   │   ├── views/           # 页面（画廊 / 收藏 / 设置）
│   │   ├── components/      # 卡片、灯箱、抽屉、筛选行、骨架屏
│   │   ├── lib/             # idb.ts（IndexedDB）、download.ts（blob/中转）、format.ts
│   │   └── styles/          # 设计系统（沿用旧 web/style.css 的纸感视觉）
│   ├── public/
│   ├── tests/              # ui_check.mjs（CDP UI 断言）、mock-api.mjs、fixtures/、screenshots/
│   ├── vite.config.ts       # dev/preview 把 /api 代理到 127.0.0.1:8973
│   └── package.json
├── worker/                  # Cloudflare Worker + Hono + D1（生产 API）
│   ├── src/
│   │   ├── index.ts         # 入口：export default { fetch }
│   │   ├── app.ts           # createApp()：中间件/错误模型/CORS/限流/响应头
│   │   ├── routes/          # health / meta / feed / posts / media / docs
│   │   ├── providers/       # 与后端同构的五源适配器
│   │   └── lib/             # cache（L0/L1/L2）、cachekeys、md5、hmac、images、ratelimit、maintenance…
│   ├── migrations/0001_init.sql
│   ├── wrangler.toml
│   └── package.json
├── docs/                    # 契约、API、架构、部署、CF 评估
├── README.md
└── CHANGELOG.md
```

**三端职责**

| 端 | 职责 | 不做什么 |
|---|---|---|
| `backend/` | 参考实现；本地开发/自托管；跑 pytest 守护契约 | 不托管前端静态文件（v2 起移除 `StaticFiles`） |
| `frontend/` | 全部 UI 与交互；收藏/设置落浏览器 | 不直连上游接口（米游社无 CORS），不签名，不存密钥 |
| `worker/` | 生产 API：转发 + 整形 + 缓存 + 限流 | 不存图片、不做业务定时任务、不做鉴权 |

---

## 3. 请求链路

```
浏览器
  │  GET /api/feed?provider=skland&game=终末地&source=latest
  ▼
[Pages 静态站] ──(同域 /api 或 VITE_API_BASE)──► [Worker / FastAPI]
                                                   │
                                    ① 限流（per-IP 令牌桶）
                                                   │
                                    ② 缓存键 sha256(provider|feed|…)
                                                   │
                              ┌────────────────────┴────────────────────┐
                              ▼                                         ▼
                        L1 Cache API                              L2 D1 api_cache
                        （本 COLO，命中即回）                      （全局，带 expires_at）
                              │  miss                                   │  miss / 过期
                              └────────────────────┬────────────────────┘
                                                   ▼
                                        ③ Provider 适配器
                                                   │  米游社：1 次 GET
                                                   │  森空岛：token + 签名 + 1 次 GET
                                                   │  库街区：devCode + 1 次 POST
                                                   ▼
                                        ④ 整形为契约 JSON（不含图片字节）
                                                   │
                                        ⑤ 写回 L2/L1（TTL），返回
                                                   │
浏览器 ◄───────────────────────────────────────────┘
  │
  └─ <img src="CDN 直链">  ← 图片流量完全绕过服务端
```

要点：

- **图片不经过服务端**：`<img>` 直接指向 CDN（跨域显示不需要 CORS）。只有"下载字节"才涉及 CORS，见 §6。
- `images[]` 是给画廊用的扁平数组，前端不需要自己从 `posts[].images` 再拼。
- `X-Cache` 暴露缓存状态，前端设置页可显示（调试）。

---

## 4. Provider 适配器设计

### 4.1 协议（两语言同构）

```python
# backend/cosgallery/providers/base.py（真实形状）
@runtime_checkable
class Provider(Protocol):
    id: str                              # "miyoushe" | "skland" | "kuro"
    name: str                            # 展示名
    image_hosts: frozenset[str]          # 该源图片域名白名单（精确主机）
    image_suffixes: tuple[str, ...]      # 后缀规则（如 ".hycdn.cn"）

    def list_meta(self) -> ProviderMeta: ...          # 游戏 + 来源 + 别名
    async def feed(self, game: GameSpec, source: str, *,
                   keyword: str = "", cursor: str | None = None) -> FeedPage: ...
    async def post_detail(self, post_id: str) -> dict[str, Any] | None: ...
    async def aclose(self) -> None: ...                # 关连接池
```

> 注册表在 `providers/__init__.py`：`PROVIDER_ORDER = ("miyoushe", "skland", "kuro")`，`build_providers(settings)` 注入 httpx 连接池（测试用 `MockTransport`）。

```ts
// worker/src/providers/base.ts（真实形状）
export interface Provider {
  id: string;                 // "miyoushe" | "skland" | "kuro"
  name: string;
  games: GameDescriptor[];    // id / name / aliases / sources
  imageHosts: string[];       // 文档与管理用；实际校验见 lib/images.ts
  fetchFeed(ctx: ProviderContext, query: FeedQuery): Promise<FeedPage>;
  fetchPost(ctx: ProviderContext, postId: string): Promise<PostDetail | null>;
}
```

**为什么用适配器而不是 if/else**：

1. 各家协议差异极大（GET vs POST、有无签名、游标含义不同），只有"对上层暴露同一形状"才能让路由层保持 10 行。
2. 新增源 = 新增一个文件 + 在 catalog 注册，不动路由、不动前端。
3. 每源自带图片白名单，避免全局白名单无限膨胀成 SSRF 缺口。

### 4.2 五源差异（已实测，见 REFORM-PLAN 附录 C/D/E 与 X-Proxy）

| 维度 | 米游社 | 森空岛 | 库街区 | HoYoLAB | X (Twitter) |
|---|---|---|---|---|---|
| 列表 | `GET bbs-api.mihoyo.com/post/wapi/getImagePostList` | `GET zonai.skland.com/web/v2/home/index` | `POST api.kurobbs.com/forum/list` | 话题 `GET .../painter/wapi/topic/post/new` / 搜索 `GET .../search/wapi/search/post` | `GET {X-Proxy}/api/search?q=&f=top|latest&cursor=` |
| 详情 | `GET …/getImagePostDetail` | `GET /web/v2/item?id=` | `POST /forum/getPostDetail` | `GET /community/post/wapi/getPostFull?post_id=` | `GET {X-Proxy}/api/tweet/{id}` |
| 认证 | 无 | 游客 token（`/web/v1/auth/refresh`）+ `sign` 头 | 随机 `devCode`（驼峰）+ `distinct_id`、`source: h5`、`version: 4.0.0` | 公开接口；**API 国内需代理**（`COS_HOYOLAB_PROXY`） | 经 X-Proxy；搜索 Cookie 在其 Worker secret（cosgallery 不保存） |
| 签名 | 无 | `md5(hmac_sha256(token, path+query+ts+json))` | 无 | 无 | X-Proxy 内部处理 |
| 分页 | 页码 `page` | `pageToken`（`pageSize` 上限 10） | `pageIndex` + `hasNext` | 搜索 `page_num` + `next_offset`；话题 `last_id` | `查询序号|上游 cursor`（cursor 约 428 字符） |
| 榜单 | hot/latest/daily/weekly/monthly + curated（原神/星穹铁道不支持）/ search | hot（`sortType=1`）/ latest（`sortType=2`） | hot（searchType=1）/ latest（searchType=3） | topic（话题聚合）/ cos（固定关键词 cosplay）/ search | hot=Top / latest=Latest；10 个 Cos 分区，多近义 query 轮换 |
| 图片字段 | `image_list[].url` | `item.imageList[].url` | `postList[].imgContent[].url` | `image_list[].url` | X-Proxy `media[].src/poster` → 绝对 URL |
| 图片 CORS | `ACAO: *` | **无** | `ACAO: *` | **无** | X-Proxy `/media/*` `ACAO: *` |
| 游戏 | 原神/崩坏3/星穹铁道/大别野/绝区零 | 明日方舟(gameId=1,cateId=32) / 终末地(3,33) | 鸣潮(gameId=3, forumId=17, Cos topicId=90) | 原神(gameId=2) / 星穹铁道(6) / 绝区零(8) | 原神/绝区零/星穹铁道/鸣潮/终末地/白银之城/异环/蔚蓝档案/明日方舟/Cosplay 综合 |

### 4.3 森空岛签名（唯一有状态的部分）

```
ts   = int(time.time())
s    = path + query + str(ts) + json.dumps(
         {"platform":"3","timestamp":str(ts),"dId":"","vName":"1.0.0"}, separators=(",",":"))
sign = md5( hmac_sha256(guest_token, s) )     # 先 HMAC-SHA256（hex），再 MD5
headers = {sign, platform:"3", timestamp, dId:"", vName:"1.0.0", cred: token}
```

- 游客 token 有 TTL（实现按 1200s 缓存，key `skland:token`）：**进程内 + Cache API 复用**，401 时刷新一次并重试（只重试一次，避免放大）。
- Worker 侧 **WebCrypto 没有 MD5**，所以 `worker/src/lib/md5.ts` 是纯 JS 实现（约 3~5 KB）；HMAC-SHA256 用 WebCrypto。
- 签名是**纯函数**，不依赖服务端状态；token 是唯一需要缓存的凭据（不落 D1，放 isolate 内存 + 可选 `SKLAND_TOKEN` 环境变量预置）。

### 4.4 错误映射（适配器边界统一）

| 上游情况 | 适配器返回 | 路由层输出 |
|---|---|---|
| 正常 | 数据 | 200 |
| 帖子已删除/不存在 | `None` | 404 `not_found` |
| 参数被上游拒绝（我方 bug） | `UpstreamBadRequest` | 502 `upstream_error`（不把上游文案透给访客） |
| 超时/5xx/风控 | `UpstreamError` | 502 `upstream_error`；连续失败 → 503 `upstream_unavailable` |
| 有旧缓存 | — | 返回旧值 `X-Cache: STALE-ERROR` |

> 原则：**上游错误不直接抛给访客**；有缓存就给缓存，没缓存才 502。

### 4.5 新增一个 provider 的步骤

1. 写 `providers/<name>.py` 与 `worker/src/providers/<name>.ts`（同构字段）。
2. 在 `catalog` 注册游戏、别名、支持的 sources、图片白名单。
3. 在契约 §3 的 provider 表加一行（需三端同步）。
4. 加 fixture 测试：feed / detail / 404 / 上游 5xx / 白名单。
5. 前端不用改：`/api/meta` 自动出现新源。

---

## 5. 两层缓存（Cache API + D1 / SQLite）

| 层 | Worker | FastAPI | 特点 |
|---|---|---|---|
| L0 | isolate 内 `MemoryCache`（1024 条） | ——（无独立内存层） | 最快；随 isolate 销毁 |
| L1 | Cache API `caches.default` | —— | 快；单 COLO；命中可免读 D1 |
| L2 | D1 `api_cache` | SQLite `api_cache`（`store.py`） | 持久、跨实例；慢一点 |

> - Worker 是 **L0 → L1 → L2** 三级读取；后端是 **L2 一级**（`JsonCache` 负责 TTL / SWR / 单飞逻辑，`CacheStore` 落 SQLite）。
> - 对外讲"两层缓存"指 **Cache API（L1）+ D1/SQLite（L2）**；L0 只是同 isolate 内的快取，不改变架构语义。
> - Cache API 条目过期后仍保留 7 天，专供上游故障时回落（`STALE-ERROR`）。

**键**：`sha256(provider|feed|source|game|keyword|cursor|keywords)`、`sha256(provider|post|post_id)`、`sha256(meta|api_version|provider_ids|catalog_fingerprint)`（目录指纹由游戏清单/别名/来源生成）。

**TTL**：feed 600s、post 1800s、meta 600s。

**写入/读取规则**：

1. 读 L1 → 命中即返回（不计 subrequest）。
2. L1 miss → 读 L2；未过期返回；过期返回旧值 + 后台刷新（SWR）。
3. L2 也没有 → single-flight 回源（同键并发只打一次上游），成功写 L2 + L1。
4. 上游失败：有旧值 → `STALE-ERROR`；无旧值 → 502/503。
5. `refresh=1` → 跳过 L1/L2 读（`BYPASS`），回源成功后覆盖。

**为什么不用 KV**：KV 免费档写 1,000 次/天，miss 一多就撞墙；D1 免费档写 10 万/天且 SQL 与现有 sqlite3 同构。

**为什么只缓存 JSON**：图片字节体积大、版权敏感、且 CDN 已自带边缘缓存；缓存字节会让"图片不计费"的优势消失。

---

## 6. 图片下载策略（为什么森空岛要中转）

### 6.1 三种情况

| provider | CDN | 浏览器能显示 | 浏览器能读字节（CORS） | 下载实现 |
|---|---|---|---|---|
| 米游社 | `upload-bbs.miyoushe.com` 等 | ✅ | ✅ `ACAO: *` | `fetch` → `blob` → `<a download>` |
| 库街区 | `prod-alicdn-community.kurobbs.com` | ✅ | ✅ `ACAO: *` | 同上 |
| 森空岛 | `bbs.hycdn.cn` | ✅ | ❌ **无 ACAO** | **`/api/download?url=` 中转**（`Content-Disposition: attachment`） |

> `<img src>` 跨域显示**不需要** CORS；只有 JS `fetch()` 读响应体才需要。所以"能看不能下"是森空岛的真实状态。

### 6.2 前端下载逻辑（示意）

```ts
if (provider === "skland") {
  // 无 CORS：让浏览器导航到服务端 attachment 接口
  location.href = `${base}/api/download?url=${encodeURIComponent(url)}`;
} else {
  const res = await fetch(url);          // ACAO:* 放行
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;                 // 单图下载，不打包、不排队
  a.click();
  URL.revokeObjectURL(a.href);
}
```

### 6.3 中转接口的 SSRF 加固（两端一致）

| 校验 | 规则 |
|---|---|
| 协议 | 仅 `https` |
| 主机 | 按 provider 分组的白名单（见契约 §6） |
| userinfo | 拒绝 |
| 端口 | 仅 443 |
| 长度 | ≤ 2048 |
| 重定向 | 不自动跟随；手动逐跳，≤3 跳，**每跳重验 host** |
| 响应类型 | `image/*` |
| 体积 | 20 MB 上限（`IMAGE_MAX_BYTES`） |
| 落盘 | **不落盘**，流式透传 |

> 共享 HTTP 客户端不能开 `follow_redirects=True`——白名单 URL 302 到内网就是 SSRF（旧代码的 S3 缺陷）。

### 6.4 并发治理

- 图片代理与 API 使用**独立**配额（避免图片流量饿死 JSON API）。
- 前端：`loading="lazy"` + 并发上限（如 6）；失败重试 1 次后显示占位。

---

## 7. 前端（Vue 3 静态站）

| 关注点 | 方案 |
|---|---|
| 框架 | Vue 3 + Vite + TS + Pinia + Vue Router |
| 数据 | 只调 `/api/*`；不直连上游；类型手写在 `src/api` |
| 收藏 | **IndexedDB**（浏览器）；可按 provider/post 去重；支持导出 JSON（"收藏管理"） |
| 设置 | **localStorage**，五项：默认游戏、默认来源、每页张数、图片来源（direct/proxy）、收藏管理 |
| 路由 | **hash 模式**（`#/gallery`、`#/favorites`、`#/settings`）：静态托管零配置，刷新子路径不会 404 |
| 收藏存储 | IndexedDB `cosgallery`：表 `favorites`（主键=图片 URL）+ `images`（图片 blob 尽力缓存） |
| 设置存储 | localStorage 键 `cosgallery:settings`（defaultProvider / defaultGame / pageSize / imageMode） |
| 样式 | 设计 token 演进自早期静态原型，现统一在 `frontend/src/styles/tokens.css`（Cos 写真展廊亮/暗双主题）+ 全局组件样式 |
| 图片 | 默认 `direct`；企业网/跨域受限时切 `proxy` 走 `/api/image` |
| 下载 | 单图；米游社/库街区 blob，森空岛走中转（见 §6） |
| 分页 | 游标：滚动到底 → 带 `next_cursor` 拉下一页；`has_more=false` 停止 |

**为什么收藏/设置不放服务端**：公开站点没有账号，服务端收藏等于"给所有人一个共享收藏夹"；浏览器存储零成本、零隐私风险。

---

## 8. 限流与可观测

| 项 | 做法 |
|---|---|
| 限流维度 | 每 IP（Worker：`CF-Connecting-IP`；后端：`X-Forwarded-For` 首段） |
| 算法 | 令牌桶；Worker 默认 120 次/60s（`RATE_LIMIT_MAX`/`RATE_LIMIT_WINDOW`），后端默认容量 60、每秒回填 1（≈60 次/分）；Worker 内按 isolate 计数，只作兜底 |
| 响应 | 429 + `Retry-After` + `X-RateLimit-Limit/Remaining/Reset` |
| `refresh=1` | 单独更严的桶（防"免费代理刷上游"） |
| 边缘 | 生产建议叠加 CF Rate Limiting Rules；Worker 内计数只作兜底 |
| 日志 | JSON 一行一请求：`request_id`、path、status、`X-Cache`、耗时、provider |
| 追踪 | `X-Request-ID` 全链路透传（访客 → Worker/后端 → 日志） |
| 健康 | `/api/health`（进程级）+ provider 健康注册表（源级，内部用于 503 降级，不进 meta） |

---

## 9. 安全清单（v2 已落实）

| 项 | 状态 |
|---|---|
| 写接口全删 → 无越权写 | ✅ |
| 服务端收藏/设置/统计删除 → 无共享状态 | ✅ |
| 图片代理 SSRF 加固（白名单/端口/长度/userinfo/重定向） | ✅ |
| CORS 收紧为站点域名（不再默认 `*`） | ✅ |
| 安全响应头（CSP、`X-Content-Type-Options`、`Referrer-Policy`） | ✅ |
| 限流（per-IP；Worker 内为 isolate 级，生产叠加 CF Rate Limiting Rules） | ✅ |
| 不再有 `/media` 裸奔目录 | ✅（功能删除） |
| 下载 20 MB 上限 | ✅ |

---

## 10. 质量保障

| 层 | 手段 |
|---|---|
| 后端 | `pytest` 契约测试：形状、错误码、缓存命中、SSRF 拒绝、限流（重构前基线 127 项） |
| Worker | `vitest`：路由、缓存键、MD5/HMAC 签名向量、白名单、限流 |
| 前端 | `vue-tsc --noEmit` + `tests/ui_check.mjs`（CDP 驱动 38 项断言，与框架无关） |
| 文档 | API.md 与契约逐节对应；OpenAPI 由运行时生成，不手写 |
| CI（建议） | ruff + pytest / tsc + vitest / vite build 三道闸门 |

---

## 11. 已知风险与扩展点

| 风险 | 影响 | 缓解 |
|---|---|---|
| 逆向接口变更（签名/字段/风控） | 单源不可用 | 适配器隔离 + 源级健康降级（503）+ 缓存回落；前端提示该源暂不可用 |
| 平台 ToS 风险 | 站点可能被要求下线 | 公开只读、不存图、低频、可一键关源（provider 注册表就是开关；源级健康状态目前只在服务端内部使用，未暴露到 meta） |
| Free 档 CPU 10ms | 冷 miss 5xx | 上 Paid / 缓存命中优先（见 [cloudflare-worker.md](./cloudflare-worker.md)） |
| D1 写额度被刷 | 缓存写失败 | 限流 + `refresh=1` 严格化 |
| 图片版权 | 法务风险 | 只展示直链、不复制字节；标注来源与原帖链接；提供下架联系方式 |

**扩展点**：新增 provider（§4.5）、新增 source（catalog + 契约）、R2 归档（若将来允许服务端存图）、`/api/v2`（不兼容变更）。

---

## 附：图片体积优化（缩略图策略）

画廊一屏要渲染 50+ 张图，若全部取原图，单页下载量可达 **50~120 MB**（实测米游社均 1.8 MB/张、库街区均 2.6 MB/张），弱网与低配设备会明显卡顿。

实测各源 CDN 的缩放能力（2026-12）：

| 平台 | 主机 | `x-oss-process` | 640px webp |
|---|---|---|---|
| 米游社 | `upload-bbs.miyoushe.com` | ✅ | 1011 KB → **30 KB** |
| 库街区 | `prod-alicdn-community.kurobbs.com` | ✅ | 1639 KB → **38 KB** |
| 森空岛 | `bbs.hycdn.cn` | ❌ 403 | 保持原图（本身 ~150~300 KB webp） |
| HoYoLAB | `upload-os-bbs.hoyolab.com` | ✅ | 757 KB → **47 KB** |

实现要点：

- 缩略图 URL 由前端 `lib/thumb.ts` 按主机白名单追加 `x-oss-process=image/resize,w_640/format,webp`，不支持的主机原样返回；
- 网格/收藏卡片走 `thumbUrl()`，**灯箱与下载仍走原图**，保证清晰度与下载质量；
- 收藏的 IndexedDB 缓存只存**缩略图 blob**（约 30 KB），IDB 占用降两个数量级，原图仍可随时下载；
- 屏外卡片加 `content-visibility: auto` + `contain-intrinsic-size`，跳过布局/绘制/解码。

实测结果：米游社一页 **1.30 MB**、库街区 **1.27 MB**（优化前同量级约 50 MB / 60 MB）。

## 附：画廊排版（行优先网格）

早期实现用 CSS 多列（`columns: 3`）做瀑布流。多列是**列优先**填充：先填满第一列再填第二列，于是第一行显示的是 Post 01 / 09 / 16，而 Post 01 与 Post 02 上下相邻——阅读顺序不符合预期，窄屏还会退化成单列。

现改为 CSS Grid **行优先**：

```css
.masonry--posts {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  column-gap: 32px;
  row-gap: 28px;
  align-items: start;   /* 卡片保持自身高度，不被拉伸 */
  column-count: auto;   /* 覆盖 style.css 遗留的多列声明 */
}
```

- ≥1200px 三列、≥640px 两列、<640px 仍两列（手机上也保持左右并排）；
- `align-items: start` 让每张卡片按自身高度排版，行内底部允许参差（真正的瀑布流需要 JS 测高或 CSS `grid-template-rows: masonry`，后者尚未进入稳定版）；
- `ui_check` 增加断言：Post 01 与 Post 02 必须同一行且 x 不同，防止回退成上下堆叠。
