/** GET /api/openapi.json 与 GET /api/docs.md（手写，形状与 docs/API-CONTRACT.md 一致）。 */

import type { Hono } from "hono";
import { API_DOC_MD } from "../generated/api-doc";
import { envStr, jsonResponse } from "../lib/http";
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

/** B 档兼容加字段：作者档案摘要（缺失整个字段 = 未知）。 */
const AUTHOR_INFO_SCHEMA = {
  type: "object",
  properties: {
    uid: { type: "string" },
    nickname: { type: "string" },
    avatar: { type: "string" },
    introduce: { type: "string" },
    certification: { type: "string" },
    level: { type: "integer", nullable: true }
  }
};

/** B 档兼容加字段：版权 / 转载授权（republish_authorization=1 表示禁止转载）。 */
const COPYRIGHT_SCHEMA = {
  type: "object",
  properties: {
    is_original: { type: "boolean", nullable: true },
    republish_authorization: { type: "integer", nullable: true }
  }
};

/** B 档兼容加字段：所属分区。 */
const FORUM_SCHEMA = {
  type: "object",
  properties: {
    id: { oneOf: [{ type: "string" }, { type: "integer" }], nullable: true },
    name: { type: "string", nullable: true }
  }
};

/** B 档兼容加字段：feed 互动统计（只给拿到的项，缺项不当 0）。 */
const FEED_STATS_SCHEMA = {
  type: "object",
  properties: {
    likes: { type: "integer", nullable: true },
    bookmarks: { type: "integer", nullable: true },
    comments: { type: "integer", nullable: true },
    views: { type: "integer", nullable: true }
  }
};

/** B 档兼容加字段：分区 / 频道枚举项（/api/meta 的 channels）。 */
const CHANNEL_SCHEMA = {
  type: "object",
  required: ["id", "label", "name"],
  properties: {
    id: { oneOf: [{ type: "string" }, { type: "integer" }] },
    label: { type: "string" },
    name: { type: "string" }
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
    text: { type: "string", description: "正文纯文本（二步筛选用；兼容加字段）" },
    author_info: { ...AUTHOR_INFO_SCHEMA, description: "作者档案摘要（B 档兼容加字段；缺失=未知）" },
    copyright: { ...COPYRIGHT_SCHEMA, description: "版权 / 转载授权（B 档兼容加字段；缺失=未知）" },
    is_ai: { type: "boolean", description: "AI 创作标记（B 档兼容加字段；只有 true 才判为 AI，缺失=未知）" },
    stats: { ...FEED_STATS_SCHEMA, description: "互动统计（B 档兼容加字段；缺项不要当 0）" },
    forum: { ...FORUM_SCHEMA, description: "所属分区（B 档兼容加字段；缺失时不展示）" }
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
        views: { type: "integer" },
        bookmarks: { type: "integer", nullable: true, description: "收藏数（B 档兼容加字段；缺失时不要显示为 0）" }
      }
    },
    video: { ...POST_VIDEO_SCHEMA, nullable: true },
    tags: { type: "array", items: { type: "string" }, description: "标签 / 话题 / hashtag（兼容加字段）" },
    author_info: { ...AUTHOR_INFO_SCHEMA, description: "作者档案摘要（B 档兼容加字段；缺失=未知）" },
    copyright: { ...COPYRIGHT_SCHEMA, description: "版权 / 转载授权（B 档兼容加字段；缺失=未知）" },
    is_ai: { type: "boolean", description: "AI 创作标记（B 档兼容加字段；只有 true 才判为 AI，缺失=未知）" },
    forum: { ...FORUM_SCHEMA, description: "所属分区（B 档兼容加字段；缺失时不展示）" },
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
                },
                channels: { type: "array", items: CHANNEL_SCHEMA, description: "该游戏的分区 / 频道枚举（B 档兼容加字段；无则省略）" }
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
    },
    channels: {
      type: "array",
      items: {
        ...CHANNEL_SCHEMA,
        properties: {
          ...CHANNEL_SCHEMA.properties,
          provider: { type: "string" },
          game: { type: "string" }
        }
      },
      description: "全量分区 / 频道枚举（B 档兼容加字段；静态表，附带 provider / game 归属）"
    }
  }
};

