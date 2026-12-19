# API 契约 v1（cosgallery）

> 本文件是 backend / frontend / worker 三端的**唯一真源**。任何一端实现前先读它。
> 版本：1.0 · 状态：冻结（改动需同步三端）

## 1. 通用约定

- 基地址：`http://<host>:<port>`，所有接口前缀 `/api`。
- 全部接口为 **GET**、只读、可被 CDN 缓存（本项目已无写接口）。
- 响应头统一带：`X-Request-ID`、`X-API-Version: 1`、`X-Cache: HIT|MISS|STALE|BYPASS`。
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
| 400 | `bad_request` | 参数非法（游戏/来源/关键字/游标） |
| 404 | `not_found` | 资源不存在（帖子） |
| 429 | `rate_limited` | 触发限流，带 `Retry-After` 与 `X-RateLimit-*` |
| 502 | `upstream_error` | 上游（米游社/森空岛/库街区）失败 |
| 503 | `upstream_unavailable` | 上游连续失败，正在降级 |
| 500 | `internal_error` | 未捕获异常 |

## 3. 数据源（providers）

| provider id | 展示名 | 游戏 | 说明 |
|---|---|---|---|
| `miyoushe` | 米游社 | `原神` `崩坏3` `星穹铁道` `大别野` `绝区零` | 公开接口 |
| `skland` | 森空岛 | `明日方舟` `终末地` | 游客 token + HMAC 签名，`pageSize<=10` |
| `kuro` | 库街区 | `鸣潮` | 随机 devCode，无需登录 |
| `hoyolab` | HoYoLAB | `原神` `绝区零` `星穹铁道` | 公开社区接口；**API 国内需代理**（`COS_HOYOLAB_PROXY`），图片 CDN 可直连 |
| `x` | X (Twitter) | `原神` `绝区零` `星穹铁道` `鸣潮` `终末地` `白银之城` `异环` `蔚蓝档案` `明日方舟` `cosplay` | 经 **X-Proxy** 只读代理（`COS_X_PROXY_BASE` / Worker `X_PROXY_BASE`）；搜索需 X-Proxy 侧 Cookie，cosgallery 不保存账号 |

### source（榜单/排序）统一 id
`hot`（热门/推荐）· `latest`（最新）· `daily` `weekly` `monthly`（米游社榜单）· `curated`（精品）· `search`（搜索，需 `keyword`；**五家 provider 均支持**）· `topic`（话题精选，HoYoLAB）· `cos`（Cos 关键词搜索，HoYoLAB）· X 的 `hot` = 上游 `Top`、`latest` = 上游 `Latest`

> 各游戏**只暴露自己支持的 source**，由 `/api/meta` 决定；前端不得硬编码。

