# SPEC · Cos 画廊（历史档案规范 — 已归档，非现行契约）

> **⚠️ 历史文档声明（2026-12-30 更新）**：本文件描述的是脱离 NoneBot 后的第一版方案（原生 HTML/JS、下载队列、定时任务、`PUT /api/config` 等），这些功能与形态**均已废弃或重构**。本文件现仅作历史背景与设计沿革参考，**不再作为现行契约**。
>
> - 现行 API 唯一真源：[docs/API-CONTRACT.md](docs/API-CONTRACT.md)
> - 现行接口说明文档：[docs/API.md](docs/API.md)（FastAPI 与 Worker 的 `/api/docs.md` 均返回此文件）
> - 现行前端实现：Vue 3 + Pinia + Vue Router（`frontend/`），生产由 Cloudflare Worker `[assets]` 托管 `frontend/dist`
> - UI 视觉规范已升级为「Cos 写真展廊」双主题（白日写真 / 夜间展廊，胭脂绯红 + 奶油纸白 + 暗房墨，允许圆角与柔和阴影），详见 §7 修订说明。

---

## 附：现行 UI 设计规范摘要（2026-12-30 修订，覆盖下文旧 §7）

- 主题：「白日写真」（默认亮色，奶油暖白 `#F5F1EA` + 胭脂绯红 `#B52B36`）与「夜间展廊」（暗色 `#121013` + 胭脂 `#E05260`）双主题，可在顶栏一键切换并持久化。
- 圆角与阴影：相纸微圆角（卡片 14px、媒体 10px、胶囊 999px）+ 柔和漫射阴影，取代旧的 0–2px 直角档案台账风；仍禁止廉价紫蓝霓虹渐变、玻璃堆砌与 emoji 图标。
- 字体：禁外链字体（可用本地系统衬线/黑体与等宽字体栈），正文/作者信息 ≥12px、标签 ≥11px，文字对比度 ≥4.5:1（WCAG AA）。
- 布局红线（自动化测试依赖）：`.app > .masthead + .scroll-area` 定身壳层、灯箱打开 `.scroll-area.is-locked`、`#feedGrid` 桌面 ≥2 列且相邻帖子同行、每张图片仍是一个独立 `.photo-card`（首图大画幅 + 其余缩略排）、保留文档约定的 ID/class/data-* 属性与抽屉 3 个 `.dnav`。

---

# 以下为历史版本内容（只读归档，请勿作为实现依据）

# SPEC · 米游社 Cos 画廊（旧版原生 HTML/JS 方案）

> ~~本文件是各子代理共同遵守的唯一契约。凡与本文冲突的实现一律以本文为准~~（已作废，见上方现行契约指引）。

## 0. 目标

把原 NoneBot2 插件 `nonebot-plugin-genshin-cos` 重构为**完全独立**的 Web 应用：

- 后端：FastAPI + httpx + SQLite（标准库 sqlite3，走线程池），**不依赖 NoneBot / OneBot / APScheduler / Alconna / LocalStore**。
- 前端：原生 HTML/CSS/JS 单页应用，无框架、无 CDN、无构建步骤，由后端直接托管。
- 保留原插件的核心能力：热门/最新/日榜/周榜/月榜/精品/搜索 的米游社 cos 图获取；新增 WebUI 画廊、收藏、下载管理、定时抓取（替代 QQ 每日推送）、设置。

## 1. 目录与所有权（互不越界）

```
.
├── pyproject.toml          # 主控
├── SPEC.md                 # 主控
├── README.md               # 主控
├── .gitignore              # 主控
├── cosgallery/             # 后端代理（backend）独占
│   ├── __init__.py         # __version__ = "1.0.0"
│   ├── __main__.py         # python -m cosgallery 入口
│   ├── app.py              # create_app() + FastAPI 路由装配 + 静态托管
│   ├── config.py           # Settings 读写 data/config.json + env 覆盖
│   ├── client.py           # HoyoClient（米游社接口 + 图片下载）
│   ├── db.py               # SQLite（favorites / downloads / schedules）
│   ├── services.py         # feed 缓存、图片缓存代理、下载任务、定时器
│   └── routes.py           # /api/* 与 /media/* 路由实现
├── web/                    # 前端代理（frontend）独占
│   ├── index.html
│   ├── style.css
│   ├── app.js
│   └── favicon.svg
├── tests/                  # QA 代理独占
│   ├── conftest.py
│   └── test_*.py
└── data/                   # 运行时生成，已被 .gitignore 忽略
```

