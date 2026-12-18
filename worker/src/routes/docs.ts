/** GET /api/openapi.json 与 GET /api/docs.md（手写，形状与 docs/API-CONTRACT.md 一致）。 */

import type { Hono } from "hono";
import { API_DOC_MD } from "../generated/api-doc";
import { jsonResponse } from "../lib/http";
import type { AppEnv } from "../types";

const ERROR_SCHEMA = {
  type: "object",
  required: ["detail", "code", "request_id"],
  properties: {
    detail: { type: "string", description: "中文说明" },
    code: {
      type: "string",
      enum: ["bad_request", "not_found", "rate_limited", "upstream_error", "upstream_unavailable", "internal_error"]
    },
    request_id: { type: "string" }
  }
};

const IMAGE_SCHEMA = {
  type: "object",
  required: ["url", "width", "height"],
  properties: {
    url: { type: "string" },
    width: { type: "integer", nullable: true },
    height: { type: "integer", nullable: true }
  }
};

/** 列表里的视频帖元信息（不含播放直链，直链只在详情里）。 */
const VIDEO_SCHEMA = {
  type: "object",
  required: ["id", "cover", "width", "height"],
  properties: {
    id: { type: "string" },
    cover: { type: "string" },
    width: { type: "integer", nullable: true },
    height: { type: "integer", nullable: true }
  }
};

/** 详情里的视频信息：多了播放直链与时长。 */
const POST_VIDEO_SCHEMA = {
  ...VIDEO_SCHEMA,
  required: ["id", "cover", "width", "height", "duration", "url"],
  properties: {
    ...VIDEO_SCHEMA.properties,
    duration: { type: "number", nullable: true },
    url: { type: "string", description: "可播放直链（mp4；仅 HLS 转码时为 m3u8）；空串 = 上游暂未解析出" }
  }
};

const POST_SCHEMA = {
  type: "object",
  required: ["post_id", "provider", "post_url", "title", "author", "created_at", "cover", "images", "image_count"],
  properties: {
    post_id: { type: "string" },
    provider: { type: "string" },
    post_url: { type: "string" },
    title: { type: "string" },
    author: { type: "string" },
    created_at: { type: "integer", description: "秒级 Unix 时间戳" },
    cover: { type: "string" },
    images: { type: "array", items: IMAGE_SCHEMA },
    image_count: { type: "integer" },
    post_type: { type: "integer", description: "0 = 图文，2 = 视频（兼容加字段）" },
    video: { ...VIDEO_SCHEMA, nullable: true },
    tags: { type: "array", items: { type: "string" }, description: "标签 / 话题 / hashtag（二步筛选用；兼容加字段）" },
    text: { type: "string", description: "正文纯文本（二步筛选用；兼容加字段）" }
  }
};

const FLAT_IMAGE_SCHEMA = {
  type: "object",
  required: ["url", "post_id", "index", "total", "provider"],
  properties: {
    url: { type: "string" },
    post_id: { type: "string" },
    post_url: { type: "string" },
    title: { type: "string" },
    author: { type: "string" },
    provider: { type: "string" },
    index: { type: "integer", description: "本帖内序号（1 起）" },
    total: { type: "integer", description: "本帖图片总数" },
    width: { type: "integer", nullable: true },
    height: { type: "integer", nullable: true },
    video_id: { type: "string", nullable: true, description: "非 null = 视频帖封面" },
    post_type: { type: "integer", description: "0 = 图文，2 = 视频" }
  }
};

const FEED_RESPONSE_SCHEMA = {
  type: "object",
  required: ["provider", "game", "source", "keyword", "keywords", "count", "cursor", "next_cursor", "has_more", "fetched_at", "cached", "cache", "posts", "images"],
  properties: {
    provider: { type: "string" },
    game: { type: "string" },
    source: { type: "string" },
    keyword: { type: "string" },
    keywords: { type: "array", items: { type: "string" } },
    count: { type: "integer", nullable: true },
    cursor: { type: "string", nullable: true },
    next_cursor: { type: "string", nullable: true },
    has_more: { type: "boolean" },
    fetched_at: { type: "string" },
    cached: { type: "boolean" },
    cache: { type: "string", enum: ["HIT", "MISS", "STALE", "STALE-ERROR", "BYPASS"] },
    posts: { type: "array", items: POST_SCHEMA },
    images: { type: "array", items: FLAT_IMAGE_SCHEMA }
  }
};

