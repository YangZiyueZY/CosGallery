# 部署与运行（cosgallery）

> 三端：`backend/`（FastAPI，参考实现/自托管）、`frontend/`（Vue 静态站）、`worker/`（Cloudflare Worker，生产 API）。
> 本地开发只需 **后端 + 前端**；`worker/` 用于生产或验证 Worker 行为。
> 下面所有路径都对应本仓库真实文件；命令中标注【已验证】的是本机实际跑过的。

---

## 0. 环境要求

| 工具 | 最低 | 本机实测 |
|---|---|---|
| Python | 3.10+ | **3.13.5**【已验证】 |
| Node.js | 18+ | **v24.9.0**【已验证】 |
| pnpm | 8+ | **12.21.0**【已验证】 |
| Docker（可选） | 24+ | 29.8.1【已验证】 |
| wrangler（可选，随 worker 依赖安装） | 4.x | 未全局安装；`worker/package.json` 里是 `^4.171.0` |

依赖清单：

| 端 | 文件 |
|---|---|
| 后端 | `backend/pyproject.toml`、`backend/requirements.txt`（fastapi / uvicorn / httpx / pydantic） |
| 前端 | `frontend/package.json`（vue / vue-router / pinia / vite / vue-tsc） |
| Worker | `worker/package.json`（hono / wrangler / vitest / typescript） |

---

## 1. 五分钟跑起来（TL;DR）

```bash
# ① 后端 API → http://127.0.0.1:8973
cd backend
python3 -m pip install -r requirements.txt
python3 -m cosgallery --host 127.0.0.1 --port 8973

# ② 前端 → http://127.0.0.1:5173（把 /api 代理到 8973）
cd frontend
pnpm install
pnpm dev

# ③ 验证
curl -s http://127.0.0.1:8973/api/health
curl -s "http://127.0.0.1:8973/api/feed?provider=miyoushe&game=%E5%8E%9F%E7%A5%9E&source=hot&count=4" | head -c 200
```

---

## 2. 本地开发

### 2.1 后端（FastAPI）

```bash
cd backend

# 安装依赖（二选一）
python3 -m pip install -r requirements.txt
# 或者安装成包（需 pyproject 可构建）
# python3 -m pip install -e .

# 启动（默认 0.0.0.0:8973，见 __main__.py 与 run.sh）
python3 -m cosgallery
# 或
./run.sh
# 指定地址/端口
python3 -m cosgallery --host 127.0.0.1 --port 8973 --log-level debug
```

- 入口：`backend/cosgallery/__main__.py`（`python -m cosgallery`）与 `backend/run.sh`。
- 不再有 `config.json` 写接口；服务端参数走环境变量（见 §6）。
- 健康检查：`curl -s http://127.0.0.1:8973/api/health`。

**跑测试**

```bash
cd backend
python3 -m pytest -q
```

> 测试位于 `backend/tests/`，用例随本次裁剪同步重写；以 `python3 -m pytest -q` 的实际输出为准（重构前基线为 127 项）。

### 2.2 前端（Vue 3 + Vite）

```bash
cd frontend
pnpm install
pnpm dev          # http://127.0.0.1:5173 ，/api 代理到 http://127.0.0.1:8973
```

- 代理配置：`frontend/vite.config.ts` 的 `server.proxy`/`preview.proxy`；目标可用环境变量覆盖（`API_TARGET` 只影响 dev/preview 的代理，不进构建产物）：

```bash
API_TARGET=http://127.0.0.1:8787 pnpm dev    # 改成代理到本地 Worker
```

- 其他脚本（`frontend/package.json`）：

| 命令 | 作用 |
|---|---|
| `pnpm dev` | 开发服务器 5173 |
| `pnpm build` | 生产构建 → `frontend/dist` |
| `pnpm preview` | 预览构建产物 4173（同样带 /api 代理） |
| `pnpm typecheck` | `vue-tsc --noEmit` |
| `pnpm ui` | 跑 `tests/ui_check.mjs`（CDP 驱动 UI 断言，需先起站点） |
| `pnpm mock` | 跑 `tests/mock-api.mjs`（本地 mock API，仅联调/验收用） |