> X（Twitter）的媒体不直连 `pbs.twimg.com` / `video.twimg.com`，而是由 X-Proxy 的 `/media/*` 提供直链（带 `ACAO:*`、支持 Range）。`images[].url` / video `url` 可能是 X-Proxy 域名；客户端按普通 https 图片/视频处理即可。媒体基址可用 `COS_X_MEDIA_BASE` / `X_MEDIA_BASE` 单独配置（本地开发可让 API 走 8787、媒体走线上）。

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
                "sources": [{ "id": "hot", "label": "热门" }, { "id": "latest", "label": "最新" }] }]
  }],
  "limits": { "max_count": 500, "default_count": null }
}
```

### 4.3 `GET /api/feed`
查询参数：

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `provider` | str | 否 | `miyoushe` | 数据源 |
| `game` | str | 否 | 该源首款游戏 | 游戏名或别名 |
| `source` | str | 否 | `hot` | source id |
| `keyword` | str | 条件 | `""` | `source=search` 时必填 |
| `keywords` | str | 否 | `""` | 二步筛选关键词（逗号/中文逗号分隔）。服务端拼进上游搜索关键词（如 `cosplay` + `kigurumi` → `cosplay kigurumi`），并在返回前校验本页（全部 AND、匹配标题/正文/tags/作者、去 `#`）；列表/话题来源带 keywords 时改走该源搜索接口并保留游戏/版块过滤；不预取全部分区、不改分页大小/限流 |
| `count` | int | 否 | 省略=全部 | 图片张数；0 视同省略 |
| `cursor` | str | 否 | 无 | 上页 `next_cursor` |
| `refresh` | 0/1 | 否 | 0 | 1=跳过缓存 |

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
    "text": "正文纯文本（供二步筛选匹配；可能为空串）"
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
- `keywords` 回显归一化后的二步筛选关键词（string[]）；`keyword`（搜索词）与 `keywords` 独立、可叠加；`keywords` 参与缓存键（`provider|feed|source|game|keyword|cursor|keywords`）。
- **v1.1 兼容加字段**（旧客户端忽略即可）：`posts[]` 可带 `post_type`（0 图文 / 2 视频）与 `video: {id, cover, width, height} | null`；`images[]` 可带 `video_id`（非 null = 视频封面）与 `post_type`。视频帖上游没有图片，服务端用封面补一张，避免整帖丢失。
- **二步筛选支撑字段（v1.2 兼容加字段）**：`posts[].tags`（该帖标签/话题/hashtag，`string[]`，无则空数组）与 `posts[].text`（正文纯文本，`string`，无则空串）。前端用 title + text + tags + author 对已加载帖子做本地关键词筛选（全部关键词 AND）。

### 4.4 `GET /api/posts/{post_id}`
查询：`provider`（默认 `miyoushe`）、`refresh`（0/1）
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

不存在 → 404 `not_found`。

### 4.5 `GET /api/image?url=<encoded>`
流式透传到实名白名单内图片（`image/*`）。用于客户端无法直连的场景。
- 白名单按 provider 分组；拒绝 非 https / 非白名单 / 带 userinfo / 超 2048 字符 / 非 443 端口。
- `follow_redirects=False`（或逐跳校验，最多 3 跳）。
- 响应：`Cache-Control: public, max-age=86400`。

### 4.6 `GET /api/download?url=<encoded>`
同白名单校验，返回 `Content-Disposition: attachment`，供无 CORS 的源（森空岛 / HoYoLAB）下载。
上限 20 MB。

### 4.7 文档
`GET /api/openapi.json` · `GET /api/docs.md`

## 5. 缓存契约（服务端）
- 键：feed `sha256(provider|feed|source|game|keyword|cursor|keywords)`；帖子 `sha256(provider|post|post_id)`；meta `sha256(meta|api_version|provider_ids|catalog_fingerprint)`（目录指纹由游戏清单/别名/来源生成，目录变化自动换键）
- TTL：feed 600s、post 1800s、meta 600s
- 过期后先返回旧值（`X-Cache: STALE`）并后台刷新（SWR）
- 同键并发 miss 只回源一次
- 上游失败且已有旧值 → 返回旧值 `X-Cache: STALE-ERROR`
- 只缓存 JSON（帖子元数据 + 图片直链），**绝不缓存图片字节**

## 6. 图片域名白名单
| provider | hosts |
|---|---|
| miyoushe | `upload-bbs.miyoushe.com` `upload-bbs.mihoyo.com` `*.miyoushe.com` `*.mihoyo.com` |
| skland | `bbs.hycdn.cn` `*.hycdn.cn` `assets.skland.com` |
| kuro | `prod-alicdn-community.kurobbs.com` `*.kurobbs.com` |
| hoyolab | `upload-os-bbs.hoyolab.com` `*.hoyolab.com` |

> X 的媒体不走 `/api/image` 白名单（X-Proxy 已是图片代理），由浏览器直连 X-Proxy；前端对 provider=`x` 忽略“图片来源=中转”设置。

各源图片 CORS 实测：米游社 `*`、库街区 `*`、森空岛**无**、HoYoLAB**无**（故森空岛 / HoYoLAB 下载走 `/api/download`）。
