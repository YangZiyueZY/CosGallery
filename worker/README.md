# cosgallery Worker

cosgallery 的公开只读 API（Cloudflare Workers + Hono + D1 + Cache API）。
接口形状以 [`docs/API-CONTRACT.md`](../docs/API-CONTRACT.md) 为唯一真源，本目录是其 TS 端口。

- 五源全接：`miyoushe`（原神 / 崩坏3 / 星穹铁道 / 大别野 / 绝区零）、`skland`（明日方舟 / 终末地）、`kuro`（鸣潮）、`hoyolab`（原神 / 绝区零 / 星穹铁道）、`x`（9 游戏 + Cosplay 综合，经 X-Proxy）
- 全部 GET、只读、无鉴权；防滥用靠限流 + 缓存
- 服务端只缓存 JSON（帖子元数据 + 图片直链），**不缓存图片字节**

## 目录结构

```
worker/
├── package.json           # scripts: dev/deploy/typecheck/test/dry-run/db:*
├── tsconfig.json          # ES2022 + @cloudflare/workers-types，strict
├── wrangler.toml          # name / main / D1 绑定 / vars / cron
├── vitest.config.ts
├── migrations/
│   └── 0001_init.sql      # api_cache 表（与后端同构）
├── src/
│   ├── index.ts           # Worker 入口：fetch + scheduled（清理缓存）
│   ├── app.ts             # Hono 应用：请求 ID / CORS / 限流 / 错误模型 / 响应头
│   ├── services.ts        # provider 注册、缓存层、限流器、健康度装配
│   ├── env.ts / types.ts
│   ├── routes/            # health / meta / feed / posts / media / docs / shared
│   ├── providers/         # base / miyoushe / skland / kuro / hoyolab / x / catalog
│   └── lib/               # md5 / hmac / hash / cache / cachekeys / ratelimit /
│                          # errors / images / health / http / log / query /
│                          # stringcache / time / maintenance
└── tests/                 # vitest：签名向量 / 五源解析 / 缓存 / 限流 / 接口 / 手动联调
```

## 快速开始

```bash
cd worker
pnpm install

pnpm typecheck            # tsc --noEmit → 0 错误
pnpm test                 # vitest run（离线单测，无需账号/网络）
pnpm dry-run              # wrangler deploy --dry-run --outdir dist（验证打包，不需要真账号）
```

本地起服务（可选，需要 workerd 能正常运行）：

```bash
pnpm dev                  # wrangler dev，默认 http://127.0.0.1:8787
curl -s localhost:8787/api/health
```

## D1 初始化与部署

1. 建库并把返回的 `database_id` 写进 `wrangler.toml`（替换占位 `00000000-0000-0000-0000-000000000000`）：

   ```bash
   pnpm db:create                 # wrangler d1 create cosgallery
   ```

2. 建表（迁移）：

   ```bash
   pnpm db:migrate:local          # 本地 .wrangler 状态库
   pnpm db:migrate:remote         # 远端 D1（部署前）
   # 等价：pnpm exec wrangler d1 migrations apply cosgallery --local|--remote
   ```

3. 部署：

   ```bash
   pnpm deploy                    # wrangler deploy
   ```

`wrangler.toml` 已配置每日 Cron `10 3 * * *`，用于删除过期超过 7 天的缓存行（Cron 只做清理，不承担业务定时任务）。

## 接口覆盖（契约第 4 节）

| 契约 | 实现 | 说明 |
|---|---|---|
| `GET /api/health` | `src/routes/health.ts` | 不访问上游、不写库 |
| `GET /api/meta` | `src/routes/meta.ts` | provider / 游戏 / 来源 / limits(max_count=500) |
| `GET /api/feed` | `src/routes/feed.ts` | provider/game/source/keyword/count/cursor/refresh，扁平 images |
| `GET /api/posts/{post_id}` | `src/routes/posts.ts` | 正文块（text/image）+ 图片尺寸 + stats；不存在 404 |
| `GET /api/image` | `src/routes/media.ts` | 白名单内流式透传，`Cache-Control: public, max-age=86400` |
| `GET /api/download` | `src/routes/media.ts` | attachment，上限 20 MB（森空岛无 CORS 时用） |
| `GET /api/openapi.json` | `src/routes/docs.ts` | 手写 OpenAPI 3.0.3 |
| `GET /api/docs.md` | `src/routes/docs.ts` | 简短 Markdown |