### 2.3 Worker（Cloudflare，可选）

```bash
cd worker
pnpm install

pnpm db:migrate:local   # 建本地 D1（wrangler d1 migrations apply cosgallery --local）
pnpm dev                # http://127.0.0.1:8787
pnpm typecheck          # tsc --noEmit
pnpm test               # vitest run（91 passed / 4 skipped，真实上游默认跳过）
```

**验收命令（可原样执行）**

```bash
cd worker && pnpm install && pnpm typecheck && pnpm test && pnpm dry-run
```

本机实测结果（2026-12-08，本仓库）：

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | 0 错误 |
| `pnpm test` | 91 passed / 4 skipped（真实上游用例默认 skip） |
| `pnpm dry-run` | 打包成功，154.36 KiB，绑定列表正确 |

> ⚠️ **环境限制**：本机沙箱无法运行 workerd（tcmalloc mmap 失败），所以 `pnpm dev` 与 `pnpm db:migrate:local` 在**当前沙箱**里跑不起来；普通开发机上可正常跑。真要联调真实上游：`LIVE=1 pnpm test`（`worker/tests/live.manual.test.ts` 默认 skip）。本地 D1 数据落在 `.wrangler/state`；占位 `database_id` 不影响 `--local`。

---

## 3. 三端联调

| 场景 | 做法 |
|---|---|
| 前端 ↔ 后端 | 默认：`pnpm dev` 的 `/api` 代理到 `127.0.0.1:8973` |
| 前端 ↔ Worker | `API_TARGET=http://127.0.0.1:8787 pnpm dev` |
| 直接打后端 | `curl http://127.0.0.1:8973/api/...` |
| 直接打 Worker | `curl http://127.0.0.1:8787/api/...` |

> 契约一致性自检：同一组查询分别打 8973 与 8787，`jq -S` 后除 `fetched_at`/`cached`/`cache` 外应完全一致。

```bash
Q="provider=miyoushe&game=%E5%8E%9F%E7%A5%9E&source=hot&count=4"
diff <(curl -s "http://127.0.0.1:8973/api/feed?$Q" | jq -S 'del(.fetched_at,.cached,.cache)') \
     <(curl -s "http://127.0.0.1:8787/api/feed?$Q" | jq -S 'del(.fetched_at,.cached,.cache)')
```

（`jq` 为可选的调试工具，未安装时可用 `python3 -m json.tool`。）

---

## 4. 构建与静态托管

### 4.1 构建

```bash
cd frontend
pnpm build        # 产物：frontend/dist
ls dist/index.html dist/assets/
```

### 4.2 任意静态托管

`dist/` 是纯静态文件，丢给任何 HTTP 服务器即可。前端用 **hash 路由**（`#/gallery`），子页面刷新不会打到服务端，**不需要 SPA 回退**。两个要求：

1. **缓存策略**：`index.html` 不缓存（`no-cache`），`assets/*` 长缓存（文件名带 hash）。
2. **API 前缀**：同域部署用相对 `/api`；跨域部署在构建时注入 `VITE_API_BASE`（`frontend/src/api/client.ts` 读取，空 = 同源）。


**nginx 示例**（本机未装 nginx，属参考配置）：

