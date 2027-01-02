# API 契约 v1（cosgallery）

> 本文件是 backend / frontend / worker 三端的**唯一真源**。任何一端实现前先读它。
> 版本：1.0（含 v1.3 安全与一致性修订、v1.4 QQ/视频中转、v1.5 微博、v1.6 Bilibili 专栏、v1.7 兼容加字段） · 状态：冻结（不兼容变更需另开 /api/v2；v1.x 只允许**兼容加字段**——不新增 path、不改参数与游标、不改既有字段语义）
>
> 安全注记：API 层 `/api/meta` 按固定顺序返回 8 个 provider：`miyoushe`（米游社）、`skland`（森空岛）、`kuro`（库街区）、`qq`（QQ 频道）、`weibo`（微博）、`bilibili`（Bilibili）、`hoyolab`（HoYoLAB）、`x`（X (Twitter)）。当前网页前端通过 `HIDDEN_PROVIDER_IDS` 在元数据消费层暂时隐藏 `x`（保留全部 provider 代码与 API 能力），故**网页前端展示 7 个数据源**，API 层仍完整支持 `provider=x`。

## 1. 通用约定

- 基地址：`http://<host>:<port>`，所有接口前缀 `/api`。
- 全部接口为 **GET**、只读（本项目已无写接口）。**JSON API 响应不可被浏览器或共享 CDN 直接缓存**，靠服务端缓存与 `X-Cache` 观测。
- 响应头统一带（含 4xx/5xx 错误响应，无一遗漏）：`X-Request-ID`、`X-API-Version: 1`、`X-Cache: HIT|MISS|STALE|STALE-ERROR|BYPASS`（图片/文档等非 JSON 缓存态可带自身 X-Cache 值）。
- `Cache-Control`：JSON 接口与 `/api/health`（含错误响应）一律 `no-store`；`/api/image` 与 `/api/download` 成功响应为 `public, max-age=86400`（其错误响应为 `no-store`）；`/api/docs.md` 为 `public, max-age=300`。`/api/health` 不计限流（两端一致）。
- 安全响应头：所有非图片响应带 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY` 与 `Content-Security-Policy`；`/api/image` 与 `/api/download` 带 `X-Content-Type-Options: nosniff` 且强制安全 `Content-Type`（`image/*`、不含 `image/svg+xml` 与参数）。Worker 端静态资源/页面由 Workers Assets 托管时可按前端需要放宽 script/style，但 JSON 与图片代理响应必须带上述头。
- `X-Request-ID`：仅当请求方传入值匹配 `^[A-Za-z0-9_-]{1,64}$` 时原样回显，否则由服务端生成新 hex 值。
- 时间：ISO 8601 带本地时区（`2026-12-08T00:30:00+08:00`）；`created_at` 为**秒级 Unix 时间戳**。
- CORS：`Access-Control-Allow-Origin` 按配置白名单；公开只读接口默认允许站点域名。
- 无鉴权（公开只读站点）。防滥用靠限流。

## 2. 错误模型

所有失败响应：

```json
{ "detail": "中文说明", "code": "machine_readable_code", "request_id": "abc123" }
```

| HTTP | code | 场景 |
|---|---|---|
| 400 | `bad_request` | 参数非法（provider/游戏/来源/keyword 超长或缺失/游标非法/帖子 ID 非数字/count 越界/refresh 非 0 或 1/图片 URL 未过白名单）。参数校验在请求上游之前完成，不计入上游健康失败 |
| 404 | `not_found` | 资源不存在（帖子） |
| 429 | `rate_limited` | 触发限流，带 `Retry-After` 与 `X-RateLimit-*` |
| 502 | `upstream_error` | 上游（米游社/森空岛/库街区/HoYoLAB/X-Proxy/图片 CDN）失败、返回非图片或 SVG 内容、下载超过 20MB、或图片发生超过 3 跳的重定向 |
| 503 | `upstream_unavailable` | 上游连续失败，正在降级 |
| 500 | `internal_error` | 未捕获异常 |

## 3. 数据源（providers）

| provider id | 展示名 | 游戏 | 说明 |
|---|---|---|---|
| `miyoushe` | 米游社 | `原神` `崩坏3` `星穹铁道` `大别野` `绝区零` | 公开接口（无登录）。`hot` 走 `getForumPostList`（`is_hot=true`）；`latest` 走 `getForumPostList`（`sort_type=2`，官方 `BY_CREATE` **按发布时间倒序**）；`daily/weekly/monthly` 走 `getImagePostList`（`type=1/2/3`），仅原神/崩坏3/大别野开放（星穹铁道/绝区零上游恒返回空列表）；`search` 走 `searchPosts`。**精品 `curated`（`forumGoodPostFullList`）已于 2026-12 被上游下线（HTTP 404），所有游戏均已移除，不再提供。** |
| `skland` | 森空岛 | `明日方舟` `终末地` | 游客 token + HMAC 签名，`pageSize<=10` |
| `kuro` | 库街区 | `鸣潮` | 随机 devCode，无需登录 |
| `qq` | QQ 频道 | `原神` `绝区零` `蔚蓝档案` `鸣潮`（按此顺序；对应各自官方频道的 COS / Cos专区 子频道） | 走 QQ 频道公开 gotrpc 接口：`POST GetChannelTimelineFeeds`（`x-oidb` `uint32_service_type=11`、`uint32_command=0x10f2`）与 `GetFeedDetail`（`service_type=14`、`command=0x10f4`），带固定公开游客 Cookie `p_uin=o09000002`，免登录、无需 EdgeOne JS 挑战；仅提供 `hot` / `latest` source（频道内搜索需登录，上游 `retcode=4000`，故不提供 `search` source，二步筛选 `keywords` 在本页内按标题/正文/标签/作者过滤）。图片 `picUrl` 的 `!/b=` 改写为 `!/o=` 原图（`channel.qpic.cn`）；视频 `playUrl`（`qchannelvideo.photo.qq.com`）因防盗链拒绝第三方 Referer（404），播放走 `/api/video` |
| `weibo` | 微博 | 与 X 源相同的 10 个分区：`原神` `绝区零` `星穹铁道` `鸣潮` `终末地` `白银之城` `异环` `蔚蓝档案` `明日方舟` `cosplay`（Cosplay 综合） | 走微博 PC Ajax 搜索（`https://weibo.com/ajax/statuses/search`）与详情（`/ajax/statuses/show`），匿名游客 Cookie `SUB/SUBP`（`POST visitor.passport.weibo.cn/visitor/genvisitor2` 铸造，免个人账号、缓存 6h）；`hot` 传 `xsort=hot`、`latest`/`search` 默认按时间；查询池与 X 源一致（`#cosplay #原神` 等），`search` 自动补 `cosplay` 与分区游戏名；过滤规则同 X（hasCos + 游戏别名 + 跳过广告/无媒体/重复）；标签取 `topic_struct[].topic_title` 与正文 `#话题#`。游标：`hot/latest` 为 `{queryIndex}|{page}`，`search` 为页码；`post_id` 为纯数字 mid。图片 `*.sinaimg.cn` 与视频 `f.video.weibocdn.com` 必须带 `Referer: https://weibo.com/` 且无 ACAO：`/api/image` 对 weibo 强制 `stream=1`（不 302），`/api/video` 中转，下载走 `/api/download` |
| `bilibili` | Bilibili | 与 X 源相同的 10 个分区：`原神` `绝区零` `星穹铁道` `鸣潮` `终末地` `白银之城` `异环` `蔚蓝档案` `明日方舟` `cosplay`（Cosplay 综合） | **B 站专栏（article）搜索**：`GET https://api.bilibili.com/x/web-interface/search/type?search_type=article&keyword=&page=&order=`（`hot` 用 `order=click`，`latest`/`search` 用 `order=pubdate`），匿名游客 Cookie `buvid3/buvid4`（来自 `GET /x/frontend/finger/spi` 的 `b_3/b_4`，缓存 6h，免个人账号）；查询池/过滤同 X（`#cosplay #原神` 等，hasCos + 游戏别名），标签取 `#话题#`；详情走 `https://www.bilibili.com/read/cv<id>/?from=search`（跳转 `/opus/<opusId>` 后解析 `window.__INITIAL_STATE__.detail`，失败回退封面）。游标：`hot/latest` 为 `{queryIndex}|{page}|{offset}`，`search` 为 `{page}|{offset}`；`post_id` 为纯数字 cv id。图片 `i*.hdslb.com` 有 `ACAO: *` 与长缓存，默认直连；网格缩略图追加 `@640w.webp`。 |
| `hoyolab` | HoYoLAB | `原神` `绝区零` `星穹铁道` | 公开社区接口，宿主 `https://bbs-api-os.hoyolab.com`：话题 `/community/painter/wapi/topic/post/new`（仅原神/星穹铁道）、搜索 `/community/search/wapi/search/post`（`cos` 固定词 `cosplay`，`search` 用 `keyword`）、详情 `/community/post/wapi/getPostFull`；**API 国内需代理**（`COS_HOYOLAB_PROXY`），图片 CDN 可直连 |
| `x` | X (Twitter) | `原神` `绝区零` `星穹铁道` `鸣潮` `终末地` `白银之城` `异环` `蔚蓝档案` `明日方舟` `cosplay`（9 游戏 + cosplay 综合共 10 分区） | 经 **X-Proxy** 只读代理（`COS_X_PROXY_BASE` / Worker `X_PROXY_BASE`）；搜索需 X-Proxy 侧 Cookie，cosgallery 不保存账号；`hot`/`latest`/`search` 全部开放。**代码保留、API 支持 `provider=x`，网页前端暂时隐藏。** |

### source（榜单/排序）统一 id
`hot`（热门/推荐：米游社/森空岛/库街区/QQ/微博/Bilibili/X；米游社用 `is_hot=true`，微博用 `xsort=hot`，Bilibili 用 `order=click`）· `latest`（最新：米游社/森空岛/库街区/QQ/微博/Bilibili/X；米游社用 `sort_type=2` 按发布时间倒序，微博默认按时间，Bilibili 用 `order=pubdate`）· `daily` `weekly` `monthly`（**仅米游社原神/崩坏3/大别野**）· ~~`curated`~~（**已下线**：2026-12 上游 `forumGoodPostFullList` 返回 404，不再提供，meta 不返回）· `search`（搜索，需 `keyword`；**米游社/森空岛/库街区/微博/Bilibili/HoYoLAB/X 七家支持，QQ 频道不支持**）· `topic`（话题精选，仅 HoYoLAB 原神/星穹铁道）· `cos`（Cos 关键词搜索，仅 HoYoLAB）· X 的 `hot` = 上游 `Top`、`latest` = 上游 `Latest`

> 各游戏**只暴露自己支持的 source**，由 `/api/meta` 决定；前端不得硬编码。

> **QQ 频道映射与字段说明**（v1.4 兼容新增 provider）：绝区零 = `juequling / 659682811`、蔚蓝档案 = `bluearchive / 652757409`、鸣潮 = `175g18elhs / 41475461`、原神 = `yuanshen / 639769143`。`post_id` 为频道 feed id（`B_...`，符合 `^[A-Za-z0-9_-]{1,64}$`）。`post_url` 为 `https://pd.qq.com/g/<slug>/post/<post_id>`。图文帖 `post_type=0`；纯视频帖上游无 `images` 时用视频封面补一张图并给 `post_type=2` + `video`，详情 `video.url` 为新鲜 MP4 `playUrl`（`duration` 由上游毫秒转整数秒）。QQ 图片（`channel.qpic.cn`）带防盗链：浏览器 `<img>`/`<video>` 必须带 `referrerpolicy="no-referrer"`（项目前端已默认携带）；`/api/image` 与 `/api/download` 白名单支持 `qq`（`channel.qpic.cn`、`channelr.photo.store.qq.com`、`.qpic.cn` 后缀）。分页 `next_cursor` 为上游 `feedAttchInfo` 原样字符串（含 `=` 的非空白 ASCII 文本）。
>
> X（Twitter）的媒体不直连 `pbs.twimg.com` / `video.twimg.com`，而是由 X-Proxy 的 `/media/*` 提供直链（带 `ACAO:*`、支持 Range）。`images[].url` / video `url` 可能是 X-Proxy 域名；客户端按普通 https 图片/视频处理即可。媒体基址可用 `COS_X_MEDIA_BASE` / `X_MEDIA_BASE` 单独配置（本地开发可让 API 走 8787、媒体走线上）。
>
> **上游请求重定向策略（运维必读）**：Worker 侧所有上游 fetch（Provider 请求与媒体代理）统一使用 `redirect: 'manual'`。**严禁使用 `redirect: 'error'`**：在 `wrangler.toml` 的 `compatibility_date = "2024-11-01"` 下，Cloudflare 运行时会直接抛出 `TypeError: Invalid redirect value`，曾导致森空岛/库街区/QQ/HoYoLAB 全部 502（米游社因未写 `redirect: 'error'` 而正常）。由 `worker/tests/compat-guard.test.ts` 做静态守护。

## 4. 接口

### 4.1 `GET /api/health`
```json
{ "status": "ok", "version": "1.0.0", "api_version": "1", "now": "…", "uptime": 12.3 }
```

### 4.2 `GET /api/meta`
```json
{
  "app": "Cos 画廊", "version": "1.0.0", "api_version": "1",
  "providers": [{
    "id": "miyoushe", "name": "米游社",
    "games": [{ "id": "原神", "name": "原神", "aliases": ["OP","原"],
                "sources": [{ "id": "hot", "label": "热门" }, { "id": "latest", "label": "最新" }],
                "channels": [{ "id": 49, "label": "COS", "name": "COS" }] }]
  }],
  "limits": { "max_count": 500, "default_count": null },
  "channels": [{ "id": 49, "label": "COS", "name": "COS", "provider": "miyoushe", "game": "原神" }]
}
```
- **v1.7 兼容加字段**：根级 `channels` 为全量分区枚举（`[{ id, label, name, provider, game }]`），`games[].channels` 为该游戏的分区枚举（`[{ id, label, name }]`，无分区时不输出该键）。**静态表**（不发上游请求），当前仅米游社 5 项（原神 49/COS、崩坏3 4/同人图、星穹铁道 62/COS、大别野 47/COS、绝区零 65/COS）。它**不是请求参数**，`/api/feed` 仍不接受分区参数；缺失时前端降级为不展示。

### 4.3 `GET /api/feed`
查询参数：

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `provider` | str | 否 | `miyoushe` | 数据源；服务端统一 `trim().lower()` 归一化（如 `MIYOUSHE` 等价 `miyoushe`） |
| `game` | str | 否 | 该源首款游戏 | 游戏名或别名；响应与缓存键统一使用规范的 `game.id` |
| `source` | str | 否 | **该游戏 sources 列表的第一项**（多数游戏为 `hot`，HoYoLAB 为 `topic`） | source id；显式传入不在该游戏 sources 中的值返回 400 |
| `keyword` | str | 条件 | `""` | `source=search` 时必填；最长 **100 个字符**（超出返回 400）；非搜索源忽略并归一化为 `""` |
| `keywords` | str | 否 | `""` | 二步筛选关键词（逗号/中文逗号分隔）。服务端拼进上游搜索关键词（如 `cosplay` + `kigurumi` → `cosplay kigurumi`），并在返回前校验本页（全部 AND、匹配标题/正文/tags/作者、去 `#`）；列表/话题来源带 keywords 时改走该源搜索接口并保留游戏/版块过滤；不预取全部分区、不改分页大小/限流 |
| `count` | int | 否 | 省略=全部 | 图片张数；0 视同省略 |
| `cursor` | str | 否 | 无 | 上页 `next_cursor`；去首尾空白，字面量 `"null"`/`"none"`/`"undefined"`（大小写不敏感）视同未传；最长 2048 字符；格式不合法返回 **400 `bad_request`**（禁止返回 502 或静默回退第一页，且不计入上游失败） |
| `refresh` | 0/1 | 否 | 0 | 仅接受 `0` 或 `1`（或省略/空串）；`true`/`2` 等其它值返回 **400 `bad_request`**；`1` 跳过缓存读取回源（`X-Cache: BYPASS`） |

响应：
```json
{
  "provider": "miyoushe", "game": "原神", "source": "hot", "keyword": "", "keywords": [],
  "count": null, "cursor": null, "next_cursor": "2", "has_more": true,
  "fetched_at": "…", "cached": false, "cache": "MISS",
  "posts": [{
    "post_id": "80093960", "provider": "miyoushe",
    "post_url": "https://www.miyoushe.com/ys/article/80093960",
    "title": "心海兔兔", "author": "白昼泠泠", "created_at": 1796634034,
    "cover": "https://…jpg",
    "images": [{ "url": "https://…jpg", "width": 2160, "height": 3840 }],
    "image_count": 4,
    "tags": ["Cosplay", "cos正片", "胡桃"],
    "text": "正文纯文本（供二步筛选匹配；可能为空串）",
    "author_info": { "uid": "274632377", "nickname": "白昼泠泠", "avatar": "https://…jpg",
                     "introduce": "…", "certification": "Coser", "level": 16 },
    "copyright": { "is_original": true, "republish_authorization": 2 },
    "is_ai": false,
    "stats": { "likes": 331, "bookmarks": 36, "comments": 68, "views": 1304 },
    "forum": { "id": 49, "name": "COS" }
  }],
  "images": [{
    "url": "https://…jpg", "post_id": "80093960", "post_url": "https://…",
    "title": "心海兔兔", "author": "白昼泠泠", "provider": "miyoushe",
    "index": 1, "total": 4, "width": 2160, "height": 3840
  }]
}
```
- `images` 是 `posts[].images` 按 `count` 截断后的扁平列表（画廊主视图用）。
- `count` 省略/0 = 本页全部，不截断。
- `has_more=false` 表示到底。
- `keywords` 回显归一化后的二步筛选关键词（string[]）；`keyword`（搜索词）与 `keywords` 独立、可叠加。`keywords` 每项最长 64 字符、最多 20 个（超限 400）。
- 响应中的 `game` 与缓存键中的游戏字段统一回显规范的 `game.id`（如 X 综合分区为 `"cosplay"`）。
- **v1.1 兼容加字段**（旧客户端忽略即可）：`posts[]` 可带 `post_type`（0 图文 / 2 视频）与 `video: {id, cover, width, height} | null`；`images[]` 可带 `video_id`（非 null = 视频封面）与 `post_type`。视频帖上游没有图片，服务端用封面补一张，避免整帖丢失。
- **二步筛选支撑字段（v1.2 兼容加字段）**：`posts[].tags`（该帖标签/话题/hashtag，`string[]`，无则空数组）与 `posts[].text`（正文纯文本，`string`，无则空串）。前端用 title + text + tags + author 对已加载帖子做本地关键词筛选（全部关键词 AND）。
- **v1.7 兼容加字段**：`posts[]` 可选带 `author_info` / `copyright` / `is_ai` / `stats` / `forum`（见 §4.8）；扁平 `images[]` 保持 13 键不变。

### 4.4 `GET /api/posts/{post_id}`
查询：`provider`（默认 `miyoushe`，trim+lower）、`refresh`（仅 0/1，非法 400）。
路径参数 `post_id`：`miyoushe` / `kuro` / `hoyolab` / `weibo` / `bilibili` / `x` 必须为纯 ASCII 数字 `^[0-9]+$`（拒绝全角数字/中文数字），`skland` / `qq` 须匹配 `^[A-Za-z0-9_-]{1,64}$`；不符合返回 **400 `bad_request`**。帖子确认不存在返回 404 `not_found`（404 空结果服务端缓存仅保留 **90s**，避免上游误报长期残留）。
```json
{
  "post_id": "6546680", "provider": "skland",
  "post_url": "https://www.skland.com/article?id=6546680",
  "title": "…", "author": "…", "created_at": 1796634034,
  "content": [{ "type": "text", "text": "…" }, { "type": "image", "url": "https://…", "width": 8144, "height": 5424 }],
  "images": [{ "url": "https://…", "width": 8144, "height": 5424 }],
  "tags": ["Cosplay", "cos正片"],
  "stats": { "likes": 1, "comments": 0, "views": 0 },
  "cached": true, "cache": "HIT"
}
```
**v1.1 兼容加字段**：视频帖额外返回 `video: { id, cover, width, height, duration, url } | null`，并在 `content` 里追加一个 `{ "type": "video", "url", "cover", "width", "height", "duration" }` 块。`video.url` 是可直接播放的直链（优先 mp4；只有 HLS 转码的视频给 m3u8，客户端用 hls.js 或原生 HLS 播放）；为空串表示上游暂未解析出直链（客户端回退封面 + 原帖链接），**此时接口仍是 200，不报 502**。库街区与米游社的视频帖都会走这套结构（米游社取 vod_list 的 1080P mp4；2K 不选）。
**v1.2 兼容加字段**：单帖详情增加 `tags: string[]`（与 feed 的 tags 同源）。

**v1.7 兼容加字段**：可选 `author_info` / `copyright` / `is_ai` / `forum` 与 `stats.bookmarks`（见 §4.8）。

不存在 → 404 `not_found`。

### 4.5 `GET /api/image?url=<encoded>&provider=<可选>&stream=<可选>`
图片代理，支持两种模式（两端行为一致）：
- **默认（`stream` 省略或 `0`）**：白名单校验通过后返回 **302**，`Location` 为校验后的源站 https 图片地址，浏览器直连 CDN（Worker/后端不搬运字节、不请求上游）。响应头：`Cache-Control: public, max-age=86400`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`（避免 QQ 图床等防盗链 CDN 因 Referer 拒绝）、`X-Cache: BYPASS`。
- **`stream=1`**：由服务端流式透传到白名单内图片（`image/*`，不含 `image/svg+xml`），用于浏览器 `fetch → blob`、收藏 IndexedDB 缓存等需要 CORS 的场景。
- 白名单按 provider 分组；可选 `provider` 参数限定只匹配该源的白名单分组（未知 provider 返回 400）；`provider` 未传时匹配白名单并集。
- 拒绝：非 https / 非白名单 / 带 userinfo / 超 2048 字符 / 非 443 端口 / 含反斜杠 `\` 或空白控制字符 / `stream` 非 `0`/`1`（400 `bad_request`）；hostname 转小写并剥离末尾单个 `.` 后匹配。
- `stream=1` 的重定向策略（两端一致）：手动逐跳校验，最多跟随 **3 跳**，每一跳都执行完整白名单与 provider 分组校验（Worker 跟下一跳前必须 `cancel()` 上一个响应 body）。
- `stream=1` 时上游 Content-Type 必须非空且为 `image/*`（大小写不敏感，拒绝 SVG）；响应 `Content-Type` 只返回校验后的基础类型（如 `image/jpeg`，不带参数），并带 `X-Content-Type-Options: nosniff`；非图片/SVG/超限/重定向失败返回 502 `upstream_error`（`no-store`）。
- 成功响应（302 与 `stream=1` 的 200）：`Cache-Control: public, max-age=86400`。
- **微博例外（强制流式）**：`*.sinaimg.cn` 在浏览器 UA 下要求 `Referer: https://weibo.com/`（无 Referer/第三方 Referer 返回 403）且无 ACAO，因此 URL 命中 `*.sinaimg.cn` 或 `provider=weibo` 时 `/api/image` **始终强制流式透传**（即使未传 `stream=1` 也不 302），上游请求带 `Referer: https://weibo.com/`。
- **Bilibili 图片**：`i0~i3.hdslb.com` / `*.hdslb.com` 响应带 `Access-Control-Allow-Origin: *` 与 `Cache-Control: max-age=31536000`，无需 Referer；默认直连/302 即可，`stream=1` 仅用于收藏缩略图与下载兜底。CDN 支持 `@640w.webp` 缩放后缀（网格缩略图用，灯箱与下载用原图）。
- **注意**：`/api/download` 与 `/api/video` **不提供 302 模式**——`<a download>` 遇到跨域 302 会丢失强制下载与文件名语义；QQ 视频 CDN 对第三方 Referer 返回 404，必须由服务端去掉 Referer 流式转发。

### 4.6 `GET /api/download?url=<encoded>&provider=<可选>`
同白名单与重定向校验，返回 `Content-Disposition: attachment` 与净化后的 `Content-Type`，供无 CORS 的源（森空岛 / HoYoLAB）下载。
上限 **20 MB**：**无论上游是否声明 Content-Length 都执行流式字节计数截断**，超限即中止上游流并返回 502 `upstream_error`；不透传上游声明的 Content-Length；后端使用流式响应不一次性读入 20MB 到内存，后端配置上限不得超过 100 MB。

### 4.6a `GET /api/video?url=<encoded>`（v1.4 新增视频中转；v1.5 支持微博视频）
供 QQ 频道与微博 MP4 跨源播放：白名单主机为 `qchannelvideo.photo.qq.com`（QQ，上游请求不带 `Referer`）与 `f.video.weibocdn.com`（微博，上游请求带 `Referer: https://weibo.com/`）。透传客户端单一 `Range` 请求与响应 `206`/`Content-Range`/`Content-Length`，`Cache-Control: private, max-age=60`，响应 Content-Type 为 `video/*`。非法 URL 返回 400 `bad_request`。

### 4.7 文档
`GET /api/openapi.json` · `GET /api/docs.md`

### 4.8 v1.7 兼容加字段（B 档；不新增 path、不改参数、不改游标）

> 全部**可选**。缺失 = 未知：不得把缺失当成 0 / `false` / 「可转载」。旧客户端忽略即可；灰度期旧缓存条目（feed 600s / post 1800s / SWR 宽限 3600s）里没有这些键，需要立刻拿到只能带 `refresh=1`。

| 位置 | 字段 | 类型 | 语义与边界 |
|---|---|---|---|
| `/api/meta` 根级 | `channels` | `[{ id, label, name, provider, game }]` | 全量分区枚举（静态表，当前仅米游社 5 项） |
| `/api/meta` 的 `games[]` | `channels` | `[{ id, label, name }]` | 该游戏分区枚举；无分区的游戏不输出该键 |
| feed `posts[]` / 详情 | `author_info` | `{ uid, nickname, avatar, introduce, certification, level }` | 作者档案摘要；只有拿到昵称之外的档案字段（uid / avatar / introduce / certification / level 任一）时才出现（**v1.8 起 8 个源都透出**，逐源字段可用性见 §4.9）；既有 `author` 昵称字符串保持不变 |
| feed `posts[]` / 详情 | `copyright` | `{ is_original: bool, republish_authorization: int }` | `is_original` 由上游 0/1 归一化为布尔；`republish_authorization = 1` = 禁止转载（FORBIDDEN）；缺失 = 授权未知 |
| feed `posts[]` / 详情 | `is_ai` | bool | 米游社 `ai_content_type`：缺失/空串 → 不返回（未知）；`AI_CONTENT_TYPE_NONE` → `false`；其它非空值 → `true`。只有 `true` 才判定为 AI |
| feed `posts[]` | `stats` | `{ likes, bookmarks, comments, views }` | feed 互动统计；只给拿到的项，缺项不当 0 |
| 详情 `stats` | `bookmarks` | int? | 收藏数；拿不到时不出现（既有 `likes/comments/views` 仍恒为数字） |
| feed `posts[]` / 详情 | `forum` | `{ id, name }` | 所属分区；缺失时不展示 |

- **当前覆盖**：`copyright` / `is_ai` / `forum` / `stats` 仍**只有米游社**透出（其余 7 源上游没有对应字段，不返回这些键 = 未知）；`author_info` 自 **v1.8** 起覆盖全部 8 个数据源（逐源字段可用性见 §4.9）。后续逐源接入仍属兼容加字段，不改契约。
- **不变项**：path 仍为 9 个、全部 GET；`/api/feed` 与 `/api/posts/{post_id}` 的查询参数不增不减；游标语义不变；扁平 `images[]` 13 键不变；缓存键与 TTL 不变。
- **双端一致**：FastAPI 后端与 Cloudflare Worker 的字段名、构造规则（缺失不写键、`is_original` 布尔化、`bookmarks` 缺失不补 0）必须一致，由两端测试各自覆盖。

### 4.9 v1.8 作者档案逐源覆盖（`author_info`；仍是兼容加字段）

> 契约不变：仍 9 个 path、全部 GET、参数不增不减。本节只扩 `author_info` 的**数据来源**，字段形状不变。

| provider | uid | nickname | avatar | introduce | certification | level | 不提供的字段及原因 |
|---|---|---|---|---|---|---|---|
| `miyoushe` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | —（v1.7 已有） |
| `weibo` | ✅ `user.idstr` | ✅ | ✅ `avatar_hd` → `avatar_large` → `profile_image_url` | ❌ | ❌ | ❌ | 微博 PC 接口的 `user` 没有简介 / 认证文案 / 等级数值（`verified` 只是布尔，不猜成文案） |
| `skland` | ✅ `user.id` | ✅ | ✅ `user.avatar` | ✅ `user.profile` | ❌ | ❌ | `scoreInfoList[].level` 是分游戏等级、语义未确认，暂不输出 |
| `kuro` | ✅ `userId`（详情 `postUserId`） | ✅ | ✅ `userHeadUrl`（详情 `headCodeUrl`） | ❌ | ❌ | ✅ `userLevel`（`0` = 未评级，不输出） | `identifyNames` 是身份枚举（如 `coser`），不是认证文案 |
| `qq` | ✅ `poster.id` | ✅ | ✅ `poster.icon.iconUrl` → `iconUrl640` → `iconUrl140` | ❌ | ❌ | ❌ | 频道时间线的 `poster` 只有这三项 |
| `hoyolab` | ✅ `user.uid` | ✅ | ✅ `user.avatar_url` | ✅ `user.introduce` | ✅ `user.certification.desc` | ✅ `user.level_exp.level`（`0` 不输出） | `user.avatar` 线上是 `"-1"` 哨兵值，不是地址，故只认 `avatar_url` |
| `bilibili` | ✅ `mid` | ✅ | ✅ opus `module_author.face`，或名片接口 `data.card.face` | ❌ | ❌ | ❌ | 专栏搜索与 `article/viewinfo` 都不带作者头像 → 按 mid 补一次名片（见下） |
| `x` | ❌ | ✅ `author.name`（空则 `@screenName`） | ✅ `author.avatar`（X-Proxy `/media/*`，拼绝对地址） | ❌ | ❌ | ❌ | X-Proxy 的 `tweet.author` 只有 name / screenName / avatar / verified，**没有数字 uid**，不编造 |

**B 站头像补全（唯一的额外上游请求）**

| 项目 | 规则 |
|---|---|
| 触发 | opus 详情的 `module_author.face` 拿不到（`/read/cv` 返回 JS 壳、退到 `article/viewinfo`，或 feed 用搜索封面降级） |
| 请求 | `GET https://api.bilibili.com/x/web-interface/card?mid=<mid>`（与搜索同一游客 Cookie / relay 通道），取 `data.card.face` |
| 缓存 | `bilibili:avatar:<mid>`（Worker StringCache 6h；拿不到时缓存 `"-"` 10min；后端进程内 6h / 失败 5min），同一作者只补一次 |
| 限制 | 后端一次 feed 最多补 8 个不同作者；Worker 一次 feed 至多 8 条帖子（`MIN_PAGE_POSTS`） |
| 降级 | 名片接口失败 / 风控一律视作「没有头像」：不输出 `avatar`，帖子照常返回，不 502 |

**前端**：详情右栏读 `author_info.avatar` → `imageUrlFor(avatar, provider, imageMode)`（`weibo` / `skland` 强制 `/api/image?stream=1`，`x` 强制直连，其余按 imageMode；`qq` 头像域 `thirdqq.qlogo.cn` 已进白名单）；无头像或加载失败保持「首字圆牌」兜底。

## 5. 缓存契约（服务端）
- **防碰撞编码（v1.3）**：键段使用字节长度前缀编码后再 sha256（hex）：`cg2:` 前缀 + 对有序字段数组 `parts` 逐项拼接 `"<utf8字节长度(part)>:<part>"`（无额外分隔符，天然可唯一解码）。
  - feed parts：`["v2","feed",provider,source,game.id,keyword,cursor??"",keywordsKey]`（其中 `keywordsKey` 为归一化关键词数组的紧凑 JSON `JSON.stringify(arr)`；无关键词为 `"[]"`）
  - post parts：`["v2","post",provider,post_id]`
  - meta 保持目录指纹换键（键名前缀改为 `meta:v2`，避免跨版本旧条目干扰）
- TTL：feed 600s、post 1800s、meta 600s（404 空帖子结果 90s）。**TTL<=0 时完全不读也不写缓存**（直接回源，视为 BYPASS）。
- **SWR 与宽限（两端一致）**：过期未超过 `stale_grace`（默认 **3600s**，Worker 同样支持该配置）时先返回旧值并后台刷新：
  - 后台刷新成功 → 正常更新；后台刷新失败 → 记录短期失败标记，后续命中该过期条目返回 `X-Cache: STALE-ERROR`（避免反复刷上游），仍返回 200 与旧数据。
  - 过期超过 `stale_grace` → 同步回源；若回源失败但存在旧值，降级返回 `STALE-ERROR`（不抛 502 丢旧数据，除非完全无旧值）。
- `refresh=1`（BYPASS）回源失败且存在旧值 → 同样降级返回旧值 `200` + `X-Cache: STALE-ERROR`（响应体 `cache`/`cached` 字段同步为 `STALE-ERROR`/`true`）；无旧值才返回 502/503。
- 同键并发 miss 只回源一次（后台刷新任务与前台 miss 任务分开记录，禁止把 `undefined` resolve 进前台缓存条目 Promise）；Worker 的层级缓存回填须挂 `ctx.waitUntil()`。
- 只缓存 JSON（帖子元数据 + 图片直链），**绝不缓存图片字节**。

## 6. 图片域名白名单
| provider | hosts |
|---|---|
| miyoushe | `upload-bbs.miyoushe.com` `upload-bbs.mihoyo.com` `*.miyoushe.com` `*.mihoyo.com` |
| skland | `bbs.hycdn.cn` `*.hycdn.cn` `assets.skland.com`（注意：不含 `*.skland.com` 通配后缀） |
| kuro | `prod-alicdn-community.kurobbs.com` `*.kurobbs.com` |
| hoyolab | `upload-os-bbs.hoyolab.com` `*.hoyolab.com` |
| qq | `channel.qpic.cn` `channelr.photo.store.qq.com` `thirdqq.qlogo.cn` `qqchannel-profile-1251316161.file.myqcloud.com` `*.qpic.cn` |
| weibo | `wx1.sinaimg.cn` `wx2.sinaimg.cn` `wx3.sinaimg.cn` `wx4.sinaimg.cn` `*.sinaimg.cn` |
| bilibili | `i0.hdslb.com` `i1.hdslb.com` `i2.hdslb.com` `i3.hdslb.com` `*.hdslb.com` |

> X 的媒体不走 `/api/image` 白名单（X-Proxy 已是图片代理），由浏览器直连 X-Proxy；前端对 provider=`x` 忽略“图片来源=中转”设置。

各源图片 CORS 实测：米游社 `*`、库街区 `*`、Bilibili `*`、森空岛**无**、HoYoLAB**无**（故森空岛 / HoYoLAB 下载走 `/api/download`）。