**硬性边界**：backend 不得创建/修改 `web/`、`tests/`、`README.md`；frontend 不得创建/修改 `cosgallery/`、`tests/`；QA 只写 `tests/`，发现后端/前端缺陷写入报告交给主控，不直接改其文件。

## 2. 运行方式

- `python -m cosgallery` 启动，默认 `0.0.0.0:8973`（监听局域网，方便手机/同网设备访问）。
- 支持 `python -m cosgallery --host H --port P`，以及环境变量 `COS_HOST` / `COS_PORT`。
- 浏览器访问 `http://<host>:8973/`，前端资源路径为站点根：`/app.js`、`/style.css`、`/favicon.svg`。
- 开发时允许 `uvicorn cosgallery.app:app`（app 模块级实例）。

## 3. 配置

首次启动生成 `data/config.json`（原子写入；目录不存在自动创建）：

```json
{
  "host": "0.0.0.0",
  "port": 8973,
  "proxy": "http://127.0.0.1:7897",
  "timeout": 20.0,
  "cache_ttl": 600,
  "concurrency": 4,
  "image_mode": "direct",
  "download_dir": "data/downloads"
}
```

- 环境变量覆盖：`COS_HOST`、`COS_PORT`、`COS_PROXY`、`COS_TIMEOUT`、`COS_CACHE_TTL`、`COS_CONCURRENCY`、`COS_IMAGE_MODE`、`COS_DOWNLOAD_DIR`。
- `proxy` 为空字符串 = 直连；默认走用户本机 `127.0.0.1:7897`。
- `download_dir` 相对路径以**进程工作目录**为基准（启动目录），绝对路径原样使用。
- **不再有图片数量上限**：移除 `max_images`；feed/download 的 `count` 省略即取全部上游可见图片。
- `timeout` >0，默认 20；`cache_ttl` 0–86400，默认 600（仅缓存榜单元数据，不缓存图片）；`concurrency` 1–16，默认 4。
- `image_mode`：`direct`（默认，前端直接用米游社 CDN 源站 URL 显示）或 `proxy`（经后端流式代理显示，仅作为被墙/防盗链兜底）；两种模式都不落盘。

## 4. 领域常量

游戏（与上游一致）：

| 游戏 | gids | forum_id | 额外别名（可接受） |
| --- | --- | --- | --- |
| 原神 | 2 | 49 | OP、欧泡、原、圆 |
| 崩坏3 | 1 | 4 | 崩崩崩、崩坏三、崩三、崩坏3rd |
| 大别野 | 5 | 47 | DBY |
| 星穹铁道 | 6 | 62 | 星穹、崩铁、铁道、星铁 |
| 绝区零 | 8 | 65 | 绝零、绝区、0 |

来源：`热门`、`最新`、`日榜`、`周榜`、`月榜`、`精品`、`搜索`。
- `精品` 不支持原神、星穹铁道 → 400。
- 精品上游接口 `forumGoodPostFullList` 目前固定 404，需返回 502 且文案含「精品接口暂不可用」；UI 保留 tab 并展示该错误。
- `搜索` 必须提供非空 `keyword` → 否则 400「请指定搜索内容」。

上游（`https://bbs-api.mihoyo.com/post/wapi/`）：
- 热门：`getForumPostList?forum_id=..&page_size=50&is_hot=true`
- 最新：`getForumPostList?forum_id=..&page_size=50&sort_type=1`
- 日/周/月榜：`getImagePostList?forum_id=..&page_size=50&gids=..&type=1|2|3`
- 搜索：`searchPosts?forum_id=..&size=50&gids=..&keyword=..`
- 精品：`forumGoodPostFullList?forum_id=..&page_size=50&gids=..`
- 请求头：`User-Agent: Mozilla/5.0`，`Referer: https://bbs.mihoyo.com/`；返回 `{"retcode":0,...}` 才视为成功；列表项形如 `{"post": {...}, "user": {...}}`。
- 字段映射：`post_id`（str）、`subject`（标题）、`images`（图片 URL 列表）、`cover`、`created_at`（秒级时间戳）、`user.nickname`（作者）。

