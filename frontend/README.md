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
│   └── …                    # MastheadBar / DrawerNav / LightboxPane（详情浮层壳）/ MorphLayer / LevelBar / PostCard / PhotoCard / IconSprite / SkeletonGrid / StateBlock / ToastHost / PerfOverlay（本地性能浮层，默认不挂）
├── composables/             # useMasonry（列分片 + 分组挂载 + 锚点 + 卡片高度记忆回写；列宽观察绑真实网格容器）/ useCleanup（统一清理）/ useVideoHud（视频 HUD 状态机）
├── lib/                     # masonry（估算常量 + CardHeightCache 高度记忆 + `estimateCardHeightCached`）/ reveal / scrollAnchor / morph / governance / flags / perfOverlay / thumb / download / idb / dialog / format / url / apiDoc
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
| `cosgallery:flags` | 特性开关覆盖（可选）：`{ windowedMasonry?, morph?, perfOverlay?, detailDrawer? }` —— **四个开关都已接线**（见下「特性开关（flags）与性能浮层」，`perfOverlay` 默认关）；也可用 URL `?flags=-windowedMasonry`（`?flags=none` 全关、`?flags=all` 全开）或 `?perf=1` 单独开性能浮层 |

**IndexedDB**：库 `cosgallery`（v1）

- `favorites`：收藏记录，主键 = 图片 URL；字段 provider / post_id / post_url / url / title / author / author_avatar（v3，可选：作者头像原址，走同一套 `safeHttpUrl`，缺失 / 非法 → 收藏页回退首字圆牌）/ game / source / created_at(ms) / width / height，可选 `dirty` / `exportedAt`（IDB 值无 schema，加可选字段**不升 IDB 版本**）
- `images`：图片 blob 尽力缓存，主键 = 图片 URL；字段 blob / saved_at / size
- 缓存被浏览器驱逐后，收藏页自动回落到远程 URL

## 特性开关（flags）与性能浮层

四个开关定义在 `src/lib/flags.ts` 的 `FLAG_DEFAULTS`，覆盖优先级：**默认值 < `localStorage['cosgallery:flags']`（JSON）< URL `?flags=`**；启动时读一次快照，**改完刷新生效**。开关为 `false` 时调用方走改造前的旧路径（或干脆不挂新组件）：

| 开关 | 默认 | 管什么 | `false` 时 |
|---|---|---|---|
| `windowedMasonry` | 开 | 窗口化瀑布流（列分片 + 分组挂载：`lib/masonry.ts` / `lib/reveal.ts`） | 回退旧的行优先 Grid（`GalleryView`） |
| `morph` | 开 | 卡片 ↔ 详情一镜到底（WAAPI FLIP） | 打开 / 关闭都跳过 `runMorph`，改 160ms 纯淡入，不回飞、不建 ghost |
| `detailDrawer` | 开 | ≤960px 详情右栏的底部抽屉（入口 `#detailInfoBtn` / 遮罩 / 抓手） | 不提供抽屉：入口与抓手 `display: none`，信息栏常驻可滚（媒体 58fr / 信息 42fr） |
| `perfOverlay` | **关** | 本地性能浮层（`components/PerfOverlay.vue` + `lib/perfOverlay.ts`） | 组件根本不挂载 → 零 observer / 定时器 / rAF |

```text
# 关掉一个开关（排查一镜到底 / 移动抽屉 / 窗口化）
http://127.0.0.1:4173/?flags=-morph
http://127.0.0.1:4173/?flags=detailDrawer=0,windowedMasonry=0
# 全关 / 全开
http://127.0.0.1:4173/?flags=none
http://127.0.0.1:4173/?flags=all
# 等价写法（localStorage，URL 优先级更高）
localStorage.setItem('cosgallery:flags', '{"morph": false, "detailDrawer": false}')
```

`parseFlagsQuery` 认的写法：`all` / `*`、`none` / `off`、`name`、`-name`、`!name`、`name=1|0|true|false|on|off|yes|no|enable|disable|enabled|disabled`；未知名字与无法判定的写法一律忽略。`parseFlagsStorage` 只接受布尔值。

### 性能浮层（`?perf=1`）

本地诊断工具，**默认不显示**。两种打开方式任一即可：

- `?perf=1` —— 快捷参数，只点名浮层，与 `?flags=` 无关（`perfOverlayEnabled()` 里 `flag('perfOverlay') || perfQueryEnabled()`）；
- `?flags=perfOverlay` / `?flags=all` / `localStorage['cosgallery:flags'] = {"perfOverlay": true}`。

