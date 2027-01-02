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
│   │   ├── api/             # API 客户端（fetch 封装、TTL 90s / LRU 120 响应缓存、in-flight 去重、12s 超时、类型）
│   │   ├── stores/          # Pinia：gallery / settings(v2) / favorites / profile(XP) / viewer / toast
│   │   ├── router/          # hash 路由（#/gallery、#/favorites、#/settings）
│   │   ├── views/           # 页面（画廊 / 收藏 / 设置）
│   │   ├── components/
│   │   │   ├── header/      # ChannelTabs / SortSegmented / MediaSegmented
│   │   │   ├── gallery/     # ContextBar（搜索 / 作者 / 收藏上下文横幅）
│   │   │   ├── detail/      # PhotoStage / VideoStage / ThumbStrip / MediaToolbar / InfoPanel / ZoomLayer + types
│   │   │   └── …            # MastheadBar / DrawerNav / LightboxPane（详情浮层壳）/ MorphLayer / LevelBar / 卡片 / 骨架 / 状态块 / Toast / IconSprite / PerfOverlay（本地性能浮层，默认不挂）
│   │   ├── composables/     # useMasonry / useCleanup / useVideoHud
│   │   ├── lib/             # masonry / reveal / scrollAnchor / morph / governance / flags / thumb / download / idb / dialog / format / url / apiDoc
│   │   └── styles/          # tokens.css（单一真源）→ style.css → app.css → gallery-theme.css
│   ├── public/              # 图标全家桶（icon-64.svg 母版 + PNG）、manifest.webmanifest、sw.js（cosgallery-images-v2）
│   ├── tests/              # ui_check.mjs（CDP 基础断言组 56 条；--perf 追加 P1–P8 性能门禁）、perf_check.mjs（性能 B1–B13）、mock-api.mjs（默认新字段 / --legacy）、fixtures/、screenshots/、perf-out/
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
| 列表 | `GET bbs-api.mihoyo.com/post/wapi/getImagePostList` | `GET zonai.skland.com/web/v2/home/index` | `POST api.kurobbs.com/forum/list` | 话题 `GET .../painter/wapi/topic/post/new` / 搜索 `GET .../search/wapi/search/post` | `GET {X-Proxy}/api/search?q=&f=top\|latest&cursor=` |
| 详情 | `GET …/getImagePostDetail` | `GET /web/v2/item?id=` | `POST /forum/getPostDetail` | `GET /community/post/wapi/getPostFull?post_id=` | `GET {X-Proxy}/api/tweet/{id}` |
| 认证 | 无 | 游客 token（`/web/v1/auth/refresh`）+ `sign` 头 | 随机 `devCode`（驼峰）+ `distinct_id`、`source: h5`、`version: 4.0.0` | 公开接口；**API 国内需代理**（`COS_HOYOLAB_PROXY`） | 经 X-Proxy；搜索 Cookie 在其 Worker secret（cosgallery 不保存） |
| 签名 | 无 | `md5(hmac_sha256(token, path+query+ts+json))` | 无 | 无 | X-Proxy 内部处理 |
| 分页 | 页码 `page` | `pageToken`（`pageSize` 上限 10） | `pageIndex` + `hasNext` | 搜索 `page_num` + `next_offset`；话题 `last_id` | `查询序号\|上游 cursor`（cursor 约 428 字符） |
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
| 视觉 | 方案 B「黄黑工业风」，暗色默认（`#000` + 酸黄 `#d8fa00`），亮色保留为 `[data-theme="light"]` 分支 |
| 设计令牌 | `styles/tokens.css` 是**单一真源**（颜色 / 形状 / 字体 / 间距 / 动效 / 层级）；引入顺序 tokens → style → app → gallery-theme；其它文件只 `var()` 引用 |
| 数据 | 只调 `/api/*`；不直连上游；类型手写在 `src/api`；`client.ts` 内存响应缓存（TTL 90s / LRU 120 条 / 同键 in-flight 去重 / 12s 超时，只缓存成功响应，`/api/health` 不缓存，`refresh=1` 跳读） |
| 收藏 | **IndexedDB**（浏览器）；可按 provider/post 去重；支持导出 JSON（"收藏管理"）；记录级 `dirty` / `exportedAt` + 独立元信息键 `cosgallery:favorites-meta:v1`（`dirty` / `lastExportedAt` / `lastExportedCount`） |
| 设置 | **localStorage** 键 `cosgallery:settings`，`version: 2`：`defaultProvider` / `defaultGame` / `pageSize` / `imageMode` / `theme` + `hideAi` / `blockedAuthors` / `autoplay` / `mediaFilter` / `sortSourceId`（v1 迁移见 `migrateSettings()`） |
| 等级 XP | **独立 localStorage 键 `cosgallery:xp:v1`**（不写进 settings）：`level = 1 + floor(xp / 40)`、上限 60 级、6 档称号、每日上限 120、浏览去重上限 800 |
| 路由 | **hash 模式**（`#/gallery`、`#/favorites`、`#/settings`）：静态托管零配置，刷新子路径不会 404 |
| 收藏存储 | IndexedDB `cosgallery`：表 `favorites`（主键=图片 URL）+ `images`（图片 blob 尽力缓存） |
| 样式 | 见「设计令牌」；设置页分组用原生 `<details>/<summary>` 折叠 |
| 图片 | **三档**：网格缩略（`lib/thumb.ts` 的 `withThumb`）→ 微博 `/mw1024/`、森空岛 `style/thumbnail`、B 站 `@640w.webp`、OSS 四家 `image/resize,w_640,h_960/format,webp/quality,q_60`、X `name=small`、QQ `!/b=`；灯箱舞台预览档（`api/client.ts` 的 `stageUrlFor()`）→ 微博 `/orj1080/`、森空岛 `style/thumbnail`、其余 6 源即原图；原图（下载、`#lbOpen` 新窗口、ZoomLayer「原图」）。默认 `direct`，企业网/跨域受限时切 `proxy` 走 `/api/image`（微博 / 森空岛始终 `stream=1`）。详见 §附「图片体积优化」 |
| 移动端 | ≤960px：详情右栏变底部抽屉（`.lb__drawer` z-index 6 压过舞台、`.lb__info-scrim` z-index 5 遮罩，点遮罩 / 下滑 220px 收起，`detailDrawer` 开关为 false 时不提供抽屉入口）；舞台 674px、工具栏按钮 44×44 同一行；≤720px：页头精简（行高 48 / 品牌 26）、`.filter-panel` 折叠成摘要条 + 44px 筛选按钮（390 首屏首卡 y 515 → 262）、频道 / tab 单行横滚 + 溢出才挂 mask、卡片间距 16 → 10（`GalleryView` 的 `compactGap`，不动 `lib/masonry.ts`）；`env(safe-area-inset-*)` 覆盖 App / DrawerNav / Toast / FAB；360 / 390 全页无横向滚动 |
| 下载 | 单图；米游社/库街区 blob，森空岛走中转（见 §6）；**版权门禁**：`republish_authorization === 1` → 仅浏览、禁用保存，字段缺失按「未知」允许保存 |
| 分页 | 游标：滚动到底 → 带 `next_cursor` 拉下一页；`has_more=false` 停止；治理过滤不推进游标 |
| 内容治理 | `lib/governance.ts`：`hideAi`（只认 `is_ai === true`）与 `blockedAuthors`（比对 `author` / `author_info.nickname` / `author_info.uid`，去空白 + 小写）只对 `images` 做内存过滤，`rawImages` 保留服务端原始列表；横幅 / 状态行给出隐藏数量 |
| 窗口化瀑布流 | `lib/masonry.ts`（高度估算 + 贪心最短列 + **卡片高度记忆 `CardHeightCache`**）+ `lib/reveal.ts`（IO 分组挂载，root `.scroll-area`，±1000px）+ `lib/scrollAnchor.ts`（instant 复位）+ `composables/useMasonry.ts`；**总组数 > 24 或 挂载带内组数 > 24** 才启用（`WINDOW_GROUP_THRESHOLD`；旧「单屏估算 PostCard > 24」在 1440×900 / 3 列下只有约 12 张、不可达，已弃用） |
| 一镜到底 | `lib/morph.ts`（WAAPI 两层 transform、320 / 210ms、`fill: both`、连点复用、reduced-motion 短路、源卡距视口 <140px 直接 instant）+ `MorphLayer.vue`（Teleport to body、`--z-morph: 130`） |
| 特性开关 | `lib/flags.ts`：`localStorage['cosgallery:flags']` < URL `?flags=`（启动时读一次快照，改变后刷新生效）；**四个开关全部已接线** —— `windowedMasonry`（false 回退旧行优先 Grid，`GalleryView`）、`morph`（false 跳过 `runMorph` 走 160ms 纯淡入，`LightboxPane`）、`detailDrawer`（false 移动端不提供信息抽屉，`LightboxPane`）、`perfOverlay`（**默认关**，`App` 的 `perfOverlayEnabled()`：flag 或 `?perf=1` 才挂 `PerfOverlay`） |
| 详情浮层 | `LightboxPane.vue` 只保留状态机 + 双栏脊柱（桌面双栏、≤960px 右栏变底部抽屉）；`components/detail/*` 负责舞台 / 缩略条 / 工具栏 / 信息栏 / 缩放层；保留 `#lightbox` `#lbImg` `#lbTitle` `#lbCounter` `#lbOpen` |
| 清理 | `composables/useCleanup.ts` 统一登记 rAF / 定时器 / AbortController / observer / 事件监听，卸载自动清；`window.__cosCleanupProbe` 供泄漏断言 |