```nginx
server {
    listen 80;
    server_name cos.example.com;
    root /var/www/cosgallery/dist;
    index index.html;

    location /assets/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
    }

    location /api/ {
        proxy_pass http://127.0.0.1:8973;   # 或 Worker 地址
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

### 4.3 Cloudflare Pages（推荐）

见 §5.4。

---

## 5. 生产部署：Cloudflare Pages + Worker

> 需要 Cloudflare 账号（Workers Paid 建议开启：$5/月，免费档 CPU 10ms 对冷 miss 偏紧，见 [cloudflare-worker.md](./cloudflare-worker.md)）。
> 本机未登录 Cloudflare，以下命令为按 `worker/package.json` 与 `wrangler.toml` 写成的标准流程，**未在本机验证网络侧结果**。

### 5.1 安装与登录

```bash
cd worker
pnpm install
pnpm exec wrangler login
pnpm exec wrangler whoami
```

### 5.2 创建 D1 并填 database_id

```bash
cd worker
pnpm db:create
# 输出里有 database_id，填到 wrangler.toml 的 [[d1_databases]].database_id
```

`worker/wrangler.toml` 当前关键项：

```toml
name = "cosgallery"
main = "src/index.ts"
compatibility_date = "2024-11-01"
workers_dev = true

[triggers]
crons = ["10 3 * * *"]        # 每天清理过期缓存

[[d1_databases]]
binding = "DB"
database_name = "cosgallery"
database_id = "00000000-0000-0000-0000-000000000000"   # ← 换成真实 id
migrations_dir = "migrations"

[vars]
APP_NAME = "Cos 画廊"
APP_VERSION = "1.0.0"
API_VERSION = "1"
FEED_TTL = "600"
POST_TTL = "1800"
META_TTL = "600"
CORS_ORIGINS = "*"                 # 生产改成站点域名
RATE_LIMIT_MAX = "120"
RATE_LIMIT_WINDOW = "60"
UPSTREAM_TIMEOUT_MS = "15000"
IMAGE_MAX_BYTES = "20971520"
```

### 5.3 建表（迁移）

```bash
cd worker
pnpm db:migrate:local     # 本地
pnpm db:migrate:remote    # 远程（真库）
```

迁移文件：`worker/migrations/0001_init.sql`（`api_cache` 表 + 过期索引）。

清理过期缓存（可选）：

```bash
# 手动执行（worker/package.json 里的脚本）
pnpm cache:prune          # DELETE FROM api_cache WHERE expires_at < now-7d
```

> `wrangler.toml` **已经配好** `[triggers] crons = ["10 3 * * *"]`（每天 03:10）；`worker/src/index.ts` 的 `scheduled` 调 `lib/maintenance.ts` 删除过期 7 天以上的行。改时间就改这一行再 `pnpm deploy`。

### 5.4 部署 Worker

```bash
cd worker
pnpm typecheck
pnpm test
pnpm dry-run              # wrangler deploy --dry-run，先看打包结果
pnpm deploy               # → https://cosgallery.<account>.workers.dev
```

验证：

```bash
curl -si https://cosgallery.<account>.workers.dev/api/health
curl -si https://cosgallery.<account>.workers.dev/api/feed | grep -i x-cache
```

### 5.5 部署前端到 Pages

```bash
cd frontend
pnpm install
pnpm build

# 方式一：命令行直传（wrangler 在 worker 的 devDependencies 里，借它执行）
cd ../worker && pnpm exec wrangler pages deploy ../frontend/dist --project-name cosgallery