```text
http://127.0.0.1:4173/?perf=1
```

右下角半透明面板显示 **FPS / 长任务条数与最长耗时 / LCP / CLS / 资源字节 / 当前路由**；`position: fixed` + `pointer-events: none` + `aria-hidden`，**不参与布局**（不制造 CLS）、不可点击、不在无障碍树里。

采样开销刻意压低（这台 4 核 ARM 上浮层自己不许变成噪音）：帧率用 400ms 短窗口 rAF 采样、每 2000ms 才采一次（占空比约 20%，不常驻 rAF）；其余指标走 `PerformanceObserver`（longtask / layout-shift / largest-contentful-paint），资源字节仅在 1s 主刻度读一次 `performance.getEntriesByType('resource')`；卸载时 `disconnect` 全部 observer、清 interval、取消在飞 rAF（`livePerfCollectorCount()` 供单测断言不泄漏）。

## 单图下载

| provider | 方式 |
|---|---|
| `miyoushe` / `kuro` | CDN 带 `ACAO:*` → `fetch → blob → a[download]` |
| `skland` | 图片无 ACAO → `${API_BASE}/api/download?url=` 直接 a 标签（服务端 `attachment`） |

直连失败时自动回落到服务端中转；文件名取 URL 末段并保证带扩展名。

> **版权门禁**：`lib/governance.ts` 的 `resolveLicense()` 把 `republish_authorization` 归一化为三态（`allowed` 可保存 / `restricted` 仅浏览 / `unknown` 授权未知，默认允许保存）；`restricted` 时工具栏禁用保存按钮并给出原因（`downloadBlockedReason()`）。字段缺失一律按「未知」处理。

## 图片三档（网格 / 舞台 / 原图）

三个入口都在 `src/lib/thumb.ts`（纯函数）与 `src/api/client.ts`（按 provider 路由 + `imageMode`）：

| 档位 | 入口 | 微博 `*.sinaimg.cn` | 森空岛 `*.hycdn.cn` | Bilibili `*.hdslb.com` | OSS 四家（米游社 / 库街区 / HoYoLAB） | X（X-Proxy 的 pbs 媒体） | QQ 频道 `*.qpic.cn` |
|---|---|---|---|---|---|---|---|
| **网格缩略**（`GRID_THUMB_WIDTH = 640`；头像 / 氛围底 / 胶片条按各自 `width`） | `withThumb(url, width)` / `thumbUrlFor(url, provider, mode, width)` | `/mw1024/`（`width ≤ 320` 的用途落 `/small/`） | `?x-oss-process=style/thumbnail` | 路径后缀 `@640w.webp`（已有 `@…` 则替换，不叠加） | `?x-oss-process=image/resize,w_640,h_960/format,webp/quality,q_60`（`h = width × 1.5`） | `name=large` → `name=small` | `!/o=`、`!/m=`、`!/c=` → `!/b=` |
| **灯箱舞台**（预览档） | `withStagePreview(url)` / `stageUrlFor(url, provider, mode)` | `/orj1080/` | `?x-oss-process=style/thumbnail` | 原图 | 原图 | 原图（仍是 `name=large`） | 原图 |
| **原图**（下载 / `#lbOpen` 新窗口 / ZoomLayer「原图」） | `imageUrlFor(url, provider, mode)` | 裸原图 `/large/` | 裸原图 | 裸原图（不带 `@…`） | 裸原图 | 裸原图 | 裸原图 |

实测（2027-01，真实图：微博 36 张 / 森空岛 18 张）：