**为什么收藏/设置不放服务端**：公开站点没有账号，服务端收藏等于"给所有人一个共享收藏夹"；浏览器存储零成本、零隐私风险。

### 7.1 性能策略（窗口化 / morph / 图片三档 / 缓存）

| 层 | 做法 | 为什么 |
|---|---|---|
| 滚动模型 | `.scroll-area` 是唯一滚动容器（D2 已拍板，不改回 window 滚动）；页头是 flex 列的固定项，收起只做一次 `transform`，不改布局高度 | 页头收起不产生布局位移（实测首屏 CLS 0.0458 来自骨架 → 真卡替换，不是页头），也保住页面 / 导航定身断言 |
| 窗口化 | 按「组」挂载（IntersectionObserver，root = `.scroll-area`，`rootMargin` 1000px），未挂载组用估算高度占位；**总组数 > 24 或 挂载带内组数 > 24** 才启用；列分片恒开；**高度记忆**：实测高度按「列宽档位 1px + 宽高比桶 0.001 + 图片数 + 有无标签」缓存（LRU 500 条，同特征 1px 内抖动不回写，列宽变化自动换桶），同特征卡片估高直接复用实测值 → 占位与真高对齐（R5）；估算常量按实测改为帖头 64 / 标签 32 / 描边 2px | 远景卡片不产生 DOM / 布局（34 帖 fixture：total 28 / mounted 9 / placeholder 19、DOM 640 节点，全量挂载 2,204）；Safari 无 `content-visibility`，窗口化必须独立成立 |
| 滚动锚点 | 重排前后 `anchor()` / `restore()`，`scrollTop` 用 `instant` 复位 | 切源 / 排序 / 加载更多后视觉位置不跑偏 |
| 一镜到底 | WAAPI 两层 transform（外层 `translate3d + scale`、内层 `<img>` 校正比例），正向 320ms / 回飞 210ms，`fill: both`，完成后 cancel 并移除 ghost | 不触发 layout，图片不变形；ghost 可被泄漏断言清点 |
| 模糊层 | 卡片角标 / 序号改不透明实底（`--badge-bg`），滚动区 `backdrop-filter` 归零；仅桌面页头、灯箱（≥961px）、模态遮罩保留 | 基线实测：滚动掉帧主因是滚动区里几十个 `backdrop-filter` 层 |
| 图片三档 | **网格**走 `lib/thumb.ts` 缩略（主机白名单 + `x-oss-process`（`w_640,h_960` + `quality,q_60`）/ `@640w.webp` / 微博 `/mw1024/` / 森空岛 `style/thumbnail`）；**灯箱舞台**走预览档（微博 `/orj1080/`、森空岛 `style/thumbnail`，其余 6 源原图）；**原图**只用于下载 / `#lbOpen` / ZoomLayer；morph 用已解码的缩略图；卡片 `aspectRatio` 内联占位 + `is-loaded` 淡入 | 首屏字节降两个数量级（移动首屏 12 张 731,778 → 417,662 B）；灯箱主图可见 11.96 s → 0.84 s、字节 9.74 MB → 0.55 MB；固定比例避免布局抖动（首屏 CLS 0.0458 < 0.1） |
| 网络缓存 | `client.ts`：TTL 90s / LRU 120 / in-flight 去重 / 12s 超时；SW：图片 cache-first（`cosgallery-images-v2`，≤600 条，无预缓存）；服务端 JSON 两级缓存见 §5 | 切源回看和刷新不再重复请求；图片字节仍不进服务端 |
| 验收 | `frontend/tests/perf_check.mjs`：B1 帧率、B2 长任务、B4 CLS、B5 LCP、B6 DOM / 单屏 PostCard、B7 图片字节、B12 ghost / 动画 / 清理探针（`getAnimations()` 按「轮询等待归零、最多 2000ms，超时才算残留」判定，`--anim-settle` 可调）、B13 reduced-motion；`ui_check.mjs` 默认只跑基础断言组（51 + ΔN_base 5 = 56 条，`totals.matchesBaseline` 守卫），带 `--perf` 时子进程调用 `perf_check.mjs` 并按 P1–P8 归组计入（总 64 条） | 性能预算可回归，且不依赖手工 Lighthouse |

