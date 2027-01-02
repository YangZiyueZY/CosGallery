# 更新记录

## 未发布 — 2027-01-02 · 前端重构：方案 B 黄黑工业风 + 流畅度专项

> 已拍板：D1 方案 B（黄黑工业风，暗色默认）· D2 保留 `.scroll-area` 单滚动容器（不改回 window 滚动）· D4 不移植三连门控（改按转载授权做保存门禁）。
> API 契约仍为 9 个 path、参数与游标不变，本轮只做 **v1.7 兼容加字段**。

### 新增

- **视觉方案 B（黄黑工业风）**：暗色为默认视觉（`#000` 底 + 酸黄 `#d8fa00` 唯一强调色、硬描边实体面板、5px 网点纹理、黄黑警条、非对称圆角 `6px 20px`、斜切标签）；`styles/tokens.css` 成为颜色 / 形状 / 字体 / 间距 / 动效 / 层级的**单一真源**，`style.css` / `app.css` / `gallery-theme.css` 与组件只允许 `var()` 引用；亮色（白日写真）保留为 `[data-theme="light"]` 分支；`index.html` 首帧防闪烁脚本在无本地设置时默认暗色。
- **品牌图标全家桶 + PWA manifest**：母版 `public/icon-64.svg` 派生 `icon-16/32/48/192/512.png`、`icon-maskable-192/512.png`、`apple-touch-icon-180.png`、`og-cover-1200x630.png`；新增 `public/manifest.webmanifest`（`start_url` / `scope` / `id` 均为 `./`、`display: standalone`、name「COS 档案 · Cos 写真展廊」）；`index.html` 四条 icon link + manifest + 双 `media` theme-color + OG/Twitter 元信息，标题改「COS 档案 · Cos 写真展廊」；删除旧 `public/favicon.svg`；`public/sw.js` 的 `CACHE_NAME` 升到 `cosgallery-images-v2`，`activate` 阶段清理旧缓存（仍只按图片请求实时入缓存、最多 600 条，无预缓存清单）。
- **窗口化瀑布流**：`lib/masonry.ts`（高度估算 + 贪心最短列分片 + 阈值判定）、`lib/reveal.ts`（IntersectionObserver 分组挂载，root = `.scroll-area`、`rootMargin` 上下 1000px）、`lib/scrollAnchor.ts`（锚点快照 + instant 复位）、`composables/useMasonry.ts`；**窗口化触发阈值为「总组数 > 24 或 挂载带内组数 > 24」**（组数阈值；原「单屏估算 PostCard > 24」在 1440×900 / 3 列下一屏只有约 12 张、数学上永远达不到，已弃用），未挂载组用估算高度占位；列分片恒开。
- **morph 一镜到底**：`lib/morph.ts` + `components/MorphLayer.vue`（Teleport to body、`--z-morph: 130`）；Web Animations API 两层 transform（外层 `translate3d + scale`，内层 `<img>` 再乘比例系数保证 `object-fit: cover` 不变形）；正向 320ms / 回飞 210ms、`fill: both`；连点复用飞行中的 ghost（剩余时长 `0.55 + 0.45 * progress`）；`prefers-reduced-motion` 整段短路；源卡距视口 < 140px 直接 instant。
- **详情浮层拆分**：原 888 行 `LightboxPane.vue` 拆出 `components/detail/`：`PhotoStage` / `VideoStage` / `ThumbStrip` / `MediaToolbar` / `InfoPanel` / `ZoomLayer` + `types.ts`；`LightboxPane` 只保留状态机与双栏脊柱（桌面双栏，≤960px 右栏变底部抽屉）；保留 `#lightbox` `#lbImg` `#lbTitle` `#lbCounter` `#lbOpen` 等回归断言 id。
- **头部与上下文组件**：`components/header/ChannelTabs.vue`（横向滚动 tabs + 滑动指示块 + roving tabindex）、`SortSegmented.vue`（只放热门 / 最新，选项来自 `/api/meta`）、`MediaSegmented.vue`（全部 / 图文 / 视频）；`components/gallery/ContextBar.vue`（搜索 / 作者 / 收藏三种上下文横幅）；`components/LevelBar.vue`（等级 / 称号 / XP 进度条，`transform: scaleX()`）。
- **设置 v2**：设置页分组改用原生 `<details>/<summary>` 折叠；`stores/settings.ts` 增加 `version: 2` 与 `migrateSettings()`（v1 五字段原样保留，缺 `version` 视为 v1），新增 `hideAi` / `blockedAuthors` / `autoplay` / `mediaFilter` / `sortSourceId`（localStorage 键 `cosgallery:settings` 不变）。
- **内容治理过滤**：`lib/governance.ts` 纯函数 —— `hideAi` 只认 `is_ai === true`；屏蔽作者同时比对 `author`、`author_info.nickname`、`author_info.uid`（去空白 + 小写精确比对，设置页上限 200 条）；转载授权三态 `republish_authorization === 1` → `restricted`（仅浏览、禁用保存原图），字段缺失 → `unknown`（默认允许保存）；治理过滤只在内存做，不推进 / 回退游标，整页被隐藏时仍可继续翻页。
- **等级 XP**：`stores/profile.ts` + `LevelBar.vue`；用**独立键 `cosgallery:xp:v1`** 持久化（不写进 `cosgallery:settings`）；`level = 1 + floor(xp / 40)`、上限 60 级、6 档称号、每日 XP 上限 120、浏览去重上限 800。
- **收藏导出状态**：`stores/favorites.ts` 每条记录加 `dirty` / `exportedAt`，并把 `dirty` / `lastExportedAt` / `lastExportedCount` 存进独立键 `cosgallery:favorites-meta:v1`；收藏页显示「零账号 · 仅存储在本机 · 上次导出 … · N 条待导出」。
- **API 客户端内存缓存**：`api/client.ts` 增加 TTL 90s、LRU 120 条、同键 in-flight 去重、12s 超时；只缓存成功响应，`/api/health` 不进缓存，`refresh=1` 跳过读缓存，所有调用方都取消时才真正 abort。
- **特性开关**：`lib/flags.ts`（`localStorage['cosgallery:flags']` < URL `?flags=`，默认全开），开关表：`windowedMasonry`（已接入 `GalleryView`，关掉回退旧行优先 Grid）/ `morph` / `perfOverlay` / `detailDrawer`（后三项为预留开关，当前默认开、逻辑恒走新路径）。
- **性能验收脚本**：新增 `frontend/tests/perf_check.mjs`（CDP + 页内 rAF / longtask / layout-shift / LCP 采样），断言 B1 帧率、B2 长任务、B4 CLS、B5 LCP、B6 DOM 节点 / 单屏 PostCard、B7 图片字节、B12 ghost / 动画 / 清理探针残留、B13 reduced-motion；B12 的 `getAnimations()` 残留按「轮询等待归零、最多等 2000ms（`--anim-settle` 可调），超时仍未归零才判 FAIL」判定（灯箱关闭过渡 `.lightbox` opacity 180ms + visibility delay / `.lb__shell` transform 260ms 在低帧率机器上要 1.2–2.0s 才归零，原来的固定 350ms 静置会误判成残留）；支持 `--budget strict|loose`、`--report-only`、`--skip-mobile`，结果写 `tests/perf-out/perf-*.json`。`tests/ui_check.mjs` 同步升级到 v4：基础断言组 = 51 + ΔN_base 5 = **56 条**（新增 5 条为品牌资产、排序-来源分段结构、治理过滤语义、窗口化瀑布流结构自洽、列内 DOM 顺序不变量；旧断言里被新布局打破的 3 条是改写而非增删），`report.json` 带 `totals`（base / expectedBase / deltaBaseChecks / perf / matchesBaseline）与 `baselineVersion: ui_check-v4`，基础组条数不符基线时直接退出码 1；新增 `--perf` 开关（默认关）：打开后以子进程调用 `perf_check.mjs`，把结果按 P1–P8 归组（P1←B1 帧率、P2←B2 长任务、P3←B4 CLS、P4←B5 LCP、P5←B6 DOM / 单屏卡片、P6←B7 缩略策略与字节、P7←B12 连开连关残留、P8←B13 reduced-motion），每组一条断言计入 `total`（带 `--perf` 共 64 条）；未带 `--perf` 时 P1–P8 记 `skipped`、不计入 `total`。
- **mock-api 两态**：`frontend/tests/mock-api.mjs` 默认返回带新字段的形态（`author_info` / `copyright` / `is_ai` / `stats.bookmarks` / `forum` / `meta.channels`，fixture `feed-v2.json`）；`--legacy`（或 `MOCK_LEGACY=1`、单次请求 `?legacy=1`）返回契约 v1 旧形状，用于验证「字段缺失」降级路径。
- **后端与 Worker 透出新可选字段（v1.7 兼容加字段）**：`/api/feed` 的 `posts[]` 与 `/api/posts/{id}` 可带 `author_info` / `copyright` / `is_ai` / `forum`，feed 的 `stats` 在拿到时多一项 `bookmarks`，`/api/meta` 增加 `channels`（根级全量 + `games[].channels`）；**缺失时一律不写该键**，前端按「未知」处理；不新增 path、不改参数与游标。`docs/API.md`、`docs/API-CONTRACT.md`、`docs/API-ARCHITECTURE.md` 与 Worker 生成的 api-doc / `/api/openapi.json` schema 同步。

