# cosgallery · frontend

Vue 3 + Vite + TypeScript + Pinia + Vue Router 的纯静态前端：画廊 / 收藏 / 设置三个页面。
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
├── main.ts / App.vue        # 壳层：masthead 定身 + .scroll-area 唯一滚动容器
├── api/                     # client.ts（fetch / 错误模型 / 图片地址）、types.ts（契约类型）
├── router/index.ts          # hash 路由：#/gallery、#/favorites、#/settings
├── stores/                  # gallery / favorites / settings / viewer / toast（Pinia）
├── views/                   # GalleryView / FavoritesView / SettingsView
├── components/              # MastheadBar / DrawerNav / LightboxPane / PhotoCard / PostCard …
├── lib/                     # idb.ts（IndexedDB）、download.ts（单图下载）、format.ts
└── styles/                  # style.css（旧站设计真源整体迁移）+ app.css（新增结构）
```

## 浏览器侧存储

- **localStorage**：键 `cosgallery:settings`，值 `{ defaultProvider, defaultGame, pageSize, imageMode }`
  （`pageSize: 0` = 全部，即请求不带 `count`；`imageMode` = `direct` | `proxy`）
- **IndexedDB**：库 `cosgallery`（v1）
  - `favorites`：收藏记录，主键 = 图片 URL；字段 provider / post_id / post_url / url / title / author / game / source / created_at(ms) / width / height
  - `images`：图片 blob 尽力缓存，主键 = 图片 URL；字段 blob / saved_at / size
  - 缓存被浏览器驱逐后，收藏页自动回落到远程 URL

## 单图下载

| provider | 方式 |
|---|---|
| `miyoushe` / `kuro` | CDN 带 `ACAO:*` → `fetch → blob → a[download]` |
| `skland` | 图片无 ACAO → `${API_BASE}/api/download?url=` 直接 a 标签（服务端 `attachment`） |

直连失败时自动回落到服务端中转；文件名取 URL 末段并保证带扩展名。

## 验收

```bash
# 1) 生产构建
pnpm build

# 2) 起 mock API（无后端时；fixture 是真实米游社数据快照）
node tests/mock-api.mjs --port 8974 &

# 3) 起预览站（代理 /api 到 mock 或真实后端）
API_TARGET=http://127.0.0.1:8974 pnpm preview --host 127.0.0.1 --port 4173 &

# 4) UI 验收（CDP + chromium）
node tests/ui_check.mjs --base http://127.0.0.1:4173 --out tests/screenshots
```

`ui_check.mjs` 断言：导航定身、无横向溢出、相邻帖子左右并排、卡片数 = feed images 数、
灯箱开关/切换/原图、390 抽屉、筛选行横向滚动、设置项 localStorage 持久化、
图片来源 direct/proxy、收藏 IndexedDB 增删。截图与 `report.json` 输出到 `tests/screenshots/`。

`--api` 可指定直连 API（默认与 `--base` 同源，走站点代理）。
