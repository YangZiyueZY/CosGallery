# Cos 画廊 API v1（中文接口文档）

> - 唯一真源是 [docs/API-CONTRACT.md](./API-CONTRACT.md)。本文档是它的**中文展开版**，字段与形状不得偏离契约。
> - 状态：**冻结**（v1）。不兼容变更另开 `/api/v2`，不改现有语义。
> - 适用端：FastAPI 后端（`backend/`）与 Cloudflare Worker（`worker/`）**行为一致**，同一份契约。
> - 版本：1.0 · 2026-12-08

---

## 1. 概览

| 项目 | 值 |
|---|---|
| 协议 | HTTPS（生产）/ HTTP（本地） |
| 前缀 | `/api` |
| 方法 | 全部 **GET**（只读；`OPTIONS` 仅用于 CORS 预检） |
| 鉴权 | **无**（公开只读站点） |
| 写入 | **没有任何写接口**（收藏在浏览器 IndexedDB、设置在 localStorage） |
| 数据源 | 米游社 / 森空岛 / 库街区 / HoYoLAB / X (Twitter) 五家，共 9 款游戏 + Cosplay 综合分区（原神 / 绝区零 / 星穹铁道跨源重叠） |
| API 版本 | `1`（响应头 `X-API-Version`） |

**基地址**

| 部署 | Base URL |
|---|---|
| 本地 FastAPI | `http://127.0.0.1:8973` |
| 本地 Worker（wrangler dev） | `http://127.0.0.1:8787` |
| 生产 Worker | `https://cosgallery.<account>.workers.dev`（或自定义域） |

**先跑通一条**：

```bash
curl -s http://127.0.0.1:8973/api/health
# {"status":"ok","version":"1.0.0","api_version":"1","now":"2026-12-08T00:30:00+08:00","uptime":12.3}
```

---

## 2. 通用约定

### 2.1 请求

- 查询参数一律 **URL 编码**（中文游戏名、关键字必须编码）：
  `game=%E5%8E%9F%E7%A5%9E`（= 原神）、`keyword=%E7%94%98%E9%9B%A8`（= 甘雨）。
- 可选请求头：

| 请求头 | 说明 |
|---|---|
| `X-Request-ID` | 调用方自带的追踪 ID（≤64 字符）。服务端原样回显；不带则服务端生成随机 hex（Worker 为 16 字符） |

### 2.2 响应头

| 响应头 | 值 | 说明 |
|---|---|---|
| `X-Request-ID` | 随机 hex（Worker 为 16 字符）或调用方传入值 | 每个响应都有（含错误响应），用于对日志；不要依赖长度 |
| `X-API-Version` | `1` | API 语义版本 |
| `X-Cache` | `HIT` / `MISS` / `STALE` / `STALE-ERROR` / `BYPASS` | 服务端缓存命中状态，见 §7 |
| `Cache-Control` | JSON 接口 `no-store`；图片 `public, max-age=86400` | JSON 的缓存由服务端做，浏览器与 CDN 不缓存 JSON（v1.3：统一 no-store）
| `Content-Type` | `application/json; charset=utf-8` / `image/*` / `text/markdown` | 按接口 |
| `X-RateLimit-Limit` | 整数 | 窗口内允许的请求数（见 §8） |
| `X-RateLimit-Remaining` | 整数 | 剩余额度 |
| `X-RateLimit-Reset` | Unix 秒 | 窗口重置时间 |
| `Retry-After` | 秒 | **仅 429** 时返回 |
| `Access-Control-Allow-Origin` | 站点域名或 `*` | 按部署配置白名单 |

### 2.3 时间与编码

- 时间是 **ISO 8601 带本地时区**：`2026-12-08T00:30:00+08:00`。
- `created_at`（帖子发布时间）是 **秒级 Unix 时间戳**（整数，如 `1796634034`）。
- `fetched_at` 是本次数据的抓取时刻（ISO 8601）。
- 全部 UTF-8，不压缩语义，不做字段重命名。

### 2.4 分页

| 字段 | 说明 |
|---|---|
| `cursor` | 请求时带上页返回的 `next_cursor`；首页不传 |
| `next_cursor` | 下一页游标；`null` 表示没有下一页 |
| `has_more` | `false` 表示到底 |
| `count` | 本请求期望的**图片张数**（不是帖子数）。省略/0 = 本页全部，不截断；上限 `500` |

> `cursor` 是**不透明字符串**，客户端不得解析其内容（不同 provider 含义不同：米游社是页码，森空岛是 `pageToken`，库街区是 `pageIndex`，HoYoLAB 搜索是 `page_num`、话题是内部游标，X 是 `查询序号|上游 cursor`）。
> 游标最长 2048 字符（X 的上游 cursor 单条就约 428 字符）。

---

## 3. 错误模型

所有失败响应统一为：

```json
{
  "detail": "中文说明",
  "code": "machine_readable_code",
  "request_id": "8f3c1a7b2d54"
}
```

- `detail`：给人看的中文说明（**不要按它分支**，文案可能微调；FastAPI 与 Worker 的措辞也可能略有不同）。
- `code`：给程序分支的稳定标识（**按它分支**）。
- `request_id`：与响应头 `X-Request-ID` 相同。

### 3.1 错误码表（v1 全量）

| HTTP | code | 场景 | 客户端处置 |
|---|---|---|---|
| 400 | `bad_request` | 参数非法：不支持的 provider / 游戏 / source、缺 `keyword`、游标非法、帖子 ID 非数字、图片 URL 未过白名单 | 修正参数，不要重试 |
| 404 | `not_found` | 帖子不存在或已删除；路径不存在 | 提示"内容不存在" |
| 429 | `rate_limited` | 触发限流 | 按 `Retry-After` 退避后重试 |
| 502 | `upstream_error` | 上游（米游社/森空岛/库街区/HoYoLAB/X-Proxy）返回错误或超时 | 可指数退避重试 1~2 次 |
| 503 | `upstream_unavailable` | 上游连续失败，服务正在降级 | 稍后重试；UI 显示"数据源暂不可用" |
| 500 | `internal_error` | 未捕获异常 | 上报 `request_id`，不要自动重试风暴 |

> 契约只定义上表 6 个 code。实现侧新增 code 必须先改契约（三端同步），不允许私自扩展。

### 3.2 错误示例

