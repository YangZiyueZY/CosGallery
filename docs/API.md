# Cos 画廊 API v1（中文接口文档）

> - 唯一真源是 [docs/API-CONTRACT.md](./API-CONTRACT.md)。本文档是它的**中文展开版**，字段与形状不得偏离契约。
> - 状态：**冻结**（v1）。不兼容变更另开 `/api/v2`，不改现有语义。
> - 适用端：FastAPI 后端（`backend/`）与 Cloudflare Worker（`worker/`）**行为一致**，同一份契约。
> - 版本：1.0（含 v1.3 安全与一致性修订、v1.4 QQ 频道与视频中转、米游社 curated 下线修订、v1.7 兼容加字段） · 最近更新：2027-01-02
> - API 架构总览（部署形态、中间件链、分层缓存、媒体代理与上游适配）：见 [API-ARCHITECTURE.md](./API-ARCHITECTURE.md)。

---

## 1. 概览

| 项目 | 值 |
|---|---|
| 协议 | HTTPS（生产）/ HTTP（本地） |
| 前缀 | `/api` |
| 方法 | 全部 **GET**（只读；`OPTIONS` 仅用于 CORS 预检） |
| 鉴权 | **无**（公开只读站点） |
| 写入 | **没有任何写接口**（收藏在浏览器 IndexedDB、设置在 localStorage） |
| 数据源 | API 层共 **8 个 provider**：米游社（`miyoushe`）、森空岛（`skland`）、库街区（`kuro`）、QQ 频道（`qq`）、微博（`weibo`）、Bilibili（`bilibili`）、HoYoLAB（`hoyolab`）、X (Twitter)（`x`）。其中 `x` 的代码与 API 完整保留，但网页前端通过 `HIDDEN_PROVIDER_IDS` 暂时隐藏，故**网页前端展示 7 个数据源**，API `/api/meta` 仍返回全部 8 个 |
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
| `Cache-Control` | JSON 接口与 `/api/health` `no-store`；`/api/image` 与 `/api/download` 成功 `public, max-age=86400`；`/api/video` 成功 `private, max-age=60`；`/api/docs.md` `public, max-age=300` | JSON 的缓存由服务端做，浏览器与 CDN 不缓存 JSON（错误响应一律 `no-store`） |
| `Content-Type` | `application/json; charset=utf-8` / `image/*` / `video/*` / `text/markdown` | 按接口 |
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

> `cursor` 是**不透明字符串**，客户端不得解析其内容（不同 provider 含义不同：米游社是 `last_id`（数字帖子 ID），森空岛是 `pageToken`，库街区是页码（`pageIndex`），QQ 是上游 `feedAttchInfo`（含 `=` / `&` 的可见 ASCII 字符串，须原样 URL 编码回传），HoYoLAB 搜索是 `page_num`、话题是 `序号:游标`，X 是 `查询序号|上游 cursor`）。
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
| 400 | `bad_request` | 参数非法：不支持的 provider / 游戏 / source、缺 `keyword` 或 `keyword` 超 100 字、`cursor` 超 2048 或格式非法、`refresh` 非 0/1、帖子 ID 格式不符、图片/视频 URL 未过白名单 | 修正参数，不要重试 |
| 404 | `not_found` | 帖子不存在或已删除；路径不存在 | 提示"内容不存在" |
| 429 | `rate_limited` | 触发限流 | 按 `Retry-After` 退避后重试 |
| 502 | `upstream_error` | 上游（米游社/森空岛/库街区/QQ 频道/HoYoLAB/X-Proxy）返回错误或超时；或图片非 `image/*`/SVG/重定向超 3 跳/下载超 20MB；或视频上游失败 | 可指数退避重试 1~2 次 |
| 503 | `upstream_unavailable` | 上游在窗口内连续失败达到阈值（默认 60s 内 5 次），服务正在降级 | 稍后重试；UI 显示"数据源暂不可用" |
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
| `id` | string | `miyoushe` / `skland` / `kuro` / `qq` / `weibo` / `bilibili` / `hoyolab` / `x`（顺序固定为 `miyoushe, skland, kuro, qq, weibo, bilibili, hoyolab, x`） |
| `name` | string | 展示名 |
| `games` | Game[] | 该源支持的游戏 |

### 4.2 Game（游戏）

```json
{
  "id": "原神", "name": "原神", "aliases": ["OP", "原"],
  "sources": [{ "id": "hot", "label": "热门" }, { "id": "latest", "label": "最新" }],
  "channels": [{ "id": 49, "label": "COS", "name": "COS" }]
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 规范游戏名（中文），请求 `game` 时用它 |
| `name` | string | 展示名 |
| `aliases` | string[] | 别名，可用于请求 `game` |
| `sources` | Source[] | **该游戏实际支持**的榜单/排序。前端不得硬编码，必须按此渲染筛选行 |
| `channels` | Channel[]? | **v1.7 兼容加字段**：该游戏下的分区 / 频道枚举（`[{ id, label, name }]`，label 与 name 同值）。当前只有米游社 5 个游戏给出（每个 1 个 COS 版块）；其它源不返回该键，前端按**缺失降级**（不展示分区行、不报错）。**它只是枚举展示信息，不是请求参数**——`/api/feed` 仍不接受分区参数 |

> 源级健康状态（`ok` / `degraded` / `down`）目前只在服务端内部用于 503 降级判断，**未写入 `/api/meta`**；前端不要依赖该字段。
>
> `channels` 是**静态表**（来自服务端内置的版块映射，`/api/meta` 调用不发任何上游请求），2027-01-02 实测米游社 forum 名称：原神 `49 / COS`、崩坏3 `4 / 同人图`、星穹铁道 `62 / COS`、大别野 `47 / COS`、绝区零 `65 / COS`。

### 4.3 Source（榜单/排序）

| `id` | 含义 | 出现范围 |
|---|---|---|
| `hot` | 热门 / 推荐（米游社为 `is_hot=true`，森空岛为 `sortType=1`，QQ 为 `sortOption=0`，微博为 `xsort=hot`） | 米游社、森空岛、库街区、QQ 频道、微博、X（HoYoLAB 不提供） |
| `latest` | 最新（米游社为 `getForumPostList` `sort_type=2`，即官方 BY_CREATE **按发布时间倒序**；微博默认按时间） | 米游社、森空岛、库街区、QQ 频道、微博、X（HoYoLAB 不提供） |
| `daily` / `weekly` / `monthly` | 日榜 / 周榜 / 月榜（上游 `getImagePostList`，`type=1/2/3`） | **仅米游社的原神 / 崩坏3 / 大别野**（星穹铁道 / 绝区零因上游恒返回空列表而不提供） |
| `curated` | 精品 | **已下线（2026-12 上游 `forumGoodPostFullList` 返回 404），不再提供**；所有米游社游戏均已移除，传入返回 400 |
| `search` | 搜索（必须带 `keyword`） | 米游社 / 森空岛 / 库街区 / 微博 / HoYoLAB / X（**QQ 频道无 `search`**：频道内搜索需登录态，上游返回 retcode=4000） |
| `topic` | 话题精选（服务端聚合高质量 Cos 话题） | 仅 HoYoLAB 的原神 / 星穹铁道 |
| `cos` | Cos 关键词搜索（内部固定 `cosplay`，不需要 `keyword`） | 仅 HoYoLAB（原神 / 绝区零 / 星穹铁道） |
| 微博的 `hot` / `latest` / `search` | 上游 PC Ajax 搜索（`xsort=hot` / 默认按时间） | 仅微博（与 X 相同的 9 个游戏分区 + `cosplay` 综合分区，共 10 个分区） |
| X 的 `hot` / `latest` | 上游 `Top` / `Latest` 搜索 | 仅 X（9 个游戏分区 + `cosplay` 综合分区，共 10 个分区；API 可用、前端暂时隐藏） |
| Bilibili 的 `hot` / `latest` / `search` | 上游专栏搜索（`order=click` / `pubdate`） | 仅 Bilibili（9 个游戏分区 + `cosplay` 综合分区，共 10 个分区） |

> 米游社：`latest` 使用 `sort_type=2`（`BY_CREATE`，按发布时间倒序），`hot` 使用 `is_hot=true`。游标为上游返回的 `last_id`（数字帖子 ID 字符串，非页码）；`daily/weekly/monthly` 为一次性榜单（不支持游标翻页）。
>
> QQ 频道（`qq`）：上游为 `POST GetChannelTimelineFeeds`（`x-oidb`: `uint32_service_type=11`, `uint32_command=0x10f2`）与 `GetFeedDetail`（`service_type=14`, `command=0x10f4`），带固定公开游客 Cookie `p_uin=o09000002`（代码同时附带 `uin`/`uuid` 同值），免登录。游标 `feedAttchInfo` 原样透传（含 `&`、`=`）。图片为 `channel.qpic.cn` 原图（`!/b=` → `!/o=`），有防盗链，浏览器展示需 `referrerpolicy="no-referrer"`；视频 `playUrl`（`qchannelvideo.photo.qq.com`）拒绝第三方 Referer（404），前端播放自动改走 [`/api/video`](#58-get-apivideourlencoded--视频中转qq-频道v14-新增)。
>
> 微博（`weibo`）：匿名游客 Cookie（`SUB/SUBP`，由 `POST https://visitor.passport.weibo.cn/visitor/genvisitor2` 铸造，缓存 6 小时；免个人账号）调用 `GET https://weibo.com/ajax/statuses/search?q=&page=&xsort=hot` 与 `GET https://weibo.com/ajax/statuses/show?id=`；搜索查询池与 X 源一致（如 `#cosplay #原神`），`hot` 传 `xsort=hot`，`latest`/`search` 默认按时间，`search` 自动补 `cosplay` 与分区游戏名；过滤规则同 X（hasCos + 游戏别名，跳过广告/无媒体/重复）；标签取 `topic_struct[].topic_title` 与正文 `#话题#`。游标：`hot/latest` 为 `{queryIndex}|{page}`，`search` 为页码。`post_id` 为纯数字 mid。图片 `*.sinaimg.cn` 与视频 `f.video.weibocdn.com` 必须带 `Referer: https://weibo.com/` 且无 ACAO：`/api/image` 对微博强制流式（即使未传 `stream=1` 也不 302），视频走 `/api/video` 中转，下载走 `/api/download`。
>
> Bilibili（`bilibili`）：只搜 **专栏（article）**：`GET https://api.bilibili.com/x/web-interface/search/type?search_type=article&keyword=&page=&order=`，`hot` 用 `order=click`，`latest`/`search` 用 `order=pubdate`；匿名游客 Cookie 取 `GET https://api.bilibili.com/x/frontend/finger/spi` 的 `b_3/b_4` → `buvid3/buvid4`（缓存 6h，免个人账号）。详情走 `GET https://www.bilibili.com/read/cv<id>/?from=search`（跳转 `/opus/<opusId>` 后解析 `window.__INITIAL_STATE__.detail`；失败可用 `opus/detail` API 或回退封面）。查询池/过滤与 X 一致（10 分区、hasCos + 游戏别名、标签取 `#话题#`）；`post_id` 为纯数字 cv id；游标 `hot/latest` 为 `{queryIndex}|{page}|{offset}`、`search` 为 `{page}|{offset}`。图片 `i*.hdslb.com` 有 `ACAO:*` 与长缓存，默认直连；网格缩略图追加 `@640w.webp`。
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
  "text": "正文纯文本（供前端二步筛选匹配）",
  "author_info": {
    "uid": "274632377", "nickname": "白昼泠泠", "avatar": "https://upload-bbs.miyoushe.com/...jpg",
    "introduce": "自费为爱发电，禁转载", "certification": "Coser", "level": 16
  },
  "copyright": { "is_original": true, "republish_authorization": 2 },
  "is_ai": false,
  "stats": { "likes": 331, "bookmarks": 36, "comments": 68, "views": 1304 },
  "forum": { "id": 49, "name": "COS" }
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
| `author_info` | object? | **v1.7 兼容加字段** 作者档案摘要：`uid` / `nickname` / `avatar` / `introduce` / `certification` / `level`。只有拿到昵称之外的档案字段（uid / avatar / introduce / certification / level 任一）时才出现；**缺失 = 未知**，前端回退用 `author` 昵称（`author_info?.nickname ?? author`） |
| `copyright` | object? | **v1.7 兼容加字段** 版权 / 转载授权：`{ is_original: bool, republish_authorization: int }`；`republish_authorization = 1` 表示**禁止转载**（FORBIDDEN）。**缺失 = 授权未知**，不得当成可转载 |
| `is_ai` | bool? | **v1.7 兼容加字段** AI 创作标记（米游社 `ai_content_type` 非 `AI_CONTENT_TYPE_NONE` 时为 `true`）；只有 `true` 才判定为 AI，缺失 / `null` = 未知（宁漏杀不错杀） |
| `stats` | object? | **v1.7 兼容加字段** feed 帖子的互动统计：`{ likes, bookmarks, comments, views }`（只给拿到的项，**缺项不要当 0**）。当前仅米游社透出 |
| `forum` | object? | **v1.7 兼容加字段** 所属分区：`{ id, name }`；缺失时不要展示分区 |