统一响应头：`X-Request-ID`、`X-API-Version: 1`、`X-Cache: HIT|MISS|STALE|STALE-ERROR|BYPASS`；
错误模型：`{ detail, code, request_id }`（400/404/429/502/503/500）。
CORS 由 `CORS_ORIGINS`（逗号分隔或 `*`）控制，并支持 OPTIONS 预检。

## 五源实现要点

### 米游社（`src/providers/miyoushe.ts`）

直接 `fetch https://bbs-api.mihoyo.com/post/wapi/...`，参数与 `backend/cosgallery/client.py` 一致：

| source | 上游接口 | 翻页 |
|---|---|---|
| `hot` | `getForumPostList?is_hot=true` | `last_id` |
| `latest` | `getForumPostList?sort_type=1` | `last_id` |
| `daily/weekly/monthly` | `getImagePostList?type=1|2|3` | 一次性榜单 |
| `curated` | `forumGoodPostFullList` | 一次性榜单；原神 / 星穹铁道不支持（与后端一致，404 单独文案） |
| `search` | `searchPosts&keyword` | `last_id` |

详情走 `getPostFull`，retcode `1101/1102` 映射为 `null` → 路由返回 404。
游标未推进（`last_id` 不变）时判定到底，避免死循环。

### 森空岛（`src/providers/skland.ts`）

游客 token + 签名（附录 C，已实测）：

```text
s    = path + query + str(ts) + json({platform:"3",timestamp:ts,dId:"",vName:"1.0.0"})
sign = md5( hmac_sha256_hex(token, s) )      # 先 HMAC-SHA256 取 hex，再 MD5
headers: sign / platform=3 / timestamp / dId="" / vName=1.0.0 / cred=token
```

- Token：`GET /web/v1/auth/refresh`，缓存 20 分钟（内存 + Cache API），401 时失效重取并重试一次。
- 列表：`GET /web/v2/home/index?gameId&cateId&sortType=<1=hot|2=latest>&pageSize=10&listId=<随机16位>&pageToken`
- 详情：`GET /web/v2/item?id=`
- 游戏映射：明日方舟 `gameId=1/cateId=32`、终末地 `gameId=3/cateId=33`；`pageSize` 上限 10。
- WebCrypto 没有 MD5，故自带纯 JS 实现 `src/lib/md5.ts`（含 RFC 1321 向量测试）。
- 来源顺序与后端一致：`[hot, latest]`。实测（2026-12 直连）`sortType=1` = 热门、`sortType=2` = 最新，
  两条路径均 200 且数据不同（终末地：热门首条「管理员，我画的好看吗？」16 张图 / 最新首条「你的好坏我照单全收」24 张图）。

### 库街区（`src/providers/kuro.ts`）

随机 devCode + 表单 POST（附录 D，已实测）：

```text
headers: devCode=<32位随机, 与 distinct_id 同值> / distinct_id / source=h5 /
         version=4.0.0 / token="" / channelId=10 / Origin/Referer=kurobbs.com
列表: POST /forum/list   body gameId=3&forumId=17&searchType=3&pageIndex=1&pageSize=20
详情: POST /forum/getPostDetail body postId=&isOnlyPublisher=0&showOrderType=2
```

`searchType`：`3` = 最新、`1` = 热门（推荐）。devCode 生成一次后写入 Cache API（30 天）复用。

## 缓存设计（契约第 5 节 / 附录 A）

```
请求 → L0 进程内 Map → L1 Cache API(caches.default) → L2 D1 api_cache → 上游
```