## 5. 数据集与存储

### 5.1 SQLite `data/app.db`

```sql
favorites(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  image_url TEXT NOT NULL UNIQUE,
  post_id TEXT, title TEXT, author TEXT,
  game TEXT, kind TEXT,
  created_at TEXT NOT NULL
)
downloads(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  image_url TEXT NOT NULL,
  post_id TEXT, title TEXT, author TEXT,
  game TEXT, kind TEXT,
  filename TEXT NOT NULL, rel_path TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(image_url, game, kind)
)
schedules(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game TEXT NOT NULL, kind TEXT NOT NULL,
  time TEXT NOT NULL,            -- "HH:MM"，服务器本地时区
  count INTEGER NOT NULL,
  download INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run TEXT, last_status TEXT,
  created_at TEXT NOT NULL
)
```

时间统一 ISO8601 秒级、本地时区 offset（例 `2026-12-06T11:20:00+08:00`）。

### 5.2 文件布局

- **图片不做磁盘缓存**（v2 起）：仅在用户点“下载”时落盘，展示时直连源站或流式透传。
- 下载：`<download_dir>/<game>/<kind>/<sha256(url) 前 40 位>.<ext>`，`downloads.rel_path` 存相对 `download_dir` 的 POSIX 路径，如 `原神/热门/ab12...jpg`。
- 落盘使用临时文件 `.part` + 原子 rename；64 KiB 分块流式写，失败清理。
- 已存在且大小 >0 的目标文件直接跳过。旧版 `data/cache` 目录保留在原处（不再读写，可手动删除）。

## 6. HTTP API（前缀 `/api`，JSON；错误统一 `{"detail": "中文说明"}`）

### 6.1 基础

`GET /api/health` → `{"status":"ok","version":"1.0.0","now":"<ISO>"}`

`GET /api/meta` →
```json
{
  "app": "米游社 Cos 画廊",
  "version": "1.0.0",
  "games": ["原神","崩坏3","星穹铁道","大别野","绝区零"],
  "sources": ["热门","最新","日榜","周榜","月榜","精品"],
  "search_source": "搜索",
  "limits": {"max_images": null, "unlimited": true},
  "config": {
    "proxy": "http://127.0.0.1:7897",
    "timeout": 20.0,
    "cache_ttl": 600,
    "concurrency": 4,
    "image_mode": "direct",
    "download_dir": "<绝对路径>"
  }
}
```

### 6.2 画廊 feed

`GET /api/feed?game=原神&kind=热门&count=20&keyword=&refresh=0`

- `game`：支持第 4 节别名，大小写不敏感；非法 → 400「暂不支持该游戏…」。
- `kind`：七种之一；非法 → 400「不支持的榜单类型」。
- `count`：可选，正整数；**省略（或 0）表示返回本页全部图片，不设上限、不 clamp**。上游单页返回多少就多少（约 19–20 帖、数十张图）。
- **`cursor`**：可选字符串，上一页响应里的 `next_cursor`；省略 = 第一页。用于**无限翻页**。
- `refresh=1` 跳过 feed 缓存。
- **上游翻页实测**：热门/最新/搜索支持 `last_id` 游标（热门从 "2" 递增、最新是时间戳、搜索从 "2" 递增，`is_last=false` 表示还有更多）；**日/周/月榜是一次性榜单，上游 `is_last=true`，固定 20 帖封顶**；精品接口 404。因此分页只对 热门/最新/搜索 生效，榜单返回 `has_more=false`。
- feed 缓存：按 `(game, kind, keyword, cursor)` 缓存**原始 posts 与游标**（TTL = cache_ttl），最多保留 200 条；`cached` 表示本次是否命中缓存。
- 200 响应（新增 `cursor` / `next_cursor` / `has_more`）：

```json
{
  "game": "原神",
  "kind": "热门",
  "keyword": "",
  "count": null,
  "cursor": null,
  "next_cursor": "2",
  "has_more": true,
  "fetched_at": "2026-12-06T11:20:00+08:00",
  "cached": false,
  "posts": [
    {
      "post_id": "79870131",
      "title": "业余选手cos 不喜轻喷",
      "author": "喜欢芸朵儿嘛",
      "created_at": 1796068221,
      "cover": "https://upload-bbs.miyoushe.com/...jpg",
      "images": ["https://upload-bbs.miyoushe.com/...jpg"]
    }
  ],
  "images": [
    {
      "url": "https://upload-bbs.miyoushe.com/...jpg",
      "post_id": "79870131",
      "title": "业余选手cos 不喜轻喷",
      "author": "喜欢芸朵儿嘛",
      "created_at": 1796068221
    }
  ]
}
```