**改造后实测（before → after，详见 `CHANGELOG.md` 的「性能（before / after）」表）**

| 指标 | before | after |
|---|---|---|
| 首屏 index JS gz / CSS gz | 64,018 / 15,785 B | **80,250 / 22,840 B**（`LightboxPane` 拆成按需 chunk 12.49 KB gz，空闲预取；CSS 预算 ≤ 40 KB 达标） |
| `.scroll-area` 内 `backdrop-filter` | 43（全文档 46） | **0**（全文档 2：`.masthead` blur(14px) + 未打开的 `.lightbox` blur(10px)） |
| 窗口化 / DOM | 无窗口化，18 帖全量 2,204 节点 | 34 帖 fixture：`data-windowed=1`、total 28 / mounted 9 / placeholder 19、**640** 节点 |
| 首屏 CLS / 加载更多 CLS | 0.0001 / 0.211 | **0.0458**（< 0.1 达标，主因骨架 → 真卡替换 0.0375）/ **0.2498**（其中 0.2109 是页脚固有位移、与 before 同源；新增 0.206 → 0.0388；列归属搬移 8/12 → 0/12） |
| 缩略图字节 | 移动单图最大 135,648 B、桌面 58,983 B、移动首屏 12 张 731,778 B | **74,091 / 30,696 / 417,662 B**（OSS 加 `h_1.5w` + `quality,q_60`） |
| 无限动画残留（B12） | 36 个（`is-loading` 扫光无限循环） | **1** 个（扫光改有限次、残留 0，剩下的是灯箱关闭过渡，1.2–2.0 s 自动归零）；reduced-motion 下 0 |
| B1 滚动帧率 / B2 长任务 / B5 LCP | 8.6 fps / 33 条 >50ms / 8.5 s | **待空载复测**（采集时 loadavg 7–20，before 与 after 同负载交替测得基本持平，均未达预算） |
| 滚动期 CLS（R5 高度记忆前后，1440×900 本地图 mock、先加载 2 页到 43 组再滚窗口化列表） | 0.1383（7 条位移） | **0**（0 条位移；未挂载占位 vs 真高 avg **0.2px** / p95 **0.4px**，43 张）；加载更多 0.4564 → **0.4451**（余下 0.445 全是 `feed-more` / 页脚位移，`mas-cell` 占位位移 0.095 → 0）；首屏 0.0383 → 0.0383 |