const CONTENT_BLOCK_SCHEMA = {
  oneOf: [
    {
      type: "object",
      required: ["type", "text"],
      properties: { type: { type: "string", enum: ["text"] }, text: { type: "string" } }
    },
    {
      type: "object",
      required: ["type", "url", "width", "height"],
      properties: {
        type: { type: "string", enum: ["image"] },
        url: { type: "string" },
        width: { type: "integer", nullable: true },
        height: { type: "integer", nullable: true }
      }
    },
    {
      type: "object",
      required: ["type", "url", "cover", "width", "height", "duration"],
      properties: {
        type: { type: "string", enum: ["video"] },
        url: { type: "string", description: "可播放直链（mp4；仅 HLS 转码时为 m3u8）；空串 = 上游暂未解析出" },
        cover: { type: "string" },
        width: { type: "integer", nullable: true },
        height: { type: "integer", nullable: true },
        duration: { type: "number", nullable: true }
      }
    }
  ]
};

const POST_DETAIL_SCHEMA = {
  type: "object",
  required: ["post_id", "provider", "post_url", "title", "author", "created_at", "content", "images", "stats", "cached", "cache"],
  properties: {
    post_id: { type: "string" },
    provider: { type: "string" },
    post_url: { type: "string" },
    title: { type: "string" },
    author: { type: "string" },
    created_at: { type: "integer" },
    content: { type: "array", items: CONTENT_BLOCK_SCHEMA },
    images: { type: "array", items: IMAGE_SCHEMA },
    stats: {
      type: "object",
      properties: {
        likes: { type: "integer" },
        comments: { type: "integer" },
        views: { type: "integer" }
      }
    },
    video: { ...POST_VIDEO_SCHEMA, nullable: true },
    tags: { type: "array", items: { type: "string" }, description: "标签 / 话题 / hashtag（兼容加字段）" },
    fetched_at: { type: "string" },
    cached: { type: "boolean" },
    cache: { type: "string" }
  }
};

const META_SCHEMA = {
  type: "object",
  required: ["app", "version", "api_version", "providers", "limits"],
  properties: {
    app: { type: "string" },
    version: { type: "string" },
    api_version: { type: "string" },
    providers: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "name", "games"],
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          games: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "name", "aliases", "sources"],
              properties: {
                id: { type: "string" },
                name: { type: "string" },
                aliases: { type: "array", items: { type: "string" } },
                sources: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["id", "label"],
                    properties: { id: { type: "string" }, label: { type: "string" } }
                  }
                }
              }
            }
          }
        }
      }
    },
    limits: {
      type: "object",
      properties: {
        max_count: { type: "integer" },
        default_count: { type: "integer", nullable: true }
      }
    }
  }
};