- 键：`sha256(provider|feed|source|game|keyword|cursor|keywords)`、`sha256(provider|post|post_id)`；meta `sha256(meta|api_version|provider_ids|catalog_fingerprint)`（目录指纹由游戏清单/别名/来源生成）。
- TTL：feed 600s、post 1800s、meta 600s（`wrangler.toml` 的 `FEED_TTL/POST_TTL/META_TTL`）。
- SWR：过期后先返回旧值（`X-Cache: STALE`），`ctx.waitUntil()` 后台刷新；访客不等上游。
- 上游失败且有旧值 → 返回旧值 `X-Cache: STALE-ERROR`（refresh=1 时同）。
- 同键并发 miss 只回源一次（isolate 内 single-flight Map）。
- 降级：同一 provider 连续 5 次失败 → 后续 60s 内直接 `503 upstream_unavailable`。
- L1 包体里带 `expiresAt`，过期条目保留 7 天供回落；Cron 每天清理 `expires_at < now-7d`。
- D1 表与后端同构：`api_cache(cache_key, payload, status, expires_at, created_at)`。
- 只缓存 JSON；`/api/image`、`/api/download` 的图片字节永不落缓存（只走 CDN 头）。

## 限流

Worker 内 per-IP 令牌桶（`CF-Connecting-IP`，回退 `X-Forwarded-For` / `X-Real-IP`）：

- `RATE_LIMIT_MAX`（默认 120）/ `RATE_LIMIT_WINDOW`（默认 60s）即桶容量与注满时间；
- 超限返回 `429 rate_limited` + `Retry-After` + `X-RateLimit-Limit/Remaining/Reset`。

> **生产建议**：Worker isolate 分散在不同 COLO，进程内桶只在本 isolate 生效。生产环境请在
> Cloudflare 控制台叠加 **Rate Limiting Rules**（按 IP/路径），本实现作为第二道兜底。

## 图片白名单

| provider | hosts |
|---|---|
| miyoushe | `upload-bbs.miyoushe.com` `upload-bbs.mihoyo.com` `*.miyoushe.com` `*.mihoyo.com` |
| skland | `bbs.hycdn.cn` `*.hycdn.cn` `assets.skland.com` |
| kuro | `prod-alicdn-community.kurobbs.com` `*.kurobbs.com` |

拒绝：非 https、带 userinfo、非 443 端口、超 2048 字符、非白名单；重定向逐跳校验，最多 3 跳。

## 环境变量（`wrangler.toml [vars]`）

| 变量 | 默认 | 说明 |
|---|---|---|
| `APP_NAME` | `Cos 画廊` | /api/meta 的 app |
| `APP_VERSION` | `1.0.0` | /api/health、/api/meta |
| `API_VERSION` | `1` | `X-API-Version` |
| `FEED_TTL` / `POST_TTL` / `META_TTL` | 600 / 1800 / 600 | 缓存 TTL（秒） |
| `CORS_ORIGINS` | `*` | 逗号分隔来源白名单 |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW` | 120 / 60 | 令牌桶 |
| `UPSTREAM_TIMEOUT_MS` | 15000 | 上游超时 |
| `IMAGE_MAX_BYTES` | 20971520 | /api/download 上限（20 MB） |
| `SKLAND_TOKEN` | 空 | 可选预置森空岛游客 token（否则自动申请） |

## 测试

```bash
pnpm test                                   # 离线单测
LIVE=1 pnpm exec vitest run tests/live.manual.test.ts   # 真实上游联调（需外网）
```

覆盖：MD5 RFC 向量、森空岛签名向量（Python 参考实现生成）、五源解析（stub fetch）、
缓存键/多层缓存/SWR/single-flight/STALE-ERROR、限流令牌桶、图片白名单、接口级（Hono `app.request`：
健康/元信息/feed/详情/图片/下载/429/404/400/502/503/CORS/文档）。

## 已知限制与风险

1. **逆向接口风险**：五源均为非公开接口，随时可能加签/改字段/风控；缓存 + 限流只能缓解（附录 B4）。
2. 米游社列表接口不返回图片尺寸，`images[].width/height` 为 `null`（详情接口才有真实尺寸）。
3. 森空岛 `sortType` 语义（1=热门、2=最新）由实测与后端结果对齐；上游若调整排序参数需重新核对。
4. 库街区 `hot`（`searchType=1`）会忽略 `pageSize` 返回 20 条，翻页行为以 `hasNext` 为准。
5. 本机沙箱无法运行 `workerd`（tcmalloc mmap 失败），因此 `wrangler dev` / 本地 D1 迁移未能在本环境实跑；
   已用 `wrangler deploy --dry-run` 验证打包与绑定，Cache API 路径用假 Cache 实现单测覆盖。
6. 上游内容的版权与 ToS 责任由部署者承担；本项目只做公开信息的只读聚合。