> 「窗口化 / DOM」行的「34 帖 fixture」是分页改造前的夹具口径；R5 之后 mock 默认 5 页 / 45 个 `post_id`，`data-windowed` 默认会从 0 变 1，该行数字仅作历史对照。
>
> B1 / B2 / B5 受机器负载主导（`fps ∝ 1/loadavg`），本轮不下结论，需空载（loadavg < 2）重跑；其余指标不受负载影响。已知限制：桌面页头 / 灯箱 / 模态仍保留毛玻璃。mock 分页改成按整帖切页后默认有 5 页 / 45 个 `post_id` / 120 张图，首屏 13 组、第 3 页后 35 组 > 阈值 24，所以 `data-windowed` 默认会从 0 变 1（旧「默认 mock 到不了阈值」的限制已解除）。四个特性开关（`windowedMasonry` / `morph` / `detailDrawer` / `perfOverlay`）全部已接线，`perfOverlay` 默认关。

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
| 前端 | `vue-tsc --noEmit` + `vitest` 单测（**308 项**）+ `tests/ui_check.mjs`（CDP 基础断言组 56 条，`--perf` 追加 P1–P8 性能门禁，总 64 条）+ `tests/perf_check.mjs`（性能 B1–B13） |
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

实测各源 CDN 的缩放能力（2026-12，2027-01 补微博 / 森空岛 / B 站）：