const OPENAPI = {
  openapi: "3.0.3",
  info: {
    title: "cosgallery API",
    version: "1.0.0",
    description:
      "公开只读画廊 API（米游社 / 森空岛 / 库街区 / HoYoLAB / X）。全部接口为 GET、无需鉴权；错误模型见 components.schemas.Error。"
  },
  servers: [{ url: "/", description: "当前站点" }],
  paths: {
    "/api/health": {
      get: {
        tags: ["基础"],
        summary: "健康检查",
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string" },
                    version: { type: "string" },
                    api_version: { type: "string" },
                    now: { type: "string" },
                    uptime: { type: "number" }
                  }
                }
              }
            }
          }
        }
      }
    },
    "/api/meta": {
      get: {
        tags: ["基础"],
        summary: "能力与配置元信息",
        responses: {
          "200": { description: "OK", content: { "application/json": { schema: META_SCHEMA } } }
        }
      }
    },
    "/api/feed": {
      get: {
        tags: ["画廊"],
        summary: "帖子/图片列表（游标分页）",
        parameters: [
          { name: "provider", in: "query", schema: { type: "string", default: "miyoushe" } },
          { name: "game", in: "query", schema: { type: "string" }, description: "游戏名或别名，默认该源首款游戏" },
          {
            name: "source",
            in: "query",
            schema: {
              type: "string",
              default: "hot",
              enum: ["hot", "latest", "daily", "weekly", "monthly", "curated", "search", "topic", "cos"]
            }
          },
          { name: "keyword", in: "query", schema: { type: "string" }, description: "source=search 时必填" },
          {
            name: "keywords",
            in: "query",
            schema: { type: "string" },
            description: "二步筛选关键词（逗号/中文逗号分隔）；服务端拼进上游搜索关键词并在返回前校验（全部 AND）；最多 20 个、每个 ≤64 字符"
          },
          { name: "count", in: "query", schema: { type: "integer", minimum: 0, maximum: 500 }, description: "图片张数；省略/0 = 全部" },
          { name: "cursor", in: "query", schema: { type: "string" }, description: "上一页 next_cursor" },
          { name: "refresh", in: "query", schema: { type: "integer", enum: [0, 1], default: 0 } }
        ],
        responses: {
          "200": { description: "OK", content: { "application/json": { schema: FEED_RESPONSE_SCHEMA } } },
          "400": { description: "参数非法", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "429": { description: "触发限流", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "502": { description: "上游失败", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "503": { description: "上游降级", content: { "application/json": { schema: ERROR_SCHEMA } } }
        }
      }
    },
    "/api/posts/{post_id}": {
      get: {
        tags: ["帖子"],
        summary: "单帖详情",
        parameters: [
          { name: "post_id", in: "path", required: true, schema: { type: "string" } },
          { name: "provider", in: "query", schema: { type: "string", default: "miyoushe" } },
          { name: "refresh", in: "query", schema: { type: "integer", enum: [0, 1], default: 0 } }
        ],
        responses: {
          "200": { description: "OK", content: { "application/json": { schema: POST_DETAIL_SCHEMA } } },
          "400": { description: "帖子 ID 非法", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "404": { description: "帖子不存在", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "502": { description: "上游失败", content: { "application/json": { schema: ERROR_SCHEMA } } }
        }
      }
    },
    "/api/image": {
      get: {
        tags: ["图片"],
        summary: "图片流式透传（仅白名单域名）",
        parameters: [{ name: "url", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "图片二进制", content: { "image/*": { schema: { type: "string", format: "binary" } } } },
          "400": { description: "地址不在白名单", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "502": { description: "上游失败", content: { "application/json": { schema: ERROR_SCHEMA } } }
        }
      }
    },
    "/api/download": {
      get: {
        tags: ["图片"],
        summary: "图片下载（attachment，上限 20 MB）",
        parameters: [{ name: "url", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "图片二进制（attachment）", content: { "image/*": { schema: { type: "string", format: "binary" } } } },
          "400": { description: "地址不在白名单", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "502": { description: "上游失败或超过大小上限", content: { "application/json": { schema: ERROR_SCHEMA } } }
        }
      }
    },
    "/api/openapi.json": {
      get: { tags: ["文档"], summary: "本规范", responses: { "200": { description: "OpenAPI JSON" } } }
    },
    "/api/docs.md": {
      get: { tags: ["文档"], summary: "Markdown 版接口说明", responses: { "200": { description: "text/markdown" } } }
    }
  },
  components: {
    schemas: {
      Error: ERROR_SCHEMA,
      Image: IMAGE_SCHEMA,
      Post: POST_SCHEMA,
      FeedResponse: FEED_RESPONSE_SCHEMA,
      PostDetail: POST_DETAIL_SCHEMA,
      Meta: META_SCHEMA
    }
  }
};

const DOCS_MARKDOWN = `# cosgallery API（Worker）

公开只读画廊 API：米游社（原神 / 崩坏3 / 星穹铁道 / 大别野 / 绝区零）、森空岛（明日方舟 / 终末地）、库街区（鸣潮）、HoYoLAB（原神 / 绝区零 / 星穹铁道）、X (Twitter)（9 款游戏 + Cosplay 综合，经 X-Proxy）。

- 基地址：当前站点，前缀 \`/api\`
- 全部接口为 **GET**、只读、无鉴权；防滥用靠限流
- 统一响应头：\`X-Request-ID\`、\`X-API-Version: 1\`、\`X-Cache: HIT|MISS|STALE|STALE-ERROR|BYPASS\`
- 错误响应：\`{ "detail": "中文说明", "code": "machine_readable_code", "request_id": "..." }\`
- 时间：ISO 8601 带 \`+08:00\`；\`created_at\` 为秒级 Unix 时间戳

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | \`/api/health\` | 健康检查（不访问上游） |
| GET | \`/api/meta\` | provider / 游戏 / 来源枚举（前端据此渲染筛选） |
| GET | \`/api/feed\` | 帖子 + 扁平图片列表，游标分页 |
| GET | \`/api/posts/{post_id}\` | 单帖详情（正文块 + 图片尺寸 + 互动统计） |
| GET | \`/api/image?url=\` | 图片流式透传（白名单域名） |
| GET | \`/api/download?url=\` | 图片下载（attachment，上限 20 MB，森空岛 / HoYoLAB 无 CORS 时用） |
| GET | \`/api/openapi.json\` | OpenAPI 3 规范 |
| GET | \`/api/docs.md\` | 本文件 |

### /api/feed

查询参数：\`provider\`（默认 miyoushe）、\`game\`（游戏名/别名）、\`source\`（默认 hot）、
\`keyword\`（source=search 必填）、\`keywords\`（二步筛选关键词，逗号分隔；服务端拼进上游搜索词并做 AND 校验）、\`count\`（图片张数，省略/0=本页全部，上限 500）、\`cursor\`、\`refresh\`（1=跳过缓存）。

来源 id（各游戏可用集合以 \`/api/meta\` 为准）：\`hot\` 热门、\`latest\` 最新、\`daily\` 日榜、
\`weekly\` 周榜、\`monthly\` 月榜、\`curated\` 精品（仅米游社部分游戏）、\`search\` 搜索、
\`topic\` Cos 话题（HoYoLAB）、\`cos\` Cos 关键词搜索（HoYoLAB）。X 的 \`hot\` = 上游 Top、\`latest\` = 上游 Latest。

### 缓存

服务端两层缓存：Cache API（L1）+ D1 \`api_cache\`（L2）；TTL feed 600s / post 1800s / meta 86400s；
过期后先返回旧值（\`X-Cache: STALE\`）并后台刷新；上游失败回落旧值（\`X-Cache: STALE-ERROR\`）。
只缓存 JSON（帖子元数据 + 图片直链），不缓存图片字节。

### 限流

per-IP 令牌桶；超限返回 429 \`rate_limited\`，带 \`Retry-After\` 与
\`X-RateLimit-Limit\` / \`X-RateLimit-Remaining\` / \`X-RateLimit-Reset\`。

### 图片白名单

| provider | hosts |
|---|---|
| miyoushe | upload-bbs.miyoushe.com、upload-bbs.mihoyo.com、*.miyoushe.com、*.mihoyo.com |
| skland | bbs.hycdn.cn、*.hycdn.cn、assets.skland.com |
| kuro | prod-alicdn-community.kurobbs.com、*.kurobbs.com |
| hoyolab | upload-os-bbs.hoyolab.com、*.hoyolab.com |

X (Twitter) 的媒体由 X-Proxy 的 \`/media/*\` 直链提供（带 ACAO:*），不经过 \`/api/image\` 白名单。

拒绝非 https、带 userinfo、非 443 端口、超 2048 字符与非白名单域名；重定向逐跳校验（最多 3 跳）。
`;

export function registerDocsRoutes(app: Hono<AppEnv>): void {
  app.get("/api/openapi.json", (c) => {
    c.set("cacheState", "BYPASS");
    return jsonResponse(OPENAPI);
  });

  app.get("/api/docs.md", (c) => {
    c.set("cacheState", "BYPASS");
    // 优先用同步自 docs/API.md 的完整文档；兜底内置简版
    return new Response(API_DOC_MD || DOCS_MARKDOWN, {
      status: 200,
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "public, max-age=300"
      }
    });
  });
}