```bash
# 400：不支持的 provider
curl -s "http://127.0.0.1:8973/api/feed?provider=nope"
```

```json
{ "detail": "不支持的数据源：nope", "code": "bad_request", "request_id": "3f9a1c02b7de" }
```

```bash
# 404：帖子不存在
curl -si "http://127.0.0.1:8973/api/posts/00000000?provider=skland"
```

```json
{ "detail": "帖子不存在或已删除", "code": "not_found", "request_id": "5b2e7d9a1f04" }
```

```bash
# 429：限流
curl -si "http://127.0.0.1:8973/api/feed"   # 超出额度后
```

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 17
X-RateLimit-Limit: 120
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1796634200
Content-Type: application/json; charset=utf-8
```

```json
{ "detail": "请求过于频繁，请稍后再试", "code": "rate_limited", "request_id": "9c1f0a6e4b23" }
```

---

## 4. 数据模型

### 4.1 Provider（数据源）

```json
{ "id": "miyoushe", "name": "米游社", "games": [ /* Game[] */ ] }
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | `miyoushe` / `skland` / `kuro` / `hoyolab` / `x` |
| `name` | string | 展示名 |
| `games` | Game[] | 该源支持的游戏 |

### 4.2 Game（游戏）

```json
{
  "id": "原神", "name": "原神", "aliases": ["OP", "原"],
  "sources": [{ "id": "hot", "label": "热门" }, { "id": "latest", "label": "最新" }]
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 规范游戏名（中文），请求 `game` 时用它 |
| `name` | string | 展示名 |
| `aliases` | string[] | 别名，可用于请求 `game` |
| `sources` | Source[] | **该游戏实际支持**的榜单/排序。前端不得硬编码，必须按此渲染筛选行 |

> 源级健康状态（`ok` / `degraded` / `down`）目前只在服务端内部用于 503 降级判断，**未写入 `/api/meta`**；前端不要依赖该字段。

### 4.3 Source（榜单/排序）

| `id` | 含义 | 出现范围 |
|---|---|---|
| `hot` | 热门 / 推荐 | 五家（HoYoLAB 暂不提供） |
| `latest` | 最新 | 五家（HoYoLAB 暂不提供） |
| `daily` / `weekly` / `monthly` | 日榜 / 周榜 / 月榜 | 仅米游社 |
| `curated` | 精品 | 仅米游社，且**原神 / 星穹铁道不支持**（以 `/api/meta` 为准） |
| `search` | 搜索（必须带 `keyword`） | **全部五家**（米游社 / 森空岛 / 库街区 / HoYoLAB / X） |
| `topic` | 话题精选（服务端聚合高质量 Cos 话题） | 仅 HoYoLAB 的原神 / 星穹铁道 |
| `cos` | Cos 关键词搜索（内部固定 `cosplay`，不需要 `keyword`） | 仅 HoYoLAB |
| X 的 `hot` / `latest` | 上游 `Top` / `Latest` 搜索 | 仅 X（全部 10 个分区） |

> 森空岛：`hot` = 上游 `sortType=1`、`latest` = `sortType=2`（2026-12 实测，两条路径均 200 且数据不同）；`pageSize<=10`。
>
> HoYoLAB：API（`bbs-api-os.hoyolab.com`）在国内**无法直连**，后端需配置 `COS_HOYOLAB_PROXY`（如 `http://127.0.0.1:7897`）；图片 CDN `upload-os-bbs.hoyolab.com` 国内可直连。YouTube 视频帖无法内嵌播放，服务端会直接跳过无图帖。
>
> X (Twitter)：API 与媒体 CDN 国内均不可直连，统一经 **X-Proxy**（`COS_X_PROXY_BASE` / Worker `X_PROXY_BASE`）。`images[].url`、视频 `url` 指向 X-Proxy 的 `/media/*` 直链（带 `ACAO:*`、Range），不走 `/api/image` 白名单；前端对 provider=`x` 强制直连媒体。媒体基址可用 `COS_X_MEDIA_BASE` / `X_MEDIA_BASE` 单独指定（本地开发建议指向线上 X-Proxy）。

### 4.4 PostSummary（列表里的帖子）

```json
{
  "post_id": "80093960",
  "provider": "miyoushe",
  "post_url": "https://www.miyoushe.com/ys/article/80093960",
  "title": "心海兔兔",
  "author": "白昼泠泠",
  "created_at": 1796634034,
  "cover": "https://upload-bbs.miyoushe.com/...jpg",
  "images": [{ "url": "https://...jpg", "width": 2160, "height": 3840 }],
  "image_count": 4,
  "post_type": 0,
  "video": null,
  "tags": ["Cosplay", "cos正片", "坏灭肇始之时", "安娜丝塔夏"],
  "text": "正文纯文本（供前端二步筛选匹配）"
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `post_id` | string | 帖子 ID（各源唯一，跨源不保证唯一，需配合 `provider`） |
| `provider` | string | 数据源 id |
| `post_url` | string | 原帖地址（新窗口打开） |
| `title` | string | 标题（可能为空串） |
| `author` | string | 作者昵称 |
| `created_at` | int | 秒级 Unix 时间戳 |
| `cover` | string | 封面图直链（通常等于 `images[0].url`） |
| `images` | ImageItem[] | 该帖全部图片（顺序即作者上传顺序） |
| `image_count` | int | 图片总数（可能大于 `images.length`，表示上游截断） |
| `post_type` | int? | 上游帖子类型：`0` = 图文，`2` = 视频。旧客户端可忽略 |
| `video` | object \| null? | 视频帖元信息：`{ id, cover, width, height }`；**列表里没有播放直链**，直链只在 §4.6 详情里给 |
| `tags` | string[] | 帖子标签 / 话题 / hashtag（米游社 topics、库街区 topicList、HoYoLAB topics、X hashtags；无则为空数组）。用于展示与前端「二步筛选」 |
| `text` | string | 帖子正文纯文本（无则空串）。前端二步筛选与 `tags`、标题、作者一起做关键词匹配 |

> 视频帖（库街区 / 米游社）：上游没有普通图片列表，服务端会用封面放进 `images`（单张），并给出 `post_type=2` + `video` 元信息，所以画廊照常出现，不会整帖丢失。

### 4.5 ImageItem（一张图）

```json
{ "url": "https://...jpg", "width": 2160, "height": 3840 }
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `url` | string | 图片直链（https） |
| `width` / `height` | int \| null | 像素尺寸；上游未给时为 `null` |