| 平台 | 主机 | 缩放能力 | 网格（640 宽） |
|---|---|---|---|
| 米游社 | `upload-bbs.miyoushe.com` | `x-oss-process` ✅（resize + format + quality） | 1011 KB → **30 KB** |
| 库街区 | `prod-alicdn-community.kurobbs.com` | `x-oss-process` ✅ | 1639 KB → **38 KB** |
| HoYoLAB | `upload-os-bbs.hoyolab.com` | `x-oss-process` ✅ | 757 KB → **47 KB** |
| 森空岛 | `bbs.hycdn.cn` | 只认**样式**（`style/thumbnail` / `style/item_style` / `style/small`；`image/resize,*` 403） | `style/thumbnail`：4590×4590 / 511 KB → 492×492 / **29 KB** |
| Bilibili | `i*.hdslb.com` | URL 后缀 `@<w>w.webp`（已有 `@…` 则替换，不叠加） | 1080×1920 / 348 KB → 640×1138 / **45 KB** |
| 微博 | `*.sinaimg.cn` | 只有**规格目录**（`/large/`、`/mw1024/`、`/orj1080/` …），无格式 / 质量参数 | `/large/` → `/mw1024/`（36 张实测 p50 555 KB → **292 KB**、max 642 KB；清晰度优先，不取更小的 `/mw720/` p50 110 KB） |
| X | X-Proxy 的 `/media/pbs.twimg.com/...` | 查询串 `name=large / small / medium` | `large` → `small`（320 KB → **50 KB**） |
| QQ 频道 | `channel.qpic.cn` | 规格串 `!/o=`、`!/b=` | `!/o=` → `!/b=` |

**三档**（`lib/thumb.ts` + `api/client.ts`）：