- **微博网格**：`/mw2000/` p50 555 KB / max 1467 KB → **`/mw1024/` p50 292 KB / max 642 KB**（用户口径「**清晰度优先**」；`/large/` 原图 136 KB ~ 7.17 MB；同批 `/mw720/` p50 110 KB / max 223 KB、`/mw690/` p50 147 KB、`/bmiddle/` p50 61 KB / 宽 440、`/small/` p50 8 KB / 宽 150–200）。取 1024 的理由：640 CSS 网格在 DPR 1 / 1.5 下正好 1:1、DPR 2 屏只放大 1.25×（`/mw720/` 要放大 1.78×）；不取 `/mw2000/` 是因为宽度只多 95%、字节却近 2 倍。
- **微博舞台**：`/orj1080/` 23–419 KB（p50 219 KB），覆盖 682px 的桌面舞台框；`/mw2000/` 341 KB–1.75 MB、`/large/` 最高 7.17 MB。
- **森空岛舞台**：`style/thumbnail` 15–72 KB（p50 35 KB）—— 用户口径「**省流量优先**」，与网格同档；代价是短边 492 在 682×640 的桌面舞台框上要放大 1.0–1.39×、略软（用户接受）。上一轮用的 `style/item_style` 是与裸原图同尺寸再编码（86–1397 KB、p50 690 KB，中位约 20 倍；裸原图 99–1774 KB / p50 853 KB），hycdn 没有 492 与全分辨率之间的中间档。要抠细节走缩放层 / 「原图」新窗口 / 下载（裸原图）。
- **森空岛网格**：`style/thumbnail` 15–72 KB（p50 35 KB）；hycdn 只认 `thumbnail` / `item_style` / `small` 三个样式名，`image/resize,*` 一律 403。
- **动图 / 视频**（`.gif` / `.mp4` / `.m4v` / `.mov` / `.webm`）**不降档**：压缩会丢动画或换格式。
- **B7 预算**：`perf_check.mjs` 的 B7 给微博单独一档 `thumbBytesMaxWeibo`（strict **768 KB** / loose **1.2 MB**）——sinaimg 没有 OSS 的质量 / 格式参数、出不了 webp，够不着 640w 的 80 KB 预算；按 `/mw1024/` 实测 max 642 KB 留约 20% 余量取 strict 768 KB，loose 放到 1.2 MB 吸收 CDN 抖动。它同时是「别偷偷换档」的回归门禁：退回 `/mw720/`（max 223 KB）不受罚，但升级到 `/mw2000/`（p50 555 KB / max 1467 KB）会判红。

## 验收

```bash
# 1) 生产构建
pnpm build

# 2) 起 mock API（无后端时；fixture 是真实米游社数据快照）
node tests/mock-api.mjs --port 8974 &            # 默认：新字段形态（v2 fixture）
# node tests/mock-api.mjs --port 8974 --legacy & # 旧形状：只返回契约 v1 旧字段
# node tests/mock-api.mjs --port 8974 --image-mode local &  # 图片改由本机 /mock-images/ 托管（LCP 去网络化）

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

### mock-api 分页语义

- **按整帖切页**：一页尽量装满 `PAGE_SIZE` 张，但**绝不把一帖拆到两页** → 相邻两页的 `post_id` 集合不相交（单帖图片数 > 页大小时，这一页就只有这一帖）。旧实现把新一页的图片挂回同一批 `post_id`，前端「同帖合成一张卡片」后已渲染的卡片会突然长高 400–1500px，把「加载更多」的 CLS 放大；现在相邻页不再交叠。
- **fixture 不够就克隆新帖**：需要更多页时 mock 克隆出 `post_id = <原 id>-r<周期>`、`post_url` 追加 `?mock_run=<周期>`、图片换成唯一 URL（CDN 模式 `/api/image?url=…&mock_idx=…`，本地模式按池内序号）；`/api/posts/<合成 id>` 也能取到详情（同样克隆 `post_url` 与图片地址）。克隆最多 64 轮，坏 fixture 不会转死循环。
- **显式 `count=N` 是单页精确截断**：返回恰好 N 张（与真实后端 `flatten_images(limit)` 一致），此时允许截断在某帖中间，但 `has_more=false` —— 不存在跨页重复。响应里的 `count` 回显请求值（缺省 / 0 → `null`）。

### mock-api 图片模式（与数据形状正交）

| 启动方式 | 图片 URL | 用途 |
|---|---|---|
| `node tests/mock-api.mjs --port 8974`（默认 `cdn`） | 真实 CDN 直链（米游社 / 库街区 / B 站） | 浏览器真实解码；但首屏字节、LCP 会带上公网网络与代理抖动 |
| `node tests/mock-api.mjs --port 8974 --image-mode local`（或 `--local-images` / `MOCK_IMAGE_MODE=local`） | `http://<host>/mock-images/cos-01@640w.webp?n=0` | 图片由 mock 自己托管（`tests/fixtures/local-images/`，640w webp 22–43 KB），**B5 LCP / B7 首屏字节测的是应用自身而不是 CDN + 代理** |