### 变更

- **卡片角标去掉 `backdrop-filter`**：列表卡片序号 / 张数 / 角标改不透明实底（`--badge-bg`），滚动区内不再挂几十个模糊层；仅保留桌面页头毛玻璃、灯箱（≥961px）与模态遮罩三处固定浮层。
- **图片加载**：卡片以 `aspectRatio` 内联占位 + `is-loaded` 淡入，`decoding="async"` 与 `load` / `complete` 双分支判定；缩略仍按主机白名单走 `lib/thumb.ts`（网格走缩略图 / 详情与灯箱走原图）；OSS 主机（米游社 / 库街区 / HoYoLAB）的网格缩略图再加高度上限 `h_1.5w`（w_640 → h_960）与 `quality,q_60`，压住超长竖图（移动端单图最大 135,648 → 74,091 B）。
- **设置页结构**：`SettingsView` 分组由标题卡片改为 `<details>` 折叠（浏览偏好 / 内容筛选 / 播放 / 收藏管理 / 关于 / API 参考），新增屏蔽作者 chip 列表与内容筛选分段。
- **画廊视图**：`GalleryView` 接入窗口化瀑布流与 4 个新组件（`ChannelTabs` / `SortSegmented` / `MediaSegmented` / `ContextBar`），排序由 `settings.sortSourceId` 记忆、内容筛选由 `settings.mediaFilter` 控制（只影响展示、不重新请求）；`PostCard` / `PhotoCard` / `MastheadBar` / `DrawerNav` / `ToastHost` / `SkeletonGrid` / `StateBlock` / `FavoritesView` 同步换方案 B 视觉。
- **列表分组记忆化**：`gallery.ts` 的分组构建带治理条件指纹（`governanceConditionKey`），条件不变时复用上次分组，条件变化整体作废；游标分页只看服务端原始列表。
- **收藏页状态行**：`FavoritesView` 用 `statusText` + 待导出条数 / 上次导出时间替代原有单行提示。