### 4.6 PostDetail（单帖详情）

```json
{
  "post_id": "6546680",
  "provider": "skland",
  "post_url": "https://www.skland.com/article?id=6546680",
  "title": "管理员，我画的好看吗？",
  "author": "…",
  "created_at": 1796634034,
  "content": [
    { "type": "text", "text": "正文描述" },
    { "type": "image", "url": "https://...webp", "width": 8144, "height": 5424 }
  ],
  "images": [{ "url": "https://...webp", "width": 8144, "height": 5424 }],
  "tags": ["Cosplay", "cos正片", "安娜丝塔夏"],
  "stats": { "likes": 1, "comments": 0, "views": 0 },
  "video": {
    "id": "00d9067ff63971f1816ce7e6d47b0102",
    "cover": "https://prod-alicdn-community.kurobbs.com/forum/cover.jpg",
    "width": 1080, "height": 1920, "duration": 17,
    "url": "https://prod-community-vod.kurobbs.com/vod-xxx/sv/xxx/xxx.mp4"
  },
  "cached": true,
  "cache": "HIT"
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `post_id` / `provider` / `post_url` | string | 同 PostSummary |
| `title` / `author` / `created_at` | — | 同 PostSummary |
| `content` | ContentBlock[] | 正文流（文本与图片按原顺序） |
| `images` | ImageItem[] | 正文中的全部图片（扁平） |
| `tags` | string[] | 该帖标签 / 话题（与 feed 的 tags 同源；无则空数组） |
| `stats` | object | `likes` / `comments` / `views`（缺失时为 0） |
| `video` | object \| null? | 视频帖：`{ id, cover, width, height, duration, url }`；`duration` 为整数秒；`url` 是可直接播放的直链 —— 优先 mp4，只有 HLS 转码时给 m3u8（客户端用 hls.js 播放） |
| `fetched_at` | string? | 数据抓取时刻（实现可能附加，前端可忽略） |
| `cached` | bool | 本次是否命中服务端缓存 |
| `cache` | string | 同响应头 `X-Cache` |

**ContentBlock**

| `type` | 额外字段 | 说明 |
|---|---|---|
| `text` | `text` | 一段文本 |
| `image` | `url`, `width`, `height` | 一张图 |
| `video` | `url`, `cover`, `width`, `height`, `duration` | 视频（库街区 / 米游社视频帖）。`duration` 为整数秒；`url` 为空串表示上游暂未解析出可播放直链，客户端应回退到封面 + 原帖链接 |

> 视频直链：库街区用 playAuth（含 STS 临时凭证）向阿里云 VOD 换取；米游社取 `vod_list[].resolutions` 里的 mp4（优先 1080P，不选 2K）。直链都带 `ACAO:*` 且支持 Range，浏览器可直接播放；取不到时详情照常返回（`video.url` 为空串），不会 502。

### 4.7 FeedResponse（列表响应）

```json
{
  "provider": "miyoushe", "game": "原神", "source": "hot", "keyword": "",
  "count": null, "cursor": null, "next_cursor": "2", "has_more": true,
  "fetched_at": "2026-12-08T00:30:00+08:00",
  "cached": false, "cache": "MISS",
  "posts": [ /* PostSummary[] */ ],
  "images": [ /* 画廊用的扁平图片列表 */ ]
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `provider` `game` `source` `keyword` | string | 回显本次请求的规范化参数（`game` 回显规范名，不是别名） |
| `keywords` | string[] | 回显归一化后的二步筛选关键词（无则 `[]`）；`keyword` 是搜索词，二者独立可叠加 |
| `count` | int \| null | 回显请求的 `count`；省略/0 时为 `null` |
| `cursor` | string \| null | 回显本次请求的游标 |
| `next_cursor` | string \| null | 下一页游标 |
| `has_more` | bool | 是否还有下一页 |
| `fetched_at` | string | 数据抓取时刻（ISO 8601） |
| `cached` | bool | 是否命中缓存 |
| `cache` | string | `HIT` / `MISS` / `STALE` / `STALE-ERROR` / `BYPASS` |
| `posts` | PostSummary[] | 帖子列表 |
| `images` | FlatImage[] | `posts[].images` 的扁平列表：按 URL **去重**，再按 `count` 截断（画廊主视图直接渲染它） |

**FlatImage**（画廊卡片）

```json
{
  "url": "https://...jpg", "post_id": "80093960", "post_url": "https://...",
  "title": "心海兔兔", "author": "白昼泠泠", "provider": "miyoushe",
  "index": 1, "total": 4, "width": 2160, "height": 3840,
  "video_id": null, "post_type": 0
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `url` | string | 图片直链 |
| `post_id` / `post_url` | string | 来源帖子 |
| `title` / `author` / `provider` | string | 展示用元信息 |
| `index` | int | 该图在帖子内的序号（1 起） |
| `total` | int | 该帖图片总数 |
| `width` / `height` | int | 尺寸 |
| `video_id` | string \| null | 非 `null` 表示这张"图"其实是视频封面，点开应走视频播放（拉 §4.6 详情拿直链） |
| `post_type` | int | 上游帖子类型：`0` = 图文，`2` = 视频 |

---

## 5. 接口

### 5.1 `GET /api/health` —— 健康探针

**参数**：无

```bash
curl -s http://127.0.0.1:8973/api/health
```

**响应 200**

```json
{
  "status": "ok",
  "version": "1.0.0",
  "api_version": "1",
  "now": "2026-12-08T00:30:00+08:00",
  "uptime": 12.3
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `status` | string | 固定 `ok`（进程活着） |
| `version` | string | 应用版本 |
| `api_version` | string | 契约版本 `1` |
| `now` | string | 服务器当前时间 |
| `uptime` | number | 进程运行秒数（Worker 端可能为 `0` 或省略，前端勿依赖） |

**错误**：无（探针不打上游）。**缓存**：不缓存。

---

### 5.2 `GET /api/meta` —— 元信息（游戏/来源/限制）

**参数**：无

```bash
curl -s http://127.0.0.1:8973/api/meta | python3 -m json.tool | head -40
```

**响应 200**（节选；实际包含五家全部游戏）

```json
{
  "app": "Cos 画廊",
  "version": "1.0.0",
  "api_version": "1",
  "providers": [
    {
      "id": "miyoushe", "name": "米游社",
      "games": [
        {
          "id": "原神", "name": "原神", "aliases": ["OP", "原"],
          "sources": [
            { "id": "hot", "label": "热门" },
            { "id": "latest", "label": "最新" },
            { "id": "daily", "label": "日榜" },
            { "id": "weekly", "label": "周榜" },
            { "id": "monthly", "label": "月榜" },
            { "id": "search", "label": "搜索" }
          ]
        }
      ]
    },
    {
      "id": "skland", "name": "森空岛",
      "games": [
        { "id": "明日方舟", "name": "明日方舟", "aliases": ["方舟"], "sources": [/* … */] },
        { "id": "终末地", "name": "终末地", "aliases": ["Endfield"], "sources": [/* … */] }
      ]
    },
    {
      "id": "kuro", "name": "库街区",
      "games": [{ "id": "鸣潮", "name": "鸣潮", "aliases": ["Wuthering Waves"], "sources": [/* … */] }]
    },
    {
      "id": "hoyolab", "name": "HoYoLAB",
      "games": [
        { "id": "原神", "name": "原神", "aliases": ["Genshin Impact", "GI"], "sources": [
          { "id": "topic", "label": "Cos 话题" },
          { "id": "cos", "label": "Cos 搜索" },
          { "id": "search", "label": "搜索" }
        ] },
        { "id": "绝区零", "name": "绝区零", "aliases": ["ZZZ"], "sources": [/* cos / search */] },
        { "id": "星穹铁道", "name": "星穹铁道", "aliases": ["HSR", "星铁"], "sources": [/* topic / cos / search */] }
      ]
    },
    {
      "id": "x", "name": "X (Twitter)",
      "games": [
        { "id": "原神", "name": "原神", "aliases": ["Genshin Impact", "GI"], "sources": [
          { "id": "hot", "label": "热门" },
          { "id": "latest", "label": "最新" }
        ] },
        { "id": "绝区零", "name": "绝区零", "sources": [/* hot / latest */] },
        { "id": "星穹铁道", "name": "星穹铁道", "sources": [/* hot / latest */] },
        { "id": "白银之城", "name": "白银之城", "aliases": ["Silver Palace", "白銀の城", "실버팰리스"], "sources": [/* hot / latest */] },
        { "id": "cosplay", "name": "Cosplay 综合", "sources": [/* hot / latest */] }
      ]
    }
  ],
  "limits": { "max_count": 500, "default_count": null }
}
```

| 字段 | 说明 |
|---|---|
| `providers[].games[].sources` | **前端唯一可信来源**：不得硬编码"米游社有五个榜"这类假设 |
| `limits.max_count` | `count` 上限 500 |
| `limits.default_count` | `null` = 默认不截断（本页全部） |

> 示例为节选（后端实际返回）。原神 / 星穹铁道没有 `curated`，崩坏3 / 大别野 / 绝区零才有；**前端一律读 meta，不硬编码**。

**错误**：无。**缓存**：600s（10 分钟，`X-Cache` 通常 `HIT`）。

---

### 5.3 `GET /api/feed` —— 列表（画廊主数据）

**查询参数**

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `provider` | string | 否 | `miyoushe` | `miyoushe` / `skland` / `kuro` / `hoyolab` / `x` |
| `game` | string | 否 | 该源首款游戏 | 游戏名或别名（URL 编码） |
| `source` | string | 否 | `hot` | source id（见 §4.3；须在 meta 中该游戏支持列表内） |
| `keyword` | string | 条件 | `""` | `source=search` 时**必填**，否则 400 |
| `keywords` | string | 否 | `""` | **二步筛选**关键词，逗号或中文逗号分隔（如 `胡桃,kigurumi`）；全部 AND、大小写不敏感匹配标题/正文/标签/作者；服务端会把它们拼进上游搜索关键词（如 `cosplay` + `kigurumi` → `cosplay kigurumi`）并按返回校验；最多 20 个、每个 ≤64 字符 |
| `count` | int | 否 | 省略=全部 | 图片张数；`0` 视同省略；上限 500 |
| `cursor` | string | 否 | 无 | 上页 `next_cursor` |
| `refresh` | 0/1 | 否 | 0 | `1`（或 `true`）= 跳过缓存回源 |

**示例 1：米游社原神热门，只取 8 张**

```bash
curl -s "http://127.0.0.1:8973/api/feed?provider=miyoushe&game=%E5%8E%9F%E7%A5%9E&source=hot&count=8"
```

**示例 2：森空岛明日方舟最新，翻页**

```bash
# 第一页
curl -s "http://127.0.0.1:8973/api/feed?provider=skland&game=%E6%98%8E%E6%97%A5%E6%96%B9%E8%88%9F&source=latest"
# 用返回的 next_cursor 取下一页
curl -s "http://127.0.0.1:8973/api/feed?provider=skland&game=%E6%98%8E%E6%97%A5%E6%96%B9%E8%88%9F&source=latest&cursor=<next_cursor>"
```

**示例 3：库街区鸣潮最新**

```bash
curl -s "http://127.0.0.1:8973/api/feed?provider=kuro&game=%E9%B8%A3%E6%BD%AE&source=latest"
```

**示例 4：HoYoLAB 原神 Cos 话题（需后端配置代理）**

```bash
curl -s "http://127.0.0.1:8973/api/feed?provider=hoyolab&game=%E5%8E%9F%E7%A5%9E&source=topic"
# 搜关键词
curl -s "http://127.0.0.1:8973/api/feed?provider=hoyolab&game=%E5%8E%9F%E7%A5%9E&source=search&keyword=cosplay"
```

**示例 5：X 原神热门（需 X-Proxy）**

```bash
curl -s "http://127.0.0.1:8973/api/feed?provider=x&game=%E5%8E%9F%E7%A5%9E&source=hot"
curl -s "http://127.0.0.1:8973/api/feed?provider=x&game=cosplay&source=latest"
```

**示例 6：二步筛选（服务端关键词）**

```bash
# HoYoLAB cos：上游搜索词 cosplay -> cosplay kigurumi
curl -s "http://127.0.0.1:8973/api/feed?provider=hoyolab&game=%E5%8E%9F%E7%A5%9E&source=cos&keywords=kigurumi"
# 米游社热门 + 二步筛选：有 keywords 时改走该源 searchPosts（cosplay + keywords）
curl -s "http://127.0.0.1:8973/api/feed?provider=miyoushe&game=%E5%8E%9F%E7%A5%9E&source=hot&keywords=%E8%83%A1%E6%A1%83"
# 搜索 + 二步筛选叠加
curl -s "http://127.0.0.1:8973/api/feed?provider=x&game=%E5%8E%9F%E7%A5%9E&source=search&keyword=cosplay&keywords=kigurumi"
```

> 二步筛选（`keywords`）是**服务端筛选**：不扫描全部分区、不预取全部帖子，只把关键词拼进本次上游搜索请求，并在返回前校验本页结果（全部关键词 AND）。列表/话题来源（米游社 hot/latest 等、森空岛 hot/latest、库街区 hot/latest、HoYoLAB topic）在带 `keywords` 时改走该源搜索接口，基础词为 `cosplay`（同时保留游戏/版块过滤）；不带 `keywords` 时行为完全不变。

> 搜索（`source=search`）**五家全部开放**：米游社用 `searchPosts`；森空岛用 `/web/v2/search/item`（`sortType=2`、每页 10 条、`pageToken` 翻页）；库街区用 `/forum/search/v2/post`（`pageIndex` 翻页，标题高亮标签已清理）；HoYoLAB 用 `search/wapi/search/post`；X 用 X-Proxy `/api/search`（`f=latest`，自动补 `cosplay` 与分区游戏名，仍按分区过滤）。`source=search` 缺 `keyword` 返回 400。**先读 `/api/meta` 再决定是否显示搜索框。**
>
> HoYoLAB 的 `topic` / `cos` 不需要 `keyword`；`search` 必须带 `keyword`。视频帖（YouTube embed）会被跳过，列表里不会出现无法内嵌播放的卡片。

**响应 200**（截断展示）

```json
{
  "provider": "miyoushe",
  "game": "原神",
  "source": "hot",
  "keyword": "",
  "keywords": [],
  "count": 8,
  "cursor": null,
  "next_cursor": "2",
  "has_more": true,
  "fetched_at": "2026-12-08T00:30:00+08:00",
  "cached": false,
  "cache": "MISS",
  "posts": [
    {
      "post_id": "80093960",
      "provider": "miyoushe",
      "post_url": "https://www.miyoushe.com/ys/article/80093960",
      "title": "心海兔兔",
      "author": "白昼泠泠",
      "created_at": 1796634034,
      "cover": "https://upload-bbs.miyoushe.com/upload/...jpg",
      "images": [
        { "url": "https://upload-bbs.miyoushe.com/upload/...1.jpg", "width": 2160, "height": 3840 }
      ],
      "image_count": 4
    }
  ],
  "images": [
    {
      "url": "https://upload-bbs.miyoushe.com/upload/...1.jpg",
      "post_id": "80093960",
      "post_url": "https://www.miyoushe.com/ys/article/80093960",
      "title": "心海兔兔",
      "author": "白昼泠泠",
      "provider": "miyoushe",
      "index": 1,
      "total": 4,
      "width": 2160,
      "height": 3840
    }
  ]
}
```

**错误**

| HTTP | code | 触发 |
|---|---|---|
| 400 | `bad_request` | provider / game / source 不支持；`source=search` 缺 `keyword`；`count` 超上限；`cursor` 非法 |
| 429 | `rate_limited` | 触发限流 |
| 502 | `upstream_error` | 上游失败 |
| 503 | `upstream_unavailable` | 上游连续失败 |

**缓存**：服务端 600s；HTTP 响应 `Cache-Control: no-store`（不让浏览器缓存）。`refresh=1` 时 `X-Cache: BYPASS`。

---

### 5.4 `GET /api/posts/{post_id}` —— 单帖详情

**路径参数**

| 参数 | 类型 | 说明 |
|---|---|---|
| `post_id` | string | 帖子 ID。米游社 / 库街区 / HoYoLAB / X 必须纯数字；森空岛允许字母数字（实际为数字）。不合法 → 400 |

**查询参数**

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `provider` | string | 否 | `miyoushe` | 数据源 id |
| `refresh` | 0/1 | 否 | 0 | `1`（或 `true`）= 跳过缓存回源 |

```bash
curl -s "http://127.0.0.1:8973/api/posts/6546680?provider=skland"
```

**响应 200**

```json
{
  "post_id": "6546680",
  "provider": "skland",
  "post_url": "https://www.skland.com/article?id=6546680",
  "title": "管理员，我画的好看吗？",
  "author": "…",
  "created_at": 1796634034,
  "content": [
    { "type": "text", "text": "正文描述" },
    { "type": "image", "url": "https://bbs.hycdn.cn/...webp", "width": 8144, "height": 5424 }
  ],
  "images": [
    { "url": "https://bbs.hycdn.cn/...webp", "width": 8144, "height": 5424 }
  ],
  "stats": { "likes": 1, "comments": 0, "views": 0 },
  "cached": true,
  "cache": "HIT"
}
```

**错误**

| HTTP | code | 触发 |
|---|---|---|
| 400 | `bad_request` | `post_id` 非数字；`provider` 不支持 |
| 404 | `not_found` | 帖子不存在或已删除 |
| 502 / 503 | `upstream_error` / `upstream_unavailable` | 上游失败 |

**缓存**：1800s。

---

### 5.5 `GET /api/image?url=<encoded>` —— 图片代理（兜底）

用于客户端**无法直连**图片 CDN 的场景（跨域被拦、企业网限制等）。默认模式是前端直连，不经过此接口。

**查询参数**

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `url` | string | 是 | 完整图片地址，**必须 URL 编码** |

**安全校验（全部满足才放行，否则 400）**

| 规则 | 值 |
|---|---|
| 协议 | 仅 `https` |
| 主机 | 必须在 §6 白名单内 |
| userinfo | 禁止（`https://user:pass@host/` 一律拒绝） |
| 端口 | 仅 443（显式 443 或省略） |
| URL 长度 | ≤ 2048 字符 |
| 反斜杠 / 畸形编码 | 拒绝 |
| 重定向 | 不自动跟随；逐跳校验，最多 3 跳 |
| 响应类型 | 必须 `image/*` |

```bash
# 注意：url 参数本身要 URL 编码
curl -si "http://127.0.0.1:8973/api/image?url=https%3A%2F%2Fupload-bbs.miyoushe.com%2Fupload%2F...jpg" -o /tmp/one.jpg
file /tmp/one.jpg
```

**响应 200**

```http
HTTP/1.1 200 OK
Content-Type: image/jpeg
Cache-Control: public, max-age=86400
X-Cache: BYPASS
X-Request-ID: 4a1b9f0c7d22
X-API-Version: 1
```

- 流式返回，不落盘、不缓冲全图。
- 非图片类型 → 400 `bad_request`。
- 上游失败 → 502 `upstream_error`。

**缓存**：86400s（浏览器/CDN 可缓存）。

---

### 5.6 `GET /api/download?url=<encoded>` —— 单图下载中转

**给森空岛 / HoYoLAB 用**：森空岛图片 CDN（`bbs.hycdn.cn`）与 HoYoLAB 图片 CDN（`upload-os-bbs.hoyolab.com`）都不返回 `Access-Control-Allow-Origin`，浏览器 `fetch()` 读不到字节，无法 blob 下载；米游社、库街区、X（经 X-Proxy 媒体）都带 `ACAO: *`，前端可直接下载，不必走这里。

- 白名单/端口/长度/重定向校验与 §5.5 完全相同。
- 返回 `Content-Disposition: attachment; filename="..."`。
- **上限 20 MB**，超限返回 502 `upstream_error`（有 `Content-Length` 直接判，没有则边流边截断）。
- 不写服务端缓存；HTTP 响应 `Cache-Control: public, max-age=86400`。

```bash
curl -L -o cover.webp \
  "http://127.0.0.1:8973/api/download?url=https%3A%2F%2Fbbs.hycdn.cn%2F...webp"
ls -lh cover.webp
```

**响应 200**

```http
HTTP/1.1 200 OK
Content-Type: image/webp
Content-Disposition: attachment; filename="cover.webp"; filename*=UTF-8''cover.webp
Cache-Control: public, max-age=86400
X-Cache: BYPASS
```

**错误**：400（URL 未过白名单 / 超 2048 / 非 https / 非 443 / 含 userinfo）、502（上游失败，或图片超过 20 MB）。

---

### 5.7 文档接口

| 接口 | 类型 | 说明 |
|---|---|---|
| `GET /api/openapi.json` | `application/json` | OpenAPI 3 规范（**生成物**，见 §10） |
| `GET /api/docs.md` | `text/markdown; charset=utf-8` | 本文档的 Markdown 版本（后端直接返回本文件原文；Worker 返回内联简版） |

```bash
curl -s http://127.0.0.1:8973/api/openapi.json | head -c 200
curl -s http://127.0.0.1:8973/api/docs.md | head -20
```

---

## 6. 图片域名白名单

| provider | hosts |
|---|---|
| `miyoushe` | `upload-bbs.miyoushe.com`、`upload-bbs.mihoyo.com`、`*.miyoushe.com`、`*.mihoyo.com` |
| `skland` | `bbs.hycdn.cn`、`*.hycdn.cn`、`assets.skland.com` |
| `kuro` | `prod-alicdn-community.kurobbs.com`、`*.kurobbs.com` |
| `hoyolab` | `upload-os-bbs.hoyolab.com`、`*.hoyolab.com` |

> X (Twitter) 的媒体不经过 `/api/image` 白名单：X-Proxy 自己就是图片/视频代理，浏览器直连；`imageMode=proxy` 对 X 自动降级为直连。本地后端常用 `COS_X_PROXY_BASE=http://127.0.0.1:8787` + `COS_X_MEDIA_BASE=https://x.ailian.kdns.fr`（API 本地、媒体线上）。

**图片 CORS 实测**

| provider | `Access-Control-Allow-Origin` | 单图下载方式 |
|---|---|---|
| 米游社 | `*` | 前端 `fetch` → blob → 触发下载 |
| 库街区 | `*` | 同上 |
| 森空岛 | **无** | 必须走 `/api/download`（`attachment`） |
| HoYoLAB | **无** | 同上（图片 CDN 国内可直连，但无 CORS） |
| X (Twitter) | `*`（X-Proxy `/media/*`） | 前端 blob 直下（不走 `/api/download`） |

---

## 7. 服务端缓存契约

| 项目 | 规则 |
|---|---|
| 缓存键 | 帖子 `sha256(provider|post|post_id)`；feed `sha256(provider|feed|source|game|keyword|cursor|keywords)`（keywords 为归一化后的二步筛选关键词；无则空）；meta `sha256(meta|api_version|provider_ids|catalog_fingerprint)`（`catalog_fingerprint` 由游戏清单/别名/来源生成，目录变化自动换键） |
| TTL | feed **600s**、post **1800s**、meta **600s** |
| SWR | 过期后先返回旧值（`X-Cache: STALE`），后台刷新（Worker 用 `ctx.waitUntil()`；FastAPI 用后台任务） |
| 并发去重 | 同键并发 miss 只回源一次，其余等待 |
| 降级 | 上游失败且已有旧值 → 返回旧值 `X-Cache: STALE-ERROR` |
| 内容 | **只缓存 JSON**（帖子元数据 + 图片直链），**绝不缓存图片字节** |
| 清理 | 惰性删除（读到过期即删/覆盖）；可选 Cron 每天清理 7 天前的行 |
| 分层 | Worker：isolate 内存（L0）→ Cache API（L1，每 COLO）→ D1（L2，全局）；后端：SQLite `api_cache` 一级（`JsonCache` 负责 TTL/SWR/单飞）。两边遵守同一份契约 |

**`refresh=1` 语义**：跳过缓存直接回源，响应 `X-Cache: BYPASS`，并覆盖缓存。前端"刷新"按钮用它。

> `refresh=1` 能让访客绕过缓存直打上游，**是限流重点盯防的路径**。当前实现与普通请求共用同一个 per-IP 桶（没有单独更严的桶）；生产建议在 Cloudflare 侧对带 `refresh` 的请求加独立 Rate Limiting Rule，或在前端限制刷新频率。

---

## 8. 限流

- 维度：**每 IP**（Worker 用 `CF-Connecting-IP`，后端用 `X-Forwarded-For` 首段）。
- 算法：令牌桶（固定窗口计数等价实现亦可）。
- 默认值（部署可调）：

| 实现 | 变量 | 默认 | 说明 |
|---|---|---|---|
| Worker | `RATE_LIMIT_MAX` | `120` | 每窗口允许请求数 |
| Worker | `RATE_LIMIT_WINDOW` | `60` | 窗口秒数 |
| FastAPI | `COS_RATE_LIMIT_CAPACITY` | `60` | 令牌桶容量（每 IP） |
| FastAPI | `COS_RATE_LIMIT_REFILL` | `1.0` | 每秒回填令牌数（≈60 次/分） |

> 两端默认值不同是历史原因（Worker 按窗口计、后端按令牌桶回填），**都以部署配置为准**。生产建议再叠加 Cloudflare **Rate Limiting Rules** 在边缘拦截，Worker 内计数只作兜底。

- 超限返回 **429** `rate_limited`，并带 `Retry-After`、`X-RateLimit-Limit/Remaining/Reset`。
- 客户端应：读 `Retry-After` 退避；不要无脑指数重试到上游。
- `X-RateLimit-*` 在 `/api/*` GET 响应上返回（含成功响应），便于客户端提前降速；后端对 `/api/health` 探针不计限流（Worker 连探针一起计）。
- Worker 内计数是**按 isolate** 的（不同 COLO 各算各的），只能兜底；生产必须叠加 Cloudflare Rate Limiting Rules（见 [cloudflare-worker.md](./cloudflare-worker.md) §5.3）。

---

## 9. 前端接入示例

```ts
// frontend/src/api/client.ts（示意，实际以实现为准）
const BASE = import.meta.env.VITE_API_BASE ?? "";

export async function api<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") qs.set(k, String(v));
  }
  const url = `${BASE}/api${path}${qs.size ? `?${qs}` : ""}`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    let body: { detail?: string; code?: string; request_id?: string } = {};
    try { body = await res.json(); } catch { /* 非 JSON 错误 */ }
    throw new ApiError(res.status, body.code ?? "unknown", body.detail ?? res.statusText, body.request_id, res.headers.get("Retry-After"));
  }
  return res.json() as Promise<T>;
}
```

**下载一张图**（米游社/库街区直连，森空岛/HoYoLAB 走中转）：

```ts
export async function downloadImage(provider: string, url: string, filename: string) {
  if (provider === "skland" || provider === "hoyolab") {
    // 无 CORS：交给服务端 attachment
    location.href = `${BASE}/api/download?url=${encodeURIComponent(url)}`;
    return;
  }
  // 有 ACAO:*：fetch → blob → a[download]
  const res = await fetch(url, { mode: "cors" });
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}
```

---

## 10. OpenAPI 文档的生成方式

`docs/openapi.json` **是生成物，不是手写文件**：

| 端 | 生成方式 |
|---|---|
| FastAPI 后端 | 启动后 `GET /api/openapi.json`（FastAPI 依据路由与 Pydantic 模型自动生成） |
| Worker | `/api/openapi.json` 由 `worker/src/routes/docs.ts` 内联维护（与契约同步，非运行时生成） |
| 导出到仓库（可选） | `curl -s http://127.0.0.1:8973/api/openapi.json -o docs/openapi.json` |

**约定**：

1. 不要手改 `docs/openapi.json`；改接口先改 [API-CONTRACT.md](./API-CONTRACT.md)，再改实现，最后重新导出。
2. 本仓库**不提交过期的 openapi.json**（旧版本已随裁剪删除；提交物会漂移且无人守护）。
3. 若 CI 需要产物，用上述命令在构建期生成并作为 artifact，而不是入库。

---

## 11. 版本与兼容

- `X-API-Version: 1` 表示契约 v1；`/api/meta` 里也带 `api_version`。
- **不兼容变更**（删字段、改语义）：另开 `/api/v2`，v1 保留一个发布周期。
- **兼容变更**（加字段、加 source、加 provider）：直接上线，前端按"未知字段忽略"处理。
- 错误码只增不改；新增码必须同步三端与本文档。

---

## 附录 A：curl 速查

```bash
BASE=http://127.0.0.1:8973

curl -s $BASE/api/health
curl -s $BASE/api/meta | python3 -m json.tool | head -40

# 列表：米游社原神热门 8 张
curl -s "$BASE/api/feed?provider=miyoushe&game=%E5%8E%9F%E7%A5%9E&source=hot&count=8" | python3 -m json.tool | head -60

# 列表：森空岛终末地最新（pageSize 上游 ≤10）
curl -s "$BASE/api/feed?provider=skland&game=%E7%BB%88%E6%9C%AB%E5%9C%B0&source=latest"

# 列表：库街区鸣潮最新
curl -s "$BASE/api/feed?provider=kuro&game=%E9%B8%A3%E6%BD%AE&source=latest"

# 列表：HoYoLAB 原神 Cos 话题（后端需 COS_HOYOLAB_PROXY）
curl -s "$BASE/api/feed?provider=hoyolab&game=%E5%8E%9F%E7%A5%9E&source=topic"

# 列表：HoYoLAB 原神搜索 cosplay
curl -s "$BASE/api/feed?provider=hoyolab&game=%E5%8E%9F%E7%A5%9E&source=search&keyword=cosplay"

# 列表：X 原神热门（需 X-Proxy 与 COS_X_PROXY_BASE）
curl -s "$BASE/api/feed?provider=x&game=%E5%8E%9F%E7%A5%9E&source=hot"

# 列表：X Cosplay 综合最新
curl -s "$BASE/api/feed?provider=x&game=cosplay&source=latest"

# 详情
curl -s "$BASE/api/posts/6546680?provider=skland" | python3 -m json.tool | head -40

# 看缓存状态与追踪头
curl -sI "$BASE/api/feed?provider=miyoushe" | grep -Ei 'x-cache|x-request-id|x-api-version|cache-control|ratelimit'

# 图片代理（白名单内）
curl -sI "$BASE/api/image?url=https%3A%2F%2Fupload-bbs.miyoushe.com%2Fupload%2Fexample.jpg"

# 文档
curl -s $BASE/api/openapi.json -o /tmp/openapi.json && python3 -m json.tool /tmp/openapi.json | head -20
curl -s $BASE/api/docs.md | head -20
```

## 附录 B：与契约的对应关系

| 契约章节 | 本文档章节 |
|---|---|
| §1 通用约定 | §2 |
| §2 错误模型 | §3 |
| §3 数据源 | §4.1~4.3、§6 |
| §4 接口 | §5 |
| §5 缓存契约 | §7 |
| §6 图片白名单 | §6 |

> 发现文档与契约不一致时，**以契约为准**并提 issue；不要私自改契约（需三端同步）。

---

## v1.3 安全与跨端一致性修订说明（2026-12-30）

本节补充并覆盖前文个别过时描述（字段形状不变）：

- **参数校验（非法一律 400 `bad_request`，请求上游前拦截，不算上游故障）**：
  - `provider` 统一 `trim().toLowerCase()`。
  - `source` 省略或空串时取该游戏 meta `sources` 的**第一项**（HoYoLAB 为 `topic`），不再因缺省 `hot` 报 400。
  - `refresh` 仅接受 `0`/`1`（或省略/空串）；`true`、`2` 返回 400。
  - `keyword` 最长 100 字符（非搜索源归一化为 `""`）；`keywords` 最多 20 个、每项 ≤64 字符；`cursor` ≤2048 字符且 `"null"/"none"/"undefined"` 视同未传，游标格式非法返回 400（不再返回 502 或回退第一页）。
  - `post_id` 对 `miyoushe`/`kuro`/`hoyolab`/`x` 要求纯 ASCII 数字 `^[0-9]+$`，`skland` 允许 `^[A-Za-z0-9_-]{1,64}$`；拒绝全角数字与汉字。
- **响应头**：所有响应（含 500/4xx 错误）带 `X-Request-ID`（仅回显 `^[A-Za-z0-9_-]{1,64}$` 的传入值）、`X-API-Version: 1`；JSON 与 `/api/health` 为 `Cache-Control: no-store`；图片成功为 `public, max-age=86400`；非图片响应带安全头（`X-Content-Type-Options: nosniff` 等），两端 `/api/health` 均不计限流。
- **缓存（键编码 v2，防分隔符碰撞）**：缓存键改为对 `cg2:` + 有序字段 `[utf8字节长度:字段]` 拼接做 sha256；`ttl<=0` 不读写缓存；SWR 宽限 `stale_grace` 默认 3600s（两端一致），后台刷新失败标记后续返回 `STALE-ERROR`；`refresh=1` 回源失败若有旧值同样降级返回 `200 + STALE-ERROR`。
- **图片代理 `/api/image` 与下载 `/api/download`**：
  - 支持可选 `provider` 参数限定分组；Worker 白名单与契约 §6 完全一致（skland 仅 `bbs.hycdn.cn`、`*.hycdn.cn`、`assets.skland.com`，不含 `*.skland.com`）。
  - 两端统一逐跳校验重定向（最多 3 跳），拒绝反斜杠与控制字符并规范化尾部点。
  - Content-Type 必须为非空 `image/*` 且**拒绝 `image/svg+xml`**，响应仅返回基础类型并带 `nosniff`；非图片/超限返回 **502 `upstream_error`**。
  - 下载大小上限 20MB 无论有无 Content-Length 都按实际流字节强制截断，不透传上游 Content-Length。

---

## v1.4 新增数据源：QQ 频道（provider = qq）

- **展示名**：`QQ 频道`；`provider` id 为 `qq`。
- **游戏分区（4 个）**（均为对应官方频道的 COS / Cos专区 子频道）：
  - `绝区零`：`https://pd.qq.com/g/juequling?subc=659682811&type=7`
  - `蔚蓝档案`（别名 碧蓝档案/BA）：`https://pd.qq.com/g/bluearchive?subc=652757409&type=7`
  - `鸣潮`：`https://pd.qq.com/g/175g18elhs?subc=41475461&type=7`（频道内版块名「Cos专区」）
  - `原神`：`https://pd.qq.com/g/yuanshen?subc=639769143&type=7`
- **榜单来源 sources**：仅 `hot`（热门/推荐）与 `latest`（最新发布）；因 QQ 频道内搜索要求登录态，meta 中不声明 `search`，前端按 meta 渲染故不会出现 QQ 搜索 tab。二步筛选 `keywords` 仍可用（在当前时间线结果上按标题/正文/标签/作者过滤）。
- **帖子与媒体**：
  - `post_id` 是 QQ 频道 feed ID（如 `B_27af...X60`，非纯数字，走字母数字下划线校验）；`post_url` 为 `https://pd.qq.com/g/<slug>/post/<post_id>`。
  - 图文帖返回全部高清原图（`images[].url` 为原图规格 `!/o=` 直链）；视频帖 `post_type=2`、`images` 放视频封面、`video.id` 为 fileId，详情 `/api/posts/<post_id>?provider=qq` 实时返回可播放 MP4 `video.url` 与秒级 `duration`。
  - **防盗链注意**：QQ 图片 CDN（`channel.qpic.cn`）与视频 CDN（`qchannelvideo.photo.qq.com`）对第三方 Referer 会拒绝（302 占位图或 404）。前端标签均已带 `referrerpolicy="no-referrer"`，直接播放/显示即可；若手动跨域嵌入需保持无 Referer，或使用本站 `/api/image?url=...`（白名单已加入 `channel.qpic.cn` 等，支持 `provider=qq` 分组参数）。


## v1.4 补充接口：`GET /api/video?url=<encoded>` —— 视频中转（QQ 频道）

QQ 视频 CDN（`qchannelvideo.photo.qq.com`）防盗链策略会对带第三方 `Referer` 的跨源浏览器媒体请求返回 **404**，而无 Referer（或 Referer 为 `https://pd.qq.com/`）时返回 200/206。为保证局域网与跨源访问稳定播放，新增只读流式接口：

- **参数**：`url`（URL 编码后的 `https` 视频地址，主机仅允许白名单 `qchannelvideo.photo.qq.com`，非 443 / userinfo / 非法地址一律 **400 `bad_request`**）。
- **行为**：服务端向上游发起 GET（**不携带 `Referer` 头**），透传客户端合法的单一 `Range` 头（如 `bytes=0-`），透传 `206` 状态码、`Content-Range`、`Content-Length` 与 `Accept-Ranges: bytes`；上游非视频类型或失败返回 502。
- **响应头**：`Content-Type: video/mp4`（或其它 `video/*` 基础类型）、`Cache-Control: private, max-age=60`、`X-Content-Type-Options: nosniff`。前端 `provider='qq'` 的视频帖在灯箱中自动改用 `/api/video?url=...` 播放。OpenAPI `paths` 包含 `/api/video`（两端共 9 个路径）。