- `images` 为按帖子顺序展开、按 URL 去重后的本页图片（给了 `count` 才截取），是前端渲染主数据；`posts` 供详情/计数。
- `next_cursor` 为下一页游标（字符串原样透传；无更多则为 `null`）；`has_more` 为布尔。榜单来源始终 `has_more=false`。
- 无图 → 200 且 `images: []`（前端提示「没有找到相关图片」）；若 `has_more=false` 且已有内容，前端提示「已加载全部」。
- 上游错误/超时 → 502「米游社请求失败，请稍后重试」；精品 404 → 502 含「精品接口暂不可用」。

### 6.3 图片（源站直连 + 流式兜底）

**默认显示方式：前端 `<img src="源站 URL">` 直连米游社 CDN，后端完全不参与、不落盘。** 浏览器实测可直接加载（无需 Referer），配合 `loading="lazy" decoding="async" referrerpolicy="no-referrer"`。

仅当用户在设置中把 `image_mode` 切到 `proxy`（或某些网络下 CDN 不可达）时，前端才使用流式代理：

`GET /api/image?url=<urlencoded>`

- 仅允许 host 属于 `upload-bbs.miyoushe.com`、`upload-bbs.mihoyo.com`、`*.miyoushe.com`、`*.mihoyo.com`（且 scheme 必须为 https），否则 400「不支持的图片地址」。
- **流式透传**：`StreamingResponse` 直接转发上游字节块（`client.stream`，64 KiB chunk），**绝不写磁盘、不做图片缓存**；首字节即返回，支持大图渐进显示。
- `Content-Type` 透传上游；`Cache-Control: no-store`（避免本地缓存造成“下载到本地”的误解），可加 `Content-Length`（上游提供时）。
- 上游失败 → 502 `{"detail":"图片拉取失败，请稍后重试"}`；同一 URL 并发请求做单飞去重（只影响进行中的流）。
- 该接口只用于显示兜底；用户点“下载”时仍走 6.5 的落盘下载。

### 6.4 收藏

- `GET /api/favorites` → `{"items":[{"id":1,"image_url":"...","post_id":"...","title":"...","author":"...","game":"原神","kind":"热门","created_at":"..."}],"total":1}`，按 id 倒序。
- `POST /api/favorites` body `{"image_url":"...","post_id":"...","title":"...","author":"...","game":"...","kind":"..."}` → 201 新条目；`image_url` 已存在则 200 返回既有条目（幂等）。
- `DELETE /api/favorites/{id}` → 204；不存在 → 404。

### 6.5 下载

`POST /api/download`（202）body 二选一：

```json
{"game":"原神","kind":"热门","keyword":"","count":12,"random":false}
{"image_url":"https://upload-bbs...jpg","game":"原神","kind":"热门","post_id":"79870131","title":"...","author":"..."}
```

- 列表模式：先取 feed（命中缓存复用并**跨页翻阅**）。`count` 省略或 0 = 下载该来源全部可见图片：自动跟随 `last_id` 翻页直到 `is_last=true`，安全上限 **10 页 / 1000 张**（到达上限停止并在任务里记录）；给了 `count` 则跨页累计取前 N 张；`random=true` 在汇总后随机抽样且不超过总数；榜单只有一页。无图 → 400「没有找到相关图片」。
- 单图模式：只下载该 URL（也需通过图片 host 白名单）。
- 返回 `{"task_id":"...","status":"queued","total":N}`。
- 任务在后台执行，串行下载（全局同一时刻只跑一个任务），进度可轮询；同一 URL 已存在则跳过并计入成功。

`GET /api/tasks` → `{"items":[task...]}`（最近 20 条，新的在前）
`GET /api/tasks/{task_id}` → task：

```json
{
  "id": "8f3c...", "game": "原神", "kind": "热门", "count": 12,
  "status": "queued|running|done|error",
  "total": 12, "done": 5, "failed": 0,
  "created_at": "...", "finished_at": "...", "error": null
}
```
不存在 → 404。

