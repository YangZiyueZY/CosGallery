# 米游社 Cos 画廊 · HTTP API 文档（v1）

> 面向外部项目接入的完整参考。服务端实现见 `cosgallery/`；机器可读规范见 [`docs/openapi.json`](./openapi.json)（也可访问运行中服务的 `/openapi.json`、`/docs`、`/redoc`）。
>
> 文档版本：v1 · 对应服务版本 1.0.0 · 最后更新 2026-12-07

## 目录

1. [概览](#1-概览)
2. [鉴权与跨域](#2-鉴权与跨域)
3. [通用约定](#3-通用约定)
4. [数据结构](#4-数据结构)
5. [接口参考](#5-接口参考)
6. [接入示例](#6-接入示例)
7. [典型工作流](#7-典型工作流)
8. [错误码与排错](#8-错误码与排错)
9. [版本与兼容性](#9-版本与兼容性)
10. [限制与注意事项](#10-限制与注意事项)

---

## 1. 概览

| 项 | 值 |
| --- | --- |
| 基地址 | `http://<host>:<port>`（默认 `0.0.0.0:8973`，局域网示例 `http://192.168.0.24:8973`） |
| API 前缀 | `/api` |
| 图片归档 | `/media/{rel_path}` |
| 内容类型 | 请求/响应均 `application/json; charset=utf-8`（图片接口为 `image/*` 流） |
| API 版本 | **v1**，响应头 `X-API-Version: 1`，`GET /api/version` 与 `GET /api/meta` 亦可查 |
| 鉴权 | 可选，服务端设置 `COS_API_TOKEN` 后开启（见第 2 节） |
| 时间格式 | 业务时间字段为 ISO 8601 带时区，例如 `2026-12-07T01:42:00+08:00`；帖子/图片的 `created_at` 为**秒级 Unix 时间戳** |
| 失败响应 | `{"detail": 中文说明, "code": 机器可读错误码, "request_id": 追踪 ID}` |
| 请求追踪 | 每个响应带 `X-Request-ID`；调用方可自带该请求头，服务端原样回显 |
| 在线文档 | `/api.html`（**离线可用**的自托管参考页）、`/api/docs.md`（本文档 Markdown 原文）、`/api/openapi.json`、`/openapi.json`；`/docs`（Swagger UI）与 `/redoc` 需联网加载 CDN |

### 接口总览

| 分组 | 方法 | 路径 | 说明 |
| --- | --- | --- | --- |
| 基础 | GET | `/api/health` | 健康检查（免鉴权） |
| 基础 | GET | `/api/version` | 版本信息（免鉴权） |
| 基础 | GET | `/api/meta` | 游戏/来源枚举、原帖模板、配置、是否开启鉴权 |
| 画廊 | GET | `/api/feed` | 帖子与图片列表（游标分页） |
| 帖子 | GET | `/api/posts/{post_id}` | 单帖详情（图文 + 统计 + 原帖地址） |
| 图片 | GET | `/api/image` | 图片流式代理（兜底） |
| 收藏 | GET | `/api/favorites` | 收藏列表（可分页） |
| 收藏 | POST | `/api/favorites` | 新增收藏（按图片 URL 幂等） |
| 收藏 | GET | `/api/favorites/{id}` | 单条收藏 |
| 收藏 | DELETE | `/api/favorites/{id}` | 取消收藏 |
| 下载 | POST | `/api/download` | 创建下载任务（单图或列表） |
| 下载 | GET | `/api/tasks` | 内存中的任务列表（最近 20 条） |
| 下载 | GET | `/api/tasks/{task_id}` | 任务进度 |
| 下载 | GET | `/api/downloads` | 已下载归档（可按游戏过滤、分页） |
| 下载 | GET | `/api/downloads/{id}` | 单条归档 |
| 下载 | DELETE | `/api/downloads/{id}` | 删除归档记录与文件 |
| 定时任务 | GET | `/api/schedules` | 定时任务列表 |
| 定时任务 | POST | `/api/schedules` | 新建定时任务 |
| 定时任务 | GET | `/api/schedules/{id}` | 单个定时任务 |
| 定时任务 | PATCH | `/api/schedules/{id}` | 修改（启停/时间/数量/是否下载） |
| 定时任务 | DELETE | `/api/schedules/{id}` | 删除定时任务 |
| 设置与统计 | GET | `/api/config` | 读取运行参数 |
| 设置与统计 | PUT | `/api/config` | 部分更新运行参数（即时生效） |
| 设置与统计 | GET | `/api/stats` | 计数、归档体积、运行时长 |
| 静态资源 | GET | `/media/{rel_path}` | 访问已下载原图 |

---

## 2. 鉴权与跨域

### 2.1 鉴权（可选）

默认**不鉴权**（本地/内网工具形态）。要让服务暴露到公网或给其他项目调用，建议设置令牌：

```bash
# 启动前导出（不入库，也不会出现在 /api/config 或 /api/meta 的 config 里）
export COS_API_TOKEN=s3cr3t-token
python3 -m cosgallery
```

开启后：

- 除 `/api/health`、`/api/version`、`/docs`、`/redoc`、`/openapi.json` 与静态资源外，所有 `/api/*` 都要求令牌；
- 支持两种请求头（任选其一）：

```http
Authorization: Bearer s3cr3t-token
```
```http
X-API-Key: s3cr3t-token
```

- 失败返回 `401`，响应头带 `WWW-Authenticate: Bearer`：

```json
{"detail": "未提供或提供了错误的 API 令牌", "code": "unauthorized", "request_id": "..."}
```

- `/media/*` 不鉴权（浏览器 `<img>` 无法附加请求头）；文件内容本身来自公开的米游社 CDN。
- 是否开启可从 `GET /api/meta` 的 `auth_required` 字段判断，便于客户端自适应。

### 2.2 跨域（CORS）

默认允许任意来源（`COS_CORS_ORIGINS=*`），方法 `GET/POST/PUT/PATCH/DELETE/OPTIONS/HEAD`，允许任意请求头，暴露 `X-Request-ID`、`X-API-Version`、`Content-Disposition`，预检缓存 600 秒。

收紧来源：

```bash
export COS_CORS_ORIGINS=https://app.example.com,https://admin.example.com
```

错误响应同样带 CORS 头（跨域前端可直接读到错误 JSON）。

---

## 3. 通用约定

### 3.1 错误模型

所有失败响应（包括 404/422）都是 JSON，结构固定：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `detail` | string | 中文说明，**文案与历史版本一致**，可直接展示 |
| `code` | string | 稳定的机器可读错误码，用于程序分支（见 3.2） |
| `request_id` | string \| null | 与响应头 `X-Request-ID` 相同，报障时提供 |

错误码总表见第 8 节。

### 3.2 数量参数 count

- 省略、`null`、`0` = **全部**（不截断）；
- 正整数 = 截断到该数量；
- 负数 = `400 bad_request`（detail 含「必须为正整数」）；
- 非整数 = `422 validation_error`。

### 3.3 游标分页（画廊）

`GET /api/feed` 用上游游标翻页：

1. 首次请求不带 `cursor`，取第一页；
2. 响应里 `next_cursor`（字符串）+ `has_more`（布尔）；
3. 下一页把 `cursor=<next_cursor>` 带上；
4. `has_more=false` 或 `next_cursor=null` 表示到底。

游标是**不透明字符串**（热门的数字、最新的时间戳、搜索的序号），调用方不要解析或自行构造。超过 128 字符的游标返回 `400`。

> 日榜/周榜/月榜与精品是米游社的**一次性榜单**：上游只给 20 帖，`has_more` 恒为 `false`，传 `cursor` 会被忽略。

### 3.4 偏移分页（收藏/归档）

`limit`（1–500）+ `offset`（≥0），响应带 `total`、`limit`、`offset`、`has_more`。收藏接口默认**不传 limit 时返回全部**（保持旧行为）。

### 3.5 缓存与 refresh

| 数据 | 缓存位置 | 默认 TTL | 跳过缓存 |
| --- | --- | --- | --- |
| feed 页（game/kind/keyword/cursor） | 服务端内存 | `cache_ttl`=600s | `refresh=1` |
| 帖子详情（post_id） | 服务端内存 | `cache_ttl` | `refresh=1` |
| 图片字节（`/api/image`） | 无 | `Cache-Control: no-store` | — |
| 归档文件（`/media`） | 无 | 每次读文件 | — |

feed 响应里的 `cached`、`fetched_at` 可判断是否命中；`cache_ttl` 可在 `/api/config` 调整（0 = 关闭缓存）。

### 3.6 图片两种取法

- **直连源站**（推荐，默认）：feed/详情返回的 `url` 直接是 `https://upload-bbs.miyoushe.com/...`，交给浏览器/客户端自己拉，不经过本项目。
- **后端代理**：`GET /api/image?url=<刚才的 url>`，以 64 KiB 分块流式透传，不落盘；仅接受 https 且主机在 `*.miyoushe.com` / `*.mihoyo.com`（含 `upload-bbs.miyoushe.com`、`upload-bbs.mihoyo.com`）白名单内，否则 `400`「不支持的图片地址」。

### 3.7 原帖地址 post_url

所有帖子/图片/收藏/归档记录都尽量带 `post_url`：`https://www.miyoushe.com/<slug>/article/<post_id>`，slug 映射：

| 游戏 | slug | 示例 |
| --- | --- | --- |
| 原神 | `ys` | `https://www.miyoushe.com/ys/article/79870131` |
| 崩坏3 | `bh3` | `https://www.miyoushe.com/bh3/article/80035270` |
| 星穹铁道 | `sr` | `https://www.miyoushe.com/sr/article/80075155` |
| 大别野 | `dby` | `https://www.miyoushe.com/dby/article/80071710` |
| 绝区零 | `zzz` | `https://www.miyoushe.com/zzz/article/79853788` |

拿不到帖子号或游戏未知时为空字符串 `""`（不是 `null`），客户端应据此隐藏入口。

---
## 4. 数据结构

### 4.1 Post（feed 里的帖子）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `post_id` | string | 帖子 ID（数字字符串） |
| `post_url` | string | 米游社原帖地址，可能为 `""` |
| `title` | string | 标题（上游 `subject`） |
| `author` | string | 作者昵称，可能为空 |
| `created_at` | int | 秒级 Unix 时间戳 |
| `cover` | string | 封面图 URL，可能为空 |
| `images` | string[] | 该帖全部配图 URL（https） |

### 4.2 Image（feed 展开后的图片）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `url` | string | 图片地址（源站，https） |
| `post_id` | string | 所属帖子 |
| `post_url` | string | 所属原帖地址 |
| `title` | string | 帖子标题（同一帖多图共享） |
| `author` | string | 作者昵称 |
| `created_at` | int | 帖子发布时间戳 |

### 4.3 PostDetail（`GET /api/posts/{post_id}`）

在 Post 基础上增加：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `game` | string | 游戏名（按论坛 ID 反查），可能为 `""` |
| `forum_id` | int | 米游社论坛 ID |
| `forum_name` | string | 论坛名（如 `COS`） |
| `author_uid` | string | 作者 UID |
| `content` | string | 正文纯文本（从上游富文本 JSON 提取的 `describe`） |
| `image_details` | object[] | `{url, width, height, size, format}`，尺寸/体积来自上游 |
| `topics` | object[] | `{id, name}` 话题标签 |
| `stats` | object | `{views, likes, replies, bookmarks, shares}`，缺失为 `null` |
| `deleted` | bool | 上游标记为已删除 |
| `cached` | bool | 是否命中服务端缓存 |

### 4.4 Favorite

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | int | 收藏 ID |
| `image_url` | string | 图片 URL（唯一键） |
| `post_id` | string \| null | 所属帖子 |
| `post_url` | string | 原帖地址 |
| `title` | string \| null | 标题 |
| `author` | string \| null | 作者 |
| `game` | string \| null | 游戏（调用方传入） |
| `kind` | string \| null | 来源榜单（调用方传入） |
| `created_at` | string | 收藏时间（ISO 8601） |

### 4.5 Task（下载任务）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` / `task_id` | string | 任务 ID（32 位 hex），两者相同 |
| `game` | string | 目标游戏 |
| `kind` | string | 目标来源（单图模式为 `单图`） |
| `count` / `total` | int | 计划下载张数 |
| `status` | string | `queued` / `running` / `done` / `error` |
| `done` / `failed` | int | 成功 / 失败张数 |
| `created_at` | string | 创建时间 |
| `finished_at` | string \| null | 结束时间 |
| `error` | string \| null | 备注（如触及上限说明）或失败原因 |

### 4.6 DownloadRecord（归档）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | int | 记录 ID |
| `game` / `kind` | string | 落盘分类目录 |
| `post_id` | string \| null | 所属帖子 |
| `post_url` | string | 原帖地址 |
| `image_url` | string | 源图 URL |
| `title` / `author` | string \| null | 帖子标题 / 作者 |
| `name` | string | 落盘文件名 |
| `size` | int | 文件字节数 |
| `url` | string | `/media/...` 访问路径 |
| `created_at` | string | 入库时间 |

### 4.7 Schedule（定时任务）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | int | 任务 ID |
| `game` | string | 游戏规范名 |
| `kind` | string | 来源（热门/最新/日榜/周榜/月榜） |
| `time` | string | `HH:MM`（服务器本地时区） |
| `count` | int | 张数，`0` = 全部 |
| `download` | bool | 是否自动下载入库 |
| `enabled` | bool | 是否启用 |
| `last_run` / `last_status` | string \| null | 上次运行时间与结果 |
| `created_at` | string | 创建时间 |

---

## 5. 接口参考

### 5.1 GET /api/health — 健康检查

- **鉴权**：否。不访问上游、不写库。
- **响应**：`200`

```json
{
  "status": "ok",
  "version": "1.0.0",
  "api_version": "1",
  "now": "2026-12-07T01:42:00+08:00",
  "uptime": 1.6
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `status` | string | 固定 `ok` |
| `version` | string | 应用版本 |
| `api_version` | string | API 语义版本（`1`） |
| `now` | string | 服务器当前时间（ISO 8601） |
| `uptime` | number | 进程运行秒数（1 位小数） |

### 5.2 GET /api/version — 版本信息

免鉴权。响应：

```json
{"app": "米游社 Cos 画廊", "version": "1.0.0", "api_version": "1"}
```

### 5.3 GET /api/meta — 能力与配置元信息

建议客户端接入时先调用一次，用于枚举与自适应。无参数。

```json
{
  "app": "米游社 Cos 画廊",
  "version": "1.0.0",
  "api_version": "1",
  "games": ["原神", "崩坏3", "星穹铁道", "大别野", "绝区零"],
  "sources": ["热门", "最新", "日榜", "周榜", "月榜", "精品"],
  "search_source": "搜索",
  "limits": {"max_images": null, "unlimited": true},
  "post_url": {
    "template": "https://www.miyoushe.com/{slug}/article/{post_id}",
    "slugs": {"原神": "ys", "崩坏3": "bh3", "星穹铁道": "sr", "大别野": "dby", "绝区零": "zzz"}
  },
  "auth_required": false,
  "config": {
    "proxy": "http://127.0.0.1:7897",
    "timeout": 20.0,
    "cache_ttl": 600,
    "concurrency": 4,
    "image_mode": "direct",
    "download_dir": "/.../data/downloads"
  }
}
```

> `config.proxy` 会暴露服务端代理地址（不含凭据）；若担心信息泄露，开启 `COS_API_TOKEN` 即可（`/api/meta` 会被保护）。
### 5.4 GET /api/feed — 帖子/图片列表

| 查询参数 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `game` | string | 否 | `原神` | 游戏名或别名（见下） |
| `kind` | string | 否 | `热门` | `热门/最新/日榜/周榜/月榜/精品/搜索` |
| `count` | int | 否 | 全部 | 本页图片张数；`0` 或省略 = 全部 |
| `keyword` | string | 视情况 | `""` | `kind=搜索` 时必填，否则 `400`「请指定搜索内容」 |
| `cursor` | string | 否 | 第一页 | 上一页的 `next_cursor` |
| `refresh` | int | 否 | `0` | `1` = 跳过服务端缓存 |

游戏别名（大小写不敏感）：原神（`OP`/`欧泡`/`原`/`圆`）、崩坏3（`崩崩崩`/`崩坏三`/`崩三`/`崩坏3rd`）、星穹铁道（`星穹`/`崩铁`/`铁道`/`星铁`）、大别野（`DBY`）、绝区零（`绝零`/`绝区`/`0`）。

```bash
curl 'http://127.0.0.1:8973/api/feed?game=原神&kind=热门&count=12'
curl 'http://127.0.0.1:8973/api/feed?game=原神&kind=搜索&keyword=甘雨&cursor=2'
```

响应（截断示例）：

```json
{
  "game": "原神",
  "kind": "热门",
  "keyword": "",
  "count": 12,
  "cursor": null,
  "next_cursor": "2",
  "has_more": true,
  "fetched_at": "2026-12-07T01:42:11+08:00",
  "cached": false,
  "posts": [
    {
      "post_id": "79870131",
      "post_url": "https://www.miyoushe.com/ys/article/79870131",
      "title": "业余选手cos 不喜轻喷",
      "author": "喜欢芸朵儿嘛",
      "created_at": 1796068221,
      "cover": "https://upload-bbs.miyoushe.com/upload/...jpg",
      "images": ["https://upload-bbs.miyoushe.com/upload/...jpg"]
    }
  ],
  "images": [
    {
      "url": "https://upload-bbs.miyoushe.com/upload/...jpg",
      "post_id": "79870131",
      "post_url": "https://www.miyoushe.com/ys/article/79870131",
      "title": "业余选手cos 不喜轻喷",
      "author": "喜欢芸朵儿嘛",
      "created_at": 1796068221
    }
  ]
}
```

| 响应字段 | 类型 | 说明 |
| --- | --- | --- |
| `game` / `kind` / `keyword` | string | 规范化后的请求参数回显 |
| `count` | int \| null | 生效的张数限制（`null` = 全部） |
| `cursor` | string \| null | 本次请求使用的游标 |
| `next_cursor` | string \| null | 下一页游标 |
| `has_more` | bool | 是否还有下一页 |
| `fetched_at` | string | 该页数据抓取时间 |
| `cached` | bool | 是否命中服务端缓存 |
| `posts[]` | Post[] | 帖子列表（原始粒度） |
| `images[]` | Image[] | 展开后的图片列表（按 URL 去重，按 `count` 截断） |

| 状态 | code | 触发条件 |
| --- | --- | --- |
| 400 | `bad_request` | 游戏/来源不支持、`count` 为负、游标超长、搜索缺关键词、精品不支持该游戏 |
| 422 | `validation_error` | 参数类型错误（如 `count=abc`） |
| 502 | `upstream_error` | 米游社接口失败；精品接口固定「精品接口暂不可用」 |

### 5.5 GET /api/posts/{post_id} — 单帖详情

| 参数 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `post_id` | path | string | 是 | 数字帖子 ID |
| `refresh` | query | int | 否 | `1` = 跳过详情缓存（默认 0） |

```bash
curl 'http://127.0.0.1:8973/api/posts/79870131'
```

```json
{
  "post_id": "79870131",
  "post_url": "https://www.miyoushe.com/ys/article/79870131",
  "game": "原神",
  "forum_id": 49,
  "forum_name": "COS",
  "title": "业余选手cos 不喜轻喷",
  "author": "喜欢芸朵儿嘛",
  "author_uid": "297722976",
  "created_at": 1796068221,
  "content": "雷电将军发型自己搞的 不是专业的 ...",
  "cover": "https://upload-bbs.miyoushe.com/upload/...jpg",
  "images": ["https://upload-bbs.miyoushe.com/upload/...jpg"],
  "image_details": [
    {"url": "https://upload-bbs.miyoushe.com/upload/...jpg", "width": 1834, "height": 3260, "size": 4963136, "format": "jpg"}
  ],
  "topics": [{"id": 324, "name": "米游姬低成本COS"}, {"id": 554, "name": "试妆"}],
  "stats": {"views": 231796, "likes": 20226, "replies": 865, "bookmarks": 3629, "shares": 600},
  "deleted": false,
  "cached": false
}
```

| 状态 | code | 触发条件 |
| --- | --- | --- |
| 400 | `bad_request` | `post_id` 不是纯数字 |
| 404 | `not_found` | 帖子不存在或已删除（detail「帖子不存在或已删除」） |
| 502 | `upstream_error` | 米游社接口失败 |

### 5.6 GET /api/image — 图片流式代理

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `url` | string | 是 | 必须 https，且主机在米游社白名单内 |

```bash
curl -o out.jpg 'http://127.0.0.1:8973/api/image?url=https%3A%2F%2Fupload-bbs.miyoushe.com%2Fupload%2F...jpg'
```

- 成功：`200`，`Content-Type` 取上游，64 KiB 分块流式输出，`Cache-Control: no-store`；
- `400`「不支持的图片地址」：非 https 或主机不在白名单（`upload-bbs.miyoushe.com`、`upload-bbs.mihoyo.com`、`*.miyoushe.com`、`*.mihoyo.com`）；
- `502`：上游图片拉取失败（detail「图片拉取失败，请稍后重试」）。
### 5.7 收藏

#### GET /api/favorites

| 参数 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `limit` | int | 否 | 全部 | 1–500 |
| `offset` | int | 否 | 0 | ≥0 |

```bash
curl 'http://127.0.0.1:8973/api/favorites?limit=20&offset=0'
```

```json
{
  "items": [
    {
      "id": 8,
      "image_url": "https://upload-bbs.miyoushe.com/upload/...jpg",
      "post_id": "79870131",
      "post_url": "https://www.miyoushe.com/ys/article/79870131",
      "title": "业余选手cos 不喜轻喷",
      "author": "喜欢芸朵儿嘛",
      "game": "原神",
      "kind": "热门",
      "created_at": "2026-12-07T01:09:23+08:00"
    }
  ],
  "total": 1,
  "limit": 20,
  "offset": 0,
  "has_more": false
}
```

#### POST /api/favorites — 新增收藏（幂等）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `image_url` | string | 是 | 图片地址，按该字段去重 |
| `post_id` | string | 否 | 帖子 ID（用于生成 `post_url`） |
| `title` / `author` | string | 否 | 冗余展示信息 |
| `game` / `kind` | string | 否 | 来源信息 |

```bash
curl -X POST http://127.0.0.1:8973/api/favorites \
  -H 'Content-Type: application/json' \
  -d '{"image_url":"https://upload-bbs.miyoushe.com/upload/...jpg","post_id":"79870131","title":"业余选手cos 不喜轻喷","author":"喜欢芸朵儿嘛","game":"原神","kind":"热门"}'
```

- 新建：`201`，返回 Favorite 对象；
- 已存在：`200`，返回已有记录（不重复插入）；
- `image_url` 空白：`400`「图片地址不能为空」；类型错误：`422`。

#### GET /api/favorites/{favorite_id}

返回单条 Favorite；不存在 `404 not_found`「收藏不存在」。

#### DELETE /api/favorites/{favorite_id}

成功 `204`（无响应体）；不存在 `404`「收藏不存在」。

### 5.8 下载

#### POST /api/download — 创建下载任务

两种模式，二选一。

**A. 单图模式**（带 `image_url`）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `image_url` | string | 是 | 米游社 https 图片地址 |
| `game` | string | 否 | 落盘分类目录；默认 `其他` |
| `kind` | string | 否 | 默认 `单图` |
| `post_id` / `title` / `author` | string | 否 | 归档元数据 |

**B. 列表模式**（不带 `image_url`）

| 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `game` | string | 是 | — | 不支持则 `400` |
| `kind` | string | 否 | `热门` | 来源 |
| `keyword` | string | 视情况 | `""` | `kind=搜索` 必填 |
| `count` | int | 否 | 全部 | 张数；`0` 或省略 = 翻到上游结束 |
| `random` | bool | 否 | `false` | 收集后随机打乱顺序 |

```bash
curl -X POST http://127.0.0.1:8973/api/download \
  -H 'Content-Type: application/json' \
  -d '{"game":"原神","kind":"热门","count":6,"random":false}'
```

响应：`202`，Task 对象（`task_id` 与 `id` 相同）：

```json
{
  "id": "9f2c...",
  "task_id": "9f2c...",
  "game": "原神",
  "kind": "热门",
  "count": 6,
  "total": 6,
  "status": "queued",
  "done": 0,
  "failed": 0,
  "created_at": "2026-12-07T01:42:11+08:00",
  "finished_at": null,
  "error": null
}
```

安全上限：列表模式跨页抓取最多 **10 页 / 1000 张**；触顶时 `error` 字段会写明「已到达跨页抓取上限…」。超过 1000 的 `count` 会提示「数量超过上限，仅下载前 1000 张」。

错误：`400`（缺游戏、游戏不支持、来源不支持、搜索缺关键词、没有找到相关图片、图片地址非法）、`422`（字段类型错误）、`502`（上游失败）。

#### GET /api/tasks / GET /api/tasks/{task_id}

`/api/tasks` 返回 `{"items": [Task, ...]}`（内存中最近 20 条，**服务重启后清空**）；单条不存在返回 `404`「任务不存在」。

轮询：`status` 变为 `done` 或 `error` 即结束（`done` 且 `failed=0` 表示全部成功）。

#### GET /api/downloads — 归档列表

| 参数 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `game` | string | 否 | 全部 | 按游戏过滤（支持别名） |
| `limit` | int | 否 | 100 | 1–500 |
| `offset` | int | 否 | 0 | ≥0 |

响应：`{"items": [DownloadRecord...], "total": n, "limit": 100, "offset": 0}`。

```bash
curl 'http://127.0.0.1:8973/api/downloads?game=原神&limit=50'
```

#### GET /api/downloads/{id} / DELETE /api/downloads/{id}

单条：返回 DownloadRecord，不存在 `404`「下载记录不存在」。
删除：`204`，同时删除磁盘文件（文件缺失不报错）。

### 5.9 定时任务

#### GET /api/schedules

```json
{"items": [{"id": 1, "game": "原神", "kind": "热门", "time": "09:30", "count": 6, "download": true, "enabled": true, "last_run": null, "last_status": null, "created_at": "2026-12-07T01:40:00+08:00"}]}
```

#### POST /api/schedules

| 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `game` | string | 是 | — | 不支持则 `400` |
| `kind` | string | 是 | — | 仅 `热门/最新/日榜/周榜/月榜`（精品/搜索不允许） |
| `time` | string | 是 | — | `HH:MM`（00:00–23:59，服务器本地时区） |
| `count` | int | 否 | 全部 | `0` = 全部 |
| `download` | bool | 否 | `true` | 是否自动下载入库 |
| `enabled` | bool | 否 | `true` | 是否启用 |

```bash
curl -X POST http://127.0.0.1:8973/api/schedules \
  -H 'Content-Type: application/json' \
  -d '{"game":"原神","kind":"热门","time":"09:30","count":6,"download":true}'
```

成功 `201`，返回 Schedule。错误：`400`（游戏/来源/时间格式不合法）。

#### GET /api/schedules/{id} / PATCH /api/schedules/{id} / DELETE /api/schedules/{id}

- `PATCH` 只接受 `enabled`、`time`、`count`、`download`（游戏与来源不可改，需删了重建）；返回更新后的 Schedule；
- `DELETE` 返回 `204`；不存在 `404`「定时任务不存在」；
- 调度器每 25 秒检查一次，命中 `HH:MM` 且同一分钟内未跑过即触发。

### 5.10 设置与统计

#### GET /api/config

```json
{"proxy": "http://127.0.0.1:7897", "timeout": 20.0, "cache_ttl": 600, "concurrency": 4, "image_mode": "direct", "download_dir": "/.../data/downloads"}
```

#### PUT /api/config

部分更新，字段全可选（传 `null` 表示保持不变）：

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `proxy` | string | 空串 = 直连 |
| `timeout` | number | > 0（秒） |
| `cache_ttl` | int | 0–86400（秒） |
| `concurrency` | int | 1–16 |
| `image_mode` | string | `direct` 或 `proxy` |

```bash
curl -X PUT http://127.0.0.1:8973/api/config \
  -H 'Content-Type: application/json' \
  -d '{"image_mode":"proxy","cache_ttl":120}'
```

返回更新后的完整配置。保存即生效（重建上游客户端），无需重启。**这是高权限接口**，公网部署请开启 `COS_API_TOKEN`。

#### GET /api/stats

```json
{"favorites": 12, "downloads": 340, "schedules": 3, "download_bytes": 1234567, "uptime": 86400.5}
```

### 5.11 GET /media/{rel_path} — 已下载原图

- 路径相对 `data/downloads`，如 `/media/原神/热门/abc123.jpg`（中文自动编码）；
- `200`：文件流，`Content-Disposition: inline`，`Content-Type` 按扩展名；
- `404`「文件不存在」：文件缺失或路径越界（`..` 等）。

---
## 6. 接入示例

### 6.1 curl

```bash
BASE=http://127.0.0.1:8973
# 元信息
curl "$BASE/api/meta"
# 一页热门（12 张）
curl "$BASE/api/feed?game=原神&kind=热门&count=12"
# 单帖详情
curl "$BASE/api/posts/79870131"
# 收藏一张
curl -X POST "$BASE/api/favorites" -H 'Content-Type: application/json' \
  -d '{"image_url":"https://upload-bbs.miyoushe.com/upload/...jpg","post_id":"79870131","game":"原神","kind":"热门"}'
```

### 6.2 Python（httpx，带鉴权与翻页）

```python
import httpx

BASE = "http://192.168.0.24:8973"
HEADERS = {"Authorization": "Bearer s3cr3t-token"}  # 未开启鉴权可省略

def iter_images(game="原神", kind="热门", max_pages=5):
    """逐页拉取，产出展开后的图片对象。"""
    cursor = None
    with httpx.Client(base_url=BASE, headers=HEADERS, timeout=30) as client:
        for _ in range(max_pages):
            params = {"game": game, "kind": kind}
            if cursor:
                params["cursor"] = cursor
            resp = client.get("/api/feed", params=params)
            if resp.status_code != 200:
                body = resp.json()
                raise RuntimeError(body["code"] + ": " + body["detail"] + " (" + body["request_id"] + ")")
            data = resp.json()
            yield from data["images"]
            if not data["has_more"] or not data["next_cursor"]:
                break
            cursor = data["next_cursor"]

for img in iter_images():
    print(img["post_id"], img["url"])
```

### 6.3 Python（下载 + 轮询任务）

```python
import time
import httpx

BASE = "http://192.168.0.24:8973"

with httpx.Client(base_url=BASE, timeout=30) as client:
    task = client.post("/api/download", json={"game": "原神", "kind": "热门", "count": 6}).json()
    task_id = task["task_id"]
    while True:
        info = client.get("/api/tasks/" + task_id).json()
        print(info["status"], info["done"], "/", info["total"])
        if info["status"] in {"done", "error"}:
            break
        time.sleep(0.5)

    archive = client.get("/api/downloads", params={"limit": 10}).json()
    for item in archive["items"]:
        print(item["name"], item["size"], item["url"])   # url 是 /media/... 相对路径
        print("直接访问：", BASE + item["url"])
```

### 6.4 Node / 浏览器

```js
const BASE = "http://192.168.0.24:8973";
const headers = { Authorization: "Bearer s3cr3t-token" }; // 可选

const res = await fetch(BASE + "/api/feed?game=原神&kind=热门&count=12", { headers });
if (!res.ok) {
  const err = await res.json();          // { detail, code, request_id }
  throw new Error(err.code + ": " + err.detail);
}
const data = await res.json();
console.log(data.images.length, data.next_cursor, data.has_more);

// 渲染图片：直连源站即可（img 不受 CORS 限制）
for (const img of data.images) {
  document.body.insertAdjacentHTML("beforeend", '<img src="' + img.url + '" loading="lazy">');
}
```

> 浏览器端注意：`fetch` 需要 CORS，本项目默认允许任意来源；`<img>` 直连 CDN 不需要 CORS。

### 6.5 只要随机 N 张图的极简接入

```bash
curl "$BASE/api/feed?game=星穹铁道&kind=最新&count=20" \
  | jq '.images | .[:5] | .[].url'
```

---

## 7. 典型工作流

### 7.1 全量（翻到底）

`/api/feed` 带 `cursor` 循环，直到 `has_more=false`。注意热门/最新/搜索才可翻页；榜单类只有 20 帖。

### 7.2 增量刷新

服务端默认缓存 600 秒。外部项目若需拿最新数据：

- 轮询间隔建议 ≥ `cache_ttl`；
- 需要立刻刷新时带 `refresh=1`；
- 用响应里的 `fetched_at` 判断数据新鲜度，用 `cached` 区分实时/缓存。

### 7.3 收藏同步

`POST /api/favorites` 按 `image_url` 幂等，可安全重试；同步状态以 `GET /api/favorites?limit=500` 为准（`total` 判断总数，`has_more` 判断是否还有）。

### 7.4 下载归档

1. `POST /api/download`（单图或列表）→ 拿 `task_id`；
2. 轮询 `GET /api/tasks/{task_id}` 直到 `done`/`error`；
3. `GET /api/downloads` 拿归档与 `url`（`/media/...`），自行拼接基地址访问。

> 任务列表在内存（最近 20 条），**服务重启后丢失**；归档在 SQLite，永久保留。

### 7.5 定时抓取

`POST /api/schedules` 建任务（服务器本地时区），到点自动抓取并可选下载。外部项目更适合用自己的调度器 + `/api/feed?refresh=1`，避免依赖本服务的进程存活。

---

## 8. 错误码与排错

| HTTP | code | 含义 | 典型触发 | 处理建议 |
| --- | --- | --- | --- | --- |
| 400 | `bad_request` | 请求参数/业务校验失败 | 游戏不支持、来源不支持、`count` 负数、游标超长、搜索缺关键词、图片地址非法、帖子 ID 非数字、缺游戏 | 修正参数；看 `detail` |
| 401 | `unauthorized` | 缺少/错误令牌 | 服务端设了 `COS_API_TOKEN` 但请求没带 | 带 `Authorization: Bearer` 或 `X-API-Key` |
| 404 | `not_found` | 资源不存在 | 路径拼错、收藏/归档/任务/帖子不存在 | 核对 ID 与路径 |
| 405 | `method_not_allowed` | 方法不对 | 对只读接口 POST | 换正确方法 |
| 422 | `validation_error` | 参数类型/格式校验失败 | `count=abc`、请求体字段类型错 | 按第 5 节参数表修正 |
| 500 | `internal_error` | 服务端未预期异常 | 磁盘/数据库故障等 | 带 `request_id` 反馈 |
| 502 | `upstream_error` | 上游（米游社）失败 | 接口超时/返回异常、精品接口已下线、图片拉取失败 | 退避重试；检查 `/api/config.proxy` 与网络 |

预留（当前不主动返回）：`403 forbidden`、`409 conflict`、`429 rate_limited`。

**排错三板斧**：`GET /api/health` → `GET /api/meta`（看 `auth_required`、`image_mode`）→ 带上失败的 `request_id` 查服务端日志。

---

## 9. 版本与兼容性

- **路径不变**：v1 所有接口保持在 `/api/*`；不兼容变更将并行提供 `/api/v2/*`，不会就地改变 v1 语义。
- **版本标识**：响应头 `X-API-Version: 1`，`/api/version` 与 `/api/meta.api_version` 可读。
- **兼容承诺**：已有路径、参数含义、`detail` 文案、既有响应字段均保持不变；新增只做**加法**（新字段、新接口、新响应头）。
- **相对上一版（纯内容画廊阶段）的增量**：
  1. 错误体新增 `code`、`request_id`（`detail` 文案未变）；
  2. 所有响应新增 `X-Request-ID`、`X-API-Version` 头；
  3. 新增 `GET /api/version`、`GET /api/posts/{post_id}`、`GET /api/favorites/{id}`、`GET /api/downloads/{id}`、`GET /api/schedules/{id}`；
  4. `GET /api/favorites` 新增可选 `limit`/`offset` 与 `total`/`limit`/`offset`/`has_more` 字段（不传时行为与旧版一致：返回全部）；
  5. `GET /api/health` 新增 `api_version`、`uptime`；`GET /api/meta` 新增 `api_version`、`auth_required`、`post_url`；
  6. 新增可选鉴权（`COS_API_TOKEN`）与 CORS（`COS_CORS_ORIGINS`），默认关闭/全开，旧调用方无需改动；
  7. 所有接口补充 OpenAPI 摘要与错误声明，`/docs` 可读。
- **弃用流程**（未来）：先加 `Deprecation` 响应头与文档标注，至少保留一个大版本；`/api/v2` 与 v1 并行至少一个版本周期。

---

## 10. 限制与注意事项

1. **单进程状态**：feed/详情缓存、下载任务列表、定时调度都在进程内存。多副本部署会各自为政；建议**单实例**运行。
2. **无内置限流**：上游是米游社公开接口，务必自带退避与并发上限（服务端 `concurrency` 默认 4）。高频调用建议保持 `cache_ttl` 默认 600s。
3. **上游合规**：返回内容版权归米游社及原作者；请勿用于商业分发，保留 `post_url` 以便溯源。
4. **图片不落盘**：`/api/image` 是流式透传；只有 `POST /api/download` 才写盘到 `data/downloads`。
5. **任务列表易失**：`/api/tasks` 仅内存（最近 20 条），重启即清空；归档与收藏在 SQLite 持久化。
6. **鉴权只覆盖 /api**：`/media/*` 与静态资源不鉴权（`<img>` 场景）；公网暴露时如需保护图片，请在前面加反向代理/网关鉴权。
7. **时区**：定时任务按**服务器本地时区**解释 `time`；容器部署请显式设置 `TZ`。
8. **配置接口高危**：`PUT /api/config` 可改代理与图片模式，公网部署务必开启令牌。

---

## 附：文档与规范入口

| 入口 | 说明 | 是否需联网 |
| --- | --- | --- |
| `GET /api.html` | 自托管 API 参考页（从 `/openapi.json` 现渲染，无需 CDN） | 否 |
| `GET /api/docs.md` | 本 Markdown 文档的原文（`text/markdown`），可镜像到内部知识库 | 否 |
| `GET /api/openapi.json` | OpenAPI 3 规范（与根路径同源，便于反代到 `/api` 前缀的场景） | 否 |
| `GET /openapi.json` | 同上（根路径） | 否 |
| `GET /docs` | Swagger UI（交互式调试） | 是（jsdelivr CDN） |
| `GET /redoc` | ReDoc（阅读模式） | 是（CDN） |
| [`docs/openapi.json`](./openapi.json) | 仓库内规范快照，可直接喂给代码生成器 | — |