# 方式二（推荐）：Git 集成
#   Root directory: frontend
#   Build command:  pnpm build
#   Output dir:     dist
```

**前端如何找到 API**（二选一）：

| 方式 | 配置 | 优点 |
|---|---|---|
| 同域（推荐） | 自定义域加 Worker Route：`cos.example.com/api/*` → Worker；前端用相对路径 `/api` | 无 CORS、无预检、Cookie/缓存简单 |
| 跨域 | 构建时注入 `VITE_API_BASE=https://cosgallery.<account>.workers.dev`（`frontend/src/api/client.ts` 读取；空 = 同源 `/api`） | Pages 与 Worker 域名分离，部署独立 |

跨域时 **必须**改 Worker 的 `CORS_ORIGINS`：

```toml
[vars]
CORS_ORIGINS = "https://cosgallery.pages.dev,https://cos.example.com"
```

改完重新 `pnpm deploy`。

### 5.6 自定义域与 Route

| 目标 | 做法 |
|---|---|
| 前端自定义域 | Pages 项目 → Custom domains → 添加 `cos.example.com` |
| API 同域 | Worker → Settings → Triggers → Add Route：`cos.example.com/api/*`（zone `example.com`） |
| API 独立域 | Worker → Custom Domain：`api.example.com`（自动证书） |

### 5.7 安全响应头（Pages `_headers`）

在 `frontend/public/_headers` 放（构建后进 `dist/_headers`）：

```
/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: DENY
  Permissions-Policy: geolocation=(), microphone=(), camera=()
  Content-Security-Policy: default-src 'self'; img-src 'self' https: data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' https://cosgallery.<account>.workers.dev

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/index.html
  Cache-Control: no-cache
```

> `_headers` 上限 100 条规则（Pages 限额）；CSP 的 `connect-src` 按实际 API 域名填。

### 5.8 观测与回滚

```bash
cd worker
pnpm exec wrangler tail                 # 实时日志（JSON，含 request_id）
pnpm exec wrangler deployments list
pnpm exec wrangler rollback             # 回滚上一版本
```

---

## 6. 环境变量一览

### 6.1 Worker（`worker/wrangler.toml` `[vars]`，已存在）

| 变量 | 默认 | 说明 |
|---|---|---|
| `APP_NAME` | `Cos 画廊` | meta 里的应用名 |
| `APP_VERSION` | `1.0.0` | 版本号 |
| `API_VERSION` | `1` | 契约版本 |
| `FEED_TTL` / `POST_TTL` / `META_TTL` | 600 / 1800 / 600 | 缓存秒数 |
| `CORS_ORIGINS` | `*` | 逗号分隔白名单；生产收紧 |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW` | 120 / 60 | 每 IP 每窗口请求数 |
| `UPSTREAM_TIMEOUT_MS` | 15000 | 上游超时 |
| `IMAGE_MAX_BYTES` | 20971520 | 下载中转上限（20 MB） |
| `SKLAND_TOKEN`（可选） | 空 | 预置森空岛游客 token；不填自动申请并缓存 |
| `X_PROXY_BASE` | `https://x.ailian.kdns.fr` | X (Twitter) **API** 地址（X-Proxy 部署地址）；X-Proxy 的搜索 Cookie 在其自己的 secret 里 |
| `X_MEDIA_BASE` | `https://x.ailian.kdns.fr` | 浏览器加载 X 图片/视频的公开基址；本地开发也建议指向线上，避免 8787 只对本机可见 |
| `BILI_RELAY_URL` | `https://bilibili-proxy.sumuxi.cfd` | B 站 EdgeOne 中转基址（`/api/relay`，HMAC 签名）；Cloudflare 出口直连 B 站常被 412 风控，生产走此中转。未配置或缺少 secret 时回退直连 |
| `BILI_RELAY_SECRET`（Secret，不入库） | 空 | EdgeOne relay 共享密钥；用 `wrangler secret put BILI_RELAY_SECRET` 设置，值需与 EdgeOne 项目的 `BILI_RELAY_SECRET` 一致 |

### 6.2 后端（环境变量，见 `backend/cosgallery/config.py`）

| 变量 | 默认 | 说明 |
|---|---|---|
| `COS_HOST` | `0.0.0.0` | 监听地址 |
| `COS_PORT` | `8973` | 监听端口 |
| `COS_PROXY` | 空（直连） | 全局上游 HTTP 代理 |
| `COS_HOYOLAB_PROXY` | 空（回退 `COS_PROXY`） | 只给 HoYoLAB 用的代理（如 `http://127.0.0.1:7897`）。HoYoLAB API 国内不可直连；Worker 在境外边缘无需配置 |
| `COS_X_PROXY_BASE` | 空 | X (Twitter) 的 X-Proxy **API** 地址：本地 `http://127.0.0.1:8787`，生产 `https://x.ailian.kdns.fr`；未配置时 X 源报错，其他源不受影响 |
| `COS_X_MEDIA_BASE` | 空（跟随 `COS_X_PROXY_BASE`） | X 图片/视频的公开基址；本地开发建议设 `https://x.ailian.kdns.fr`，让浏览器从线上 X-Proxy 取媒体 |
| `COS_TIMEOUT` | `20.0` | 上游超时（秒） |
| `COS_CONCURRENCY` | `4` | 每 provider 的上游并发上限 |
| `COS_FEED_TTL` / `COS_POST_TTL` / `COS_META_TTL` | 600 / 1800 / 600 | 缓存秒数（契约 §5） |
| `COS_RATE_LIMIT_CAPACITY` | `60` | 令牌桶容量（每 IP） |
| `COS_RATE_LIMIT_REFILL` | `1.0` | 每秒回填令牌数（≈60 次/分） |
| `COS_CORS_ORIGINS` | 本地 5173/4173 | 逗号分隔来源白名单；生产改成站点域名 |
| `COS_TRUST_PROXY` | `false` | 是否信 `X-Forwarded-For`（在可信反代/CDN 后设 `1`） |
| `COS_DOWNLOAD_MAX_BYTES` | `20971520` | `/api/download` 单文件上限 |
| `COS_DATA_DIR` | `data` | 缓存 SQLite 所在目录 |

> 旧版 `config.json` 与 `PUT /api/config`、`COS_API_TOKEN`、下载目录等服务端设置已随裁剪移除；服务端参数只走环境变量。
>
> 自托管在国内时，HoYoLAB 的 API 请求会失败（地区封锁）；设置 `COS_HOYOLAB_PROXY` 走本机/机房海外代理即可（图片 CDN 直连不受影响）。Cloudflare Worker 的出口在境外，不需要代理。
>
> X (Twitter) 的 API 与媒体都需要代理：部署一个自建 X-Proxy 服务（Cloudflare Worker 或本地 dev server），再把 `COS_X_PROXY_BASE` / Worker `X_PROXY_BASE` 指向它；cosgallery 本身不保存 X Cookie。

### 6.3 前端（构建/开发期）

| 变量 | 默认 | 说明 |
|---|---|---|
| `API_TARGET` | `http://127.0.0.1:8973` | **dev/preview** 的 `/api` 代理目标（`vite.config.ts`） |
| `VITE_API_BASE` | 空（同源） | **构建期**变量：前端 API 前缀（`frontend/src/api/client.ts`）。同域部署不用配；跨域部署时必须指向 Worker |

---

## 7. 健康检查与常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `curl /api/health` 连不上 | 后端未起/端口占用 | `ss -ltnp | grep 8973`；换 `--port` |
| 前端页面空白，控制台 404 `/api/...` | 代理目标错 / 后端未起 | 检查 `vite.config.ts` 的 `API_TARGET` 与后端日志 |
| 浏览器 CORS 报错 | Worker `CORS_ORIGINS` 未含站点域名 | 改 `wrangler.toml` → `pnpm deploy` |
| 刷新子路由 404 | 误改了 history 路由；本前端是 hash 路由，正常不该出现 | 检查 `frontend/src/router/index.ts` 是否为 `createWebHashHistory`；用 history 才需要 nginx `try_files` 或 Pages `_redirects` |
| 429 `rate_limited` | 触发限流 | 读 `Retry-After` 退避；确认不是共享出口 IP |
| Worker 返回 1102 | CPU 超限 | 上 Paid / 命中缓存 / 减少 miss（见 CF 文档 §5） |
| 502 `upstream_error` | 上游失败/风控 | 看 `wrangler tail`；等缓存 SWR 恢复；确认签名/token |
| 森空岛图片下载 403 | 走了前端直连 | 森空岛必须用 `/api/download`（无 CORS） |
| D1 报 `no such table` | 未执行迁移 | `pnpm db:migrate:local` / `pnpm db:migrate:remote` |
| `wrangler deploy` 报 `100117` `already has externally managed DNS records` | `wrangler.toml` 里写了 `custom_domain` 路由，但该主机名的 DNS 是外部托管的（本项目线上是 Pages/SaaS 反代链 `… → saas301.pages.dev`），Workers 无法接管 | 二者选一：① 删掉 `wrangler.toml` 里的 `custom_domain` 路由（本项目已删，走 `workers_dev` + 现有反代）；② 先删除该主机名的 CNAME 与 Pages/SaaS 侧绑定，再保留 `custom_domain = true`；③ 改用 zone route `{ pattern = "cos.ailian.kdns.fr/*", zone_name = "ailian.kdns.fr" }`（不改 DNS，要求记录是代理状态）。注意：报错时**脚本与静态资源其实已上传成功**，只是触发器（自定义域）没配上，属「部分更新、不回滚」 |

---

## 8. Docker 部署（可选）

> **注意**：仓库当前**没有** `Dockerfile`；下面是可直接使用的示例，需自行创建（不属于本任务交付物）。
**后端**（`backend/Dockerfile`）：

> `API.md` 已作为包数据打入 `cosgallery/data/API.md`（若从源码单独构建，请确认该文件已同步，或在 Dockerfile 里额外 `COPY ../docs/API.md` 不可用——在仓库根构建时使用下方上下文写法更稳妥）。

```dockerfile
FROM python:3.13-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY cosgallery ./cosgallery
EXPOSE 8973
CMD ["python", "-m", "cosgallery", "--host", "0.0.0.0", "--port", "8973"]
```

```bash
docker build -t cosgallery-api backend
docker run --rm -p 8973:8973 cosgallery-api
```

**前端**（`frontend/Dockerfile`，多阶段 → nginx）：

> 先在 `frontend/nginx.conf` 创建下面的配置（把 `/api` 反代到后端，避免跨域）：

```nginx
server {
  listen 80;
  server_name _;
  root /usr/share/nginx/html;
  index index.html;

  location /api/ {
    proxy_pass http://api:8973;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }

  location / {
    try_files $uri $uri/ /index.html;
  }
}
```

```dockerfile
FROM node:24-alpine AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM nginx:alpine
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
```

**compose 示例**（仓库根 `docker-compose.yml`，示例）：

```yaml
services:
  api:
    build: ./backend
    ports: ["8973:8973"]
  web:
    build: ./frontend
    ports: ["8080:80"]
    depends_on: [api]
```

```bash
docker compose up --build
# 前端 http://127.0.0.1:8080 ，API http://127.0.0.1:8973
```

> 容器内前端 nginx 要把 `/api` 反代到 `http://api:8973`（compose 服务名）。

---

## 9. 部署核对清单

- [ ] 后端 `/api/health` 200，`X-API-Version: 1`
- [ ] `/api/meta` 含八家 provider 与各游戏 sources
- [ ] 八家 feed 各拉一次（米游社/森空岛/库街区/QQ 频道/微博/Bilibili/HoYoLAB/X）都有图（HoYoLAB 需 `COS_HOYOLAB_PROXY`，X 需 X-Proxy 与 `COS_X_PROXY_BASE` / `X_PROXY_BASE`；Bilibili 生产 Worker 建议配置 `BILI_RELAY_URL` + `BILI_RELAY_SECRET` 走 EdgeOne 中转，否则直连 B 站易 412）
- [ ] `X-Cache` 二次请求变 `HIT`
- [ ] 429 有 `Retry-After` 与 `X-RateLimit-*`
- [ ] `/api/image` 白名单外 URL 返回 400
- [ ] 森空岛下载走 `/api/download` 能落盘
- [ ] 前端移动端 390px 与桌面 1440px 均可用
- [ ] CORS 白名单只含站点域名
- [ ] Worker `wrangler tail` 无 1102 / 5xx