`GET /api/downloads?game=&limit=100&offset=0` → `{"items":[{"id":1,"game":"原神","kind":"热门","image_url":"...","title":"...","author":"...","name":"ab12.jpg","size":2045433,"url":"/media/原神/热门/ab12.jpg","created_at":"..."}],"total":N,"limit":100,"offset":0}`
（`url` 需 URL-encode 中文路径；前端直接使用。）

`DELETE /api/downloads/{id}` → 204，同时删库与磁盘文件（文件缺失不报错）。

`GET /media/{rel_path:path}`：从 `download_dir` 安全取文件；解析后必须位于 `download_dir` 内（防 `..` 穿越）→ 否则 404；支持图片 Content-Type 与 `Content-Disposition: inline`。

### 6.6 定时任务（替代每日推送）

- `GET /api/schedules` → `{"items":[{...}]}`
- `POST /api/schedules` body `{"game":"原神","kind":"日榜","time":"08:30","count":10,"download":true,"enabled":true}` → 201。校验：游戏合法；kind ∈ {热门,最新,日榜,周榜,月榜}（不允许 精品/搜索 → 400「定时任务仅支持榜单类来源」）；time 为 `HH:MM`（00:00–23:59）；count 为可选正整数（省略/0 = 全部图片）；download 默认 true。
- `PATCH /api/schedules/{id}` body 任意子集 `{"enabled":bool,"time":"HH:MM","count":int,"download":bool}` → 200 更新后条目。
- `DELETE /api/schedules/{id}` → 204。
- 调度：后台 asyncio 循环每 20–30 秒检查一次；到点（服务器本地时间，精确到分钟）且该任务今日未执行（`last_run` 不在同一分钟）→ 抓取 feed 并（若 download）建下载任务；结果写 `last_run` / `last_status`（`ok`/`error`）。启动时加载全部 enabled 任务。
- 任务条目字段：`{"id","game","kind","time","count","download","enabled","last_run","last_status","created_at"}`。

### 6.7 设置与统计

- `GET /api/config` → 与 meta 中 config 同结构（含只读的 download 目录字段）。
- `PUT /api/config` body 任意子集 `{"proxy","timeout","cache_ttl","concurrency","image_mode"}` → 200 更新后的 config；非法值 422/400；持久化到 `data/config.json`；`proxy` 变更需即时应用于 httpx 客户端；`image_mode` 变更立即反映到 `/api/config` 与 meta（前端据此切换直连/代理）。
- `GET /api/stats` → `{"favorites":0,"downloads":0,"schedules":0,"download_bytes":0,"uptime":123.4}`（不再有 cache 统计）。
- **移除 `DELETE /api/cache`**：图片不落盘，无缓存可清。
- 旧配置兼容：读到旧 `max_images`/`cache_dir` 键时忽略并丢弃，不报错。

## 7. 前端（web/）—— 完全重做：编辑部 / 画册风格

### 7.0 设计目标

彻底替换现有“深紫玻璃拟态仪表盘”：不再用左侧固定侧栏 + 顶栏 + 卡片阴影的 SaaS 结构，改为**明亮纸感、图片优先的编辑/画册网站**。参考气质：摄影作品集、杂志 contact sheet、展览图录；不要游戏 UI、不要终末地/工业风、不要霓虹渐变。

### 7.1 设计系统（必须落到 CSS 变量）

- 色彩：
  - `--paper: #F4F0E8`（主背景，暖纸白）、`--paper-2: #FBF8F2`（卡片/表单底）
  - `--ink: #16130F`（正文）、`--ink-2: #4A4238`（次级）、`--muted: #857A6A`
  - `--line: #DED5C6`（1px 细线）、`--line-strong: #C7BBA8`
  - `--accent: #C0392B`（朱砂，仅用于 active/CTA/编号）、`--accent-ink: #8E2A20`
  - 深色区域（灯箱背景）：`--night: #100E0C`
