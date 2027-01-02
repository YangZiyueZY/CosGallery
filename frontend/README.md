# cosgallery · frontend

Vue 3 + Vite + TypeScript + Pinia + Vue Router 的纯静态前端：画廊 / 收藏 / 设置三个页面，视觉为**方案 B「黄黑工业风」**（暗色默认，亮色保留 `[data-theme="light"]` 分支）。
数据全部来自后端的只读 API（见 [docs/API-CONTRACT.md](../docs/API-CONTRACT.md)），
收藏与设置只存在浏览器里，服务端不保存任何用户数据。

## 快速开始

```bash
pnpm install

# 开发：http://127.0.0.1:5173 ，/api 代理到 127.0.0.1:8973
pnpm dev

# 生产构建 → dist/
pnpm build

# 预览构建产物：http://127.0.0.1:4173 ，同样代理 /api
pnpm preview --host 127.0.0.1 --port 4173

# 类型检查
pnpm typecheck
```

后端不在 8973 时用 `API_TARGET` 覆盖代理目标：

```bash
API_TARGET=http://127.0.0.1:8974 pnpm preview --host 127.0.0.1 --port 4173
```

## 环境变量

| 变量 | 作用 | 默认 |
|---|---|---|
| `VITE_API_BASE` | 构建期注入的 API 基地址；留空 = 与站点同源，走 `/api` | `""` |
| `API_TARGET` | 仅 dev / preview 的 vite 代理目标 | `http://127.0.0.1:8973` |

跨域部署示例：`VITE_API_BASE=https://api.example.com pnpm build`。

## 目录

```
src/
├── main.ts / App.vue        # 壳层：页头滚动隐藏 + .scroll-area 唯一滚动容器 + 主题同步 / theme-color
├── api/                     # client.ts（fetch / 错误模型 / 图片地址 / TTL 90s + LRU 120 缓存 / in-flight 去重 / 12s 超时）、types.ts（契约类型，含 v1.7 可选字段）
├── router/index.ts          # hash 路由：#/gallery、#/favorites、#/settings
├── stores/                  # gallery（五段 + 分组记忆化 + 治理过滤）/ settings(v2) / favorites / profile(XP) / viewer / toast
├── views/                   # GalleryView / FavoritesView / SettingsView
├── components/
│   ├── header/              # ChannelTabs / SortSegmented / MediaSegmented
│   ├── gallery/             # ContextBar（搜索 / 作者 / 收藏上下文横幅）
│   ├── detail/              # PhotoStage / VideoStage / ThumbStrip / MediaToolbar / InfoPanel / ZoomLayer / types.ts
│   └── …                    # MastheadBar / DrawerNav / LightboxPane（详情浮层壳）/ MorphLayer / LevelBar / PostCard / PhotoCard / IconSprite / SkeletonGrid / StateBlock / ToastHost
├── composables/             # useMasonry（列分片 + 分组挂载 + 锚点）/ useCleanup（统一清理）/ useVideoHud（视频 HUD 状态机）
├── lib/                     # masonry / reveal / scrollAnchor / morph / governance / flags / thumb / download / idb / dialog / format / url / apiDoc
└── styles/                  # tokens.css（单一真源：颜色 / 形状 / 字体 / 间距 / 动效 / 层级）→ style.css → app.css → gallery-theme.css
```

`public/` 放品牌资产与 SW：`icon-64.svg`（母版）+ `icon-16/32/48/192/512.png`、`icon-maskable-192/512.png`、`apple-touch-icon-180.png`、`og-cover-1200x630.png`、`manifest.webmanifest`、`sw.js`（`cosgallery-images-v2`，只缓存图片请求，最多 600 条）。

## 浏览器侧存储

**localStorage**（四个键，互不混用）：