### 性能（before / after）

> 改造后列为**终版实测**（同机、同脚本、同构建方式，采集方法见 `_plan/perf-baseline-after.md`；阈值与断言见 `frontend/tests/perf_check.mjs`）。

| 指标 | 改造前基线 | 改造后（终版实测） |
|---|---|---|
| 首屏 index JS（`gzip -9`） | **64,018 B** | **80,250 B**（另拆出按需 chunk `LightboxPane` 12.49 KB gz，首屏空闲后预取） |
| 首屏 CSS（`gzip -9`） | **15,785 B** | **22,840 B**（预算 ≤ 40 KB，达标） |
| `.scroll-area` 内 `backdrop-filter` 元素 | **43** 个（全文档 46 个；19 帖时 112 个） | **0** 个（全文档 2 个：`.masthead` blur(14px) + 未打开的 `.lightbox` blur(10px)） |
| 窗口化 / DOM 节点 | 无窗口化，18 帖全量挂载 **2,204** 节点 | 阈值「总组数 > 24 或 挂载带内组数 > 24」；34 帖 fixture：`data-windowed=1`、total 28 / mounted 9 / placeholder 19、**640** 节点 |
| 加载更多 CLS（B4） | **0.211** | **0.2498**（中间态 0.4169 → 修列归属后 0.2498；其中 0.2109 是页脚被追加内容顶下去的固有位移，与 before 同源，本轮新增部分 0.206 → 0.0388；列归属搬移 8/12 → 0/12） |
| 首屏 CLS（B4） | **0.0001** | **0.0458**（< 0.1 达标；比 before 退化，主因骨架 → 真卡替换的一次 0.0375 位移） |
| 缩略图字节（B7） | 移动端单图最大 **135,648 B**、桌面单图 **58,983 B**、移动首屏 12 张合计 **731,778 B** | 移动端单图最大 **74,091 B**、桌面单图 **30,696 B**、移动首屏 12 张合计 **417,662 B**（OSS 策略加 `h_1.5w` + `quality,q_60`） |
| 无限动画残留（B12 `getAnimations()`） | 连开连关 20 次后 **36** 个（全部是 `is-loading` 扫光无限循环） | **1** 个（扫光已改有限次、残留 0，剩下的是灯箱关闭过渡，1.2–2.0 s 内自动归零）；reduced-motion 下运行中动画 **0** |
| 首开详情延迟（B8） | 1,912 ms（同脚本复测） | **615 ms**（热开 498 ms） |
| morph（B9） | 无 morph | 正向 320 ms / 回飞 210 ms、ghost 残留 **0**、`window.__cosCleanupProbe` 计数无增长 |
| 滚动帧率（B1，1440×900 连续 5s） | 均值 **8.6 fps**（另一轮 4.8 / 6.3；空闲对照 56–60 fps） | **待空载复测**：采集时机器 loadavg 7–20，before 与 after 在同负载下交替测得基本持平，两轮都未达 55 fps 预算（`fps ∝ 1/loadavg`，不能归因于改造） |
| 长任务（B2，首屏后 10s） | 33 条 >50ms，其中 6 条 >200ms（最大 546ms） | **待空载复测**：同负载下 before / after 无一致方向差异，大部分长任务发生在滚动探针期间 |
| LCP（B5，本地 mock） | **8.5 s**（另两轮 11.4 / 13.8 s） | **待空载复测**：同负载下 before / after 基本持平，均未达 1.2 s 预算（LCP 元素是公网 CDN 图片，本地 mock 口径本身不成立） |

