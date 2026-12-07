# 米游社 Cos 画廊 · Miyoushe COS Gallery

> 从 [nonebot-plugin-genshin-cos](https://github.com/Cvandia/nonebot-plugin-genshin-cos) 重构而来的**独立 Web 应用**：不再依赖 NoneBot / OneBot / QQ。明亮纸感的画册式界面，浏览器打开就能浏览、收藏、下载米游社社区 cos 图，并支持定时抓取。

![画廊](docs/screenshots/gallery-1440.png)

## ✨ 功能

- **画廊**：热门 / 最新 / 日榜 / 周榜 / 月榜 / 精品 / 搜索，覆盖原神、崩坏3、星穹铁道、大别野、绝区零。
- **图片直连源站**：列表与灯箱直接加载米游社 CDN 图片，不经过后端、不落盘；只有点“下载”才会保存到本地。
- **不设图片上限**：默认「全部」，向下滚动自动翻页（游标分页），热门/最新/搜索可一直加载；也可按 24/48/96 张截取。
- **榜单单页说明**：日/周/月榜是米游社一次性榜单，上游固定 20 帖封顶，不是前端漏加载。
- **流式兜底**：设置里可切换 `direct / proxy`；proxy 模式经后端 `StreamingResponse` 边收边发，同样不写磁盘。
- **收藏夹**：一键收藏，SQLite 持久化。
- **原帖回跳**：卡片悬浮、灯箱（快捷键 O）、下载归档里的「原帖」入口，一键在米游社打开该图所在帖子，可看完整图文与评论。
- **下载管理**：按游戏/来源批量抓取，后台串行下载、实时进度、已下载归档（文件在 `data/downloads`）。
- **定时任务**：替代原插件的 QQ 群「每日推送」——每天到点自动抓取指定榜单，可选自动入库。
- **设置**：代理、超时、feed 元数据缓存 TTL、并发数、图片来源在线修改并即时生效。
- **零构建前端**：原生 HTML/CSS/ES Module，无框架、无 CDN、无外链字体，后端直接托管；移动端采用「导航定身」方案（滚动容器内置于页面），地址栏伸缩时导航不跳动。

| 移动端 | 灯箱 | 移动导航 |
| --- | --- | --- |
| ![移动端](docs/screenshots/gallery-390.png) | ![灯箱](docs/screenshots/lightbox-1440.png) | ![抽屉](docs/screenshots/drawer-390.png) |

| 下载管理 | 收藏 | 定时任务 | 设置 |
| --- | --- | --- | --- |
| ![下载](docs/screenshots/downloads-1440.png) | ![收藏](docs/screenshots/favorites-1440.png) | ![定时任务](docs/screenshots/schedules-1440.png) | ![设置](docs/screenshots/settings-1440.png) |

## 🚀 快速开始

要求：**Python 3.10+**，依赖 `fastapi`、`uvicorn`、`httpx`、`pydantic>=2`。

```bash
git clone https://github.com/Cvandia/nonebot-plugin-genshin-cos.git
cd nonebot-plugin-genshin-cos
python3 -m pip install -r requirements.txt   # 或 pip install -e .
python3 -m cosgallery                        # 默认 0.0.0.0:8973
```

也可以直接用启动脚本：

```bash
./run.sh                 # 等价于 python3 -m cosgallery
./run.sh --port 9000     # 指定端口
```

打开 <http://127.0.0.1:8973> 即可。同一局域网设备可用 `http://<本机 IP>:8973` 访问。

> 首次启动会自动生成 `data/config.json`、`data/app.db` 与 `data/downloads/`。图片不做本地缓存；旧版本的 `data/cache/` 可以手动删除。

## 🔌 代理

默认走本机 `http://127.0.0.1:7897` 代理（米游社接口与图片 CDN 都在墙外时可直连，视网络环境而定）：

- 在「设置」页修改代理地址并保存，**即时生效**，无需重启。
- 也可用环境变量：`COS_PROXY=http://127.0.0.1:7897`。
- 留空表示直连。

## 🖼 图片显示与下载

- **默认直连**（`image_mode=direct`）：前端 `<img>` 直接指向 `https://upload-bbs.miyoushe.com/...`，不经过后端、不占本地磁盘，带懒加载与失败占位。
- **流式兜底**（`image_mode=proxy`）：若所在网络无法直连 CDN，可在设置页切换；`/api/image?url=` 用 `StreamingResponse` 边收边发（64 KiB 分块），同样不落盘。
- **按需下载**：只有点击“下载”（或定时任务勾选自动下载）才会写盘，文件落在 `data/downloads/<游戏>/<来源>/`，可在下载页管理或直接在文件系统查看。
- 默认不限制图片数量：画廊默认「全部」，向下滚动会持续翻页加载。

## 📥 图片加载逻辑（为什么之前只有 50 多张）

米游社接口是**分页**的：单次请求最多返回 20 个帖子，热门/最新/搜索通过 `last_id` 游标翻下一页；日/周/月榜则是一次性榜单，固定 20 帖。旧版只请求了第一页，所以每类看起来只有 50 多张。

现在的流程：

1. 打开画廊 → `GET /api/feed`（无 cursor）→ 后端拉第一页（约 20 帖 / 50+ 图）并返回 `next_cursor`、`has_more`。
2. 页面底部 sentinel 进入视口 → 前端自动带 `cursor=<next_cursor>` 请求下一页；后端把游标透传给上游 `last_id`。
3. 新图片**并入**对应帖子卡片（跨页的同一帖会合并回原卡片，只重渲染被影响的那一张卡，不跳滚动位置），按图片 URL 去重，页头 POSTS / FRAMES 实时增长。
4. 图片本身是 `<img src="源站 URL">` 懒加载，不经过后端、不落盘；点“下载”才由后端跨页抓取并流式写入磁盘。
5. 停止条件：`has_more=false`（热门/最新/搜索翻到最后一页；榜单 20 帖即结束），或用户选了 24/48/96 张。
6. 下载「全部」时后端同样按游标跨页抓取，但设有 **10 页 / 1000 张** 的安全上限，避免一次任务过大。

## ⚙️ 配置

`data/config.json`（首次启动生成，均可用 `COS_*` 环境变量覆盖）：

| 键 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `host` | `COS_HOST` | `0.0.0.0` | 监听地址 |
| `port` | `COS_PORT` | `8973` | 监听端口 |
| `proxy` | `COS_PROXY` | `http://127.0.0.1:7897` | HTTP 代理，留空直连 |
| `timeout` | `COS_TIMEOUT` | `20.0` | 上游请求超时（秒） |
| `cache_ttl` | `COS_CACHE_TTL` | `600` | 榜单**元数据**缓存 TTL（秒，0–86400；不缓存图片） |
| `concurrency` | `COS_CONCURRENCY` | `4` | 上游并发数（1–16） |
| `image_mode` | `COS_IMAGE_MODE` | `direct` | `direct` 直连源站显示；`proxy` 走后端流式代理 |
| `download_dir` | `COS_DOWNLOAD_DIR` | `data/downloads` | 下载根目录 |
| — | `COS_API_TOKEN` | 空（不鉴权） | 对外 API 令牌；设置后 `/api/*` 需 `Authorization: Bearer` 或 `X-API-Key`（仅环境变量，不落盘、不对外暴露） |
| — | `COS_CORS_ORIGINS` | `*` | CORS 允许来源，逗号分隔；`*` = 任意来源（仅环境变量） |

命令行：`python3 -m cosgallery --host 0.0.0.0 --port 8973 --log-level info`。

## 🧭 页面

- `#/gallery` 画廊：**一帖一卡的瀑布流**——每个帖子渲染成一张卡片（抬头：`POST 01`、`N 张 · 同一帖`、标题、作者、「原帖」），卡片作为瀑布流的一项按 3 / 2 / 1 列（1440 / 900 / 手机）铺排，列高自然平衡、每列都填满；帖内图片在卡片里按两列横向排列（单图占满整行，奇数张时最后一张居中），不会再出现右侧大片空白；卡片左上角的朱砂刻度标出每帖的起点，帖内每张图带 `k / N` 位次角标；游戏与来源文字 tab、数量「全部 / 24 / 48 / 96」、刷新；来源选「搜索」时出现搜索框（回车搜索）；「全部」模式滚动到底自动加载下一页（游标来自 `next_cursor`），底部显示加载中/已加载全部/失败重试；点图开灯箱（Esc 关闭、←/→ 切换），点标题从该帖第一张看起；卡片抬头与灯箱底部都有「原帖」按钮（灯箱内按 O 键也可），跳到米游社该帖页面。
- `#/favorites` 收藏：照片墙网格，可取消收藏。
- `#/downloads` 下载：新建批量任务（游戏/来源/数量/随机）、实时进度、已下载归档与删除。
- `#/schedules` 定时任务：游戏 + 榜单 + 时间（服务器本地时区）+ 数量 + 是否自动下载 + 启用开关。
- `#/settings` 设置：代理、超时、缓存 TTL、并发、图片来源；统计与恢复默认。

## 🧱 目录结构

```
cosgallery/            # FastAPI 后端
├── app.py             # create_app()、静态托管、异常处理
├── __main__.py        # python -m cosgallery 入口
├── config.py          # Settings：data/config.json + COS_* 环境变量
├── client.py          # 米游社 API 客户端（httpx，支持代理/超时/并发）
├── db.py              # SQLite：favorites / downloads / schedules
├── services.py        # feed 元数据缓存、流式图片、下载任务、定时调度
├── routes.py          # /api/* 与 /media/*
├── constants.py       # 游戏/来源/上游地址/白名单
└── utils.py           # 哈希命名、原子写、路径校验等
web/                   # 原生前端（index.html / style.css / app.js / favicon.svg）
tests/                 # pytest 测试、真实链路脚本、UI 自动化
docs/screenshots/      # README 截图
docs/API.md            # 对外 API 完整文档
docs/openapi.json      # OpenAPI 3 规范快照
data/                  # 运行时数据（gitignored）
SPEC.md                # 重构契约（API/目录/验收标准）
```

## 🔗 API 速览

所有接口前缀 `/api`，失败统一返回 `{"detail": "中文说明", "code": "机器可读错误码", "request_id": "追踪 ID"}`
（`detail` 文案保持旧版不变，`code` 供程序分支）；响应头带 `X-Request-ID` 与 `X-API-Version: 1`。

> 📖 **完整对外 API 文档：[docs/API.md](docs/API.md)**（用途、参数、返回字段、错误码、接入示例全覆盖）；机器可读规范 [docs/openapi.json](docs/openapi.json)。
>
> 运行中服务的文档入口：`/api.html`（**离线可用**的参考页）、`/api/docs.md`（文档 Markdown 原文）、`/api/openapi.json`、`/openapi.json`；`/docs`（Swagger）与 `/redoc` 需联网加载 CDN。
>
> 对外接入建议：`COS_API_TOKEN=<令牌>` 开启鉴权，`COS_CORS_ORIGINS` 收紧跨域；失败响应统一为 `{detail, code, request_id}`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查（免鉴权） |
| GET | `/api/version` | 应用版本 + API 语义版本（免鉴权） |
| GET | `/api/meta` | 游戏/来源/配置/原帖模板/是否开启鉴权等元信息 |
| GET | `/api/feed?game=原神&kind=热门&count=12&keyword=&refresh=0&cursor=2` | 帖子与图片列表（feed 缓存 + `cursor/next_cursor/has_more` 游标分页） |
| GET | `/api/image?url=...` | 图片**流式**透传（不落盘，仅米游社图片域名；proxy 模式用） |
| GET | `/api/posts/{post_id}` | 单帖详情（图文 + 尺寸 + 话题 + 互动统计） |
| GET/POST | `/api/favorites` | 收藏列表（可选 `limit/offset`）/ 新增（幂等） |
| GET/DELETE | `/api/favorites/{id}` | 单条收藏 / 取消收藏 |
| POST | `/api/download` | 创建下载任务（列表模式或单图模式） |
| GET | `/api/tasks`、`/api/tasks/{id}` | 下载任务进度 |
| GET | `/api/downloads?game=&limit=&offset=` | 已下载归档 |
| GET/DELETE | `/api/downloads/{id}` | 单条归档 / 删除归档（同时删文件） |
| GET | `/media/{path}` | 访问已下载原图 |
| GET/POST | `/api/schedules` | 定时任务列表 / 新建 |
| GET/PATCH/DELETE | `/api/schedules/{id}` | 单条查询 / 修改（启停、时间等）/ 删除 |
| GET/PUT | `/api/config` | 读取 / 修改运行参数 |
| GET | `/api/stats` | 收藏、下载、归档体积、运行时长 |

> `feed` 返回的 `posts[]` / `images[]`，以及 `/api/favorites`、`/api/downloads` 的每条记录都带 `post_url`：`https://www.miyoushe.com/<ys|bh3|sr|dby|zzz>/article/<post_id>`（映射见 `cosgallery/constants.py` 的 `POST_SLUGS`）；拿不到帖子号或游戏时为空串，前端据此隐藏「原帖」入口。

示例：

```bash
curl 'http://127.0.0.1:8973/api/feed?game=%E5%8E%9F%E7%A5%9E&kind=%E7%83%AD%E9%97%A8'
curl 'http://127.0.0.1:8973/api/feed?game=%E5%8E%9F%E7%A5%9E&kind=%E7%83%AD%E9%97%A8&cursor=2'
curl -X POST http://127.0.0.1:8973/api/download \
  -H 'Content-Type: application/json' \
  -d '{"game":"原神","kind":"热门","count":6,"random":false}'
```

## 🧪 测试

```bash
python3 -m pytest -q
python3 tests/live_check.py      # 真实链路（需服务已启动，可选）
```

测试通过 `tmp_path` 注入独立 `Settings(base_dir=...)`，不会污染 `data/`；单元测试使用 `httpx.MockTransport` 假上游，不访问米游社。

## 🔄 与旧版 NoneBot 插件的差异

| 旧版（插件） | 新版（独立 Web） |
| --- | --- |
| 依赖 NoneBot2 + OneBot V11 + Alconna + LocalStore + APScheduler | 仅 FastAPI + httpx + SQLite + 原生前端 |
| QQ 群命令触发 | 浏览器 WebUI |
| 随机抽 N 张发到 QQ | 画廊浏览、灯箱、收藏、下载归档 |
| 群每日推送（超管配置） | 定时任务（到点抓榜单，可选自动下载） |
| 配置在机器人 `.env` | `data/config.json` + 环境变量 + Web 设置页 |
| 数据在 LocalStore 目录 | `data/`（SQLite + 下载归档；展示图片直连源站） |

旧插件的功能语义（游戏映射、榜单接口、去重、随机抽样、64 KiB 流式下载、原子落盘等）已保留；QQ 相关能力（消息发送、合并转发、权限、冷却）因脱离机器人平台而移除，改为 Web 端的可视化管理。

## ⚠️ 说明

- 本品仅作图片浏览/归档工具，图片版权归原作者所有，请尊重 coser 的创作权，勿用于商业传播。
- `精品` 来源对应的上游接口目前返回 404，页面会提示「精品接口暂不可用」；星穹铁道/绝区零的榜单接口当前无数据，均属上游现状。
- 服务默认监听局域网且无鉴权，请勿直接暴露到公网；如需公网部署，请自行加反向代理与认证。
- 上游接口为非官方公开接口，可能随时变更；请求请控制频率。

## 📄 License

MIT，见 [LICENSE](LICENSE)。
