# Cloudflare Worker 迁移可行性评估

> 结论先行：**可行，推荐方案 A（Hono API Worker + 前端静态站）**。
> 裁剪后的后端只剩 5 个公开只读 GET + 2 个文档接口，**无数据库写入、无磁盘、无后台任务、无鉴权**——这正是 Worker 最擅长的形状。
> 但要说清楚一件事：**现有 FastAPI 应用不能"搬迁"到 Cloudflare Python Workers，只能重写成 Hono（或上 Containers）。** 原因见 §2。
>
> - 版本：1.0 · 2026-12-08
> - 事实标注：**【实测】**= 本机命令跑出来的；**【官方】**= Cloudflare/Pyodide 官方文档（附链接与抓取日期）；**【估算】**= 按公式推算，未压测。
> - 相关代码目录：[worker/](../worker/)、[frontend/](../frontend/)、[backend/](../backend/)

---

## 0. TL;DR

| 问题 | 回答 |
|---|---|
| 能上 Cloudflare 吗 | 能。API 是纯转发 + JSON 整形。参考实现 `worker/src` **约 3.5k 行 TS**（HTTP 路由 ~0.42k、五源适配器 ~1.55k、基础设施 ~1.1k、装配 ~0.37k），其中 ~0.38k 是内联 OpenAPI 文档 |
| 能直接跑现有 FastAPI 吗 | **不能**。Python Workers 是 Pyodide（CPython→WebAssembly），入口是 `fetch` handler，不是 uvicorn 的 socket 监听；`httpx` 没有原始 socket 可建连；文件系统随 isolate 销毁即丢（不能当持久 SQLite 用） |
| 用什么落地 | **A：Hono Worker（API）+ Pages/静态站（前端）** |
| 要数据库吗 | 不需要业务库。只有一张缓存表 `api_cache` 放 D1（可选的 L2） |
| 要 R2 吗 | 不需要。图片不进服务端（森空岛下载只做 20 MB 上限的透传，不落盘） |
| 要 Cron 吗 | 不需要业务定时任务（已删除）；只配了一个 Cron（每天 03:10）清理过期缓存行，纯维护 |
| 免费额度够吗 | **请求量够，CPU 10ms 不够稳**。实际按 Workers Paid **$5/月** 规划 |
| 图片流量计费吗 | **不计费**。米游社/库街区 CDN 有 `ACAO: *`，浏览器直连；只有 JSON 走 Worker |

---

## 1. 要迁移的东西（现状盘点）

裁剪后的 API 面（与 [API-CONTRACT.md](./API-CONTRACT.md) 一致）：

| 接口 | 上游动作 | 计算量 | 可缓存 |
|---|---|---|---|
| `GET /api/health` | 无 | 极低 | 否 |
| `GET /api/meta` | 无（常量表）或一次上游游戏表 | 低 | 是（600s） |
| `GET /api/feed` | 1 次上游列表（森空岛 +1 次 token 刷新） | 中：解析 100~300 KB JSON 并整形 | 是（600s） |
| `GET /api/posts/{id}` | 1 次上游详情 | 中 | 是（1800s） |
| `GET /api/image?url=` | 1 次上游图片，流式透传 | 低（不缓冲） | 是（86400s，但只在客户端无法直连时用） |
| `GET /api/download?url=` | 1 次上游图片，`attachment` | 低 | 否（一次性） |
| `GET /api/openapi.json` / `/api/docs.md` | 无（FastAPI 运行时生成 / Worker 内联维护） | 无 | 是（长 TTL） |

上游共五家（配方与实测记录见 REFORM-PLAN.md 附录 C/D/E；X 经 X-Proxy）：

| provider | 认证方式 | 图片 CDN CORS | 单图下载 |
|---|---|---|---|
| 米游社 | 无（公开接口） | `ACAO: *`（实测） | 前端 blob 直下 |
| 森空岛 | 游客 token + HMAC-SHA256→MD5 签名，`pageSize<=10` | **无 ACAO**（实测） | **必须走 `/api/download` 中转** |
| 库街区 | 随机 `devCode`（驼峰 header），无需登录 | `ACAO: *`（实测） | 前端 blob 直下 |
| HoYoLAB | 公开社区接口；**API 国内被地区封锁**，Worker 境外边缘可直连 | **无 ACAO**（实测） | **必须走 `/api/download` 中转** |
| X (Twitter) | 经 X-Proxy（搜索需其服务端 Cookie；cosgallery 不保存） | `ACAO: *`（X-Proxy `/media/*`） | 前端 blob 直下 |