单次请求可用 `?local=1` / `?local=0` / `?image_mode=local|cdn` 覆盖启动参数；feed 响应里带 `image_mode` 字段标明这一响应用的是哪一档。作者头像（`author_info.avatar`）在本地模式下也换成本机 `avatar@96w.webp`，避免公网头像干扰 LCP。`/mock-images/` 走本机回环 http，`checkImageUrl` 只对这条路放行（不影响默认的 https 白名单校验）。默认行为完全不变，`ui_check` 不受影响。

> 注意口径：`--image-mode local` 只配合 `perf_check`（B5 LCP / B7 字节）使用 —— 这时图片来自本机 `/mock-images/`，`ui_check` 的「图片不是源站直连」断言（要求图片来源主机在白名单内）会判红，**不是回归**。`ui_check` 请用默认 `cdn` 模式跑。
>
> 本地测试图是 12 张 640w webp（`tests/fixtures/local-images/cos-01..12@640w.webp`，尺寸 640×427 ~ 640×1080，22–43 KB）+ 1 张 96×96 头像，用 Pillow 生成（渐变 + 噪点 + 线框，quality 80）：
> `Image.new + Image.effect_noise + ImageDraw → img.save(path, "WEBP", quality=80, method=4)`，体积落在 640w 缩略图预算（≤ 80 KB）内，可按需重新生成。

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
| B7 | 图片字节 | 首屏 12 张 ≤ 1MB；640w ≤ 80KB；400w ≤ 45KB；微博图床单独一档 ≤ 256KB（`thumbBytesMaxWeibo`，没有 webp / 质量参数） |
| B12 | 泄漏探针（连开连关 20 次） | ghost = 0、`getAnimations()` = 0、清理探针不增长 |
| B13 | reduced-motion | 无 transform/opacity 运行动画，功能可用 |

常用参数：`--base`（被测站点）、`--out`（默认 `tests/perf-out`）、`--budget strict|loose`、`--report-only`（只采集不判定）、`--perf`（兼容开关）、`--skip-mobile`、`--raf-ms`、`--raf-idle-ms`、`--longtask-window`、`--leak-cycles`、`--gpu`（`auto|vulkan|gl|swiftshader|off`）、`--swiftshader`、`--no-gpu`、`--help`。退出码 0 = 达标、1 = 有指标不达标、2 = 脚本 / 环境异常。

#### GPU：默认开启，并如实记录到底有没有硬件加速

脚本此前一直带 `--disable-gpu`，等于纯软件合成——那时量到的帧率反映的是「软件光栅化」而不是应用。
现在默认 `--gpu auto`：`--use-gl=angle --use-angle=vulkan --enable-features=Vulkan --enable-gpu-rasterization --ignore-gpu-blocklist`（headless 即可，不需要 X）。
在本机（Raspberry Pi 5，Broadcom V3D / Mesa 26.2.2）这是**唯一**能拿到硬件 GPU 的组合：
`glRenderer = "ANGLE (Broadcom, Vulkan 1.3.354 (V3D 4.2.14.0), V3DV Mesa-26.2.2)"`、`gpu_compositing=enabled`、`rasterization=enabled_force`。
其它档位：`--gpu gl`（ANGLE/GL，需要 X，没有 DISPLAY 时自动起 Xvfb；本机走这条路是 Mesa **llvmpipe** 软件 GL）、`--gpu swiftshader`（ANGLE/SwiftShader 回退档）、`--gpu off`（旧行为 `--disable-gpu`，仅用于前后对比）。

每轮都会把 GPU 事实写进报告：`env.gpu`（`featureStatus` / `devices` / `glRenderer` / `enabled` / `hardware` / `flags`，数据源是浏览器级 CDP `SystemInfo.getInfo`，即 chrome://gpu 的字段）+`env.gpuFlags`，并登记两条检查：
`GPU-process`（GPU 进程是否真的参与合成/光栅化，pass/fail）与 `GPU-hardware`（是否硬件光栅化；软件渲染器记 `note` 而不是 pass）。
注意：这条路上页内 `canvas.getContext('webgl')` 会返回 null，**不能**用页内 WebGL 判断 GPU 是否开启，要看 `SystemInfo.getInfo`。