> 视频帖（库街区 / 米游社）：上游没有普通图片列表，服务端会用封面放进 `images`（单张），并给出 `post_type=2` + `video` 元信息，所以画廊照常出现，不会整帖丢失。
>
> **灰度期（v1.7 / v1.8）说明**：缓存键不含字段版本（feed 600s / post 1800s / SWR 宽限 3600s），所以旧缓存条目里**没有**上面这些可选键。`author_info` 自 **v1.8** 起 8 个源都透出（逐源可用字段见文末「各源字段可用性」）；`copyright` / `is_ai` / `forum` / `stats` 仍只有米游社接入（其余 7 源上游没有对应字段）。调用方一律按「可能缺失 = 未知」处理，需要立刻拿到时只能带 `refresh=1`。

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
| `stats` | object | `likes` / `comments` / `views`（缺失时为 0）；**v1.7 兼容加字段**：拿到收藏数时多一项 `bookmarks`（缺失时**不出现**，不要显示为 0） |
| `author_info` | object? | **v1.7 兼容加字段** 作者档案摘要（同 PostSummary；缺失 = 未知） |
| `copyright` | object? | **v1.7 兼容加字段** 版权 / 转载授权（同 PostSummary；缺失 = 授权未知） |
| `is_ai` | bool? | **v1.7 兼容加字段** AI 创作标记（只有 `true` 才判为 AI；缺失 = 未知） |
| `forum` | object? | **v1.7 兼容加字段** 所属分区 `{ id, name }`；缺失时不展示 |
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

> 视频直链：库街区用 playAuth（含 STS 临时凭证）向阿里云 VOD 换取；米游社取 `vod_list[].resolutions` 里的 mp4（优先 1080P，不选 2K）；QQ 频道取上游 `playUrl`（`qchannelvideo.photo.qq.com`）。库街区与米游社直链带 `ACAO:*` 且支持 Range，浏览器可直接播放；QQ 视频 CDN 对第三方 Referer 返回 404，前端对 `provider=qq` 自动改用 `/api/video`（见 §5.8）中转播放。取不到时详情照常返回（`video.url` 为空串），不会 502。
>
> **灰度期（v1.7 / v1.8）**：`author_info` / `copyright` / `is_ai` / `forum` 与 `stats.bookmarks` 均为可选兼容字段。`author_info`（作者档案，含头像）自 v1.8 起 8 个源都会透出；`copyright` / `is_ai` / `forum` / `stats.bookmarks` 仍只有米游社透出。上方 §4.4 的示例取自米游社（含全部新字段）；本节示例仍是森空岛（只有 `author_info`，见文末「各源字段可用性」）。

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

> **v1.7 说明**：B 档新增字段（`author_info` / `copyright` / `is_ai` / `forum` / `stats`）只挂在 `posts[]` 上，扁平 `images[]` 保持原来的 13 键形状不变；前端需要这些字段时按 `post_id` 关联 `posts[]`。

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