---

## 2. 为什么现有 FastAPI **不能**跑在 Cloudflare Python Workers

### 2.1 运行时到底是什么

Cloudflare Python Workers 的 Python 代码由 **Pyodide** 执行——Pyodide 是把 CPython 编译成 WebAssembly 的运行时【官方：[Python Workers 标准库](https://developers.cloudflare.com/workers/languages/python/stdlib/)，2026-06 更新】。它不是"一台可以跑 pip 包的 Linux 虚拟机"：

1. **入口不是监听 socket，而是 `fetch` handler**。Worker 的入口是一个 `Default(WorkerEntrypoint)` 类和它的 `fetch` 方法；`uvicorn.run(...)` / ASGI 服务器绑定端口这件事在 Workers 上不存在【官方：[Python Workers Basics](https://developers.cloudflare.com/workers/languages/python/basics/)】。
2. **没有原始 TCP socket**。Pyodide 文档明确写：*"By default, Pyodide does not support sockets in the browser. Browsers do not provide a standard low-level socket API, so Pyodide does not include a browser socket implementation and raises an error if your code tries to use sockets there."*【官方：[Pyodide — Using Sockets](https://pyodide.org/en/stable/usage/socket.html)，2026-12 抓取】。Workers 是浏览器式隔离环境，没有 Node 的 `useNodeSockFS()` 可开。
   - 后果：`httpx.AsyncClient` / `requests` 这类基于 socket 的客户端**建不了连接**。出站请求必须走 Workers 运行时的 JS `fetch`（通过 FFI 从 Python 调用）。
3. **`threading` / `multiprocessing` 不可用**（"can be imported, but are not functional due to the limitations of the WebAssembly VM"）【官方：同上】。现有代码里的线程池、`asyncio.Lock` 字典、并发信号量模型要重新设计。
4. **文件系统是临时内存盘**（"ephemeral, in-memory filesystem… all data is lost when the Worker isolate is destroyed"）【官方：同上】。`sqlite3` 最多是 isolate 内的**易失内存库**：进程级缓存一重启归零，也跨不了 COLO，**不能当生产缓存**。要持久化只能用 D1（或 KV/R2/DO）。
5. **包只能是纯 Python / PyEmscripten wheel**；带本地扩展的包（如某些 C 加速版）不可用【官方：[Python packages](https://developers.cloudflare.com/workers/languages/python/packages/)】。

### 2.2 一个必须纠正的说法

**"FastAPI 在 Python Workers 上跑不了"这句话只对一半。** Cloudflare 现在明确把 FastAPI 列为可安装、可运行的包（官方 package 示例里直接 `"dependencies": ["fastapi"]`），有 ASGI 适配层把请求喂给应用。**跑不了的是"现在这份"应用**，因为它的四根支柱在 Pyodide 上都不成立：

| 现在的做法 | Pyodide 上的现实 | 必须改成 |
|---|---|---|
| `uvicorn.run(create_app())` 监听 0.0.0.0:8973 | 没有 socket 监听，入口是 `fetch` | 换成 Workers `fetch` 入口 + ASGI 适配 |
| `httpx.AsyncClient` 访问米游社/森空岛/库街区 | 无原始 socket，`httpx` 连不上 | 改用 JS `fetch`（FFI）或 `pyodide.http.pyfetch` |
| 进程内 `dict` 缓存 + 锁 | isolate 随时销毁、不跨 COLO | Cache API + D1 |
| `sqlite3` 持久缓存 | 只有易失内存盘 | D1（SQL 同构，迁移成本低） |
| 线程池 / 信号量 / 定时器 | `threading` 不可用 | 单请求异步；限流交给 Workers/CF |
| `hashlib.md5` + HMAC 签名 | 纯 Python 版可用，但 CPU 成本翻倍（Wasm） | 纯 JS MD5/HMAC（Worker 侧约 3~5 KB） |

> 换句话说：**Python Workers 方案 = 把整个后端重写一遍「适配层」，还要背上 Pyodide 启动、包体、CPU 换算的代价；收益却不如直接用 Hono 重写（本仓库实测规模 ~3.5k 行 TS）。** 这就是我们不选 B 的原因。

### 2.3 结论

| 方案 | 能不能 | 说明 |
|---|---|---|
| 原样迁移 FastAPI | ❌ | 入口/网络/存储/并发四处不兼容 |
| FastAPI 改写后跑 Python Workers | ⚠️ 理论可行 | 需重写 httpx→fetch、sqlite3→D1、签名→纯 JS/Python、去掉线程；Pyodide 冷启动与 CPU 更贵；包体大 |
| Hono 重写（TS） | ✅ 推荐 | 运行时代码小、CPU 低、类型共享、与前端同语言 |
| Containers 跑现有镜像 | ✅ 可行 | 几乎不改代码，但冷启动 1~3s、要 DO、$5/月起 |

---

## 3. 组件映射表

| FastAPI / Python 侧 | Worker 侧 | 说明 | 是否必需 |
|---|---|---|---|
| FastAPI 路由 + Pydantic 校验 | **Hono 路由** + 手写参数校验 | 纯 HTTP 转发 + JSON 整形 | 必需 |
| SQLite（旧 favorites/downloads/schedules） | **不需要** | 功能已删或前移到浏览器 IndexedDB | — |
| 服务端缓存表 `api_cache` | **D1**（SQLite 同构） | 只有一张表，见 §3.1 | 需（L2） |
| 进程内 dict 缓存 | **Cache API `caches.default`** | 每 COLO 一份，命中即返回，0 成本 | 需（L1） |
| 磁盘归档 / `/media` | **不需要**；可选 R2 | 单图下载走浏览器 blob 或 `/api/download` 透传，不落盘 | — |
| 定时任务（APScheduler） | **不需要业务 Cron** | 业务已删；只保留每天 03:10 的缓存清理（`src/index.ts` 的 `scheduled`） | — |
| 图片流式代理 | `fetch` + `ReadableStream` 直通 | 不缓冲、不落盘，20 MB 上限 | 需 |
| 限流中间件 | Worker 内 per-IP 令牌桶（`CF-Connecting-IP`）+ 可选 CF Rate Limiting Rules | 见 §5.3 | 需 |
| CORS 中间件 | Hono `cors()` | 白名单来自 `vars.CORS_ORIGINS` | 需 |
| `X-Request-ID` / `X-API-Version` / `X-Cache` | 中间件统一注入 | 与契约 §1 一致 | 需 |
| 结构化日志 | `console.log(JSON)` + `wrangler tail` | 免费档日志保留有限 | 需 |
| 静态站点托管 | **Pages**（或 Workers Static Assets） | `frontend/dist` | 需 |
| OpenAPI / docs.md | Worker 侧在 `src/routes/docs.ts` 内联维护，随 Worker 打包（FastAPI 侧由框架运行时生成） | 见 [API.md](./API.md) | 需 |

### 3.1 D1 表结构（唯一一张表）

```sql
CREATE TABLE IF NOT EXISTS api_cache (
  cache_key   TEXT PRIMARY KEY,   -- sha256("provider|feed|source|game|keyword|cursor") 等
  payload     TEXT NOT NULL,      -- 上游 JSON 原样（已整形，绝不含图片字节）
  status      INTEGER NOT NULL DEFAULT 200,
  expires_at  INTEGER NOT NULL,   -- unix 秒
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_cache_expires ON api_cache (expires_at);
```

> 与后端（FastAPI）侧同构，SQL 可直接互抄（原设计见工作区文档 REFORM-PLAN.md 附录 A3）。
> Worker 实际迁移文件：`worker/migrations/0001_init.sql`，用 `wrangler d1 migrations apply` 执行。

### 3.2 两层缓存

| 层 | 介质 | 范围 | 命中成本 | TTL |
|---|---|---|---|---|
| L0 | isolate 内 `MemoryCache`（1024 条） | 单 isolate | 纯内存 | 同上；随实例销毁 |
| L1 | Cache API（`caches.default`） | 单个 COLO | `cache.match()`，不占 subrequest | feed 600s / post 1800s / meta 600s |
| L2 | D1 `api_cache` | 全局（主区域） | 1 次 D1 查询（算 subrequest） | 同上，含 `expires_at` |
| 回源 | 上游 | — | 1~2 次 `fetch`（森空岛 +token） | — |

- 命中 L0/L1 → 直接返回，连 D1 都不读；miss L1 → 读 D1；D1 有值但过期 → 返回旧值并 `X-Cache: STALE`，`ctx.waitUntil()` 后台刷新（SWR）；上游失败且 D1 有旧值 → `STALE-ERROR`。Cache API 条目过期后仍保留 7 天，专门给这条降级路径用。
- **只缓存 JSON（帖子元数据 + 图片直链），绝不缓存图片字节**——这是"图片流量不计费"的前提。

---

## 4. 五种落地方案对比（A~E）

| 方案 | 做法 | 后端改动量 | 成本 | 主要限制 | 结论 |
|---|---|---|---|---|---|
| **A. Hono + Pages（推荐）** | Worker 重写 API（实测 ~3.8k 行 TS，含五源适配器），前端 Vue 构建后上 Pages | 重写（无 Python） | 前端静态请求免费不限量；API 按 Workers 计费，实际 **$5/月** | Free 档 10ms CPU 很紧；需重写 + 维护 TS 版五源适配 | ✅ **采用** |
| B. Python Workers | 用 `pywrangler` 把 FastAPI 搬上去 | 大（适配层重写） | 同 Workers，但 CPU 里程更贵（Wasm） | 无 socket→httpx 改 fetch；无持久盘；`threading` 不可用；包体大、冷启动慢 | ❌ 不选（见 §2） |
| C. Containers | Docker 跑现有 FastAPI 镜像 | 几乎为 0 | $5/月起 + vCPU/内存用量（含 375 vCPU-min、25 GiB-h/月） | 冷启动 1~3s（经验值）；需 Durable Object 承载、要镜像仓库；常驻成本高于纯 Worker | ⚠️ 备选（想"零改造"时） |
| D. Worker 只做代理，Python 后端留 VPS | Worker 转发到自建 FastAPI | 低（保留后端） | VPS $3~5/月 + Worker 免费档 | 两处部署/两套日志/证书/续期，运维翻倍；Worker 只做代理价值低 | ⚠️ 迁移期过渡可用 |
| E. 纯静态 Pages，无后端 | 浏览器直连上游接口 | 0 | 0 | **不可行**：米游社 `bbs-api` 响应**无 `access-control-allow-origin`**（实测），浏览器 fetch 被拦；森空岛还要签名，密钥不能放前端 | ❌ 不可行 |

### 4.1 为什么 A 的"改动量很小"

- 接口形状已被 [API-CONTRACT.md](./API-CONTRACT.md) 冻死：5 个 GET + 2 个文档接口，无写操作。
- 五源适配器在两端是**同构**的：`worker/src/providers/{base,miyoushe,skland,kuro,hoyolab,x}.ts` 对应后端 `providers/*.py`，字段名、白名单、TTL 全部照抄契约。
- 图片不经过 Worker（除森空岛下载），因此**没有大流量、没有存储、没有带宽成本**。

### 4.2 成本估算【估算】

假设一个访客打开画廊触发 8 次 API 调用（meta + feed + 若干 post 详情 + 图片代理兜底）：

| 日访客 | 日 API 请求 | 月请求 | Workers 费用（Paid） | D1 费用 | 合计 |
|---|---|---|---|---|---|
| 500 | 4,000 | 12 万 | $5（含 1000 万） | $0（含额度） | **$5/月** |
| 5,000 | 40,000 | 120 万 | $5 | $0 | **$5/月** |
| 50,000 | 400,000 | 1,200 万 | $5 + 200 万×$0.30/M = **$5.60** | $0 | **≈$5.6/月** |
| 500,000 | 4,000,000 | 1.2 亿 | $5 + 1.1 亿×$0.30/M ≈ **$38** | 可能 $1~2 | **≈$40/月** |

- 图片字节全部走 CDN 直连，**不占 Workers 请求、不占带宽费**。
- 缓存命中率高时 CPU 里程极低（命中路径 < 2 ms/请求）【估算】。
- 免费档（0 美元）在日请求 ≤10 万时可跑，但 miss 路径的 CPU 可能撞 10 ms，见 §5.1。

---

## 5. 免费额度、CPU 10ms 风险、子请求上限

### 5.1 Workers 计划限额【官方：[Workers Limits](https://developers.cloudflare.com/workers/platform/limits/)，2026-11-25 更新】

| 项目 | Free | Paid |
|---|---|---|
| 请求 | **100,000/天** | 不限 |
| **CPU 时间/请求** | **10 ms** | 5 分钟（默认 30s，可配） |
| 内存 | 128 MB | 128 MB |
| 子请求/请求 | 50 | 10,000 |
| 同时出站连接 | 6 | 6 |
| Worker 体积 | 64 MiB | 64 MiB |
| 启动时间 | 1 s | 1 s |
| Cron Triggers/账号 | 5 | 1,000 |

价格【官方：[Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/)】：Paid 最低 **$5/月**，含 1000 万请求 + 3000 万 CPU 毫秒；超出 $0.30/百万请求、$0.02/百万 CPU 毫秒。

**10ms 风险的具体来源**：

| 路径 | CPU 估算 | 风险 |
|---|---|---|
| L1 缓存命中（读 Cache API + 返回） | < 1~2 ms | 低 |
| D1 命中（1 次查询 + 返回） | 2~4 ms | 低（D1 等待不算 CPU） |
| 回源 miss：`JSON.parse` 100~300 KB | 2~5 ms | 中 |
| 森空岛签名（纯 JS MD5 + HMAC） | 1~3 ms | 中 |
| 图片流式透传 | 低（CPU 与字节无关，主要是等待） | 低，但 wall time 长 |
| 冷启动 + 首次加载模块 | startup，不计入 CPU | 不计 |

【估算】结论：**命中路径在免费档没问题，miss 路径 + 签名叠加很容易越过 10 ms**。一旦持续超限，Workers 返回 **Error 1102**（`Worker exceeded resource limits`），对访客就是 5xx。
→ **生产按 $5/月 Paid 规划**（默认 30s CPU），并在 `wrangler.toml` 里显式设 `[limits] cpu_ms` 作为兜底；同时靠缓存把 miss 压到最低。

### 5.2 D1 限额【官方：[D1 Limits](https://developers.cloudflare.com/d1/platform/limits/) / [D1 Pricing](https://developers.cloudflare.com/d1/platform/pricing/)，2026-11 更新】

| 项目 | Free | Paid |
|---|---|---|
| 行读取 | 500 万/天 | 前 250 亿/月，之后 $0.001/百万 |
| 行写入 | **100,000/天** | 前 5000 万/月，之后 $1.00/百万 |
| 存储 | 5 GB | 前 5 GB，之后 $0.75/GB-月 |
| 数据库数 | 10 | 10 万 |
| 单库大小 | 500 MB | 10 GB |
| **每次 Worker 调用的查询数** | **50** | 1,000 |

对本项目：
- 每个 API 请求最多 2 次 D1（读缓存 + 写缓存），远低于 50；
- 写入只发生在 **cache miss**，一天 10 万次写入额度 ≈ 每天 10 万次冷 miss，正常站点用不到；
- 只存 JSON，单条 100 KB 以内，5 GB 能存 5 万条以上，配合 `expires_at` 清理完全够。

### 5.3 子请求上限与「一次 feed 要打几次上游」

| 场景 | 上游调用数 | 说明 |
|---|---|---|
| `/api/feed`（米游社） | 1 | 一次列表 |
| `/api/feed`（森空岛） | 2 | token（可缓存）+ 列表 |
| `/api/feed`（库街区） | 1 | 一次 `POST /forum/list` |
| `/api/posts/{id}` | 1 | 详情 |
| `/api/image`、`/api/download` | 1 | 单张图 |

免费档 50 子请求/请求绰绰有余；真正会先撞的是 **D1 的 50 查询/调用**（本项目不会）。

### 5.4 Pages 限额【官方：[Pages Limits](https://developers.cloudflare.com/pages/platform/limits/)，2026-11-28 更新】

| 项目 | Free |
|---|---|
| 构建次数 | 500/月（单次 20 分钟超时） |
| 文件数 | 20,000 |
| 单文件 | 25 MiB |
| 静态请求/带宽 | **免费不限量** |
| 自定义域 | 100/项目 |
| `_headers` 规则 | 100 条 |

前端产物是纯静态（无 SSR），Pages 免费档完全够。

### 5.5 其它相关限额

- **Containers**（方案 C 用）：需 Workers Paid；含 25 GiB-小时内存、375 vCPU-分钟/月，超出按 $0.0000025/GiB-s、$0.000020/vCPU-s 计；出口流量另计（北美/欧洲 $0.025/GB，含 1 TB）【官方：[Containers Pricing](https://developers.cloudflare.com/containers/pricing/)，2026-11】。
- **Workers 请求体/URL**：URL 16 KB、请求头 128 KB、响应体无硬限；缓存条目 CDN 侧 Free 单文件 512 MB【官方：Workers Limits】。图片代理 20 MB 上限在 Worker 内部自己卡。

---

## 6. 部署步骤（wrangler、D1 migrate、Pages 绑定 Worker）

> 以下命令与 `worker/package.json` 的 scripts 对齐（`pnpm dev` / `pnpm deploy` / `pnpm db:migrate:local` / `pnpm db:migrate:remote`）。
> **本机未安装 wrangler、也未登录 Cloudflare**（`npx --no-install wrangler` 不存在），这些命令属于"照文档可执行"，未在本机验证过网络侧结果；文件与脚本本身见 `worker/`。

### 6.1 前置

```bash
node -v            # 本机 v24.9.0（≥18 即可）
pnpm -v            # 本机 12.21.0；也可用 npm
cd worker
pnpm install       # 安装 hono / wrangler / vitest / typescript
pnpm exec wrangler login
```

### 6.2 创建 D1 并写回 database_id

```bash
cd worker
pnpm db:create                     # = wrangler d1 create cosgallery
# 把输出的 database_id 填进 wrangler.toml 的 [[d1_databases]]
```

`wrangler.toml` 关键项（与 `worker/wrangler.toml` 一致）：

```toml
name = "cosgallery"
main = "src/index.ts"
compatibility_date = "2024-11-01"
workers_dev = true

[triggers]
crons = ["10 3 * * *"]        # 每天 03:10 清理过期 >7 天的缓存行

[[d1_databases]]
binding = "DB"
database_name = "cosgallery"
database_id = "<wrangler d1 create 输出的 id>"
migrations_dir = "migrations"

[vars]
APP_NAME = "Cos 画廊"
APP_VERSION = "1.0.0"
API_VERSION = "1"
FEED_TTL = "600"
POST_TTL = "1800"
META_TTL = "600"
CORS_ORIGINS = "https://cosgallery.pages.dev"
RATE_LIMIT_MAX = "120"
RATE_LIMIT_WINDOW = "60"
IMAGE_MAX_BYTES = "20971520"
UPSTREAM_TIMEOUT_MS = "15000"
```

> `wrangler.toml` 里的 `database_id` 是占位值，**必须换成真实 id** 才能 `deploy`；本地 `--local` 模式可用占位值跑通。

### 6.3 建表（本地 / 远程）

```bash
cd worker
pnpm db:migrate:local    # wrangler d1 migrations apply cosgallery --local
pnpm db:migrate:remote   # wrangler d1 migrations apply cosgallery --remote
```

迁移文件：`worker/migrations/0001_init.sql`（建 `api_cache` + 索引，见 §3.1）。

### 6.4 本地联调 / 预检

```bash
cd worker
pnpm typecheck                  # tsc --noEmit
pnpm test                       # vitest run
pnpm dry-run                    # wrangler deploy --dry-run --outdir dist
pnpm dev                        # wrangler dev → http://127.0.0.1:8787
curl -s http://127.0.0.1:8787/api/health
```

### 6.5 部署 API Worker

```bash
cd worker
pnpm deploy        # wrangler deploy → https://cosgallery.<account>.workers.dev
```

验证：

```bash
curl -si https://cosgallery.<account>.workers.dev/api/health
curl -s  "https://cosgallery.<account>.workers.dev/api/feed?provider=miyoushe&game=原神&source=hot&count=4" | head -c 300
```

### 6.6 部署前端静态站到 Pages

```bash
cd frontend
pnpm install
VITE_API_BASE="https://cosgallery.<account>.workers.dev" pnpm build
# 方式一：直接上传
pnpm exec wrangler pages deploy dist --project-name cosgallery
# 方式二：Git 集成（推荐）——构建命令 pnpm build，输出目录 dist，根目录 frontend/
```

Pages 项目环境变量（Production + Preview 都设）：

| 变量 | 值 |
|---|---|
| `VITE_API_BASE` | `https://cosgallery.<account>.workers.dev` |

> 若前端与 API 同域（自定义域 + Worker Route），`VITE_API_BASE` 留空即可，前端用相对路径 `/api`。

### 6.7 绑定：Pages 域名 → Worker CORS

Worker 的 `CORS_ORIGINS` 必须包含 Pages 域名（否则浏览器报 CORS）：

```bash
cd worker
# 直接在 dashboard 改 vars，或改 wrangler.toml 后重新 deploy
pnpm deploy
```

推荐最终形态（同域，省掉 CORS 麻烦）：

| 域名 | 指向 |
|---|---|
| `cos.example.com` | Pages 项目（前端静态） |
| `cos.example.com/api/*` | Worker Route（同域，无需 CORS 预检） |

Worker Route 配置：

```toml
routes = [
  { pattern = "cos.example.com/api/*", zone_name = "example.com" }
]
```

> **Worker 自托管静态资源时（本项目形态）**：`wrangler.toml` 用 `[assets]` 指向 `../frontend/dist` 就能一个 Worker 同时出前端与 `/api`，不需要 Pages。
> 自定义域名有两种接法，别混用：
> - `{ pattern = "cos.example.com", custom_domain = true }` —— 由 Workers **托管 DNS**（会建/改记录）。要求该主机名在账号里**没有**其它 DNS 记录，否则 `wrangler deploy` 报 `100117 already has externally managed DNS records` 并以非零退出（脚本与资源其实已上传，属「部分更新、不回滚」）。
> - `{ pattern = "cos.example.com/*", zone_name = "example.com" }` —— zone **route**，不改 DNS；只要该主机名的记录存在且是**代理（橙云）**即可，**且优先级高于 CNAME 目标**。
>
> 本项目线上的 `cos.ailian.kdns.fr` 走的是外部 CNAME 链（`…alidns.io → … → saas301.pages.dev`，由 Pages/SaaS 反代到 `cosgallery.<account>.workers.dev`），所以 `wrangler.toml` 里**不写** `custom_domain`，只开 `workers_dev = true`；要改成 Worker 自接管域名，先删 CNAME 再改配置。

### 6.8 Cron：只做缓存清理（不是业务定时任务）

业务定时任务（旧 `/api/schedules`）已删除。现在唯一的 Cron 是**维护性清理**，已随仓库配好：

| 位置 | 内容 |
|---|---|
| `worker/wrangler.toml` | `[triggers] crons = ["10 3 * * *"]`（每天 03:10） |
| `worker/src/index.ts` | 导出 `scheduled` 处理器 |
| `worker/src/lib/maintenance.ts` | `pruneExpiredCache(env)`：删除过期超过 7 天的 `api_cache` 行 |
| `worker/package.json` | 手动执行用 `pnpm cache:prune` |

```bash
cd worker
pnpm exec wrangler deployments list   # 确认版本
pnpm cache:prune                      # 需要立刻清一次时手动跑
```

> 不依赖 Cron 也能跑：读取时发现过期就覆盖（惰性清理），Cron 只是防止表无限增长。

### 6.9 观测与回滚

```bash
cd worker
pnpm exec wrangler tail          # 实时日志（JSON 日志按请求打）
pnpm exec wrangler deployments list
pnpm exec wrangler rollback      # 回滚到上一版本
```

---

## 7. 风险清单与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| Free 档 CPU 10 ms 超限 → Error 1102 | 冷 miss 时 5xx | 上 Paid（30s CPU）；缓存命中优先；`[limits] cpu_ms` 兜底；监控 1102 |
| D1 写额度（Free 10 万/天）被刷 | 缓存写失败 | per-IP 令牌桶 + CF Rate Limiting Rules 对 `refresh=1` 单独限流；Paid 5000 万/月 |
| 上游风控（米游社/森空岛/库洛） | 502/503 | 缓存 + SWR + `STALE-ERROR` 降级；provider 健康状态；必要时缩短 TTL 失效 |
| 逆向接口变更（签名/字段） | 单源不可用 | 每个 provider 独立开关与 `status`，前端灰显；契约不变，只换适配器 |
| Cache API 每 COLO 一份 | 跨区首次访问慢 | 正常现象；L2 D1 兜底 |
| Workers 不缓存图片字节 | 无 | 设计如此：图片直连 CDN |
| 免费档日志保留短 | 排障难 | `wrangler tail` + 关键计数进 Analytics Engine（可选） |
| 单键并发的单飞只在 isolate 内 | 跨 isolate 仍可能重复回源 | 影响有限（同键多打一次上游）；靠 TTL + D1 层层收敛 |
| Worker 内限流按 isolate 计数 | 分布式下额度被放大 | 叠加 CF Rate Limiting Rules；Worker 内令牌桶只兜底 |
| `refresh=1` 可绕过缓存 | 访客直打上游、放大风控 | CF 规则对带 `refresh` 的请求单独限流；前端限制刷新频率 |

---

## 8. 结论与建议

1. **选 A**：Hono API Worker + Pages 静态站。理由：接口面无写操作、无 DB、无磁盘、无定时任务；TS 重写实测 ~3.8k 行（大部分是五源协议差异）；图片流量不计费；$5/月封顶。
2. **不要选 B**：Python Workers 的 Pyodide 运行时决定了"迁移 = 重写"，而重写用 TS 更便宜、CPU 更低。
3. **保留 C 作为兜底**：若某天必须跑"原版 Python 逻辑"（例如新增复杂图像处理），可用 Containers 起现成镜像，Worker 做路由。
4. **上线前必做**：D1 迁移、CORS 白名单、限流规则、`/api/health` 探针、`wrangler tail` 观察 1102。

---

## 附录：来源与实测记录

| 结论 | 来源 |
|---|---|
| Pyodide 无浏览器 socket | <https://pyodide.org/en/stable/usage/socket.html>（2026-12 抓取） |
| Python Workers 受限标准库 / 无 threading / 易失文件系统 | <https://developers.cloudflare.com/workers/languages/python/stdlib/>（2026-06 更新） |
| Python Workers 入口是 `fetch` handler | <https://developers.cloudflare.com/workers/languages/python/basics/> |
| FastAPI 可作为包运行 | <https://developers.cloudflare.com/workers/languages/python/packages/>（2026-09 更新） |
| Workers 限额 | <https://developers.cloudflare.com/workers/platform/limits/>（2026-11-25） |
| Workers 价格 | <https://developers.cloudflare.com/workers/platform/pricing/> |
| D1 限额 / 价格 | <https://developers.cloudflare.com/d1/platform/limits/>、<https://developers.cloudflare.com/d1/platform/pricing/> |
| Pages 限额 | <https://developers.cloudflare.com/pages/platform/limits/>（2026-11-28） |
| Containers 价格 | <https://developers.cloudflare.com/containers/pricing/>（2026-11） |
| 五源可用性 / 图片 CORS | 工作区文档 REFORM-PLAN.md 附录 C/D/E（已实测；该文档在仓库外） |
| 米游社接口无 ACAO | 同上（实测：`bbs-api` 响应无 `access-control-allow-origin`） |

**本机实测命令**（用于确认环境与路径，不是部署验证）：

```bash
node -v            # v24.9.0
pnpm -v            # 12.21.0
python3 -V         # Python 3.13.5
npx --no-install wrangler --version   # 未安装（本机无 wrangler）
```