| 键 | 内容 |
|---|---|
| `cosgallery:settings` | 设置 v2：`version: 2` + `defaultProvider` / `defaultGame` / `pageSize` / `imageMode` / `theme` + `hideAi` / `blockedAuthors` / `autoplay` / `mediaFilter` / `sortSourceId`（`pageSize: 0` = 全部，即请求不带 `count`；`imageMode` 取 `direct` 或 `proxy`；`mediaFilter` 取 `all` / `image` / `video`）。缺 `version` 视为 v1，读出时经 `migrateSettings()` 升级 |
| `cosgallery:xp:v1` | 等级 XP（`stores/profile.ts`）：`{ v, xp, seen, daily, updatedAt }`；**不写进 settings** |
| `cosgallery:favorites-meta:v1` | 收藏导出元信息：`{ v, dirty, lastExportedAt, lastExportedCount }` |
| `cosgallery:flags` | 特性开关覆盖（可选）：`{ windowedMasonry?, morph?, perfOverlay?, detailDrawer? }`（当前仅 `windowedMasonry` 已接入 `GalleryView`，其余为预留）；也可用 URL `?flags=-windowedMasonry`（`?flags=none` 全关、`?flags=all` 全开） |

**IndexedDB**：库 `cosgallery`（v1）

- `favorites`：收藏记录，主键 = 图片 URL；字段 provider / post_id / post_url / url / title / author / game / source / created_at(ms) / width / height，可选 `dirty` / `exportedAt`
- `images`：图片 blob 尽力缓存，主键 = 图片 URL；字段 blob / saved_at / size
- 缓存被浏览器驱逐后，收藏页自动回落到远程 URL

## 单图下载

| provider | 方式 |
|---|---|
| `miyoushe` / `kuro` | CDN 带 `ACAO:*` → `fetch → blob → a[download]` |
| `skland` | 图片无 ACAO → `${API_BASE}/api/download?url=` 直接 a 标签（服务端 `attachment`） |

直连失败时自动回落到服务端中转；文件名取 URL 末段并保证带扩展名。

> **版权门禁**：`lib/governance.ts` 的 `resolveLicense()` 把 `republish_authorization` 归一化为三态（`allowed` 可保存 / `restricted` 仅浏览 / `unknown` 授权未知，默认允许保存）；`restricted` 时工具栏禁用保存按钮并给出原因（`downloadBlockedReason()`）。字段缺失一律按「未知」处理。

## 验收

```bash
# 1) 生产构建
pnpm build

# 2) 起 mock API（无后端时；fixture 是真实米游社数据快照）
node tests/mock-api.mjs --port 8974 &            # 默认：新字段形态（v2 fixture）
# node tests/mock-api.mjs --port 8974 --legacy & # 旧形状：只返回契约 v1 旧字段

# 3) 起预览站（代理 /api 到 mock 或真实后端）
API_TARGET=http://127.0.0.1:8974 pnpm preview --host 127.0.0.1 --port 4173 &

# 4) UI 验收（CDP + chromium）：基础断言组 56 条（51 + ΔN_base 5）
node tests/ui_check.mjs --base http://127.0.0.1:4173 --api http://127.0.0.1:8974 --out tests/screenshots
# 想保留基线截图时把 --out 指到别处（如 /tmp/shots），避免覆盖 tests/screenshots

# 5) 性能验收（CDP + chromium）：B1–B13，结果写 tests/perf-out/perf-<时间戳>.json
node tests/perf_check.mjs --base http://127.0.0.1:4173 --out tests/perf-out

# 或在 UI 验收里追加性能门禁（内部调用 perf_check，按 P1–P8 归组，共 64 条）
node tests/ui_check.mjs --base http://127.0.0.1:4173 --perf
```

### mock-api 两态

| 启动方式 | 数据形状 |
|---|---|
| `node tests/mock-api.mjs --port 8974`（默认） | 新字段形态：`posts[]` 带 `author_info` / `copyright` / `is_ai` / `forum`，feed `stats` 带 `bookmarks`，`/api/meta` 带 `channels`（fixture `tests/fixtures/feed-v2.json`） |
| `node tests/mock-api.mjs --port 8974 --legacy`（或环境变量 `MOCK_LEGACY=1`） | 契约 v1 旧形状：只返回旧字段（fixture `tests/fixtures/feed.json` / `bilibili.json`），用于验证「新字段整体缺失」时的降级路径 |

单次请求还能用 `?legacy=1`（强制旧形状）/ `?legacy=0`（强制新字段）临时覆盖启动参数；`feed-v2.json` 至少各含 1 条 `is_ai = true` 的 AI 样本、`republish_authorization = 1` 的禁止转载样本，以及新字段整体缺失的缺字段样本。