> 三处「待空载复测」是**如实未下定论**，不是达标：B1 / B2 / B5 受机器负载主导，需要在 loadavg < 2 的空载机器上重测才能判定。其余指标（构建体积、blur 计数、DOM / 窗口化、CLS 结构、图片字节、动画残留）不受负载影响，可直接对比。

### 验证

- 前端：`pnpm typecheck`、`pnpm test:unit`（235 项）、`pnpm build` 通过；`node tests/ui_check.mjs` 基础断言组 **56 条全通过（failed 0）**（51 + ΔN_base 5；随新布局改写的 3 条已换口径），`--perf` 追加 P1–P8 共 8 条（总 64 条）；截图与 `report.json`（含 `totals` / `baselineVersion`）输出在 `frontend/tests/screenshots/`。
- 后端：`python3 -m pytest -q` 605 项通过（含新增 v1.7 兼容加字段用例）。
- Worker：`pnpm test`（442 项通过）+ `pnpm typecheck` 通过；`docs/API.md` 与生成物同步。
- 性能：采集脚本与阈值见 `frontend/tests/perf_check.mjs`（改造后数字见上「性能（before / after）」表，采集方法见 `_plan/perf-baseline-after.md`）；改造前基线原始数据在 `frontend/tests/perf-out/`。B12「动画残留」口径已按实测修正（轮询等待 `getAnimations()` 归零、最多 2000 ms，超时才算残留；`node --check tests/perf_check.mjs` 通过），B13 仍为「必须 0」、阈值不动；顺手修了 `window.__cosCleanupProbe` 的读取（现役 probe 是无参方法 `activeCount()`，老解析拿到空对象 → B12-probe 恒 skipped）。在 `/tmp` 副本构建实跑 `perf_check.mjs --budget loose --leak-cycles 6`：B12-anim 起始 5 个 → 轮询 830 ms（8 次）归零 → PASS，B12-probe 16 → 16 不增长 → PASS；B1 / B2 / B5 仍是环境噪声下未达标（与上表「待空载复测」一致）。