| 档位 | 入口 | 微博 | 森空岛 | 其余源 |
|---|---|---|---|---|
| 网格缩略 | `withThumb(url, width)` / `thumbUrlFor(..., width)` | `/mw1024/`（`width ≤ 320` 的用途落 `/small/`） | `style/thumbnail` | 见上表 |
| 灯箱舞台 | `withStagePreview(url)` / `stageUrlFor()` | `/orj1080/`（23–419 KB、p50 219 KB） | `style/thumbnail`（15–72 KB、p50 35 KB，短边 492；用户口径**省流量优先**，上一轮 `style/item_style` 为 86–1397 KB、p50 690 KB） | 原图 |
| 原图 | `imageUrlFor()`（下载 / `#lbOpen` 新窗口 / ZoomLayer「原图」） | 裸原图 | 裸原图 | 裸原图 |

实现要点：

- 缩略图 URL 由前端 `lib/thumb.ts` 按主机白名单改写（不支持的源与 `blob:` / `data:` 原样返回）；动图 / 视频（`.gif` / `.mp4` / `.m4v` / `.mov` / `.webm`）**不降档**（压缩会丢动画或换格式）；
- 网格卡 / 收藏卡 / 卡片头像走 `thumbUrlFor(url, provider, mode, width)`（头像 width 96，`@error` / 缺 avatar → 首字圆牌）；**灯箱舞台走预览档**（微博 / 森空岛原图 3–7 MB，直接上原图点开一帧要等 1 s 以上）；**下载 / `#lbOpen` 新窗口 / ZoomLayer「原图」仍走原图**，保证最终清晰度与下载质量；
- **森空岛舞台为什么回到 `style/thumbnail`**：用户拍板「**省流量优先**」——`thumbnail` 15–72 KB（p50 35 KB），而全分辨率再编码的 `style/item_style` 是 86–1397 KB（p50 690 KB，中位约 20 倍，最贵一张 1.40 MB，4/18 张 > 1 MB）；hycdn 只有 `thumbnail` / `item_style` / `small` 三档（后两者逐字节相同），没有短边 492 与全分辨率之间的中间档。代价是短边 492 在桌面舞台图片框实测 682×640 上要放大 1.0–1.39×（方图最差 1.30×@1440 / 1.39×@1920）、略软，用户接受；要抠细节走缩放层 / 「原图」新窗口 / 下载（裸原图）；
- 收藏的 IndexedDB 缓存只存**缩略图 blob**（约 30 KB），IDB 占用降两个数量级，原图仍可随时下载；
- 屏外卡片的 `content-visibility: auto` 只当辅助（Safari 不支持，不能当唯一手段），占位按卡型分开处理：**帖内图卡**（`.post-card__media > .photo-card`）不再用 `contain-intrinsic-size` 固定像素（首图 518 / 宫格 99 / 奇数张尾图 203 相差 5 倍，任何固定值都有一档是错的：旧 420px、过渡版 100px 在尾图上都差约 103px），改为写 `aspect-ratio`（首图 4/5、≤639 3/4、其余宫格 1/1；带真实宽高的首图由 `PhotoCard` 内联 `aspect-ratio` 覆盖），`content-visibility` 跳过渲染时高度由「宽度 / 比例」自动算对；**收藏页网格卡**（`.masonry > .photo-card`）仍用 `contain-intrinsic-size` 按列数分档：4 列 480px / ≤1199 460px / ≤639 300px（实测 477 / 456 / 298）；主力仍是 `lib/masonry.ts` 的按组挂载与估算高度占位（见下一节）；
- `perf_check.mjs` 的 B7 给**微博单独一档预算**（`thumbBytesMaxWeibo`：strict **768 KB** / loose **1.2 MB**）：sinaimg 没有 webp / 质量参数，够不着 640w 的 80 KB 预算；按 `/mw1024/` 实测 max 642 KB 留约 20% 余量取 strict 768 KB，loose 1.2 MB 吸收 CDN 抖动；`/mw2000/`（p50 555 KB / max 1467 KB）会被判红。