> 两态差异会体现在页面上：默认（v2）带 `is_ai` 样本，设置默认「隐藏 AI」开启时会隐藏 4 张 AI 图；`--legacy` 没有 `is_ai` 字段则一张都不隐藏。`ui_check` 的期望组数按 `/api/feed` 实际返回的字段自动分态。

### ui_check

`ui_check.mjs`（v4）基础断言组 **56 条**（51 + ΔN_base 5）：导航定身、无横向溢出、相邻帖子左右并排（新布局下改写为 `#feedGrid .post-card` 并按 `.mas-col` 分列读取）、卡片数 / 加载更多、
灯箱开关/切换/原图、390 抽屉、筛选行横向滚动、设置项 localStorage 持久化、
图片来源 direct/proxy、收藏 IndexedDB 增删；本轮新增 5 条 = 品牌资产同源（图标 / manifest / og:image 无外链）、排序-来源分段结构、治理过滤语义、窗口化瀑布流结构自洽（`data-*` 与 DOM 一致）、列内 DOM 顺序不变量。
截图与 `report.json` 输出到 `--out`（默认 `tests/screenshots/`）。`report.json` 带 `baselineVersion: ui_check-v4` 与 `totals { base, expectedBase, deltaBaseChecks, perf, total, skipped, matchesBaseline }`；基础组条数不等于 56 时脚本直接退出码 1。

`--api` 可指定直连 API（默认与 `--base` 同源，走站点代理）。

**`--perf`（默认关）**：`node tests/ui_check.mjs --base http://127.0.0.1:4173 --perf` 会用子进程调用 `tests/perf_check.mjs --base <同一 base> --out <OUT>/perf --port <PORT+3>`，读取它写出的 `perf-*.json`，把 B1/B2/B4/B5/B6/B7/B12/B13 结果按 **P1–P8** 归组（P1←B1 帧率、P2←B2 长任务、P3←B4 CLS、P4←B5 LCP、P5←B6 DOM / 单屏卡片、P6←B7 缩略策略与字节、P7←B12 连开连关残留、P8←B13 reduced-motion），每组一条 check 计入 `total`（带 `--perf` 共 **56 + 8 = 64** 条）；组内任一 fail 则该组 fail，整组 skipped 则记 skipped 不计入 `total`。不带 `--perf` 时，P1–P8 记 `skipped`（8 条，写进 `report.json` 的 `skipped` 与 `perf` 字段）、`total` 不含性能项。单独跑 `perf_check.mjs` 仍然可用（它的 `--perf` 只是兼容开关，默认即按预算判定）；两边调试端口错开（ui_check 9334 / perf_check 9337）。

### perf_check

`tests/perf_check.mjs` 用同一套 CDP 骨架测性能预算（阈值集中在脚本顶部 `BUDGETS`，`strict` 为验收档、`loose` 为放宽档）：

| 编号 | 指标 | strict 阈值 |
|---|---|---|
| B1 | 滚动帧率（页内 rAF，默认 5s） | 均值 ≥ 55fps，慢帧（<50fps）≤ 2 |
| B2 | 长任务（首屏后 10s） | 无 > 200ms；> 50ms ≤ 3 |
| B4 | CLS | 首屏 < 0.1；交互后 < 0.05 |
| B5 | LCP（本地 mock） | < 1200ms |
| B6 | DOM 节点数 / 单屏 PostCard | < 6000（窗口化 < 2000）/ ≤ 24 |
| B7 | 图片字节 | 首屏 12 张 ≤ 1MB；640w ≤ 80KB；400w ≤ 45KB |
| B12 | 泄漏探针（连开连关 20 次） | ghost = 0、`getAnimations()` = 0、清理探针不增长 |
| B13 | reduced-motion | 无 transform/opacity 运行动画，功能可用 |

常用参数：`--base`（被测站点）、`--out`（默认 `tests/perf-out`）、`--budget strict|loose`、`--report-only`（只采集不判定）、`--perf`（兼容开关）、`--skip-mobile`、`--raf-ms`、`--longtask-window`、`--leak-cycles`、`--help`。退出码 0 = 达标、1 = 有指标不达标、2 = 脚本 / 环境异常。