**`--gpu auto` 会自校准（本机实测 GPU 反而更慢）**：这台 Pi 5 上，「GPU 进程启用」的三个档位全部比纯软件光栅化慢 100~1000 倍——
空闲 rAF：vulkan（硬件 V3DV）0.12~1.7fps、gl+Xvfb（llvmpipe）0.15fps、swiftshader 0.23fps，而 `--disable-gpu` 是 57~60fps。
所以 `auto` 会先用 GPU 档位起一个会话量 2s 空闲帧率，低于 `--gpu-min-idle-fps`（默认 20）就**回退到软件光栅化**并继续跑，
把探测数字写进 `env.gpuProbe`，两条 GPU 检查记 `note`（写明「探测后回退软件光栅化」+ 每个档位的数字）。
想强制某一档就用 `--gpu vulkan|gl|swiftshader|off`（不探测），`--no-gpu-probe` 则跳过探测直接用 auto 解析出的档位。

#### B1 自校准：空闲 rAF 基线 + 滚动/空闲比值

绝对帧率同时受「应用是否流畅」和「这台机器/这次负载能不能出 60 帧」影响（本机是 4 核 ARM，多任务时 load average 轻松 10+）。
所以 B1 现在先量一段**空闲 rAF 基线**（不滚动、与 `--raf-ms` 同样时长，默认 5s），再量滚动帧率：

- 空闲基线 ≥ `BUDGET.rafIdleBaselineMinFps`（strict 50fps）→ 按**绝对帧率**判定，`B1-mean` / `B1-slow` 的阈值与原来完全一致；
- 空闲基线低于门槛（或采集不到）→ 绝对断言如实记 `skipped`（detail 里带两个数字），改用 `B1-ratio` = 滚动 / 空闲 ≥ `BUDGET.rafScrollIdleRatioMin`（strict 0.85）判定，即「滚动不比空闲明显掉帧」。

两把尺子的数字都留在报告里：`metrics.{desktop,mobile}.rafIdle`、`.raf`、以及 B1 各条的 detail。`ui_check --perf` 的 P1 组同时覆盖 `B1-*` 的所有条目（含 `B1-ratio`）。

#### 测的是哪一版 / 哪一档图片

- `env.git`：`head` + `dirtyCount` + `dirtyFiles`（`git status --porcelain` 前 60 条）。并行开发时数字必须能归因到具体版本。
- `env.imageMode`：`local` / `cdn` / `mixed`（按首屏图片 URL 的 kind 判定）。B5（LCP）与 B7（首屏字节）只有在 `local` 档才是纯应用指标；`cdn` 档会带公网 CDN + 代理抖动。
- `env.system`：轮次结束时的 `loadavg` / `MemAvailable` / `swap` / 核数。这台机器常被并行的 vitest / preview / chromium 压到 load 10+、swap 几 GB，帧率与 LCP 必须结合它看。
- **B5 的 LCP 取「首屏快照」（交互前）**：页内 LCP observer 在没有真实用户输入时会一直更新，而本脚本用程序化滚动 + 点「继续加载」，于是第二页图片（~9s 后）会把 LCP 一路顶到 16s（实测：首屏 3528ms 段落 → 最终 16296ms 第二页图片）。所以 B5 断言用 `metrics.desktop.firstSnapshot.lcpMs`，交互后的最终值只写进 detail 作诊断。
- B2 窗口里既有应用的长任务也有脚本自身步骤的开销：`domSnapshot` 的 backdrop-filter 计数已从「逐节点 getComputedStyle（首屏 ~970 节点 ≈ 283ms + 强制 recalcStyle）」改成「只扫样式表 + 按选择器数元素」（毫秒级）；脚本步骤（`domBefore` / `images` / `rafIdle` / `rafScroll`）都打了 mark，`B2-*` 的 detail 会写明「其中 N 条与脚本自身步骤重叠（仍计入阈值）」，不靠排除把它们洗掉。

#### 推荐的两轮跑法（把 B1/B2/B5 拆开归因）

```bash
# ① 本地图片 + GPU：B5/B7 去网络化，B1/B2 在硬件 GPU 下测
node tests/mock-api.mjs --port 8974 --image-mode local &
API_TARGET=http://127.0.0.1:8974 pnpm preview --host 127.0.0.1 --port 4173 &
node tests/perf_check.mjs --base http://127.0.0.1:4173 --out /tmp/perf-out-local

# ② 真实 CDN + GPU：看 CDN + 代理对 LCP / 首屏字节的实际影响
node tests/mock-api.mjs --port 8976 &
API_TARGET=http://127.0.0.1:8976 pnpm preview --host 127.0.0.1 --port 4175 &
node tests/perf_check.mjs --base http://127.0.0.1:4175 --out /tmp/perf-out-cdn

# ③（可选）软件光栅化对照：同一站点加 --no-gpu 再跑一轮，env.gpuFlags 会记下 --disable-gpu
```
