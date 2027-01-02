# Cos 画廊 · CosGallery

> 一个**公开、只读、无账号**的 Cos 作品浏览站：聚合 **米游社 / 森空岛 / 库街区 / QQ 频道 / 微博 / Bilibili / HoYoLAB / X (Twitter)** 八家社区（网页前端当前展示前 7 家），覆盖 **9 款游戏 + Cosplay 综合**，浏览器打开就能看、能收藏、能单图下载。

[![API](https://img.shields.io/badge/API-v1-2f6f5e?style=flat-square)](docs/API-CONTRACT.md)
[![License](https://img.shields.io/badge/license-MIT-2f6f5e?style=flat-square)](LICENSE)
[![Vue](https://img.shields.io/badge/Vue-3-2f6f5e?style=flat-square)](frontend)
[![Cloudflare Workers](https://img.shields.io/badge/Workers-Hono-f38020?style=flat-square)](worker)
[![Tests](https://img.shields.io/badge/tests-pytest%20%2B%20vitest%20%2B%20CDP-2f6f5e?style=flat-square)](#-测试)

**在线体验**：**<https://cos.ailian.kdns.fr>**

> 部署形态：单个 Cloudflare Worker 同时托管前端静态资源与 `/api/*`（同源、免 CORS），数据缓存在 D1 + Cache API。

---

## 📸 界面

> **视觉：方案 B「黄黑工业风」** —— `#000` 底 + 酸黄 `#d8fa00` 唯一强调色、硬描边实体面板、5px 网点纹理、黄黑斜纹警条、非对称圆角与斜切标签；**暗色为默认**，亮色（白日写真）保留为 `[data-theme="light"]` 分支。

| 画廊（桌面） | 画廊（手机） |
|---|---|
| ![画廊](docs/screenshots/gallery-1440.png) | ![画廊手机](docs/screenshots/gallery-390.png) |

| 详情浮层（桌面双栏） | 收藏 |
|---|---|
| ![灯箱](docs/screenshots/lightbox-1440.png) | ![收藏](docs/screenshots/favorites-1440.png) |

| 设置（`<details>` 折叠分组） | 站内 API 文档 |
|---|---|
| ![设置](docs/screenshots/settings-1440.png) | ![API 文档](docs/screenshots/api-doc-1440.png) |

> `docs/screenshots/` 的六张概览图与 `frontend/tests/screenshots/` 里现有的自动截图基线仍是上一版「双主题」画面，**待按方案 B 重跑 `ui_check` 重拍**（`--out` 写回 `tests/screenshots/`，会连同 `report.json` 一起更新）。

---

## 目录

- [特性](#-特性)
- [数据源](#-数据源)
- [架构](#-架构)
- [快速开始](#-快速开始)
- [API](#-api)
- [测试](#-测试)
- [已知限制](#-已知限制)
- [常见问题](#-常见问题)
- [文档](#-文档)

---

## ✨ 特性

### 浏览

- **多源**：米游社（原神 / 崩坏3 / 星穹铁道 / 大别野 / 绝区零）、森空岛（明日方舟 / 终末地）、库街区（鸣潮）、QQ 频道（原神 / 绝区零 / 蔚蓝档案 / 鸣潮）、**微博**（与 X 相同的 9 个游戏分区 + Cosplay 综合）、**Bilibili**（与 X 相同的 9 个游戏分区 + Cosplay 综合，专栏图文）、HoYoLAB（原神 / 绝区零 / 星穹铁道）、X（API 保留、网页前端暂时隐藏）。
- **来源按游戏自适应**：热门 / 最新 / 日榜 / 周榜 / 月榜 / 搜索 / Cos 话题 / Cos 搜索。每款游戏只显示它真正支持的来源，由 `/api/meta` 决定，前端不硬编码。**除 QQ 频道外，其余数据源均支持 `search` 关键词搜索。**
- **微博数据源**：走微博 PC Ajax 搜索（`weibo.com/ajax/statuses/search`）与详情（`/ajax/statuses/show`），使用公开匿名游客 Cookie（`genvisitor2` 铸造，不消耗个人账号）；搜索逻辑与 X 源一致（10 分区、固定查询词池 `hot/latest`、`search` 用关键词并自动补 `cosplay`/游戏名、hasCos + 游戏别名过滤）；识别并返回帖子 `#话题#` 标签（`topic_struct` + 正文正则）；图片/视频 CDN 有严格 Referer 防盗链，服务端强制流式中转。
- **Bilibili 数据源**：只搜 B 站**专栏**（`search_type=article`，`hot` 用 `order=click`、`latest`/`search` 用 `order=pubdate`），匿名游客 Cookie 来自 `/x/frontend/finger/spi`（`buvid3/buvid4`，缓存 6h，不消耗个人账号）；查询池/过滤与 X 源一致（10 分区、hasCos + 游戏别名、标签取 `#话题#`）；详情抓 `/read/cv<id>/?from=search` 跳转后的 `/opus/<id>` 页面并解析 `window.__INITIAL_STATE__.detail`，正文图片取 `MODULE_TYPE_CONTENT` 的 `pic.pics`；图片 CDN `i*.hdslb.com` 有 `ACAO:*` 和长缓存，网格缩略图用 `@640w.webp`。
- **Bilibili 生产中转**：Cloudflare Worker 出口直连 B 站易被 412 风控；生产 Worker 配置 `BILI_RELAY_URL=https://bilibili-proxy.sumuxi.cfd` + `BILI_RELAY_SECRET`（Cloudflare secret，值为 EdgeOne relay 的 `BILI_RELAY_SECRET`），由 EdgeOne 中转签名转发 B 站 API/页面（HMAC-SHA256，仅 `api.bilibili.com`/`www.bilibili.com`）。未配置或 relay 不可用时自动回退直连。
- **二步筛选（服务端）**：先按「数据源 + 游戏 + 来源」选分类，再添加自定义关键词（全部需出现，AND；可多个、可点标签）。关键词随 `GET /api/feed?keywords=` 传给后端，被拼进上游搜索关键词（如 `cosplay` + `kigurumi` → `cosplay kigurumi`），返回前再校验标题/正文/标签/作者；不预取全部分区，每页仍按原有分页拉取。
- **米游社视频与标签**：米游社视频帖（`view_type=5`）用 `vod_list` 1080P mp4 播放；帖子标签（`topics`）随 feed/detail 返回。
- **窗口化瀑布流**：`lib/masonry.ts` 贪心最短列把帖子分列（高度估算：多图模型 **4 列 1:1 + 奇数张尾图单独一行**，估算常量按实测为帖头 64 / 标签 32 / 描边 2px；`ResizeObserver` 实测回填 + **卡片高度记忆**：实测高度按「列宽桶 1px + 宽高比桶 0.001 + 图片数 + 有无标签」缓存、LRU 500 条，同特征卡片估高直接复用、≤1px 抖动不回写、列宽变化自动换桶；被 `content-visibility` 跳过的样本不参与回填，容器宽度观察绑在真实网格容器上），按组挂载（IntersectionObserver，root = `.scroll-area`，上下各 1000px）；**总组数 > 24 或 挂载带内组数 > 24** 才启用窗口化（原「单屏估算 PostCard > 24」在 1440×900 / 3 列下一屏只有约 12 张、数学上永远达不到，已弃用），未挂载组用估算高度占位；切换来源 / 排序 / 筛选 / 分页前后用 `lib/scrollAnchor.ts` 以 instant 方式复位滚动锚点；列分片恒开。关掉特性开关 `windowedMasonry` 可回退旧的行优先网格。
- **一镜到底 morph**：卡片 → 详情（320ms）/ 详情 → 卡片（210ms）的共享元素飞行，WAAPI 两层 transform、连点复用飞行中的 ghost、`prefers-reduced-motion` 整段短路。
- **双栏详情**：`components/detail/` 拆出 `PhotoStage` / `VideoStage` / `ThumbStrip` / `MediaToolbar` / `InfoPanel` / `ZoomLayer`，桌面双栏（左舞台 + 右信息栏），≤960px 右栏变底部抽屉；键盘 ←/→、Esc、缩略图条、缩放层、下载 / 原帖 / 保存门禁。
- **排序与内容筛选**：`SortSegmented`（热门 / 最新，取值来自 `/api/meta`，记忆在 `settings.sortSourceId`）+ `MediaSegmented`（全部 / 图文 / 视频，`settings.mediaFilter`，只影响展示不重新请求）；来源行仍保留日榜 / 周榜 / 月榜 / 搜索。
- **内容治理**：设置里可**隐藏 AI 标记作品**（只认 `is_ai === true`）、**屏蔽作者**（按 `author` / `author_info.nickname` / `author_info.uid` 精确匹配，上限 200 条）；详情按转载授权三态显示 **可保存 / 仅浏览 / 授权未知**，`republish_authorization === 1` 时禁用保存原图。字段缺失一律按「未知」降级。
- **等级 XP**：看帖 / 收藏攒 XP，顶栏 `LV` 徽章 + 称号 + 进度条（**独立键 `cosgallery:xp:v1`**，1–60 级、每日上限 120）。
- **自动连播**：灯箱内图片 2000ms 自动推进、视频播完自动下一帧 / 下一帖，顶栏可开关；视频 HUD 无操作 3s 自动隐藏，进度用 `transform: scaleX()`。
- **PWA 与图标**：新品牌图标（`icon-64.svg` 母版 + 16/32/48/192/512 PNG、maskable 与 apple-touch-icon）+ 同源 `manifest.webmanifest`，可「添加到主屏幕」。
- **灯箱**：方向键切换、Esc 关闭、原帖入口、缩放层看原图（右上「原图」新窗口也走原图）。舞台主图按 provider 走**预览档**：微博 `/orj1080/`、森空岛 `?x-oss-process=style/thumbnail`（短边 492、15–72 KB；省流量优先，桌面舞台放大 1.0–1.39× 略软），其余 6 源即原图；**自动连播要等主图 `load` / `error` 落定后才开始计 2000ms**（避免 2s 抢跑把大图切走）。
- **移动端适配**：≤960px 详情右栏变底部抽屉（`.lb__drawer` 压过舞台、`.lb__info-scrim` 遮罩，点遮罩或下滑 220px 收起）；工具栏按钮统一 44×44 且同一行；移动舞台高 674px；≤720px 页头精简（行高 48 / 品牌 26）、筛选区折叠成「摘要条 + 44px 筛选按钮」（**390 首屏首卡 y 515 → 262**）、频道 / tab 行单行横滚并只在溢出时挂 mask、卡片间距 16 → 10；设置 / 收藏页同样重排；`App` / `DrawerNav` / `Toast` / `FAB` 补 `env(safe-area-inset-*)`，**360 / 390 全页无横向滚动**。

### 性能

- **窗口化渲染**：按组挂载 + 估算高度占位（见上「窗口化瀑布流」）；卡片角标与详情舞台改用不透明实底，**滚动区内不再有 `backdrop-filter` 模糊层**（仅桌面页头、灯箱、模态三处固定浮层保留毛玻璃）；`content-visibility: auto` 只作辅助（Safari 不支持，窗口化不依赖它）。
- **CDN 缩略图**：网格按 640px 取 webp 缩略图（原图 1.0~1.6 MB → 30~38 KB），**一页下载量从约 50 MB 降到约 1.3 MB**；OSS 主机（米游社 / 库街区 / HoYoLAB）再叠高度上限 `h_1.5w`（`w_640,h_960`）与 `quality,q_60`，压住超长竖图（实测移动端单图最大 135,648 → 74,091 B、桌面单图 58,983 → 30,696 B、移动首屏 12 张合计 731,778 → 417,662 B）；森空岛使用官方 OSS 样式 `?x-oss-process=style/thumbnail`（4590×4590 / 511 KB → 492×492 / 29 KB）；Bilibili 使用 `@640w.webp`（1080×1920 / 348 KB → 640×1138 / 45 KB）；微博网格用 `/mw1024/`（`/mw2000/` p50 555 KB / max 1467 KB → `/mw1024/` p50 292 KB / max 642 KB，36 张实测；按用户「清晰度优先」口径取 1024 宽，不用更小但更糊的 `/mw720/` p50 110 KB / max 223 KB），≤320 宽的用途（灯箱氛围底 / 胶片条）落 `/small/`（200×133 / 14.5 KB）。
- **图片三档**：**网格**走 `lib/thumb.ts` 缩略图；**灯箱舞台**走预览档（`stageUrlFor()`：微博 `/orj1080/`、森空岛 `style/thumbnail`，其余 6 源即原图）；**原图**只用于下载、`#lbOpen` 新窗口与 ZoomLayer「原图」（`imageUrlFor()`）——实测微博点开详情主图 **11.96 s → 0.84 s**、同窗口图片字节 **9.74 MB → 0.55 MB**；morph 用已解码的缩略图；卡片以 `aspectRatio` 内联占位 + `is-loaded` 淡入，避免布局抖动（CLS）。
- **API 响应缓存**：`api/client.ts` 内存缓存 TTL 90s、LRU 120 条、同键 in-flight 去重、12s 超时；只缓存成功响应，`refresh=1` 跳过读缓存。
- **服务端只搬 JSON**：图片字节不经过后端、不落盘、不缓存，全部由浏览器直连 CDN。
- **浏览器图片缓存**：`index.html` 头部尽早注册 Service Worker（`frontend/public/sw.js`，缓存名 `cosgallery-images-v2`，`activate` 阶段清旧版本），对 `/api/image` 与图片 CDN 的 GET 请求做 Cache Storage cache-first（最多 600 条），滚动回看/刷新直接命中本地缓存；森空岛图床（`bbs.hycdn.cn`）缺少 `Cache-Control`，其图片与微博一样统一走 `/api/image?stream=1`（响应带 `Cache-Control: public, max-age=86400`），因此 Service Worker 不可用的环境（局域网 HTTP）也能命中浏览器 HTTP 缓存。
- **两级缓存**：Worker 用 Cache API（L1）+ D1（L2），后端用 SQLite；SWR（先返回旧值、后台刷新）+ 上游故障降级（`STALE-ERROR`）。
- **性能验收**：`frontend/tests/perf_check.mjs`（CDP + 页内 rAF / longtask / layout-shift / LCP 采样）覆盖 B1 帧率、B2 长任务、B4 CLS、B5 LCP、B6 DOM 节点 / 单屏 PostCard、B7 图片字节、B12 ghost / 动画 / 清理探针残留、B13 reduced-motion。
- **首屏拆包**：详情浮层 `LightboxPane` 改 `defineAsyncComponent` 按需 chunk（12.49 KB gz，`main.ts` 首屏空闲后预取）——首屏 index JS gz **64,018 → 80,250 B**、CSS gz **15,785 → 22,840 B**（预算 ≤ 40 KB，达标）。

#### 性能实测（before / after）

| 指标 | 改造前 | 改造后 |
|---|---|---|
| 首屏 index JS gz | 64,018 B | **80,250 B**（+ 按需 chunk 12.49 KB gz） |
| 首屏 CSS gz | 15,785 B | **22,840 B**（预算 ≤ 40 KB） |
| `.scroll-area` 内 `backdrop-filter` | 43（全文档 46） | **0**（全文档 2：桌面页头 + 未打开的灯箱） |
| 窗口化 / DOM 节点 | 无窗口化，18 帖全量 2,204 节点 | 34 帖 fixture：`data-windowed=1`、total 28 / mounted 9 / placeholder 19、**640** 节点 |
| 首屏 CLS | 0.0001 | **0.0458**（< 0.1 达标；主因骨架 → 真卡替换 0.0375） |
| 加载更多 CLS | 0.211 | **0.2498**（其中 0.2109 是页脚被顶下去的固有位移，与 before 同源；新增部分 0.206 → 0.0388；列归属搬移 8/12 → 0/12） |
| 滚动期 CLS（R5 高度记忆前后，1440×900 本地图 mock、先加载 2 页到 43 组再滚） | 0.1383（7 条位移） | **0**（0 条位移；未挂载占位 vs 真高 avg **0.2px** / p95 **0.4px**，43 张）；加载更多 0.4564 → **0.4451**（余下 0.445 全是 `feed-more` / 页脚位移，`mas-cell` 占位位移 0.095 → 0） |
| 缩略图字节 | 移动单图最大 135,648 B / 桌面单图 58,983 B / 移动首屏 12 张 731,778 B | **74,091 B / 30,696 B / 417,662 B** |
| 微博网格缩略（36 张实测） | `/mw2000/` p50 555 KB / max 1467 KB | **`/mw1024/` p50 292 KB / max 642 KB**（清晰度优先；B7 微博单独一档 strict 768 KB / loose 1.2 MB） |
| 灯箱舞台主图（微博 / 森空岛） | 原图：微博 136 KB–7.17 MB、森空岛 99–1774 KB（p50 853 KB） | 微博 `/orj1080/` **23–419 KB**（p50 219 KB）、森空岛 `style/thumbnail` **15–72 KB**（p50 35 KB）；`#lbImg` 可见 **11.96 s → 0.84 s**、同窗口图片字节 **9.74 MB → 0.55 MB** |
| 无限动画残留（B12） | 连开连关 20 次后 36 个（扫光无限循环） | **1** 个（扫光 0，剩下为灯箱关闭过渡，1.2–2.0 s 自动归零）；reduced-motion 下 0 |
| 首开详情（B8） | 1,912 ms | **615 ms**（热 498 ms）；morph 320 / 210 ms、ghost 残留 0 |
| 滚动帧率（B1）/ 长任务（B2）/ LCP（B5） | 8.6 fps / 33 条 >50ms / 8.5 s | **待空载复测**：采集时 loadavg 7–20，before 与 after 同负载交替测得基本持平，均未达预算 |

> **图片档位口径（用户拍板，两次取舍相反，以最新为准）**：**微博网格要清晰度** → `/mw1024/`（p50 292 KB / max 642 KB；640 CSS 网格在 DPR 2 屏上只放大 1.25×，上一轮 `/mw720/` 要放大 1.78×、偏软）；**森空岛舞台要省流量** → `style/thumbnail`（15–72 KB / p50 35 KB vs 上一轮 `style/item_style` 86–1397 KB / p50 690 KB，中位约 20 倍；682×640 桌面舞台放大 1.0–1.39× 略软，用户接受；hycdn 只有 `thumbnail` / `item_style` / `small` 三档，没有中间档）。两处代价见上表与「已知限制」；`/mw2000/` 仍被挡住，`width ≤ 320` 仍落 `/small/`，舞台的 `/orj1080/` 不变。
>
> 「窗口化 / DOM 节点」行的「34 帖 fixture」是当时的分页前夹具口径；R5 之后 mock 默认就有 5 页 / 45 个 `post_id`（首屏 13 组 → 第 3 页后 35 组 > 阈值 24），`data-windowed` 默认会从 0 变 1，该行数字仅作历史对照。
>
> B1 / B2 / B5 受机器负载主导（`fps ∝ 1/loadavg`），本轮**不下结论**，需在 loadavg < 2 的空载机器上重跑 `perf_check.mjs`。其余指标不受负载影响。B12 的 `getAnimations()` 残留按「轮询等待归零、最多 2000 ms，超时才算残留」判定（`--anim-settle` 可调），B13 仍要求 0。完整对照表与采集方法见 [CHANGELOG.md](CHANGELOG.md) 的「性能（before / after）」。

### 隐私

- **零账号、零上传**：收藏存浏览器 IndexedDB，设置存 localStorage；服务端不保存任何用户数据。
- **无写接口**：整个 API 只有 GET，没有"服务器替你下载"的能力。

---

## 🎮 数据源

| provider | 展示名 | 游戏 | 游客态方案 | 图片 CORS | 单图下载 |
|---|---|---|---|---|---|
| `miyoushe` | 米游社 | 原神、崩坏3、星穹铁道、大别野、绝区零 | 公开接口 | `*` | 前端直下 |
| `skland` | 森空岛 | 明日方舟、终末地 | 游客 token + HMAC 签名 | **无** | `/api/download` 中转 |
| `kuro` | 库街区 | 鸣潮 | 随机 `devCode` | `*` | 前端直下 |
| `qq` | QQ 频道 | 原神、绝区零、蔚蓝档案、鸣潮 | 固定公开游客 Cookie | 防盗链（需 no-referrer） | 直下/失败回退 `/api/download` |
| `weibo` | 微博 | 与 X 相同的 10 个分区 | 匿名游客 Cookie（genvisitor2） | **无** | `/api/download` 中转 |
| `bilibili` | Bilibili | 与 X 相同的 10 个分区 | 匿名 buvid Cookie（finger/spi） | `*` | 前端直下（失败回退 `/api/download`） |
| `hoyolab` | HoYoLAB | 原神、绝区零、星穹铁道 | 公开接口（API 国内需代理） | **无** | `/api/download` 中转 |
| `x` | X (Twitter) | 原神、绝区零、星穹铁道、鸣潮、终末地、白银之城、异环、蔚蓝档案、明日方舟、Cosplay 综合 | 经 X-Proxy（服务端 X Cookie，cosgallery 不保存） | `*`（X-Proxy 媒体） | 前端直下 |

来源统一 id：`hot` / `latest` / `daily` / `weekly` / `monthly` / `curated` / `search` / `topic` / `cos`。**实际支持哪些以 `/api/meta` 为准。** X 的 `hot` = 上游 `Top`、`latest` = 上游 `Latest`；Bilibili 的 `hot` = `order=click`、`latest`/`search` = `order=pubdate`；`search` 除 QQ 频道外全部支持（7 家）。

> 所有数据源都**不需要用户登录**：森空岛走匿名 token 接口拿签名密钥，库街区的 `devCode` 由客户端随机生成即可，HoYoLAB 走公开社区接口，微博 / Bilibili 用公开匿名游客 Cookie；X 的搜索由独立的 X-Proxy 用服务端 Cookie 代理，cosgallery 不保存任何 X 账号信息。

> HoYoLAB 的 API（`bbs-api-os.hoyolab.com`）在国内无法直连，后端需配置代理：`COS_HOYOLAB_PROXY=http://127.0.0.1:7897`（未设置时回退 `COS_PROXY`）。图片 CDN `upload-os-bbs.hoyolab.com` 国内可直连。Cloudflare Worker 跑在境外边缘，不需要代理。

> X 的 API 与图片 CDN 在国内都无法直连，统一由 **X-Proxy**（独立项目，Cloudflare Worker 或本地 dev server）代理：后端配 `COS_X_PROXY_BASE`、Worker 配 `X_PROXY_BASE`。X-Proxy 的搜索依赖登录 Cookie，只读用途；Cookie 失效时 X 源会返回 502，不影响其他源。

---

## 🏗 架构

```
浏览器（Vue 3 静态站）
   │  只发 GET /api/*
   ▼
边缘 API（Cloudflare Worker + Hono）─── 或 ─── 自托管 API（FastAPI）
   │  ├─ 缓存：Cache API + D1          └─ 缓存：SQLite
   │  └─ 限流：per-IP 令牌桶
   ▼
上游社区接口（米游社 / 森空岛 / 库街区 / QQ 频道 / 微博 / Bilibili 专栏 / HoYoLAB / X-Proxy）
   │
   └── 图片：浏览器直连 CDN（不经过任何后端）
```

```
cosgallery/
├── backend/      FastAPI + Python 3.13   参考实现 / 自托管 API
├── frontend/     Vue 3 + Vite + TS       静态站（构建产物上 Pages / 任意静态托管）
├── worker/       Hono + TypeScript       生产 API（Worker + D1 + Cache API）
└── docs/         API 契约、接口文档、架构、部署、CF 评估
```

| 端 | 职责 | 技术 | 测试 |
|---|---|---|---|
| `backend/` | 同一份契约的 Python 实现，本地开发与自托管 | FastAPI · httpx · pydantic | pytest 全量单测 |
| `frontend/` | 全部 UI；收藏/设置落浏览器 | Vue 3 · Pinia · Router · Vite | CDP 全量断言 |
| `worker/` | 生产 API：转发 + 整形 + 缓存 + 限流 | Hono · D1 · Cache API | vitest 全量单测 |

三端共用一份冻结契约：[docs/API-CONTRACT.md](docs/API-CONTRACT.md)。

**前端结构（`frontend/src`）**

| 目录 | 内容 |
|---|---|
| `components/header/` | `ChannelTabs`（频道 tabs + 滑动指示块）、`SortSegmented`（热门 / 最新）、`MediaSegmented`（全部 / 图文 / 视频） |
| `components/gallery/` | `ContextBar`（搜索 / 作者 / 收藏上下文横幅） |
| `components/detail/` | `PhotoStage` / `VideoStage` / `ThumbStrip` / `MediaToolbar` / `InfoPanel` / `ZoomLayer` + `types.ts` |
| `components/` | `MastheadBar` / `DrawerNav` / `LightboxPane`（详情浮层壳）/ `MorphLayer` / `LevelBar` / `PostCard` / `PhotoCard` / `IconSprite`（内联图标精灵）/ `SkeletonGrid` / `StateBlock` / `ToastHost` |
| `lib/` | `masonry`（列分片 + 高度估算）、`reveal`（分组挂载）、`scrollAnchor`（锚点复位）、`morph`（一镜到底）、`governance`（治理过滤）、`flags`（特性开关）、`thumb`（缩略策略）、`download`、`idb`、`dialog`、`format`、`url`、`apiDoc` |
| `composables/` | `useMasonry`、`useCleanup`（rAF / 定时器 / AbortController / observer 统一清理 + 泄漏探针）、`useVideoHud` |
| `stores/` | `gallery`（五段：元数据 / 查询条件 / 列表与游标 / 治理过滤与分组 / 动作，分组记忆化）、`settings`（v2）、`favorites`（IndexedDB + dirty / 导出元信息）、`profile`（XP）、`viewer`、`toast` |
| `styles/` | `tokens.css`（**单一真源**：颜色 / 形状 / 字体 / 间距 / 动效 / 层级）→ `style.css` → `app.css` → `gallery-theme.css` |

> **当前前端数据源显示说明**：API 固定返回 8 个 provider（miyoushe / skland / kuro / qq / weibo / bilibili / hoyolab / x）；页面暂时隐藏 X (Twitter) 源（在前端 store 层过滤 `id === 'x'`），网页展示 7 个数据源。后端与 Worker 的 X provider 代码完整保留；如需恢复展示，删除 `frontend/src/stores/gallery.ts` 中 `HIDDEN_PROVIDER_IDS` 的 `'x'` 并还原两处文案即可。
>
> **界面主题**：方案 B「黄黑工业风」——暗色为默认视觉（`#000` + 酸黄 `#d8fa00`），亮色（白日写真）保留为 `[data-theme="light"]` 分支，顶栏可一键切换；令牌统一定义在 `frontend/src/styles/tokens.css`。
>
> **特性开关**：`localStorage['cosgallery:flags']` 与 URL `?flags=`（`?flags=-windowedMasonry`、`?flags=none`、`?flags=all` …）可覆盖开关表，启动时读一次、改完刷新生效，见 `frontend/src/lib/flags.ts`；**四个开关都已接线**：`windowedMasonry`（关 → 回退旧行优先 Grid）、`morph`（关 → 160ms 纯淡入、不回飞、不建 ghost）、`detailDrawer`（关 → 移动端不提供信息抽屉，信息栏常驻）、`perfOverlay`（**默认关**）。
>
> **性能浮层**：`?perf=1`（快捷参数）或 `?flags=perfOverlay` 打开右下角浮层 —— FPS / 长任务 / LCP / CLS / 资源字节 / 当前路由；`position: fixed` 不参与布局（不制造 CLS），默认连组件 chunk 都不下载。
>
> **持续集成**：仓库已配置 GitHub Actions（`.github/workflows/ci.yml`）：后端 ruff + pytest、Worker 文档同步校验 + typecheck + vitest、前端 typecheck + build。

---

## 🚀 快速开始

**要求**：Python 3.10+、Node 18+、pnpm。

### 本地跑起来

```bash
# ⓪ X 源需要先跑 X-Proxy（独立项目；内部走 127.0.0.1:7897）
cd ../X-Proxy
npm install
npm run dev            # http://127.0.0.1:8787

# ① 后端 API → http://127.0.0.1:8973
cd ../cosgallery/backend
python3 -m pip install -r requirements.txt
# HoYoLAB / X 都需要代理链路：HoYoLAB 直连代理，X 走 X-Proxy
COS_HOYOLAB_PROXY=http://127.0.0.1:7897 \
COS_X_PROXY_BASE=http://127.0.0.1:8787 \
COS_X_MEDIA_BASE=https://x.ailian.kdns.fr \
python3 -m cosgallery --host 127.0.0.1 --port 8973

# ② 前端 → http://127.0.0.1:5173（/api 自动代理到 8973）
cd ../frontend
pnpm install
pnpm dev
```

> 不跑 X-Proxy 时其余四源正常，X 源会返回 502；X-Proxy 的 Cookie 配置见其 README。
> 本地 API 走 8787，但 **图片/视频默认仍从线上 `x.ailian.kdns.fr` 加载**（`COS_X_MEDIA_BASE`），避免把本地 8787 地址带进浏览器；全本地联调可把它设成 8787。

验证：

```bash
curl -s http://127.0.0.1:8973/api/health
curl -s "http://127.0.0.1:8973/api/feed?provider=skland&game=%E7%BB%88%E6%9C%AB%E5%9C%B0&source=latest" | head -c 200
```

### 本地验证 Worker（可选）

```bash
cd worker
pnpm install
pnpm db:migrate:local
pnpm dev            # http://127.0.0.1:8787
pnpm test
```

### 部署到 Cloudflare（本站的线上形态）

单个 Worker 同时提供静态站与 API，**同源、免 CORS**：

```bash
# 1) 建 D1 并建表
cd worker
pnpm db:create                    # 把返回的 database_id 填进 wrangler.toml
pnpm db:migrate:remote

# 2) 构建前端（同源部署不需要 VITE_API_BASE）
cd ../frontend && pnpm build

# 3) 部署（会自动把 docs/API.md 同步进 Worker 再上传）
cd ../worker && CLOUDFLARE_API_TOKEN=xxx pnpm deploy
```

`wrangler.toml` 里用 `[assets]` 指向 `../frontend/dist` 同源托管前端；`workers_dev = true` 直接给出 `cosgallery.<account>.workers.dev`。**不写 `custom_domain` 路由**——线上 `cos.ailian.kdns.fr` 是外部托管的 CNAME 链（Pages/SaaS 反代 → workers.dev），Workers 无法接管（deploy 会报 `100117`）；若要让 Worker 自己接管域名，先删该主机名的 CNAME 再改回 `custom_domain = true`，或改用 `zone_name` 的 zone route（见 `worker/wrangler.toml` 注释与 `docs/DEPLOY.md` §7）。

> 也可以拆成 Pages（前端）+ Worker（API）两个项目，此时需要设 `VITE_API_BASE` 与 `CORS_ORIGINS`。

完整步骤见 [docs/DEPLOY.md](docs/DEPLOY.md)，成本与限制见 [docs/cloudflare-worker.md](docs/cloudflare-worker.md)。

---

## 🔌 API

公开只读、无需鉴权、按 IP 限流。基地址 `https://<你的域名>/api`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查（探针，不访问上游） |
| GET | `/api/meta` | 数据源 / 游戏 / 可用来源（前端选项来源） |
| GET | `/api/feed` | 帖子与图片列表（游标分页） |
| GET | `/api/posts/{post_id}` | 单帖详情 |
| GET | `/api/image` | 图片流式代理（白名单） |
| GET | `/api/download` | 单图下载中转（`attachment`，20 MB 上限） |
| GET | `/api/openapi.json` · `/api/docs.md` | OpenAPI 3.1 / 中文文档 |

```bash
# 取一页森空岛「终末地」最新，前 12 张
curl -s "https://<你的域名>/api/feed?provider=skland&game=%E7%BB%88%E6%9C%AB%E5%9C%B0&source=latest&count=12"
```

响应头：`X-Request-ID` · `X-API-Version: 1` · `X-Cache: HIT|MISS|STALE|BYPASS` · `X-RateLimit-*`。
错误统一为 `{detail, code, request_id}`，错误码见 [docs/API.md](docs/API.md)。

> 站点内也有文档：**设置页 → 04 API 参考**，直接渲染 `/api/docs.md`，不用翻仓库。

---

## 🧪 测试

| 命令 | 覆盖 |
|---|---|
| `cd backend && python3 -m pytest -q` | pytest 全量：契约、五源解析/搜索/服务端关键词、缓存 SWR、限流、SSRF 白名单与安全边界 |
| `cd frontend && pnpm typecheck && pnpm build` | 类型检查 + 构建 |
| `cd frontend && pnpm test:unit` | vitest 单测（**308 项**）：治理过滤、设置 v2、API 缓存、瀑布流 / 滚动锚点 / 卡片高度记忆、morph、XP、收藏元信息、缩略策略 / 舞台预览档、flags 分支、性能浮层等 |
| `cd frontend && node tests/ui_check.mjs --base http://127.0.0.1:4173` | CDP 基础断言组 **56 条**（51 + ΔN_base 5）：导航定身、无横向溢出、相邻帖子并排、灯箱、收藏 IndexedDB、设置持久化、数据源出图、下载、品牌资产同源、治理过滤、瀑布流结构；加 `--perf` 追加性能门禁 P1–P8（总 64 条） |
| `cd frontend && node tests/perf_check.mjs --base http://127.0.0.1:4173` | 性能验收（CDP）：滚动帧率、长任务、CLS、LCP、DOM 节点、图片字节、ghost / 动画残留、reduced-motion；`--budget strict\|loose`、`--report-only` |
| `cd worker && pnpm typecheck && pnpm test` | vitest 全量：路由、缓存、限流、图片校验、签名向量、五源搜索/标签/视频/服务端关键词 |
| `cd worker && LIVE=1 pnpm exec vitest run tests/live.manual.test.ts` | 4 项真实上游联调（默认跳过） |

> 性能验收走 `--perf`（默认关）：`node tests/ui_check.mjs --base … --perf` 会以子进程调用 `tests/perf_check.mjs`，把 B1/B2/B4/B5/B6/B7/B12/B13 按 P1–P8 归组计入 `total`（56 + 8 = 64）；未带 `--perf` 时性能组记 `skipped`、不计入 `total`。单独跑 `perf_check.mjs` 也行（它的 `--perf` 只是兼容开关，默认即按预算判定）。`mock-api.mjs` 默认返回带新字段的数据（含 `is_ai` 样本，默认「隐藏 AI」开启时会少 4 张图），加 `--legacy` 可回到契约 v1 旧形状。

---

## 🧱 已知限制

- **灯箱舞台是预览档，不是原图**：微博舞台 `/orj1080/`（1080 宽、23–419 KB）；森空岛 `style/thumbnail`（短边 492、15–72 KB、p50 35 KB —— 按「省流量优先」口径取小档，代价是 682×640 的桌面舞台框上要放大 1.0–1.39×、略软，用户已知悉并接受；上一轮曾用全分辨率再编码的 `style/item_style` 86–1397 KB，hycdn 没有 492 与全分辨率之间的中间档）。要抠细节请用缩放层或右上「原图」新窗口——**下载 / 新窗口 / 缩放层永远拿原图**。其余 6 源舞台就是原图。
- **微博网格不是最小档**：按「清晰度优先」口径用 `/mw1024/`（p50 292 KB / max 642 KB、宽 1024），比 `/mw720/`（p50 110 KB / max 223 KB）单张大约 2.6 倍——640 CSS 网格在 DPR 2 屏上是 1280 物理像素，`/mw720/` 只能 0.56× 上采样（`/mw1024/` 放大 1.25×）。`/mw2000/`（p50 555 KB / max 1467 KB）仍被挡掉；`width ≤ 320` 的用途（氛围底 / 胶片条）仍落 `/small/`。要省流量的环境可以等后续把档位做成设置项，当前是写死的常量（`WEIBO_GRID_SIZE`）。
- **滚动帧率（B1）/ 长任务（B2）/ LCP（B5）仍未下定论**：采集时机器 loadavg 7–20，before 与 after 同负载交替测得基本持平，均未达预算（`fps ∝ 1/loadavg`）；需在 loadavg < 2 的空载机器上重跑 `perf_check.mjs` 才能判定。其余指标（构建体积、blur 计数、DOM / 窗口化、CLS 结构、图片字节、动画残留）不受负载影响。
- **窗口化现在默认就能验到**：mock 分页改成按整帖切页、页数不够时克隆新帖（默认 5 页 / 45 个 `post_id` / 120 张图，相邻页 `post_id` 不相交），首屏 13 组、加载到第 3 页后 35 组 > 阈值 24，所以 `data-windowed` 会从 0 变 1；此前「默认 mock 最多 18 组、永远到不了阈值」的限制随本次 mock 分页修正解除。34 帖 fixture 的窗口化自洽断言（total 28 / mounted 9 / placeholder 19）保留。
- **`content-visibility` 在 Safari 不支持**：窗口化（`lib/masonry.ts` + `lib/reveal.ts`）必须独立成立，不依赖它；`morph` 在 Safari / iOS 的合成层行为需真机手测。
- **毛玻璃只剩三处**：桌面页头 `.masthead`（blur 14px）、未打开的 `.lightbox`（blur 10px）与模态遮罩；滚动区内已归零。
- **没有账号也没有云同步**：收藏在 IndexedDB、设置 / XP / 开关在 localStorage，换设备或清缓存就没了。
- **不做**：多图打包下载 / 下载队列 / 归档、服务端收藏与设置、关注与三连门控、按作者分页的 Coser 主页（需新 path）。
- **灰度期字段缺失**：`author_info` 等 v1.7 / v1.8 可选字段在旧缓存（feed 600s / post 1800s / SWR 3600s）里可能整体缺失，前端按「未知」降级；要立刻生效只能带 `refresh=1`。
- **逆向接口与风控**：上游签名 / 字段随时可能变，平台风控可能限制服务器 IP；Bilibili 在 Worker 侧需 EdgeOne relay（`BILI_RELAY_URL`），未配或 relay 不可用时自动回退直连。

---

## ❓ 常见问题

**为什么森空岛的图不能像米游社那样直接下载？**
图片 CDN `bbs.hycdn.cn` 与 `upload-os-bbs.hoyolab.com` 都不返回 `Access-Control-Allow-Origin`。浏览器能显示（`<img>` 跨域不需要 CORS），但 JS 读不到字节，所以森空岛与 HoYoLAB 下载必须经 `/api/download` 中转。

**收藏会同步吗？**
不会。没有账号，收藏存在浏览器 IndexedDB，清缓存或换设备就没了——这是"公开只读、零账号"的取舍。设置页支持导出/导入 JSON 做迁移。

**图片会存到服务器吗？**
不会。服务端只缓存 JSON（帖子元数据 + 图片直链），图片由浏览器直连 CDN；`/api/download` 也是流式透传、不落盘。

**为什么没有定时抓取 / 下载队列？**
公开站点不该有"服务器替你下载"的能力。单图下载改为浏览器直下，或经中转一次。

**会被平台风控吗？**
存在风险。缓解：服务端缓存把上游请求压到「每键每 TTL 一次」、per-IP 限流、每个数据源独立健康状态。逆向接口的 ToS/风控风险由部署者自担。

**为什么列表里的作品比接口返回的少？**
开了「隐藏 AI」或屏蔽作者后，被治理规则隐藏的条目只在浏览器内存里过滤（不改变分页游标，仍可继续往后翻）；状态栏会给出被隐藏的数量。

**详情里的「仅浏览」是什么意思？**
作者在上游标记了禁止转载（`republish_authorization = 1`），此时保存原图按钮禁用；字段缺失时按「授权未知」处理，仍允许保存。

**灯箱里的图为什么不如原图清晰？**
舞台走的是**预览档**（微博 `/orj1080/`，1080 宽；森空岛 `style/thumbnail`，短边 492），为的是弱网 / 低配设备上秒开（微博实测点开主图 11.96 s → 0.84 s、同窗口字节 9.74 MB → 0.55 MB）。森空岛舞台按「省流量优先」取 492 短边的小档（15–72 KB），在 682×640 的桌面舞台框上会被放大 1.0–1.39×、略软，这是用户拍板的取舍。点缩放层或右上「原图」新窗口永远是原图，下载也是原图；其余 6 源的舞台就是原图。

**卡片上的头像为什么有时是首字圆牌？**
两种情况：一是该源上游不给头像（`author_info.avatar` 缺失，响应里就没有这个键，比如上游只返回昵称）；二是头像图片加载失败（`@error`）。兜底统一是「首字圆牌」（`role="img"` + `aria-label="<作者> 头像"`），不会只剩文字。

**等级 / XP 存在哪？**
独立 localStorage 键 `cosgallery:xp:v1`，不写进 `cosgallery:settings`；收藏的导出状态在 `cosgallery:favorites-meta:v1`。

---

## 📚 文档

- [API 契约（唯一真源，冻结）](docs/API-CONTRACT.md)
- [接口文档（中文，含 curl / 错误码 / 限流）](docs/API.md)
- [架构说明（provider、两层缓存、图片策略、排版）](docs/ARCHITECTURE.md)
- [前端说明（开发 / mock-api 两态 / 验收脚本）](frontend/README.md)
- [部署与运行（本地 / Docker / Cloudflare）](docs/DEPLOY.md)
- [Cloudflare Worker 迁移可行性评估](docs/cloudflare-worker.md)
- [更新记录](CHANGELOG.md)

---

## 致谢与许可

- 由 [nonebot-plugin-genshin-cos](https://github.com/Cvandia/nonebot-plugin-genshin-cos) 重构而来，感谢原作者与贡献者。
- 数据来源：米游社、森空岛、库街区、HoYoLAB 社区。所有图片与内容版权归原作者，本站仅展示直链与原帖入口。
- [MIT License](LICENSE)