- 字体：标题 `"Noto Serif SC", "Songti SC", "Source Han Serif SC", Georgia, serif`；正文/UI `system-ui, "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif`；编号/英文标签可用 `ui-monospace, "SF Mono", Menlo, monospace`。**禁止外链字体**。
- 字号阶：11/12（标签，大写 + 0.14em letter-spacing）/13（meta）/15（正文）/18/24/32/44（页面主标题 `clamp(32px,4vw,56px)`）。
- 形状：圆角 0–2px（照片白框/表单 2px），按钮可 0；无大圆角胶囊、无玻璃模糊、无投影（效果仅限 1px 细线与留白）。
- 间距：4/8/12/16/24/32/48/64/96；页面 max-width 1680px；桌面左右留白 48–64px。
- 动效：160–240ms `cubic-bezier(.2,.7,.2,1)`；只做透明/位移/淡入；`prefers-reduced-motion: reduce` 时全部关闭。
- 纹理：可用极淡 CSS 噪点或纸纹（ opacity ≤0.03），禁止彩色光斑。

### 7.2 壳层与「导航定身」（移动端重点，必须实现）

参考用户提供的《网页定身大法》方案：**把滚动容器从 body 转移到内部容器**，让移动浏览器地址栏不再随滚动折叠，导航栏始终固定：

```css
html, body { height: 100%; overflow: hidden; overscroll-behavior: none; }
.app { height: 100dvh; display: flex; flex-direction: column; }
.masthead { flex: 0 0 auto; /* 永不滚动 */ }
.scroll-area { flex: 1 1 auto; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch; overscroll-behavior: contain; }
```

- `index.html` 结构必须包含 `.app > .masthead + .scroll-area`；页面内容只放在 `.scroll-area` 内滚动。
- 灯箱、抽屉、toast 用 `position: fixed`，层级高于壳层；打开抽屉/灯箱时锁 `.scroll-area` 滚动（记录 scrollTop 以便关闭恢复）。
- 移动端 padding 使用 `env(safe-area-inset-*)`；`viewport-fit=cover`。
- 桌面端同样走该壳层，保证滚动条只出现在内容区。

### 7.3 全局结构

- **Masthead（固定）**：左侧 wordmark「COS 档案」+ 小号 `MIYOUSHE ARCHIVE`（可用简单几何 SVG 标记）；桌面右侧主导航：画廊 / 收藏 / 下载 / 定时任务 / 设置（当前页朱砂下划线或色块），最右可放「服务在线」极简状态点；移动端（<900px）压缩为 logo + 当前页名 + 菜单按钮，点击打开全屏抽屉导航（大号衬线链接，带编号 01–05）。
- **页面内容**：每页顶部一个 editorial 页头：超小号英文 eyebrow（如 `GALLERY / 原神`）+ 大号衬线中文标题 + 右侧极简操作/统计；下方 1px 分隔线。
- **画廊 filter rail**：位于页头下方、随内容滚动（不做 second sticky，避免双重固定）；游戏为文字 tab（原神 · 崩坏3 · 星穹铁道 · 大别野 · 绝区零），来源为文字 tab（热门/最新/日榜/周榜/月榜/精品/搜索），选中项用朱砂色 + 下划线；右侧数量选择「全部 / 24 / 48 / 96」与刷新（SVG 图标按钮）；来源=搜索时下方出现搜索输入（无边框、底线式，超大输入，回车触发）。
- **页脚**：极简版权行 + 上游声明 + 快捷键提示（可选）。

### 7.4 画廊（核心页面）