function buildOpenApi(version: string) {
  return {
    openapi: "3.0.3",
    info: {
      title: "cosgallery API",
      version,
    description:
      "公开只读画廊 API，共 8 个 provider（固定顺序：miyoushe 米游社 / skland 森空岛 / kuro 库街区 / qq QQ 频道 / weibo 微博 / bilibili Bilibili / hoyolab HoYoLAB / x X (Twitter)）。网页前端暂时隐藏 x（展示前 7 个数据源），API /api/meta 仍返回全部 8 个。全部接口为 GET、无需鉴权；游戏与 source 以 /api/meta 为准（米游社 curated 已下线移除，QQ 仅 hot/latest；微博 / Bilibili 10 个分区与 X 一致，均支持 hot/latest/search）。Bilibili 为专栏图文（无视频，post_type 恒 0、video 恒 null），hot/latest 游标为 {queryIndex}|{page}|{offset}、search 游标为 {page}|{offset}。错误模型见 components.schemas.Error。"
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
          { name: "provider", in: "query", schema: { type: "string", enum: ["miyoushe", "skland", "kuro", "qq", "weibo", "bilibili", "hoyolab", "x"], default: "miyoushe" } },
          { name: "game", in: "query", schema: { type: "string" }, description: "游戏名或别名，默认该源首款游戏；响应与缓存键统一回显 game.id" },
          {
            name: "source",
            in: "query",
            schema: {
              type: "string",
              enum: ["hot", "latest", "daily", "weekly", "monthly", "curated", "search", "topic", "cos"]
            },
            description: "来源 id；省略/空串默认该游戏 sources 列表第一项（多数为 hot，HoYoLAB 为 topic）。注意：curated 上游已于 2026-12 下线（404），米游社不再提供；QQ 频道不支持 search"
          },
          { name: "keyword", in: "query", schema: { type: "string", maxLength: 100 }, description: "source=search 时必填（最长 100 字符）；非搜索源归一化为空串" },
          {
            name: "keywords",
            in: "query",
            schema: { type: "string" },
            description: "二步筛选关键词（逗号/中文逗号分隔）；服务端拼进上游搜索关键词并在返回前校验（全部 AND）；最多 20 个、每个 ≤64 字符"
          },
          { name: "count", in: "query", schema: { type: "integer", minimum: 0, maximum: 500 }, description: "图片张数；省略/0 = 全部" },
          { name: "cursor", in: "query", schema: { type: "string", maxLength: 2048 }, description: "上一页 next_cursor；格式非法返回 400" },
          { name: "refresh", in: "query", description: "仅支持 0 或 1（其它值返回 400）", schema: { type: "integer", enum: [0, 1], default: 0 } }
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
          { name: "post_id", in: "path", required: true, schema: { type: "string" }, description: "miyoushe/kuro/hoyolab/weibo/bilibili/x 为 ^[0-9]+$；skland/qq 为 ^[A-Za-z0-9_-]{1,64}$（bilibili 为专栏 cv id）" },
          { name: "provider", in: "query", schema: { type: "string", enum: ["miyoushe", "skland", "kuro", "qq", "weibo", "bilibili", "hoyolab", "x"], default: "miyoushe" } },
          { name: "refresh", in: "query", description: "仅支持 0 或 1（其它值返回 400）", schema: { type: "integer", enum: [0, 1], default: 0 } }
        ],
        responses: {
          "200": { description: "OK", content: { "application/json": { schema: POST_DETAIL_SCHEMA } } },
          "400": { description: "帖子 ID 非法", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "404": { description: "帖子不存在", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "429": { description: "触发限流", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "502": { description: "上游失败", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "503": { description: "上游降级", content: { "application/json": { schema: ERROR_SCHEMA } } }
        }
      }
    },
    "/api/image": {
      get: {
        tags: ["图片"],
        summary: "图片代理（默认 302 到源站，stream=1 流式透传）",
        parameters: [
          { name: "url", in: "query", required: true, schema: { type: "string" } },
          { name: "provider", in: "query", required: false, schema: { type: "string", enum: ["miyoushe", "skland", "kuro", "hoyolab", "qq", "weibo", "bilibili"] }, description: "可选，限定白名单分组（未知 provider 返回 400）；weibo 分组为 *.sinaimg.cn；bilibili 分组为 i0..i3.hdslb.com 与 *.hdslb.com" },
          { name: "stream", in: "query", required: false, schema: { type: "string", enum: ["0", "1"] }, description: "默认 0（302 到源站 CDN）；1 = 服务端流式透传字节。weibo（*.sinaimg.cn）因防盗链一律强制流式，即使传 0/省略也不 302" }
        ],
        responses: {
          "200": { description: "图片二进制（仅 stream=1）", content: { "image/*": { schema: { type: "string", format: "binary" } } } },
          "302": { description: "重定向到白名单内源站图片（Location 为校验后的 https 地址）" },
          "400": { description: "地址不在白名单、provider 非法或 stream 非法", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "429": { description: "触发限流", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "502": { description: "上游失败、非图片/SVG 或超过 3 跳重定向", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "503": { description: "上游降级", content: { "application/json": { schema: ERROR_SCHEMA } } }
        }
      }
    },
    "/api/video": {
      get: {
        summary: "视频流式中转（去 Referer + Range 透传）",
        parameters: [
          { name: "url", in: "query", required: true, schema: { type: "string" }, description: "白名单视频地址（qchannelvideo.photo.qq.com / f.video.weibocdn.com）" }
        ],
        responses: {
          "200": { description: "视频流（支持 206 部分内容与 Range）" },
          "400": { description: "URL 不在白名单或非法" },
          "502": { description: "上游拉取失败" }
        }
      }
    },
    "/api/download": {
      get: {
        tags: ["图片"],
        summary: "图片下载（attachment，上限 20 MB）",
        parameters: [
          { name: "url", in: "query", required: true, schema: { type: "string" } },
          { name: "provider", in: "query", required: false, schema: { type: "string", enum: ["miyoushe", "skland", "kuro", "hoyolab", "qq", "weibo", "bilibili"] }, description: "可选，限定白名单分组（未知 provider 返回 400）；weibo 分组为 *.sinaimg.cn；bilibili 分组为 i0..i3.hdslb.com 与 *.hdslb.com" }
        ],
        responses: {
          "200": { description: "图片二进制（attachment）", content: { "image/*": { schema: { type: "string", format: "binary" } } } },
          "400": { description: "地址不在白名单或 provider 非法", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "429": { description: "触发限流", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "502": { description: "上游失败、非图片/SVG 或超过大小上限", content: { "application/json": { schema: ERROR_SCHEMA } } },
          "503": { description: "上游降级", content: { "application/json": { schema: ERROR_SCHEMA } } }
        }
      }
    },
    "/api/openapi.json": {
      get: {
        tags: ["文档"],
        summary: "本规范",
        responses: {
          "200": { description: "OpenAPI JSON" },
          "429": { description: "触发限流", content: { "application/json": { schema: ERROR_SCHEMA } } }
        }
      }
    },
    "/api/docs.md": {
      get: {
        tags: ["文档"],
        summary: "Markdown 版接口说明",
        responses: {
          "200": { description: "text/markdown" },
          "429": { description: "触发限流", content: { "application/json": { schema: ERROR_SCHEMA } } }
        }
      }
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
}

export function registerDocsRoutes(app: Hono<AppEnv>): void {
  app.get("/api/openapi.json", (c) => {
    c.set("cacheState", "BYPASS");
    const env = c.env ?? ({} as AppEnv["Bindings"]);
    return jsonResponse(buildOpenApi(envStr(env.APP_VERSION, "1.0.0")));
  });

  app.get("/api/docs.md", (c) => {
    c.set("cacheState", "BYPASS");
    return new Response(API_DOC_MD, {
      status: 200,
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "public, max-age=300"
      }
    });
  });
}
