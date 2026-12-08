# Cos 画廊 · cosgallery

> 一个**公开、只读、无账号**的 Cos 作品浏览站：聚合**米游社 / 森空岛 / 库街区**三家社区，覆盖 **8 款游戏**的 Cos 图，浏览器打开就能看、能收藏、能单图下载。
>
> 本项目由 [nonebot-plugin-genshin-cos](https://github.com/Cvandia/nonebot-plugin-genshin-cos) 重构而来——脱掉了 NoneBot / OneBot / QQ，变成一个独立的 Web 站点。

![API](https://img.shields.io/badge/API-v1-2f6f5e) ![License](https://img.shields.io/badge/license-MIT-2f6f5e) ![Python](https://img.shields.io/badge/python-3.10%2B-2f6f5e) ![Vue](https://img.shields.io/badge/vue-3-2f6f5e)

---

## ✨ 特性

- **三源八游**：米游社（原神 / 崩坏3 / 星穹铁道 / 大别野 / 绝区零）、森空岛（明日方舟 / 终末地）、库街区（鸣潮）。
- **画廊即页面**：热门 / 最新 / 日榜 / 周榜 / 月榜 / 精品 / 搜索；游标翻页，边滚边加载；每款游戏只显示它真正支持的来源（由 `/api/meta` 决定）。
- **图片直连 CDN**：服务端只搬运 JSON（帖子元数据 + 图片直链），**不缓存图片字节**；列表与灯箱都直接加载源站图片，不经过后端、不落盘。
- **缩略图按需缩放**：米游社 / 库街区的 CDN 支持 OSS 图片处理，画廊网格按 640px 取 webp 缩略图（原图 1.0~1.6 MB → 约 30~38 KB，**一页下载量从约 50 MB 降到约 1.3 MB**），灯箱与下载仍取原图；森空岛 CDN 不支持缩放，保持原图。
- **站内 API 文档**：设置页「04 API 参考」直接渲染后端 `/api/docs.md`（左侧目录 + 可滚动正文），并给出 `/api/openapi.json` 与 Markdown 原文入口，接其他项目时不用翻仓库。
- **单图下载**：米游社 / 库街区 CDN 带 `ACAO:*`，前端 `fetch → blob` 直接下载；森空岛无 CORS，走 `/api/download` 中转（`attachment`，20 MB 上限）。
- **收藏在浏览器**：IndexedDB 持久化，无账号、不上传、换设备不互通（这是公开站点的取舍）。
- **设置纯前端**：默认游戏、默认来源、每页张数、图片来源（直连/代理）存在 localStorage；「收藏管理」（导出/导入/清空）在收藏页操作，数据在 IndexedDB。
- **只读 API + 服务端缓存**：feed 600s / post 1800s / meta 86400s，SWR（先返回旧值、后台刷新）+ 上游故障降级（`STALE-ERROR`）。
- **限流**：per-IP 令牌桶，429 带 `Retry-After` 与 `X-RateLimit-*`。
- **两种后端，一份契约**：FastAPI（参考实现 / 自托管）与 Cloudflare Worker + Hono（生产）。

> 已删除（v2 裁剪，不再提供）：多图下载 / 下载队列 / 归档 / `/media`、定时任务、服务端收藏、服务端设置写接口、`/api/stats`。

---

## 🎮 数据源

| provider | 展示名 | 游戏 | 匿名可用 | 图片 CORS | 单图下载 |
|---|---|---|---|---|---|
| `miyoushe` | 米游社 | 原神、崩坏3、星穹铁道、大别野、绝区零 | ✅ 公开接口 | `*` | 前端直下 |
| `skland` | 森空岛 | 明日方舟、终末地 | ✅ 游客 token + 签名 | **无** | `/api/download` 中转 |
| `kuro` | 库街区 | 鸣潮 | ✅ 随机 `devCode` | `*` | 前端直下 |

榜单来源统一 id：`hot` / `latest` / `daily` / `weekly` / `monthly` / `curated` / `search`。**各游戏实际支持哪些，一律以 `/api/meta` 返回为准**，前端不硬编码。

---

## 🏗 三端结构

```
cosgallery/
├── backend/      FastAPI + Python 3.13   参考实现 / 自托管 API（pytest 契约测试）
├── frontend/     Vue 3 + Vite + TS       静态站（唯一前端；构建产物上 Pages/任意静态托管）
├── worker/       Hono + TypeScript       生产 API（Cloudflare Worker + D1 + Cache API）
└── docs/         API 契约、接口文档、架构、部署、CF 评估
```

| 端 | 职责 | 技术 |
|---|---|---|
| `backend/` | 同一份契约的 Python 实现；本地开发与自托管 | FastAPI · httpx · pydantic |
| `frontend/` | 全部 UI；收藏/设置落浏览器；不直连上游 | Vue 3 · Pinia · Vue Router · Vite |
| `worker/` | 生产 API：转发 + 整形 + 缓存 + 限流 | Hono · D1 · Cache API |

三端共用一份冻结契约：[docs/API-CONTRACT.md](docs/API-CONTRACT.md)。

---

## 🚀 快速开始

### 本地跑起来（后端 + 前端）

要求：Python 3.10+、Node 18+、pnpm。

```bash
# ① 后端 API → http://127.0.0.1:8973
cd backend
python3 -m pip install -r requirements.txt
python3 -m cosgallery --host 127.0.0.1 --port 8973

# ② 前端 → http://127.0.0.1:5173（/api 自动代理到 8973）
cd frontend
pnpm install
pnpm dev
```

验证：

```bash
curl -s http://127.0.0.1:8973/api/health
curl -s "http://127.0.0.1:8973/api/feed?provider=miyoushe&game=%E5%8E%9F%E7%A5%9E&source=hot&count=4" | head -c 200
```

### 本地验证 Worker（可选）

```bash
cd worker
pnpm install
pnpm db:migrate:local
pnpm dev            # http://127.0.0.1:8787
pnpm test           # vitest
```

前端切到 Worker：

```bash
cd frontend
API_TARGET=http://127.0.0.1:8787 pnpm dev
```

### 生产（Cloudflare）

```bash
# API
cd worker && pnpm db:create && pnpm db:migrate:remote && pnpm deploy

# 前端（跨域部署时先设 VITE_API_BASE=<Worker 地址>；同域部署不用设）
cd frontend && pnpm build
cd ../worker && pnpm exec wrangler pages deploy ../frontend/dist --project-name cosgallery
```

完整步骤见 [docs/DEPLOY.md](docs/DEPLOY.md)；成本与限制见 [docs/cloudflare-worker.md](docs/cloudflare-worker.md)。

---

## 📚 目录说明

| 路径 | 说明 |
|---|---|
| `backend/cosgallery/` | FastAPI 应用：`app.py`（工厂 + 中间件）、`routes.py`、`providers/`（三源适配器）、`store.py`（缓存）、`security.py`、`ratelimit.py` |
| `backend/tests/` | pytest 用例（契约、缓存、SSRF、限流） |
| `frontend/src/` | `api/` 客户端、`stores/`（收藏/设置）、`views/` 页面、`components/` 组件、`styles/` 设计系统 |
| `frontend/tests/ui_check.mjs` | CDP 驱动的 UI 断言（与框架无关，迁移护栏） |
| `worker/src/` | `index.ts` 入口、`app.ts`、`routes/`、`providers/`、`lib/`（缓存/MD5/HMAC/限流/图片校验） |
| `worker/migrations/` | D1 建表 SQL |
| `docs/` | [API 契约](docs/API-CONTRACT.md)、[接口文档](docs/API.md)、[架构](docs/ARCHITECTURE.md)、[部署](docs/DEPLOY.md)、[CF 评估](docs/cloudflare-worker.md) |
| `SPEC.md` | 重构前的设计草案（历史参考，部分内容已过时） |

---

## 🧪 开发与测试

| 命令 | 作用 |
|---|---|
| `cd backend && python3 -m pytest -q` | 后端测试 |
| `cd frontend && pnpm typecheck` | 前端类型检查 |
| `cd frontend && pnpm build` | 前端构建（`dist/`） |
| `cd worker && pnpm test` | Worker 单测 |
| `cd worker && pnpm typecheck` | Worker 类型检查 |

---

## ❓ 常见问题

**为什么森空岛的图不能像米游社那样直接下载？**
因为图片 CDN `bbs.hycdn.cn` 不返回 `Access-Control-Allow-Origin`。浏览器能显示（`<img>` 跨域不需要 CORS），但 JS 读不到字节；所以森空岛下载必须经 `/api/download` 中转。

**有账号吗？收藏会同步吗？**
没有账号，也没有服务端收藏。收藏存在你的浏览器 IndexedDB 里，清缓存/换设备就没了——这是"公开只读、零账号"的代价。

**图片会存到服务器吗？**
不会。服务端只缓存 JSON 元数据与图片直链，图片由浏览器直连 CDN；`/api/download` 也是流式透传、不落盘。

**会不会被平台风控？**
会存在。缓解手段：服务端缓存（把上游请求压到"每键每 TTL 一次"）、per-IP 限流、每个数据源独立开关。逆向接口的 ToS/风控风险由部署者自担。

**为什么没有定时抓取 / 下载队列了？**
公开站点不该有"服务器替你下载"的能力（也没有账号来区分是谁的）。单图下载改为浏览器直下或中转一次。

---

## 📄 文档

- [API 契约（唯一真源，冻结）](docs/API-CONTRACT.md)
- [接口文档（中文，含 curl 示例 / 错误码 / 限流）](docs/API.md)
- [架构说明（provider、两层缓存、图片策略）](docs/ARCHITECTURE.md)
- [部署与运行（本地 / Docker / Cloudflare）](docs/DEPLOY.md)
- [Cloudflare Worker 迁移可行性评估](docs/cloudflare-worker.md)
- [更新记录](CHANGELOG.md)

---

## 致谢与许可

- 由 [nonebot-plugin-genshin-cos](https://github.com/Cvandia/nonebot-plugin-genshin-cos) 重构而来，感谢原作者与贡献者。
- 数据来源：米游社、森空岛、库街区社区；所有图片与内容版权归原作者，本站仅展示直链与原帖入口。
- [MIT License](LICENSE)