### 已知限制

- `content-visibility` 在 Safari 未支持，窗口化必须独立成立；morph 在 Safari / iOS 的合成层行为需真机手测。
- 新增字段一律可选，灰度期（旧缓存 TTL 内）可能整体缺失，前端按「未知」降级（AI 不当命中、授权未知默认允许保存）。
- 本轮不移植关注 + 三连门控，不做云同步收藏，也不做按作者分页的 Coser 主页（需新 path）。
- 性能 after 数字已入库上表；**B1 滚动帧率 / B2 长任务 / B5 LCP 仍是「待空载复测」**（采集时 loadavg 7–20，before / after 同负载交替测得基本持平，均未达预算），需要在空载机器（loadavg < 2）上重跑 `perf_check.mjs` 才能判定。
- 默认 mock 数据只有 19 个 `post_id`、最多 18 组，永远到不了窗口化阈值 24，所以默认路径 `data-windowed=0`（全量挂载）；窗口化只在 34 帖 fixture 下验到（total 28 / mounted 9 / placeholder 19）。
- 特性开关只有 `windowedMasonry` 真正接入（`morph` / `perfOverlay` / `detailDrawer` 是预留开关，默认开、逻辑恒走新路径）。
- 桌面页头 `.masthead`（blur 14px）、未打开的 `.lightbox`（blur 10px）与模态遮罩仍保留毛玻璃（全文档 2 个 `backdrop-filter`）；滚动区内已归零。

---
## 未发布 — 2026-12-19 · meta 缓存自动换键与缩短 TTL

### 变更

- **meta 缓存键加入目录指纹**：`/api/meta` 缓存键由 API 版本、provider 列表与游戏目录指纹（清单/别名/来源）组成，新增/调整游戏后自动换键，不再被旧的 L0/L1/L2 meta 缓存挡住。
- **缩短 meta 缓存有效期**：默认 `META_TTL` 从 24 小时（86400s）调整为 10 分钟（600s），前后端默认值、`wrangler.toml`、前端设置说明与文档同步更新。

---

## 未发布 — 2026-12-16 · X 源新增白银之城

### 新增

- **X (Twitter) 新增「白银之城」分区**：排在终末地之后、异环之前，支持 `hot` / `latest` / `search`；查询池含 `cosplay` 与白银之城，并覆盖 `Silver Palace` / `白銀の城` / `실버팰리스` 等别名。X 分区从 9 个（8 游戏 + Cosplay 综合）增至 10 个（9 游戏 + Cosplay 综合）。

---

## 未发布 — 2026-12-15 · 二步筛选 / 米游社视频与标签 / 全源搜索

### 新增

- **二步筛选（服务端）**：`GET /api/feed?keywords=` 传入关键词，服务端拼进上游搜索关键词（如 `cosplay` + `kigurumi` → `cosplay kigurumi`），返回前按标题/正文/标签/作者做 AND 校验；列表/话题来源带关键词时改走该源搜索接口并保留游戏/版块过滤；支持多个关键词，标签可点击加入；不新增限流、不改变每页条数。
- **米游社标签**：feed `posts[].tags` 与详情 `tags` 返回 `topics`（如 Cosplay / cos正片 / 坏灭肇始之时 / 安娜丝塔夏）。
- **米游社视频帖**：`view_type=5` + `vod_list` 适配：feed 用封面 + `post_type=2`/`video`，详情返回 1080P mp4 的 `video` 块，灯箱直接播放。
- **搜索全源开放**：森空岛（`/web/v2/search/item`）、库街区（`/forum/search/v2/post`）、X（经 X-Proxy，自动补 cosplay/游戏名并沿用分区过滤）新增 `search` 来源；五家全部支持关键词搜索。
- **feed 增加 `text`**：各源正文纯文本，供二步筛选校验（与 `tags` 一起，兼容加字段）；`/api/feed` 增加 `keywords` 参数与回显、缓存键带上 keywords。

### 修复

- 库街区搜索标题里的 `<em>` 高亮标签清理后再输出。
- 米游社视频帖不再被当成普通图片帖/丢失。