- **瀑布流（CSS `columns`）+ 一帖一卡**：先按 `post_id` 分组（接口返回顺序即帖内图片顺序），再把每个帖子渲染成一张卡片 `article.post-card`，卡片本身是瀑布流的一项（`break-inside: avoid`）。列数 **3（≥1440）/ 2（900–1439）/ 1（<900）**，列宽固定、列高自然平衡，因此每列都被填满，不会再出现「图版跨度不齐」导致的右侧大片空白。
- **卡内横向排布**：卡片抬头在上（`POST 02` 编号 + `04 张 · 同一帖` + 标题 + 作者 · 相对时间 + 「原帖」），帖内全部图片在下方按 **两列横向** 排列；只有一张图时占满整行，奇数张时最后一张居中，卡内不留半格空洞。图片统一 `aspect-ratio: 3/4` + `object-fit: cover`（`object-position: center top`），`src` 直接用源站 URL（`image_mode=direct`）或 `/api/image?url=`（proxy），`loading="lazy" decoding="async" referrerpolicy="no-referrer"`；`onerror` 时显示 CSS 占位（细线框 + 「图片加载失败」小字，不弹窗）。
- **归属标识（层级关系）**：一个帖子的所有图片只能出现在它自己那张卡里（卡片带 `data-post`，用于跨页合并）；抬头写 POST 编号与 `N 张 · 同一帖`；帖内每张图右上角有朱砂 `k / N` 位次角标；卡片左上角有 2px 朱砂刻度（hover/focus 时加长并加深描边）；卡内图片不重复标题/作者（信息只在抬头）。
- 图片本身是 `<button>`（`aria-label` 含「第 k 张，共 N 张」），点击或回车开灯箱；左上角仍是全站图片序号 `001`（极小白底黑字，避免遮挡）。
- 悬浮操作：图片右下角浮现三个 36px 方形细线按钮（收藏心形 / 下载箭头 / 外链），桌面 hover 显示，移动端常显（半透明纸底，不要实心彩色块）；点击不打开灯箱（stopPropagation）。帖子标题可点击（从该帖第一张开灯箱），「原帖」链接新窗口打开米游社。
- 计数：页头同时显示 `POSTS`（已加载帖子数）与 `FRAMES`（已加载图片数）；状态行显示「N 张作品 · M 个帖子」。
- 点击卡片 → 灯箱：全屏 `--night` 背景，图片居中 `object-fit:contain`、最大 92vh；顶部/底部极简信息条（标题、作者、时间、`k/N`）；操作：收藏、下载、原图新窗口；`Esc` 关闭、`←/→` 切换、点击遮罩关闭、按钮 aria-label；灯箱打开时锁滚动。**灯箱才用原图**，列表也用原图（直连源站），不额外生成缩略图。
- 状态：首屏骨架与帖子卡片同构（卡片外框 + 抬头细线占位 + 卡内细线占位框 + 微光，不要旋转 spinner 居中）；空状态（衬线大标题「没有找到相关作品」+ 说明 + 去搜索按钮）；错误状态（细线框 + 中文错误 + 重试）；刷新时保留旧内容并显示极简「更新中」标记。
- **流式/无限加载（本次重点）**：数量选择「全部」时，首屏取第一页；底部放一个 sentinel（细线 + 小字「继续下滑加载更多」），用 `IntersectionObserver` 在接近视口时自动请求 `/api/feed?...&cursor=<next_cursor>`，把新图片**并入**对应帖子卡片（跨页时同一 `post_id` 会合并回原卡片，只重渲染被影响的那一张卡，不整页重渲染、不丢滚动位置），并按 `url` 去重；更新 `POSTS` / `FRAMES` 计数。
  - 加载中：sentinel 显示「加载中…」细线动画；`has_more=false`：显示「已加载全部 · 共 N 张」（榜单额外说明「榜单上游仅提供 20 帖」）；失败：显示「加载失败，点击重试」，不静默清空已加载内容。
  - 数量选 24/48/96 时：自动连续请求直到累计达到目标张数或 `has_more=false`，之后停止自动加载（可点「继续加载」）。
  - 切换游戏/来源/搜索词/刷新时：清空已加载列表与游标，回到第一页。
  - 灯箱索引基于当前已加载的图片数组，翻页后仍可连续切换。
  - 移动端同样适用；页面高度增长不能触发浏览器地址栏收缩（因为滚动在 `.scroll-area` 内，导航定身不受影响）。

### 7.5 其他页面

- **收藏**：页头显示 `ARCHIVE / FAVORITES` + 数量；同款照片网格；卡片右上角「移除」；空状态引导回画廊。
- **下载**：两栏（桌面 380px 表单 + 内容）：左侧纸卡表单（游戏 select、来源 select、数量「全部/24/48/96/自定义」、关键词可选、随机开关、开始下载按钮，朱砂描边按钮）；右侧任务区：任务行显示状态点 + 进度细线 + done/failed 计数；下方「已下载 ARCHIVE」网格，可删除（细线按钮，二次确认用极简对话框）。移动端单列。
- **定时任务**：新增表单（游戏、来源、时间 `<input type="time">`、数量、自动下载开关）+ 列表行（游戏 · 来源 · HH:MM · 数量 · 最近状态 · 启用开关 · 删除）；行之间 1px 细线，像目录清单；空状态说明替代旧 QQ 每日推送。
- **设置**：分区编号 01/02/03：运行参数（代理、超时、feed 缓存 TTL、并发、图片来源 direct/proxy 单选）；统计（收藏/下载/归档体积/运行时长，等宽数字）；维护（无缓存清理；可提供「恢复默认」）。保存按钮朱砂描边，保存后 toast「已保存」。
- 全局：toast 左下/底部细线纸片，2.5s 消失；所有请求错误显示中文 `detail`；按钮 loading 使用「…」或进度细线；键盘焦点 `:focus-visible` 2px 朱砂 outline。