实测结果：米游社一页 **1.30 MB**、库街区 **1.27 MB**（优化前同量级约 50 MB / 60 MB）；灯箱舞台主图：微博 `/orj1080/` 23–419 KB（原图 136 KB–7.17 MB）、森空岛 `style/thumbnail` 15–72 KB（原图 99–1774 KB、p50 853 KB）；应用内点开详情 `#lbImg` 可见 **11.96 s → 0.84 s**、同窗口图片字节 **9.74 MB → 0.55 MB**。

## 附：画廊排版（列分片瀑布流 + 窗口化）

早期实现用 CSS 多列（`columns: 3`）做瀑布流。多列是**列优先**填充：先填满第一列再填第二列，于是第一行显示的是 Post 01 / 09 / 16，而 Post 01 与 Post 02 上下相邻——阅读顺序不符合预期，窄屏还会退化成单列。之后改成 CSS Grid **行优先**（相邻帖子左右并排，但行末留白参差）。

本轮（2026-12 → 2027-01 前端重构）改为 **JS 贪心最短列分片 + 窗口化**：

- `lib/masonry.ts`：按列高估算（首图 4/5、第二张起 1/1、帖头 ≈64、标签 ≈32、卡片描边 2px 取自 `--card-border-w`；gap 常量与 CSS 同源 —— 旧值 96 / 28 / 1px 是估偏的，R5 已按实测改）**多图模型**改为 4 列 1:1 宫格 + 奇数张（≥3）尾图单独一行（`CARD_ODD_TAIL_INSET = 4`，尾图宽 = 内容宽 / 2 − 4）；把帖子放进当前最矮的列；`ResizeObserver` 实测高度回填覆盖估算值，**并把实测值写进「卡片高度记忆」`CardHeightCache`**（`ASPECT_QUANT = 0.001` / `WIDTH_BUCKET = 1` / `HEIGHT_CACHE_MAX = 500`；key = 列宽桶 + 宽高比桶 + 图片数 + 有无标签；同特征 **≤1px** 抖动不回写；列宽变化自动落另一桶）——同特征卡片估高直接复用实测高度（`estimateCardHeightCached`），占位与挂载后的真高对齐（R5）；卡片以 `aspectRatio` 内联占位，避免高度跳动；
- `lib/reveal.ts` + `composables/useMasonry.ts`：按「组」挂载（IntersectionObserver，root = `.scroll-area`，`rootMargin: 1000px`），离开视口卸载并保留估算高度占位；**触发阈值为「总组数 > 24 或 挂载带内组数 > 24」**（`WINDOW_GROUP_THRESHOLD`），未过阈值时全量挂载（默认 mock 现在有 5 页 / 45 个 `post_id`，首屏 13 组、第 3 页后 35 组 → 加载更多后 `data-windowed` 由 0 变 1）；
  - **容器宽度观察**绑**真实网格容器**：setup 时 `#feedGrid` 还没渲染（booting 骨架 / `v-if`），只盯 `.scroll-area` 会把列宽算成 465 而不是 434.67、占位偏高约 6%；容器出现后把 `ResizeObserver` 重绑到它；
  - 被 `content-visibility` 跳过的卡片量到的是**占位尺寸**而不是真高（2 图帖会量成 290 而不是 707），`SKIPPED_MEASURE_TOLERANCE = 24`（`hasSkippedMedia()`）把这类样本丢出回填，避免带偏整列估算；
- `lib/scrollAnchor.ts`：切源 / 排序 / 筛选 / 分页前后取锚点，新布局落地后 `scrollTop` 以 `instant` 复位（不用 smooth，避免视觉被弹飞）；
- 断点不变：≥1200px 三列、≥640px 两列、<640px 仍两列（手机上也保持左右并排）；
- `content-visibility: auto` 只作辅助（Safari 未支持，窗口化必须独立成立）；
- 旧路径保留：关闭特性开关 `windowedMasonry` 即回退行优先 Grid；`ui_check` 仍断言「相邻帖子左右并排」，`perf_check` 断言 B6（DOM 节点 < 6000、窗口化后 < 2000、单屏 PostCard ≤ 24）与 B1 / B4。