---

## 未发布 — 2026-12 · HoYoLAB / X / 视频帖 / 播放器

### 新增

- **HoYoLAB 数据源**（`hoyolab`）：原神 / 绝区零 / 星穹铁道；来源 `topic`（Cos 话题）/ `cos`（固定关键词）/ `search`，支持话题聚合与 `page_num` 分页。
- **X (Twitter) 数据源**（`x`）：原神 / 绝区零 / 星穹铁道 / 鸣潮 / 终末地 / 异环 / 蔚蓝档案 / 明日方舟 + Cosplay 综合；`hot`（Top）/ `latest`（Latest），多近义/话题查询轮换，服务端按 cos 词 + 游戏别名过滤；图片与视频（mp4）均支持，媒体经 X-Proxy 直连。
- **库街区视频帖**：列表用封面补图，详情经 `refreshPlayCode` + 阿里云 VOD 换 mp4/HLS 直链；HLS 用 hls.js 懒加载播放。
- **自绘视频播放器**：灯箱内进度、时间码、音量、全屏、键盘快捷键、控件自动隐藏，不再使用浏览器默认控件。
- **meta 缓存键带 provider 列表**：新增/下线数据源不会再被旧 meta 缓存挡住。

### 说明

- HoYoLAB API 在国内被地区封锁：FastAPI 需配置 `COS_HOYOLAB_PROXY`（如 `http://127.0.0.1:7897`）；Cloudflare Worker 在境外边缘直连，无需代理。图片 CDN `upload-os-bbs.hoyolab.com` 国内可直连但无 CORS，下载走 `/api/download` 中转。
- HoYoLAB 的 YouTube 视频帖无法内嵌播放，服务端会跳过无图帖。
- X (Twitter) 的 API 与媒体均需代理：统一走独立的 X-Proxy（`COS_X_PROXY_BASE` / Worker `X_PROXY_BASE`），cosgallery 不保存 X Cookie；X 的搜索 Cookie 失效时只有 X 源 502。媒体可单独用 `COS_X_MEDIA_BASE` / `X_MEDIA_BASE` 指向公开 X-Proxy（本地开发 API 走 8787、媒体走线上）。

---

## 1.0.0 — 2026-12-08 · 公开只读站点（三端重构）

> 从「个人后台」改为「公开 Cos 浏览站」：无账号、无写入、无服务端状态。

### 新增

- **三源接入**：米游社（原神 / 崩坏3 / 星穹铁道 / 大别野 / 绝区零）、森空岛（明日方舟 / 终末地，游客 token + HMAC/MD5 签名，`pageSize<=10`）、库街区（鸣潮，随机 `devCode`），共 8 款游戏。
- **Provider 适配器**：`backend/cosgallery/providers/` 与 `worker/src/providers/` 同构；每源自带游戏目录、可用 source、图片域名白名单。
- **两级持久缓存**：Cache API（Worker L1）+ D1/SQLite `api_cache`（L2），另有 isolate/进程内 L0 快取；TTL feed 600s / post 1800s / meta 86400s；SWR + 单键并发去重 + `STALE-ERROR` 降级；**只缓存 JSON，不缓存图片字节**。
- **Vue 3 前端**（`frontend/`）：画廊 / 灯箱 / 收藏 / 设置；收藏用 IndexedDB（含导出/导入/清空），设置用 localStorage（默认游戏、默认来源、每页张数、图片来源）。
- **Cloudflare Worker API**（`worker/`）：Hono + D1，与 FastAPI 同一份契约；`/api/download` 中转森空岛图片（`attachment`，20 MB 上限）。
- **限流**：per-IP 令牌桶，429 + `Retry-After` + `X-RateLimit-*`；`refresh=1` 更严格。
- **文档**：`docs/API-CONTRACT.md`（冻结）、`docs/API.md`、`docs/ARCHITECTURE.md`、`docs/DEPLOY.md`、`docs/cloudflare-worker.md`。

### 变更