**响应 200**（节选；实际包含全部 8 个 provider。前端网页会过滤 `x`，仅展示 7 个数据源）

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
          ],
          "channels": [{ "id": 49, "label": "COS", "name": "COS" }]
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
      "id": "qq", "name": "QQ 频道",
      "games": [
        { "id": "原神", "name": "原神", "aliases": ["ys"], "sources": [{ "id": "hot", "label": "热门" }, { "id": "latest", "label": "最新" }] },
        { "id": "绝区零", "name": "绝区零", "aliases": ["zzz"], "sources": [/* hot / latest */] },
        { "id": "蔚蓝档案", "name": "蔚蓝档案", "aliases": ["碧蓝档案", "ba"], "sources": [/* hot / latest */] },
        { "id": "鸣潮", "name": "鸣潮", "aliases": ["ww"], "sources": [/* hot / latest */] }
      ]
    },
    {
      "id": "hoyolab", "name": "HoYoLAB",
      "games": [
        { "id": "原神", "name": "原神", "aliases": ["Genshin Impact", "GI"], "sources": [
          { "id": "topic", "label": "Cos 话题" },
          { "id": "cos", "label": "Cos 搜索" },
          { "id": "search", "label": "搜索" }
        ] },
        { "id": "绝区零", "name": "绝区零", "aliases": ["ZZZ"], "sources": [{ "id": "cos", "label": "Cos 搜索" }, { "id": "search", "label": "搜索" }] },
        { "id": "星穹铁道", "name": "星穹铁道", "aliases": ["HSR", "星铁"], "sources": [/* topic / cos / search */] }
      ]
    },
    {
      "id": "x", "name": "X (Twitter)",
      "games": [
        { "id": "原神", "name": "原神", "aliases": ["Genshin Impact", "GI"], "sources": [
          { "id": "hot", "label": "热门" },
          { "id": "latest", "label": "最新" },
          { "id": "search", "label": "搜索" }
        ] },
        { "id": "绝区零", "name": "绝区零", "sources": [/* hot / latest / search */] },
        { "id": "星穹铁道", "name": "星穹铁道", "sources": [/* hot / latest / search */] },
        { "id": "白银之城", "name": "白银之城", "sources": [/* hot / latest / search */] },
        { "id": "cosplay", "name": "Cosplay 综合", "sources": [/* hot / latest / search */] }
        /* …实际共 10 个分区（9 游戏 + cosplay 综合）… */
      ]
    }
  ],
  "limits": { "max_count": 500, "default_count": null },
  "channels": [
    { "id": 49, "label": "COS", "name": "COS", "provider": "miyoushe", "game": "原神" },
    { "id": 4, "label": "同人图", "name": "同人图", "provider": "miyoushe", "game": "崩坏3" },
    { "id": 62, "label": "COS", "name": "COS", "provider": "miyoushe", "game": "星穹铁道" },
    { "id": 47, "label": "COS", "name": "COS", "provider": "miyoushe", "game": "大别野" },
    { "id": 65, "label": "COS", "name": "COS", "provider": "miyoushe", "game": "绝区零" }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `providers[].games[].sources` | **前端渲染筛选行唯一可信来源**：不得硬编码"米游社有五个榜"这类假设 |
| `limits.max_count` | `count` 上限 500 |
| `limits.default_count` | `null` = 默认不截断（本页全部） |
| `providers[].games[].channels` | **v1.7 兼容加字段**：该游戏的分区 / 频道枚举 `[{ id, label, name }]`。当前只有米游社 5 个游戏返回；其他源不返回该键（前端必须降级为不展示分区行） |
| `channels` | **v1.7 兼容加字段**：全量分区 / 频道枚举的平铺列表，额外带 `provider` / `game` 归属（`id` 仅在 `(provider, game)` 内唯一）。**静态表**：来自服务端内置版块映射，不发上游请求；当前仅米游社 5 项。**不是请求参数**——`/api/feed` 仍不接受分区参数 |

> 目录规则（与 `list_meta` 一致）：
> - 米游社（5 游戏）：原神 / 崩坏3 / 大别野 = `hot, latest, daily, weekly, monthly, search`（6 个）；星穹铁道 / 绝区零 = `hot, latest, search`（3 个，上游 `getImagePostList` 对这两个分区恒返回空列表）；**所有游戏均已移除 `curated`**（上游 `forumGoodPostFullList` 于 2026-12 下线返回 HTTP 404）。
> - 森空岛：明日方舟 / 终末地 = `hot, latest, search`。
> - 库街区：鸣潮 = `hot, latest, search`。
> - QQ 频道：原神 / 绝区零 / 蔚蓝档案 / 鸣潮 = `hot, latest`。
> - HoYoLAB：原神 / 星穹铁道 = `topic, cos, search`；绝区零 = `cos, search`。
> - X：9 个游戏分区（原神 / 绝区零 / 星穹铁道 / 鸣潮 / 终末地 / 白银之城 / 异环 / 蔚蓝档案 / 明日方舟）+ `cosplay`（Cosplay 综合）均支持 `hot, latest, search`。X 的 API 代码保留，网页前端通过 `HIDDEN_PROVIDER_IDS` 暂时隐藏 `x`。
> - 分区 `channels`（v1.7）：目前只有米游社给出（每游戏 1 个版块：原神 49/COS、崩坏3 4/同人图、星穹铁道 62/COS、大别野 47/COS、绝区零 65/COS）。它只是**枚举展示**，不会改变上方 `games × sources` 目录，也不新增查询参数。

**错误**：无。**缓存**：600s（10 分钟，`X-Cache` 通常 `HIT`）。

---

### 5.3 `GET /api/feed` —— 列表（画廊主数据）

**查询参数**

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `provider` | string | 否 | `miyoushe` | `miyoushe` / `skland` / `kuro` / `qq` / `weibo` / `bilibili` / `hoyolab` / `x`（服务端 `trim` + 小写归一化） |
| `game` | string | 否 | 该源首款游戏 | 游戏名或别名（URL 编码） |
| `source` | string | 否 | 该游戏 `sources` 第一项 | source id（见 §4.3；须在 meta 中该游戏支持列表内。多数游戏为 `hot`，HoYoLAB 原神/星穹铁道为 `topic`、绝区零为 `cos`） |
| `keyword` | string | 条件 | `""` | `source=search` 时**必填**，否则 400；最长 **100** 字符；非搜索源归一化为 `""` |
| `keywords` | string | 否 | `""` | **二步筛选**关键词，逗号或中文逗号分隔（如 `胡桃,kigurumi`）；全部 AND、大小写不敏感匹配标题/正文/标签/作者；服务端会把它们拼进上游搜索关键词（如 `cosplay` + `kigurumi` → `cosplay kigurumi`）并按返回校验；最多 20 个、每个 ≤64 字符 |
| `count` | int | 否 | 省略=全部 | 图片张数；`0` 视同省略；上限 500 |
| `cursor` | string | 否 | 无 | 上页 `next_cursor` |
| `refresh` | 0/1 | 否 | 0 | 仅接受 `0` 或 `1`（或省略/空串）；`1` = 跳过缓存读取回源；`true`/`2` 等返回 400 |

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

**示例 6：QQ 频道（仅 hot / latest，游标含 `=`/`&` 须 URL 编码）**

```bash
curl -s "http://127.0.0.1:8973/api/feed?provider=qq&game=%E5%8E%9F%E7%A5%9E&source=latest"
```

**示例 7：二步筛选（服务端关键词）**

```bash
# HoYoLAB cos：上游搜索词 cosplay -> cosplay kigurumi
curl -s "http://127.0.0.1:8973/api/feed?provider=hoyolab&game=%E5%8E%9F%E7%A5%9E&source=cos&keywords=kigurumi"
# 米游社热门 + 二步筛选：有 keywords 时改走该源 searchPosts（cosplay + keywords）
curl -s "http://127.0.0.1:8973/api/feed?provider=miyoushe&game=%E5%8E%9F%E7%A5%9E&source=hot&keywords=%E8%83%A1%E6%A1%83"
# 搜索 + 二步筛选叠加
curl -s "http://127.0.0.1:8973/api/feed?provider=x&game=%E5%8E%9F%E7%A5%9E&source=search&keyword=cosplay&keywords=kigurumi"
```

> 二步筛选（`keywords`）：对米游社、森空岛、库街区、微博、HoYoLAB 会把关键词拼进本次上游搜索请求，并在返回前校验本页结果（全部关键词 AND）；列表/话题来源（如 hot/latest、HoYoLAB topic）在带 `keywords` 时改走该源搜索接口，基础词为 `cosplay`（同时保留游戏/版块过滤）。**QQ 频道例外**：因上游频道内搜索需登录，QQ 的 `keywords` 不拼接上游搜索词，而是在当前时间线本页结果上按标题/正文/标签/作者做 AND 过滤（原帖流与翻页游标不变）。
>
> 搜索（`source=search`）对 8 个 provider 中的**七家开放**（QQ 频道无 `search`）：米游社用 `searchPosts`；森空岛用 `/web/v2/search/item`（`sortType=2`、每页 10 条、`pageToken` 翻页）；库街区用 `/forum/search/v2/post`（`pageIndex` 翻页，标题高亮标签已清理）；微博用 `/ajax/statuses/search`（`page` 页码翻页，自动补 `cosplay` 与分区游戏名）；Bilibili 用 `/x/web-interface/search/type?search_type=article`（`page` 页码翻页，自动补 `cosplay` 与分区游戏名）；HoYoLAB 用 `/community/search/wapi/search/post`（宿主 `https://bbs-api-os.hoyolab.com`）；X 用 X-Proxy `/api/search`（`f=latest`，自动补 `cosplay` 与分区游戏名，仍按分区过滤）。`source=search` 缺 `keyword` 返回 400。**先读 `/api/meta` 再决定是否显示搜索框。**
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
      "image_count": 4,
      "stats": { "likes": 331, "bookmarks": 36, "comments": 68, "views": 1304 },
      "author_info": {
        "uid": "274632377", "nickname": "白昼泠泠", "avatar": "https://upload-bbs.miyoushe.com/...jpg",
        "introduce": "自费为爱发电，禁转载", "certification": "Coser", "level": 16
      },
      "copyright": { "is_original": true, "republish_authorization": 2 },
      "is_ai": false,
      "forum": { "id": 49, "name": "COS" }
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

> **v1.7 / v1.8 兼容加字段（可选，缺失 = 未知）**：`posts[]` 里的 `author_info` 自 v1.8 起 8 个源都透出（逐源字段见文末「各源字段可用性」）；`copyright` / `is_ai` / `stats` / `forum` 仍只有米游社透出（其余 7 源上游没有对应字段，响应里不出现这些键）；上方示例取自米游社原神热门。扁平 `images[]` 仍是 13 键、不变。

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
| `post_id` | string | 帖子 ID。`miyoushe` / `kuro` / `hoyolab` / `weibo` / `bilibili` / `x` 必须为纯 ASCII 数字 `^[0-9]+$`；`skland` / `qq` 须匹配 `^[A-Za-z0-9_-]{1,64}$`（QQ 为 `B_...` 的 feed id）。不合法 → 400 |

**查询参数**

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `provider` | string | 否 | `miyoushe` | 数据源 id |
| `refresh` | 0/1 | 否 | 0 | 仅接受 `0` 或 `1`；`1` = 跳过缓存读取回源 |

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

> **v1.7 兼容加字段（可选，缺失 = 未知）**：米游社详情会额外返回 `author_info` / `copyright` / `is_ai` / `forum`，并在拿得到收藏数时给 `stats.bookmarks`；上方示例是森空岛（未透出这些键）。灰度期旧缓存条目里也可能没有它们，需要立刻拿到时带 `refresh=1`。

**错误**

| HTTP | code | 触发 |
|---|---|---|
| 400 | `bad_request` | `post_id` 格式非法；`provider` 不支持 |
| 404 | `not_found` | 帖子不存在或已删除 |
| 502 / 503 | `upstream_error` / `upstream_unavailable` | 上游失败 |

**缓存**：1800s。

> 帖子确认不存在（上游返回 404 / 空详情）时接口返回 404 `not_found`，且服务端对该空结果只缓存 **90s**（避免上游误报长期残留）。

---

### 5.5 `GET /api/image?url=<encoded>&stream=<可选>` —— 图片代理（默认 302 到源站）

用于 `imageMode=proxy`（设置页「Proxy · 流式中转」）或外部调用方的图片兜底。**默认返回 302 重定向到校验通过的源站 CDN 地址**，由浏览器直接加载图片（不消耗 Worker/后端带宽）；只有显式传 `stream=1` 时才由服务端流式透传字节（用于 `fetch → blob`、收藏 IndexedDB 缓存等需要 CORS 的场景）。

**查询参数**

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `url` | string | 是 | 完整图片地址，**必须 URL 编码** |
| `provider` | string | 否 | 限定只匹配该数据源的白名单分组（可选 `miyoushe`/`skland`/`kuro`/`qq`/`weibo`/`bilibili`/`hoyolab`；未知 provider 返回 400）。省略时匹配白名单并集 |
| `stream` | 0/1 | 否 | 默认 `0`（302 到源站）；`1` = 服务端流式透传字节。其它值返回 400 `bad_request` |

**安全校验（全部满足才放行，否则 400）**

| 规则 | 值 |
|---|---|
| 协议 | 仅 `https` |
| 主机 | 必须在 §6 白名单内 |
| userinfo | 禁止（`https://user:pass@host/` 一律拒绝） |
| 端口 | 仅 443（显式 443 或省略） |
| URL 长度 | ≤ 2048 字符 |
| 反斜杠 / 畸形编码 | 拒绝 |
| 重定向（仅 `stream=1`） | 不自动跟随；逐跳校验，最多 3 跳 |
| 响应类型（仅 `stream=1`） | 必须非空 `image/*` 且**拒绝 `image/svg+xml`**（否则返回 502 `upstream_error`） |

**默认响应 302（推荐，浏览器直连 CDN）**

```http
HTTP/1.1 302 Found
Location: https://upload-bbs.miyoushe.com/upload/...jpg
Cache-Control: public, max-age=86400
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
X-Cache: BYPASS
X-Request-ID: 4a1b9f0c7d22
X-API-Version: 1
```

- 302 模式不请求上游、不读图片字节，仅做白名单校验与重定向；`Location` 必须通过白名单校验。
- `Referrer-Policy: no-referrer` 保证浏览器跟随重定向请求 QQ 图床（`channel.qpic.cn`）时不带 Referer，避免防盗链拒绝（前端 `<img>` 同时也带 `referrerpolicy="no-referrer"`）。
- **HoYoLAB**：其 API 在国内被墙（由服务端/Worker 代理回源），但图片 CDN `upload-os-bbs.hoyolab.com` 国内可直连——302 后浏览器直接加载图片，不再消耗 Worker 流量。
- **微博（强制流式）**：`*.sinaimg.cn` 在浏览器 UA 下无 Referer/第三方 Referer 返回 403，必须带 `Referer: https://weibo.com/` 才 200 且无 ACAO。因此 URL 命中 `*.sinaimg.cn`（或 `provider=weibo`）时本接口**始终强制流式**（即使未传 `stream=1` 也不返回 302），上游请求自动带 `Referer: https://weibo.com/`。前端对 weibo 图片统一走 `stream=1`。
- **Bilibili（默认直连/302）**：`i0~i3.hdslb.com` / `*.hdslb.com` 无需 Referer，响应带 `Access-Control-Allow-Origin: *` 与 `Cache-Control: max-age=31536000`，因此默认直连或 302 即可；`stream=1` 仅用于收藏缩略图与下载兜底。CDN 支持 `@640w.webp` 缩放后缀（网格缩略图用，灯箱与下载用原图）。

**`stream=1` 响应 200（服务端流式透传）**

```http
HTTP/1.1 200 OK
Content-Type: image/jpeg
Cache-Control: public, max-age=86400
X-Cache: BYPASS
X-Request-ID: 4a1b9f0c7d22
X-API-Version: 1
```

- 流式返回，不落盘、不缓冲全图。
- 非图片类型或 SVG → 502 `upstream_error`；上游失败 → 502 `upstream_error`。

```bash
# 默认：查看 302 重定向目标（不下载图片字节）
curl -sI "http://127.0.0.1:8973/api/image?url=https%3A%2F%2Fupload-bbs.miyoushe.com%2Fupload%2F...jpg"
# 需要字节流时加 stream=1
curl -s "http://127.0.0.1:8973/api/image?stream=1&url=https%3A%2F%2Fupload-bbs.miyoushe.com%2Fupload%2F...jpg" -o /tmp/one.jpg
```

**缓存**：86400s（浏览器/CDN 可缓存 302 与 200）。

> **为什么 `/api/download` 和 `/api/video` 不 302？** 实测 `<a download>` 遇到跨域 302 会忽略 `download` 属性并直接内联打开图片，丢失「强制下载 + 文件名」语义，因此下载必须由服务端流式 attachment；QQ 视频 CDN 对第三方 Referer 返回 404，302 后浏览器直连会失败，必须由 `/api/video` 去 Referer 流式转发。

---

### 5.6 `GET /api/download?url=<encoded>` —— 单图下载中转

**主要给森空岛 / HoYoLAB 用**：森空岛图片 CDN（`bbs.hycdn.cn`）与 HoYoLAB 图片 CDN（`upload-os-bbs.hoyolab.com`）都不返回 `Access-Control-Allow-Origin`，浏览器 `fetch()` 读不到字节，无法 blob 下载；米游社、库街区、X（经 X-Proxy 媒体）都带 `ACAO: *`，前端优先直连 `fetch → blob` 下载（QQ 图片 `channel.qpic.cn` 带防盗链，直连失败或无 ACAO 时前端也会回退到本接口，白名单支持 `qq` 分组）。

- 白名单/端口/长度/重定向/SVG 拒绝校验与 §5.5 完全相同（同样支持可选 `provider` 参数限定白名单分组）。
- 返回 `Content-Disposition: attachment; filename="..."`。
- **上限 20 MB**（`IMAGE_MAX_BYTES` 默认 20971520）：无论上游是否声明 `Content-Length` 都按**实际流字节强制计数截断**，不透传上游声明的 `Content-Length`；超限中止流并返回 502 `upstream_error`。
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
| `GET /api/docs.md` | `text/markdown; charset=utf-8` | **本文档（`docs/API.md`）的 Markdown 原文**。FastAPI 返回包内 `cosgallery/data/API.md`（由 `backend/scripts/sync_docs.py` 从 `docs/API.md` 同步）；Worker 返回构建期内联的 `API_DOC_MD`（由 `worker/scripts/sync-docs.mjs` 从 `docs/API.md` 生成）。两端响应完全一致，`Cache-Control: public, max-age=300` |

```bash
curl -s http://127.0.0.1:8973/api/openapi.json | head -c 200
curl -s http://127.0.0.1:8973/api/docs.md | head -20
```

> 两端 `/api/openapi.json` 的 `paths` 均为 **9 个接口路径**：`/api/health`、`/api/meta`、`/api/feed`、`/api/posts/{post_id}`、`/api/image`、`/api/download`、`/api/video`、`/api/openapi.json`、`/api/docs.md`。

---

### 5.8 `GET /api/video?url=<encoded>` —— 视频中转（QQ 频道 / 微博）

QQ 视频 CDN（`qchannelvideo.photo.qq.com`）对带第三方 `Referer` 的跨源请求返回 **404**；微博视频 CDN（`f.video.weibocdn.com`）必须带 `Referer: https://weibo.com/` 才返回 206。v1.4 起提供只读流式视频中转（v1.5 起同时支持微博）：

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `url` | string | 是 | URL 编码后的 `https` 视频地址。白名单仅放行 `qchannelvideo.photo.qq.com`（QQ，不带 Referer）与 `f.video.weibocdn.com`（微博，带 `Referer: https://weibo.com/`）；非 https / 非 443 端口 / userinfo / 反斜杠或控制字符 / 超 2048 字符 / 不在白名单 → **400 `bad_request`** |

- 请求头 `Range`：仅当匹配单一区间 `bytes=<start>-<end或空>`（长度 ≤64）时透传给上游；多区间或非规范 Range 忽略。
- 上游行为：服务端向上游发起 GET（QQ 视频**不携带 `Referer`**；微博视频带 `Referer: https://weibo.com/`；`Accept-Encoding: identity`，手动重定向最多 3 跳且每跳重新校验视频白名单），上游 200 或 206 才透传。
- 响应透传：保留上游状态码（`200` 或 `206`）、`Content-Range`、`Content-Length`，并带 `Accept-Ranges: bytes`。
- 响应头：`Content-Type` 为净化的 `video/*` 基础类型（上游 `application/octet-stream` 兼容放行；非视频类型或上游失败返回 502 `upstream_error`），`Cache-Control: private, max-age=60`（仅浏览器私有缓存，不走共享 CDN），`X-Content-Type-Options: nosniff`。
- 前端用法：Vue 前端 `LightboxPane.vue` 对 `provider='qq'` 与 `provider='weibo'` 的视频帖自动改用 `/api/video?url=...` 播放，外部调用方也可直接使用本接口。本接口不写服务端 JSON 缓存（`X-Cache: BYPASS`）。

```bash
curl -si "http://127.0.0.1:8973/api/video?url=<URL编码后的QQ视频地址>" -H "Range: bytes=0-1023"
# 预期返回 206 Partial Content，带 Content-Range 与 Cache-Control: private, max-age=60
```

---

## 6. 图片域名白名单

| provider | hosts |
|---|---|
| `miyoushe` | `upload-bbs.miyoushe.com`、`upload-bbs.mihoyo.com`、`*.miyoushe.com`、`*.mihoyo.com` |
| `skland` | `bbs.hycdn.cn`、`*.hycdn.cn`、`assets.skland.com` |
| `kuro` | `prod-alicdn-community.kurobbs.com`、`*.kurobbs.com` |
| `hoyolab` | `upload-os-bbs.hoyolab.com`、`*.hoyolab.com` |
| `qq` | `channel.qpic.cn`、`channelr.photo.store.qq.com`、`thirdqq.qlogo.cn` / `qqchannel-profile-1251316161.file.myqcloud.com`（发帖人头像）、`*.qpic.cn` |
| `weibo` | `wx1.sinaimg.cn`、`wx2.sinaimg.cn`、`wx3.sinaimg.cn`、`wx4.sinaimg.cn`、`*.sinaimg.cn` |
| `bilibili` | `i0.hdslb.com`、`i1.hdslb.com`、`i2.hdslb.com`、`i3.hdslb.com`、`*.hdslb.com` |

> **作者头像（`author_info.avatar`）走同一份白名单**：画廊卡片与详情右栏的头像都会交给 `/api/image`（`provider=weibo` / `skland` 强制 `stream=1`，其余按 `imageMode` 直连或 302），所以头像主机必须在上表内。实测各源头像主机（v1.8 字段来源）：米游社 `upload-bbs.miyoushe.com` / `bbs-static.miyoushe.com`（`*.miyoushe.com` 覆盖）、微博 `tvax*.sinaimg.cn` / `face*.sinaimg.cn`（`*.sinaimg.cn` 覆盖）、森空岛 `bbs.hycdn.cn` / `assets.skland.com`（`*.hycdn.cn` 覆盖）、库街区 `prod-alicdn-community.kurobbs.com` 等（`*.kurobbs.com` 覆盖）、HoYoLAB `upload-os-bbs.hoyolab.com`（`*.hoyolab.com` 覆盖）、Bilibili `i0~i3.hdslb.com/bfs/face/*`（`*.hdslb.com` 覆盖）、QQ `thirdqq.qlogo.cn` 与 `qqchannel-profile-1251316161.file.myqcloud.com`（**精确主机**，没有 `*.myqcloud.com` 后缀放行）。**两端清单必须保持逐条等价**：后端 `backend/cosgallery/constants.py` 的 `IMAGE_WHITELIST` 与 Worker `worker/src/lib/images.ts` 的 `IMAGE_HOST_POLICY`，回归见 `backend/tests/test_avatar_whitelist.py`（含两端逐条比对）与 `worker/tests/images.test.ts`。
>
> X (Twitter) 的媒体不经过 `/api/image` 白名单：X-Proxy 自己就是图片/视频代理，浏览器直连；`imageMode=proxy` 对 X 自动降级为直连。本地后端常用 `COS_X_PROXY_BASE=http://127.0.0.1:8787` + `COS_X_MEDIA_BASE=https://x.ailian.kdns.fr`（API 本地、媒体线上）。

**图片 CORS 实测**

| provider | `Access-Control-Allow-Origin` | 单图下载方式 |
|---|---|---|
| 米游社 | `*` | 前端 `fetch` → blob → 触发下载 |
| 库街区 | `*` | 同上 |
| 森空岛 | **无** | 必须走 `/api/download`（`attachment`） |
| HoYoLAB | **无** | 同上（图片 CDN 国内可直连，但无 CORS） |
| QQ 频道（`channel.qpic.cn`；发帖人头像 `thirdqq.qlogo.cn` / `qqchannel-profile-*.file.myqcloud.com`） | 防盗链依赖 `no-referrer`，CORS 不稳定 | 显示用 `referrerpolicy="no-referrer"`；下载失败时回退 `/api/download`（支持 `provider=qq`） |
| 微博（`*.sinaimg.cn`） | **无**（且必须带 `Referer: https://weibo.com/`，无 Referer 403） | 显示必须走 `/api/image?stream=1`（服务端带 Referer 中转）；下载必须走 `/api/download` |
| Bilibili（`*.hdslb.com`） | `*`（有 `Cache-Control: max-age=31536000`，无需 Referer） | 前端 `fetch` → blob 直下；失败回退 `/api/download` |
| X (Twitter) | `*`（X-Proxy `/media/*`） | 前端 blob 直下（不走 `/api/download`） |

---

## 7. 服务端缓存契约

| 项目 | 规则 |
|---|---|
| 缓存键（v2 防碰撞编码） | 有序字段数组 `parts` 逐项拼接 `"<utf8字节长度>:<字段>"`（无额外分隔符），前置 `"cg2:"` 后做 sha256 hex。feed `parts` = `["v2","feed",provider,source,game.id,keyword,cursor??"",keywordsKey]`（`keywordsKey` 为归一化关键词数组紧凑 JSON，无则 `"[]"`）；post `parts` = `["v2","post",provider,post_id]`；meta 键带 `meta:v2` 与目录指纹（目录变化自动换键） |
| TTL | feed **600s**、post **1800s**、meta **600s**；404 空帖子结果 **90s**；**TTL ≤ 0 时完全不读写缓存**（直接回源 `BYPASS`） |
| SWR | 过期未超 `stale_grace`（默认 **3600s**）先返回旧值（`X-Cache: STALE`）并后台刷新（Worker 用 `ctx.waitUntil()`；FastAPI 用后台任务）；后台刷新失败记录 **120s** 失败标记，期间命中该过期条目返回 `STALE-ERROR` 并暂停重刷。超过宽限则同步回源，失败有旧值回落 `STALE-ERROR` |
| 并发去重 | 同键并发 miss 只回源一次，其余等待 |
| 降级 | 上游失败且已有旧值 → 返回旧值 `X-Cache: STALE-ERROR` |
| 内容 | **只缓存 JSON**（帖子元数据 + 图片直链），**绝不缓存图片字节** |
| 清理 | 惰性删除（读到过期即删/覆盖）；可选 Cron 每天清理 7 天前的行 |
| 分层 | Worker：isolate 内存（L0）→ Cache API（L1，每 COLO）→ D1（L2，全局）；后端：SQLite `api_cache` 一级（`JsonCache` 负责 TTL/SWR/单飞）。两边遵守同一份契约 |

**`refresh=1` 语义**：跳过缓存读取直接回源，成功响应 `X-Cache: BYPASS` 并覆盖缓存；**若回源失败但已有旧值，降级返回 `200` + `X-Cache: STALE-ERROR`**（响应体 `cache`/`cached` 同步），无旧值才返回 502/503。前端"刷新"按钮用它。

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
- `X-RateLimit-*` 在 `/api/*` GET 响应上返回（含成功响应），便于客户端提前降速；**两端均对 `/api/health` 探针豁免限流**（Worker 在 `app.ts` 限流中间件中对 `/api/health` 与 `OPTIONS` 直接放行）。
- Worker 内计数是**按 isolate** 的（不同 COLO 各算各的），只能兜底；生产必须叠加 Cloudflare Rate Limiting Rules（见 [cloudflare-worker.md](./cloudflare-worker.md) §5.3）。

---

## 9. 前端接入说明与示例

本站正式前端为 **Vue 3 + Vite + TypeScript**（`frontend/`，Pinia 状态管理 + Vue Router hash 路由，构建产物 `frontend/dist`），不含旧的 `app.js` / `backend/web` 静态页面。设置页「API 参考」（`frontend/src/components/ApiReference.vue`）直接请求 `/api/docs.md` 获取本文档，经 `marked` 渲染 + `DOMPurify` 严格消毒后展示。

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

**前端图片来源偏好（`imageMode`：`direct` / `proxy`）**：

- `direct`（默认）：`<img>` 直连上游图片 CDN（QQ 等带防盗链的图片标签默认带 `referrerpolicy="no-referrer"`），节省服务器带宽。
- `proxy`：图片加载地址改走 `/api/image?url=...`（图片显示兜底代理，支持白名单内的米游社/森空岛/库街区/HoYoLAB/QQ），适合跨域受限或企业网络环境。
- 特例：`provider=x` 的媒体地址指向 X-Proxy `/media/*`（自带 ACAO 与 Referer 策略），前端强制按 `direct` 处理，即使设置了 `proxy` 也不走 `/api/image`。
- 特例：`provider=weibo` 的图片 CDN（`*.sinaimg.cn`）必须带 `Referer: https://weibo.com/` 且无 ACAO，前端对其**始终**走 `/api/image?url=...&stream=1` 服务端流式透传（不直连、不 302），视频始终走 `/api/video`，下载走 `/api/download`。
- 特例：`provider=bilibili` 的图片 CDN（`i*.hdslb.com`）有 `ACAO: *` 与长缓存，默认直连（或 `proxy` 下 302）即可；网格缩略图在 URL 后追加/替换 `@640w.webp`（灯箱与下载用原图）；下载优先 `fetch` → blob，失败回退 `/api/download`。
- 特例：`provider=skland` 的图片 CDN（`bbs.hycdn.cn`）响应缺少 `Cache-Control`（仅 ETag / `Vary: Origin`），浏览器回看时可能反复重新校验/下载；前端对其图片同样**始终**走 `/api/image?url=...&stream=1` 流式透传，拿到 `Cache-Control: public, max-age=86400`，既能被 Service Worker 缓存，也能在局域网 HTTP（无 Service Worker）下命中浏览器 HTTP 缓存。网格与**灯箱 / 详情舞台**都用官方 OSS 样式 `?x-oss-process=style/thumbnail`（4590×4590 / 511 KB → 492×492 / 29 KB；18 张实测 15–72 KB、p50 35 KB）—— 森空岛按「**省流量优先**」口径取小档：hycdn 只认 `thumbnail` / `item_style` / `small` 三个样式名（`image/resize,*` 403），上一轮舞台用过的 `style/item_style` 是与原图同尺寸再编码（86–1397 KB、p50 690 KB，中位约 20 倍、最贵 1.40 MB），`thumbnail` 的短边 492 在桌面舞台框实测 682×640 上要放大 1.0–1.39×、略软，用户接受；下载与「原图」入口仍走裸原图 / `/api/download`。
- 下载（`frontend/src/lib/download.ts`）：森空岛/HoYoLAB 无 CORS，直接走 `/api/download`；其余源优先 `fetch(no-referrer)` → blob，失败自动回落 `/api/download`。QQ 视频在灯箱（`LightboxPane.vue`）中自动把 `video.url` 包成 `/api/video?url=...`。
- **前端图片三档**（`frontend/src/lib/thumb.ts` + `api/client.ts`）：**网格** `withThumb(url, width)` / `thumbUrlFor(...)`（微博 `/mw1024/` —— 清晰度优先，实测 p50 292 KB / max 642 KB；森空岛 `style/thumbnail`；B 站 `@640w.webp`；OSS 四家 `image/resize,w_640,h_960/format,webp/quality,q_60`；X `name=small`；QQ `!/b=`；`width ≤ 320` 的微博用途落 `/small/`）；**灯箱舞台** `withStagePreview(url)` / `stageUrlFor(...)`（只微博 `/orj1080/` 与森空岛 `style/thumbnail` 降档，其余源即原图）；**原图** `imageUrlFor(...)`（下载 / `#lbOpen` 新窗口 / 缩放层「原图」）。动图与视频不降档。实测数字见仓库根 `README.md` 与 `CHANGELOG.md`。
- **前端特性开关与性能浮层**（与 API 无关，诊断用）：`localStorage['cosgallery:flags']` / URL `?flags=` 可关 `windowedMasonry` / `morph` / `detailDrawer` / 开 `perfOverlay`（默认关）；`?perf=1` 打开右下角性能浮层（FPS / 长任务 / LCP / CLS / 资源字节 / 路由），默认不挂载、不产生观察者。用法与开关表见 `frontend/README.md`。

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

**文档同步机制（`/api/docs.md`）**：`docs/API.md` 是两端 `/api/docs.md` 的**唯一真源**。修改 `docs/API.md` 后必须执行：

```bash
python3 backend/scripts/sync_docs.py          # 生成 backend/cosgallery/data/API.md（FastAPI 打包资源）
cd worker && node scripts/sync-docs.mjs       # 生成 worker/src/generated/api-doc.ts（Worker 内联 API_DOC_MD）
```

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

# QQ 频道列表与视频中转
curl -s "$BASE/api/feed?provider=qq&game=%E5%8E%9F%E7%A5%9E&source=latest" | python3 -m json.tool | head -40
curl -si "$BASE/api/video?url=https%3A%2F%2Fqchannelvideo.photo.qq.com%2F...mp4" -H "Range: bytes=0-1023" -o /dev/null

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
- `post_id` 对 `miyoushe`/`kuro`/`hoyolab`/`weibo`/`bilibili`/`x` 要求纯 ASCII 数字 `^[0-9]+$`，`skland` 允许 `^[A-Za-z0-9_-]{1,64}$`；拒绝全角数字与汉字。
- `qq`（QQ 频道）的 `post_id` 与 `skland` 相同允许 `^[A-Za-z0-9_-]{1,64}$`（如 `B_...`）。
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
- **上游接口与鉴权**：
  - 时间线：`POST GetChannelTimelineFeeds`（请求头 `x-oidb`：`{"uint32_service_type":11,"uint32_command":"0x10f2"}`），请求体含 `guild_number`（slug）、`channelSign`（guild_id/channel_id）、`sortOption`（`hot=0` / `latest=1`）、`feedAttchInfo`。
  - 详情：`GetFeedDetail`（`x-oidb`：`uint32_service_type=14`、`uint32_command=0x10f4`）。
  - Cookie：固定公开游客标识 `p_uin=o09000002`（代码同时带 `uin=o09000002; uuid=o09000002`），免登录、无需 EdgeOne JS 挑战。游标 `feedAttchInfo` 原样透传（含 `&`、`=`）。
- **帖子与媒体**：
  - `post_id` 是 QQ 频道 feed ID（如 `B_27af...X60`，非纯数字，走字母数字下划线校验）；`post_url` 为 `https://pd.qq.com/g/<slug>/post/<post_id>`。
  - 图文帖图片 URL 由上游 `picUrl` 的 `!/b=` 改写为原图规格 `!/o=`（域名 `channel.qpic.cn`）；视频帖 `post_type=2`、`images` 放视频封面、`video.id` 为 fileId，详情 `/api/posts/<post_id>?provider=qq` 实时返回 MP4 `playUrl`（`qchannelvideo.photo.qq.com`）与秒级 `duration`。
  - **防盗链注意**：QQ 图片 CDN（`channel.qpic.cn`）与视频 CDN（`qchannelvideo.photo.qq.com`）对第三方 Referer 会拒绝（图片 302 占位图、视频 404）。前端 `<img>` 标签均已带 `referrerpolicy="no-referrer"` 直接显示图片；**视频播放则因防盗链自动改走 `/api/video` 中转（§5.8）**。若手动跨域嵌入图片需保持无 Referer，或使用本站 `/api/image?url=...`（白名单已加入 `channel.qpic.cn` 等，支持 `provider=qq` 分组参数）。


## v1.4 补充接口：`GET /api/video?url=<encoded>` —— 视频中转（QQ 频道）

> 完整接口参数与响应说明已整理进正文 **§5.8**，此处保留版本变更摘要。

QQ 视频 CDN（`qchannelvideo.photo.qq.com`）防盗链策略会对带第三方 `Referer` 的跨源浏览器媒体请求返回 **404**，而无 Referer 时返回 200/206。为保证局域网与跨源访问稳定播放，v1.4 新增只读流式接口：

- **参数**：`url`（URL 编码后的 `https` 视频地址，主机仅允许白名单 `qchannelvideo.photo.qq.com`，非 443 / userinfo / 非法地址一律 **400 `bad_request`**）。
- **行为**：服务端向上游发起 GET（**不携带 `Referer` 头**），透传客户端合法的单一 `Range` 头（如 `bytes=0-`），透传 `206` 状态码、`Content-Range`、`Content-Length` 与 `Accept-Ranges: bytes`；上游非视频类型或失败返回 502。
- **响应头**：`Content-Type: video/mp4`（或其它 `video/*` 基础类型）、`Cache-Control: private, max-age=60`、`X-Content-Type-Options: nosniff`。前端 `provider='qq'` 的视频帖在灯箱中自动改用 `/api/video?url=...` 播放。OpenAPI `paths` 包含 `/api/video`（两端共 9 个路径）。


---

## v1.5 新增数据源：微博（provider = weibo）

- **展示名**：`微博`；`provider` id 为 `weibo`。与 X 源相同的 10 个游戏分区（9 游戏 + `cosplay` Cosplay 综合），均提供 `hot` / `latest` / `search`。
- **搜索逻辑（与 X 源一致）**：
  - 匿名游客 Cookie：`POST https://visitor.passport.weibo.cn/visitor/genvisitor2`（固定表单参数）纯 HTTP 铸造 `SUB` / `SUBP`，缓存 6 小时；遇 `ok=-100` 自动重铸并重试一次。**不消耗任何个人账号**。
  - 搜索接口：`GET https://weibo.com/ajax/statuses/search?q=<query>&page=<N>[&xsort=hot]`（请求头带桌面 UA、`Referer: https://weibo.com/`、`Cookie: SUB=...; SUBP=...`）；`hot` 传 `xsort=hot`，`latest` / `search` 默认按时间。每页约 44~49 条。
  - 查询池与 X 源相同（如 `#cosplay #原神`、`#cosplay #GenshinImpact`）；`search` 用用户 `keyword` 并通过 `buildXSearchQuery` 自动补 `cosplay` 与分区游戏名；`keywords` 二步筛选追加到 query 并校验本页。
  - 过滤：hasCos（cosplay/cos/コスプレ）+ 游戏分区别名（cosplay 综合排除 9 个游戏别名）；跳过广告（`isAd`）、无图无视频帖、重复 `post_id`。
  - **标签识别**：`tags` 取 `topic_struct[].topic_title` 与正文 `#话题#`（正则 `/#([^#\s]{1,30})#/g`，去掉尾部 `[超话]`，去重保序）；`text` 取 `text_raw`（去零宽字符）。转发帖外层无媒体时展开 `retweeted_status` 的媒体并合并正文/标签。
- **详情**：`GET https://weibo.com/ajax/statuses/show?id=<纯数字 mid>`；`ok=0`（如「该微博不存在」）或 HTTP 400/404 → 404 `not_found`。
- **字段映射**：`post_id` = `idstr`（纯数字，加入数字 ID 校验）；`post_url` = `https://weibo.com/{user.id}/{mblogid}`；`created_at` 解析微博英文日期串为 Unix 秒；图片按 `pic_ids` 顺序取 `pic_infos[pid].largest.url`（`https://wxN.sinaimg.cn/large/<pid>.jpg`，回退 original/large/mw2000）；视频 `page_info.media_info`（`mp4_hd_url` > `stream_url_hd` > `stream_url` > `mp4_sd_url`，`http://` → `https://`，`duration` 秒），封面 `page_info.page_pic`（缺失回退首图）；`stats` = likes=`attitudes_count`、comments=`comments_count`、views=0。
- **游标**：`hot`/`latest` 为 `"{queryIndex}|{page}"`（初始 null 等价 `0|1`）；`search` 为页码字符串；每页 `page < 20` 且 `statuses` 非空才继续；一次 feed 最多 3 次上游请求，过滤后 <8 条继续翻页/切下一个 query。
- **媒体**：`*.sinaimg.cn` 图片必须带 `Referer: https://weibo.com/` 才 200（无 Referer/第三方 Referer 403）且无 ACAO；`/api/image` 对微博**强制流式**（不 302），前端 `weibo` 图片统一 `stream=1`、网格缩略图用 `/mw1024/`（36 张实测 `/mw2000/` p50 555 KB → `/mw1024/` p50 292 KB、max 642 KB，按「清晰度优先」不取更小的 `/mw720/` p50 110 KB；`width ≤ 320` 的用途落 `/small/`）、灯箱舞台用 `/orj1080/`（23–419 KB、p50 219 KB；下载 / 「原图」入口仍拿 `/large/` 裸原图）；`f.video.weibocdn.com` 视频走 `/api/video` 中转（带 Referer）；下载走 `/api/download`（weibo 在强制中转名单）。


---

## v1.6 新增数据源：Bilibili 专栏（provider = bilibili）

- **展示名**：`Bilibili`；`provider` id 为 `bilibili`。与 X 源相同的 10 个游戏分区（9 游戏 + `cosplay` Cosplay 综合），均提供 `hot` / `latest` / `search`。
- **只搜专栏（article）而非视频**：
  - 搜索：`GET https://api.bilibili.com/x/web-interface/search/type?search_type=article&keyword=<urlencoded>&page=<N>&order=<click|pubdate>`；`hot` 用 `order=click`（最多点击），`latest` 与 `search` 用 `order=pubdate`。每页 20 条，最多 50 页。
  - 匿名游客 Cookie：`GET https://api.bilibili.com/x/frontend/finger/spi` 返回 `b_3`/`b_4`，映射为 `buvid3`/`buvid4`（可加 `b_nut`），缓存 6 小时；请求头带桌面 UA 与 `Referer: https://search.bilibili.com/`；遇 HTTP 非 2xx / 非 JSON / `code=-352/-509/-412` 清缓存重铸并重试一次，仍失败返回 502。**不消耗个人账号**。
  - 查询池与 X 源相同（如 `#cosplay #原神`）；`search` 用用户 `keyword` 并通过 `buildXSearchQuery` 自动补 `cosplay` 与分区游戏名；`keywords` 二步筛选追加到 query 并按返回校验。
  - 过滤：hasCos + 游戏别名（cosplay 综合排除 9 个游戏别名）；跳过重复 `post_id`、无图条目；标签取 `#话题#`（正则 `/#([^#\s]{1,30})#/g`，去尾部 `[超话]`，去重保序）。
- **详情**：`GET https://www.bilibili.com/read/cv<id>/?from=search`（桌面 UA、`Referer: https://search.bilibili.com/`，跟随重定向）→ 正常跳转 `https://www.bilibili.com/opus/<opusId>?from=search`，解析 HTML 内 `window.__INITIAL_STATE__.detail`（与 `opus/detail` API 的 `data.item` 同构）：标题取 `MODULE_TYPE_TITLE.module_title.text`，作者取 `MODULE_TYPE_AUTHOR.module_author`（`name`/`mid`/`pub_ts`），正文与图片取 `MODULE_TYPE_CONTENT.module_content.paragraphs`（文本 `para_type=1`，图片 `para_type=2` 的 `pic.pics[].url/width/height`），统计取 `MODULE_TYPE_STAT.module_stat`。解析失败可用最终 URL 的 opusId 调 `https://api.bilibili.com/x/polymer/web-dynamic/v1/opus/detail?timezone_offset=-480&id=<opusId>` 兜底；再失败则 feed 用搜索封面 + desc 降级。
- **字段映射**：`post_id` = 纯数字 cv id（加入数字 ID 校验）；`post_url` = `https://www.bilibili.com/read/cv<id>`；`created_at` = `pub_ts`/搜索 `pubdate`（秒）；`stats` = `{likes: like, comments: reply, views: view}`（feed 取搜索值，详情取 `module_stat`）；`post_type=0`、`video=null`。图片 URL 统一 `https://i*.hdslb.com/...`（去掉 `@...` 后缀后的原图）；`cover` 取详情 `MODULE_TYPE_TOP` 封面或搜索 `image_urls[0]`。
- **游标**：`hot`/`latest` 为 `"{queryIndex}|{page}|{offset}"`，`search` 为 `"{page}|{offset}"`（`page` 1 起，`offset` 为当前 20 条搜索结果页内下一个待处理下标）；初始 null 等价 `0|1|0` / `1|0`。一次 feed 最多 3 个搜索页，凑够 8 条即停；同页剩余结果用 offset 续读。
- **生产中转**：Cloudflare Worker 出口直连 B 站容易被 412 风控；Worker 配置 `BILI_RELAY_URL`（`https://bilibili-proxy.sumuxi.cfd`）与 `BILI_RELAY_SECRET`（Cloudflare secret）后，B 站 API/页面请求经 EdgeOne `/api/relay` HMAC 签名转发（只放行 `api.bilibili.com`/`www.bilibili.com`）；未配置或 relay 基础设施失败时回退直连，B 站 412 风控不回退直连。
- **媒体**：图片 CDN `i0~i3.hdslb.com` / `*.hdslb.com` 无需 Referer，响应带 `Access-Control-Allow-Origin: *` 与 `Cache-Control: max-age=31536000`，默认直连/302；网格缩略图追加 `@640w.webp`（1080×1920/348KB → 640×1138/45KB WebP），灯箱与下载用原图；`/api/image` 与 `/api/download` 白名单已加入 `bilibili`（`stream=1` 用于收藏缩略图与下载兜底）。

---

## v1.7 兼容加字段：作者档案 / 版权授权 / AI 标记 / 收藏数 / 分区（2027-01-02）

> 契约不变：**仍是 9 个 path、全部 GET、参数不增不减**（`test_contract_parity.py` 的 `len(paths) == 9` 与 OpenAPI 参数断言继续成立）。本节全部是**响应里的可选加字段**；旧客户端忽略即可，新客户端一律按「**缺失 = 未知**」处理。

### 新增字段总表

| 位置 | 字段 | 类型 | 说明 |
|---|---|---|---|
| `/api/meta`（根级） | `channels` | `[{ id, label, name, provider, game }]` | 全量分区 / 频道枚举（静态表）；当前仅米游社 5 项 |
| `/api/meta` 的 `providers[].games[]` | `channels` | `[{ id, label, name }]` | 该游戏的分区枚举；没有分区的游戏**不输出**该键 |
| `/api/feed` 的 `posts[]` | `author_info` | `{ uid, nickname, avatar, introduce, certification, level }` | 作者档案摘要；只在拿到昵称之外的档案字段时出现 |
| `/api/feed` 的 `posts[]` | `copyright` | `{ is_original, republish_authorization }` | `is_original` 归一化为布尔；`republish_authorization = 1` 表示禁止转载 |
| `/api/feed` 的 `posts[]` | `is_ai` | bool | 只有 `true` 才判定为 AI；缺失 = 未知 |
| `/api/feed` 的 `posts[]` | `stats` | `{ likes, bookmarks, comments, views }` | feed 互动统计；只给拿到的项，缺项不当 0 |
| `/api/feed` 的 `posts[]` | `forum` | `{ id, name }` | 所属分区 |
| `/api/posts/{post_id}` | `author_info` / `copyright` / `is_ai` / `forum` | 同上 | 与 feed 同源 |
| `/api/posts/{post_id}` 的 `stats` | `bookmarks` | int? | 收藏数（米游社 `stat.bookmark_num`）；拿不到时**不出现**，不要显示为 0 |

### 行为与边界

- **只增不改**：既有 `author`（昵称字符串）、`stats.likes/comments/views`（恒为数字）、扁平 `images[]` 的 13 键形状、`/api/meta` 的 `providers/games/sources` 结构**全部不变**。
- **数据来源**：均为上游已返回字段的透出（米游社 `user.{uid,nickname,avatar_url,introduce,certification,level_exp}`、`post.{is_original,republish_authorization,ai_content_type}`、`stat.bookmark_num`、`forum.{id,name}`）。**其余 7 源当前不返回 `copyright` / `is_ai` / `forum` / `stats`**（缺失 = 未知），后续逐源接入属于兼容加字段、不改契约；`author_info` 已按 v1.8 逐源补齐（见文末「各源字段可用性」）。
- **AI 判定**：`ai_content_type` 缺失或空串 → 不返回 `is_ai`（未知）；等于 `AI_CONTENT_TYPE_NONE` → `false`；其它非空值 → `true`。
- **授权语义**：`copyright` 缺失 = 授权未知，前端不得当成可转载；`republish_authorization === 1` 为禁止转载（FORBIDDEN）。
- **缓存**：缓存键与 TTL **均未改动**（feed 600s / post 1800s / meta 600s / SWR 3600s）。旧缓存条目里没有新字段；要立刻生效只能带 `refresh=1`。meta 的缓存键含目录指纹，`games[].channels` 进入目录后会自动换键。
- **文档同步**：本次改动同时更新了 `docs/API.md`、`docs/API-CONTRACT.md`、`docs/API-ARCHITECTURE.md`，并执行了 `python3 backend/scripts/sync_docs.py` 与 `cd worker && node scripts/sync-docs.mjs`（`backend/cosgallery/data/API.md`、`worker/src/generated/api-doc.ts` 为生成物）。


---

## v1.8 作者档案补全：其余 7 源的发帖人头像（2027-01-02）

> 契约不变：仍是 9 个 path、全部 GET、参数不增不减；字段形状不变。本节只是把 v1.7 的 `author_info` 从「仅米游社」扩到**全部 8 个数据源**（兼容加字段）。`copyright` / `is_ai` / `forum` / `stats` **仍然只有米游社**透出（其余源缺失 = 未知）。

此前只有米游社构造 `author_info`，其余 7 源不填 → 前端 `author_info.avatar` 恒缺失，详情头像卡只能退回「首字圆牌」。v1.8 逐个 provider 把上游已有的作者字段透出：

### 各源字段可用性

| provider | uid | nickname | avatar | introduce | certification | level | 不提供的字段及原因 |
|---|---|---|---|---|---|---|---|
| `miyoushe` | ✅ `user.uid` | ✅ | ✅ `avatar_url` | ✅ `introduce` | ✅ `certification.label` | ✅ `level_exp.level` | —（v1.7 已有） |
| `weibo` | ✅ `user.idstr` | ✅ `user.screen_name` | ✅ `avatar_hd` → `avatar_large` → `profile_image_url` | ❌ | ❌ | ❌ | 微博 PC 接口的 `user` 没有简介 / 认证文案 / 等级数值（`verified` 只是布尔，不猜成文案） |
| `skland` | ✅ `user.id` | ✅ | ✅ `user.avatar` | ✅ `user.profile` | ❌ | ❌ | `scoreInfoList[].level` 是**分游戏**等级、语义未确认，暂不输出 |
| `kuro` | ✅ `userId`（详情 `postUserId`） | ✅ `userName` | ✅ `userHeadUrl`（详情 `headCodeUrl`） | ❌ | ❌ | ✅ `userLevel`（`0` = 未评级，不输出） | `identifyNames` 是身份枚举（如 `coser`），不是认证文案 |
| `qq` | ✅ `poster.id` | ✅ `poster.nick` | ✅ `poster.icon.iconUrl` → `iconUrl640` → `iconUrl140` | ❌ | ❌ | ❌ | 频道时间线的 `poster` 只有这三项 |
| `hoyolab` | ✅ `user.uid` | ✅ | ✅ `user.avatar_url` | ✅ `user.introduce` | ✅ `user.certification.desc` | ✅ `user.level_exp.level`（`0` 不输出） | `user.avatar` 线上是 `"-1"` 哨兵值、不是地址，故只认 `avatar_url` |
| `bilibili` | ✅ `mid`（搜索项 / `article/viewinfo` / opus `module_author.mid`） | ✅ `author` | ✅ opus `module_author.face`，或名片接口 `data.card.face` | ❌ | ❌ | ❌ | 专栏搜索与 `article/viewinfo` 都**不带作者头像** → 按 mid 补一次名片（见下） |
| `x` | ❌（不提供） | ✅ `author.name`（空则 `@screenName`） | ✅ `author.avatar`（X-Proxy `/media/*`，拼成绝对地址） | ❌ | ❌ | ❌ | X-Proxy 的 `tweet.author` 只有 `name / screenName / avatar / verified`，**没有数字 uid**，不编造 |

✅ = 该源提供（写进 `author_info`）；❌ = 上游不提供（响应里不出现该键，前端按「缺失 = 未知」处理，不要编造）。

### B 站作者头像的补全请求（唯一的额外上游请求）

| 项目 | 规则 |
|---|---|
| 触发条件 | opus 详情的 `module_author.face` 拿不到：`/read/cv` 页返回 JS 壳（线上常见）、退到 `article/viewinfo`，或 feed 用搜索封面降级 |
| 请求 | `GET https://api.bilibili.com/x/web-interface/card?mid=<mid>`（与搜索同一游客 Cookie 通道；Worker 配置 relay 时同样走 EdgeOne 中转），取 `data.card.face` |
| 缓存 | Worker：StringCache 键 `bilibili:avatar:<mid>`，命中缓存 6h、上游没头像时缓存 `"-"` 10min；后端：进程内 6h / 失败 5min。**同一作者多个帖子只补一次** |
| 上限 | 后端一次 feed 最多补 `MAX_FEED_AVATAR_LOOKUPS = 8` 个不同作者（其余帖子只留 `uid` + `nickname`）；Worker 一次 feed 至多 8 条帖子（`MIN_PAGE_POSTS`） |
| 降级 | 名片接口失败 / 风控一律视作「没拿到头像」：不输出 `avatar`，帖子照常返回，不 502 |

### 缓存与灰度

- 缓存键与 TTL **均未改动**（feed 600s / post 1800s / meta 600s / SWR 3600s）。v1.7 时代写入的旧缓存条目里 `author_info` 可能只有米游社才有，要立刻看到新头像请带 `refresh=1`。
- 各源字段形状仍遵守「只给拿到的项、缺项不补空值 / 不补 0」：例如 `weibo` 的 `author_info` 只有 `uid / nickname / avatar` 三项。

### 前端头像链路（详情右栏 + 画廊卡片）

- 取值：`detail.author_info.avatar` → `imageUrlFor(avatar, provider, imageMode)`（`<img :src>` 已绑定，`@error` 时回退首字圆牌）。
- 按 provider 路由：`weibo` / `skland` 命中 `providerNeedsStream` → `/api/image?url=...&stream=1`（微博必须带 `Referer: https://weibo.com/`；森空岛响应缺 `Cache-Control`）；`x` 强制直连 X-Proxy `/media/*`；`miyoushe` / `kuro` / `hoyolab` / `bilibili` 沿用用户 `imageMode`（直连或 `/api/image` 302）。
- `qq` 发帖人头像线上有两个主机：`thirdqq.qlogo.cn` 与 `qqchannel-profile-1251316161.file.myqcloud.com`（同一个 `poster.icon.iconUrl` 字段）：两者都已加入 `/api/image` 白名单 `qq` 分组（`imageMode=proxy` 时也能出图）；`<img>` 带 `referrerpolicy="no-referrer"`。
- 兜底：`avatar` 缺失或图片加载失败 → 保持「首字圆牌」（不会只剩文字）。
- **画廊卡片（`frontend/src/components/PostCard.vue`）**：`stores/gallery.ts` 把 feed `posts[].author_info` 透传进 `PostGroup.author_info`（帖子层优先、图片层回落、缺失 = `null`；更新仍走 `createPostGroupMemo` 的「同 post 引用 + 同图片数组」复用判据，不新增遍历）；卡片在 meta 行左侧渲染 20px 圆形头像 + 昵称，头像地址走 `thumbUrlFor(avatar, provider, imageMode, 96)`（provider 路由同上，且先按 CDN 能力压成缩略图，不拉原图）；无 `avatar` / 图片 `@error` → 同尺寸首字圆牌（与详情一致），容器带 `role="img"` + `aria-label="<作者> 头像"`。
- **收藏页卡片（`PhotoCard.vue` 的 `info` 栏）**：支持可选 `author-avatar` / `image-mode` 属性，传了就走同一套 `thumbUrlFor(..., 96)` + 首字兜底（收藏记录目前还没存 `avatar`，没传就只显示首字圆牌）。
- **未变**：契约字段（`author_info` 形状）、缓存键与 TTL、8 个 path 都没动；新增的只是前端渲染与两端白名单回归测试。