### 7.6 响应式与验收

- 断点：900px（masthead 折叠）、1100px、1440px；手机最小 360px。
- 390×844：导航固定不随滚动收缩；抽屉可开可关；filter rail 横向滚动（带渐隐提示，无页面横向溢出）；瀑布流收为单列，卡内图片两列；操作按钮常显；底部 safe-area。
- 1440×900：三列瀑布流（卡片约 420px，卡内图片两列约 195px）、页头/筛选行对齐、灯箱完整。
- 禁止：横向滚动条、文字溢出卡片、按钮被遮挡、hover 才可见的操作在触屏上不可用。
- 截图验收必须包含 1440 与 390 五页 + 灯箱 + 抽屉。


## 8. 测试（tests/）

pytest（已装 pytest / pytest-asyncio / httpx）。使用 `httpx.ASGITransport(app=...)` + `AsyncClient`；不得访问真实米游社（用 monkeypatch / 注入假 `HoyoClient` 或假 transport）。

必测：
1. `/api/health`、`/api/meta` 字段（meta 不含 max_images 上限；含 image_mode）。
2. feed：参数校验（游戏/来源/搜索关键词/精品限制）；**count 省略 = 本页全部图片、不 clamp**；缓存命中（第二次 `cached=true`）、`refresh=1`；**分页契约**：热门/最新/搜索 带 `cursor` 翻页返回不同帖子与 `next_cursor`/`has_more=true`，榜单 `has_more=false`，非法/过期 cursor 不 500。
3. 收藏：新增/重复幂等/列表/删除/404。
4. 下载：任务创建、进度到 done（假图片字节）、downloads 列表、`/media` 正常与穿越 404、删除；**count 省略 = 全部**。
5. 配置：GET/PUT、非法值拒绝（含 image_mode 枚举）、持久化文件内容；旧 max_images 键被忽略。
6. 图片流式代理：白名单拒绝、**响应不落盘（临时目录内不产生图片文件）**、上游失败 502、流式读取分块。
7. 调度：CRUD + 时间校验 + count 可省略。
8. `node --check web/app.js`；静态检查前端：图片 `src` 使用源站 URL（direct 模式）、无 `/api/cache` 调用、壳层含 `.app/.scroll-area` 且 html/body `overflow:hidden`。
9. `/api/stats` 不含 cache 字段；`DELETE /api/cache` 已移除（404/405）。

测试隔离：每个用例独立临时目录（`tmp_path`）+ `Settings` 注入，不得污染 `data/`。

## 9. 验收标准

- `python -m cosgallery` 在 8973 正常启动，`/api/health` 200。
- 真实代理 7897 下：`/api/feed?game=原神&kind=热门`（不带 count）返回该来源全部图片；不带 count 的下载任务可落盘、`/media` 可访问；`/api/image` 流式返回且不产生缓存文件。
- 浏览器打开首页：图片 `src` 为米游社源站 URL（direct 模式），不经过后端；页面为明亮编辑/画册风格；1440 与 390 宽度均无横向溢出，移动端导航滚动时保持定身（html/body 不滚动、`.scroll-area` 滚动）。
- 前端可通过设置切到 `proxy` 模式，图片走 `/api/image` 流式显示。
- `python -m pytest -q` 全绿。
- 代码中不出现 `nonebot` / `onebot` / `alconna` / `localstore` 导入或依赖。
- README 记录安装、启动、配置、API 与目录结构。

## 10. 交付与协作

- 各代理完成后在任务看板把任务置 `completed`，并回报：改动文件清单、关键实现说明、自测命令与结果、遗留问题。
- 主控负责最终集成、真实数据验证、README 与对外答复。