- 包名 / 入口统一为 `cosgallery`（`python -m cosgallery`）；仓库拆为 `backend/`、`frontend/`、`worker/`、`docs/` 单仓多端。
- 后端不再挂载静态站点（`StaticFiles` 与 `backend/web/` 依赖移除），只服务 `/api/*`；CORS 收紧为站点域名白名单。
- 错误模型统一为 `{detail, code, request_id}`，错误码稳定；响应头统一 `X-Request-ID` / `X-API-Version` / `X-Cache`。
- OpenAPI 改为**生成物**（运行时 `/api/openapi.json`），不再手写提交。

### 移除

- 多图下载 / 下载任务队列 / 归档 / `/media`（含 `DownloadManager`、downloads 表、相关接口与页面）。
- 定时任务（`Scheduler`、schedules 表、`/api/schedules` ×5）。
- 服务端收藏（favorites 表、`/api/favorites` ×4）→ 迁移到浏览器 IndexedDB。
- 服务端设置写接口 `PUT /api/config` 与 `/api/stats`。
- 服务端令牌鉴权（`COS_API_TOKEN`）——公开只读站点改为限流防滥用。

### 安全

- 修复图片代理 SSRF：仅 https、白名单主机、仅 443、拒绝 userinfo、URL ≤2048、逐跳校验重定向（≤3 跳）、响应必须 `image/*`。
- `/api/download` 增加 20 MB 上限；图片字节不落盘。
- 增加安全响应头（CSP / `X-Content-Type-Options` / `Referrer-Policy`）；移除 `/media` 未鉴权目录。

### 验证

- 后端：`python3 -m pytest -q`（重构前基线 127 项，本次用例随裁剪同步重写）。
- Worker：`pnpm test` + `pnpm typecheck`。
- 前端：`pnpm typecheck` + `pnpm build`，并用 `tests/ui_check.mjs`（CDP）回归交互。
- 三源接口均已实测可用（详见 `REFORM-PLAN.md` 附录 C/D/E）。

### 已知限制

- 森空岛图片 CDN 无 `Access-Control-Allow-Origin`，单图下载必须经服务端 `/api/download`。
- 逆向接口可能变更或加签，属长期维护成本；平台风控可能限制服务器 IP。
- Cloudflare 免费档 CPU 10 ms 对冷缓存请求偏紧，生产建议 Workers Paid（$5/月）。

---

## 0.4.0 — 2026-10-18 · NoneBot 插件时期（历史）

- 使用 Alconna 统一命令解析，兼容无前缀、配置前缀、旧搜索格式、游戏别名和数量参数。
- 使用 LocalStore 管理默认下载目录和订阅，自动迁移旧订阅配置，保留原文件。
- 合并重复爬虫实现，复用异步 HTTP 连接池，一次请求同时提取帖子标题和图片。
- 按 64 KiB 流式下载，跳过已有图片，失败继续下载，取消时清理临时文件。
- 清理过期冷却记录；定时清理在事件循环执行，避免线程池与消息处理并发修改字典。
- 订阅绑定机器人、群及游戏，原子写盘，修复重复遍历推送与多机器人路由。
- 修复合并转发节点内容格式，统一使用消息数组，覆盖普通合并转发及每日推送。
- 移除未使用的依赖与同步爬虫接口，统一 uv.lock、Ruff 和 CI。
- 修复 DeepSource 指出的导出与测试辅助代码问题，保证优化模式下测试插件仍会加载。

### 升级提示

- 最低 Python 版本由 3.9 调整为 3.10。
- 旧图片不自动搬移；可通过 cos_path 继续使用原目录。
- 多机器人环境的旧订阅需由目标机器人重新开启以绑定。
- 外部脚本若直接使用已移除的同步爬虫类，需要改用 HoyoClient。

### 验证与限制

- 81 项插件回归测试、122 项真实 OneBot V11 WebSocket 黑盒用例通过。
- 服务重启后订阅恢复及实际 APScheduler 调度推送通过。
- 发布前检查标签与包版本一致，运行 Ruff、pytest、构建和 Twine 元数据检查，再上传 PyPI。
- 真实精品上游接口在 2026-10-18 返回 HTTP 404，暂无法获取线上精品图片。
- Matcha 0.4.8 不支持发送合并转发扩展 API；相关成功路径使用支持该扩展的协议测试端验证。
- 固定数据测试结果不等同于真实 QQ 平台风控及展示验证，也不代表整个机器人进程常驻内存下降。
