import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import type { AppDeps } from "../src/services";
import { sharedHealth } from "../src/services";
import { MemoryCache } from "../src/lib/cache";
import { TokenBucketLimiter } from "../src/lib/ratelimit";
import { MemoryStringCache } from "../src/lib/stringcache";
import { createProviders } from "../src/providers/catalog";
import { XProvider } from "../src/providers/x";
import type { FetchLike } from "../src/providers/base";
import type { Env } from "../src/env";

const NOW_MS = 1796634034000;

const ENV: Env = {
  APP_NAME: "Cos 画廊",
  APP_VERSION: "1.0.0",
  API_VERSION: "1",
  CORS_ORIGINS: "*",
  FEED_TTL: "600",
  POST_TTL: "1800",
  META_TTL: "86400",
  RATE_LIMIT_MAX: "1000",
  RATE_LIMIT_WINDOW: "60",
  UPSTREAM_TIMEOUT_MS: "5000",
  IMAGE_MAX_BYTES: "20971520"
};

const FEED_SAMPLE = {
  retcode: 0,
  message: "OK",
  data: {
    last_id: 1796634034,
    is_last: false,
    list: [
      {
        post: {
          post_id: 80093960,
          subject: "心海兔兔",
          cover: "https://upload-bbs.miyoushe.com/cover.jpg",
          created_at: 1796634034,
          images: [
            "https://upload-bbs.miyoushe.com/a.jpg",
            "https://upload-bbs.miyoushe.com/b.jpg"
          ]
        },
        user: { nickname: "白昼泠泠" }
      }
    ]
  }
};

const DETAIL_SAMPLE = {
  retcode: 0,
  message: "OK",
  data: {
    post: {
      post: {
        post_id: 80093960,
        subject: "心海兔兔",
        content: "正文",
        created_at: 1796634034,
        f_forum_id: 49,
        images: ["https://upload-bbs.miyoushe.com/a.jpg"]
      },
      forum: { id: 49, name: "原神" },
      user: { nickname: "白昼泠泠" },
      stat: { like_num: 12, reply_num: 3, view_num: 4567 },
      image_list: [{ url: "https://upload-bbs.miyoushe.com/a.jpg", width: 2160, height: 3840 }]
    }
  }
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function miyousheFetcher(overrides: { feed?: () => Response; detail?: () => Response } = {}): FetchLike {
  return async (input) => {
    const url = new URL(input);
    if (url.hostname === "bbs-api.mihoyo.com") {
      if (url.pathname.endsWith("/getForumPostList") || url.pathname.endsWith("/getImagePostList")) {
        return overrides.feed ? overrides.feed() : json(FEED_SAMPLE);
      }
      if (url.pathname.endsWith("/getPostFull")) {
        return overrides.detail ? overrides.detail() : json(DETAIL_SAMPLE);
      }
      return json({ retcode: -1, message: "unexpected" }, 500);
    }
    if (url.hostname === "upload-bbs.miyoushe.com" || url.hostname === "bbs.hycdn.cn") {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "Content-Type": "image/png", "Content-Length": "4" }
      });
    }
    throw new Error(`未预期的上游请求：${input}`);
  };
}

/** HoYoLAB 话题列表样本（线上实测形状）。 */
const HOYOLAB_TOPIC_SAMPLE = {
  retcode: 0,
  message: "OK",
  data: {
    list: [
      {
        post: { post_id: "47065045", subject: "Cos 合集", game_id: 2, view_type: 2, created_at: 1791849283 },
        user: { nickname: "旅行者" },
        image_list: [{ url: "https://upload-os-bbs.hoyolab.com/a.webp", width: 2268, height: 3024 }]
      }
    ],
    last_id: "4711",
    is_last: false
  }
};

function hoyolabFetcher(): FetchLike {
  return async (input) => {
    const url = new URL(input);
    if (url.hostname === "bbs-api-os.hoyolab.com" && url.pathname.endsWith("/topic/post/new")) {
      return json(HOYOLAB_TOPIC_SAMPLE);
    }
    throw new Error(`未预期的上游请求：${input}`);
  };
}

function buildApp(overrides: Partial<AppDeps> & { limiterLimit?: number; fetcher?: FetchLike } = {}) {
  const { limiterLimit, fetcher, ...deps } = overrides;
  const store = (deps.store as MemoryCache | undefined) ?? new MemoryCache();
  const limiter =
    deps.limiter ??
    new TokenBucketLimiter({ limit: limiterLimit ?? 1000, windowSeconds: 60 }, () => NOW_MS);
  const app = createApp({
    providers: createProviders({ stringCache: new MemoryStringCache() }),
    store,
    now: () => NOW_MS,
    limiter,
    fetcher: fetcher ?? miyousheFetcher(),
    ...deps
  });
  return { app, store };
}

function get(app: ReturnType<typeof buildApp>["app"], path: string, init?: RequestInit) {
  return app.request(path, init, ENV);
}

beforeEach(() => {
  sharedHealth().reset();
});

describe("通用响应头与错误模型", () => {
  it("健康检查返回契约字段与统一响应头", async () => {
    const { app } = buildApp();
    const response = await get(app, "/api/health");
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Request-ID")).toMatch(/^[0-9a-f]{16}$/);
    expect(response.headers.get("X-API-Version")).toBe("1");
    expect(response.headers.get("X-Cache")).toBe("BYPASS");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: "ok", version: "1.0.0", api_version: "1" });
    expect(typeof body.now).toBe("string");
    expect(String(body.now)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);
    expect(typeof body.uptime).toBe("number");
  });

  it("保留调用方传入的 X-Request-ID", async () => {
    const { app } = buildApp();
    const response = await get(app, "/api/health", { headers: { "X-Request-ID": "req-abc" } });
    expect(response.headers.get("X-Request-ID")).toBe("req-abc");
  });

  it("未知路由返回 404 + 错误模型", async () => {
    const { app } = buildApp();
    const response = await get(app, "/api/nope");
    expect(response.status).toBe(404);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.code).toBe("not_found");
    expect(body.request_id).toBe(response.headers.get("X-Request-ID"));
    expect(typeof body.detail).toBe("string");
  });

  it("CORS：OPTIONS 预检返回 204 与允许头", async () => {
    const { app } = buildApp();
    const response = await get(app, "/api/feed", {
      method: "OPTIONS",
      headers: { Origin: "https://cos.example.com", "Access-Control-Request-Headers": "x-test" }
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Allow-Methods")).toContain("GET");
  });
});

describe("/api/meta", () => {
  it("暴露五源、游戏与来源，并做缓存", async () => {
    const { app } = buildApp();
    const first = await get(app, "/api/meta");
    expect(first.status).toBe(200);
    expect(first.headers.get("X-Cache")).toBe("MISS");
    const meta = (await first.json()) as {
      app: string;
      version: string;
      api_version: string;
      providers: { id: string; name: string; games: { id: string; sources: { id: string; label: string }[] }[] }[];
      limits: { max_count: number; default_count: number | null };
    };
    expect(meta.app).toBe("Cos 画廊");
    expect(meta.limits).toEqual({ max_count: 500, default_count: null });
    expect(meta.providers.map((provider) => provider.id)).toEqual([
      "miyoushe",
      "skland",
      "kuro",
      "hoyolab",
      "x"
    ]);

    const miyoushe = meta.providers[0]!;
    expect(miyoushe.games.map((game) => game.id)).toEqual(["原神", "崩坏3", "星穹铁道", "大别野", "绝区零"]);
    // 原神不支持精品（与后端 GOOD_UNSUPPORTED_GAMES 一致）
    expect(miyoushe.games[0]!.sources.map((source) => source.id)).toEqual([
      "hot",
      "latest",
      "daily",
      "weekly",
      "monthly",
      "search"
    ]);
    expect(miyoushe.games[1]!.sources.map((source) => source.id)).toContain("curated");
    expect(meta.providers[1]!.games.map((game) => game.id)).toEqual(["明日方舟", "终末地"]);
    for (const game of meta.providers[1]!.games) {
      expect(game.sources.map((source) => source.id)).toEqual(["hot", "latest"]);
    }
    expect(meta.providers[2]!.games.map((game) => game.id)).toEqual(["鸣潮"]);
    // HoYoLAB：原神 / 绝区零 / 星穹铁道；绝区零没有 cos 话题，只有 cos 搜索 + 搜索
    expect(meta.providers[3]!.id).toBe("hoyolab");
    expect(meta.providers[3]!.name).toBe("HoYoLAB");
    expect(meta.providers[3]!.games.map((game) => game.id)).toEqual(["原神", "绝区零", "星穹铁道"]);
    expect(meta.providers[3]!.games[0]!.sources.map((source) => source.id)).toEqual(["topic", "cos", "search"]);
    expect(meta.providers[3]!.games[1]!.sources.map((source) => source.id)).toEqual(["cos", "search"]);
    expect(meta.providers[3]!.games[2]!.sources.map((source) => source.id)).toEqual(["topic", "cos", "search"]);

    // X（Twitter）：9 个分区（8 款游戏 + cosplay 综合），每个分区固定 [热门, 最新]
    expect(meta.providers[4]!.id).toBe("x");
    expect(meta.providers[4]!.name).toBe("X (Twitter)");
    expect(meta.providers[4]!.games.map((game) => game.id)).toEqual([
      "原神",
      "绝区零",
      "星穹铁道",
      "鸣潮",
      "终末地",
      "异环",
      "蔚蓝档案",
      "明日方舟",
      "cosplay"
    ]);
    for (const game of meta.providers[4]!.games) {
      expect(game.sources.map((source) => source.id)).toEqual(["hot", "latest"]);
      expect(game.sources.map((source) => source.label)).toEqual(["热门", "最新"]);
    }

    const second = await get(app, "/api/meta");
    expect(second.headers.get("X-Cache")).toBe("HIT");
  });
});

describe("/api/feed", () => {
  it("默认参数命中米游社热门，posts/images 形状符合契约", async () => {
    const { app } = buildApp();
    const response = await get(app, "/api/feed");
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Cache")).toBe("MISS");
    const body = (await response.json()) as Record<string, unknown>;

    expect(body).toMatchObject({
      provider: "miyoushe",
      game: "原神",
      source: "hot",
      keyword: "",
      count: null,
      cursor: null,
      next_cursor: "1796634034",
      has_more: true,
      cached: false,
      cache: "MISS"
    });
    expect(body.fetched_at).toBe("2026-12-07T17:00:34+08:00");

    const posts = body.posts as { post_id: string; images: { url: string }[] }[];
    expect(posts).toHaveLength(1);
    const images = body.images as {
      url: string;
      post_id: string;
      post_url: string;
      provider: string;
      index: number;
      total: number;
      width: number | null;
      height: number | null;
    }[];
    expect(images).toHaveLength(2);
    expect(images[0]).toMatchObject({
      url: "https://upload-bbs.miyoushe.com/a.jpg",
      post_id: "80093960",
      post_url: "https://www.miyoushe.com/ys/article/80093960",
      provider: "miyoushe",
      index: 1,
      total: 2
    });

    const cached = await get(app, "/api/feed");
    expect(cached.headers.get("X-Cache")).toBe("HIT");
    const cachedBody = (await cached.json()) as Record<string, unknown>;
    expect(cachedBody.cached).toBe(true);
    expect(cachedBody.cache).toBe("HIT");
  });

  it("count 截断 images 但不截断 posts", async () => {
    const { app } = buildApp();
    const response = await get(app, "/api/feed?count=1");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.count).toBe(1);
    expect((body.images as unknown[]).length).toBe(1);
    expect((body.posts as unknown[]).length).toBe(1);
  });

  it("refresh=1 跳过缓存并标 BYPASS", async () => {
    const { app } = buildApp();
    await get(app, "/api/feed");
    const refreshed = await get(app, "/api/feed?refresh=1");
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get("X-Cache")).toBe("BYPASS");
  });

  it("参数非法返回 400 bad_request", async () => {
    const { app } = buildApp();
    const unknownProvider = await get(app, "/api/feed?provider=weibo");
    expect(unknownProvider.status).toBe(400);
    expect(((await unknownProvider.json()) as Record<string, unknown>).code).toBe("bad_request");

    const unknownGame = await get(app, "/api/feed?game=不存在");
    expect(unknownGame.status).toBe(400);

    const badSource = await get(app, "/api/feed?game=星穹铁道&source=curated");
    expect(badSource.status).toBe(400);

    const noKeyword = await get(app, "/api/feed?source=search");
    expect(noKeyword.status).toBe(400);
    expect(((await noKeyword.json()) as Record<string, unknown>).detail).toContain("keyword");

    const bigCount = await get(app, "/api/feed?count=501");
    expect(bigCount.status).toBe(400);

    const negative = await get(app, "/api/feed?count=-1");
    expect(negative.status).toBe(400);
  });

  it("上游失败映射为 502 upstream_error，连续失败降级 503", async () => {
    const { app } = buildApp({
      fetcher: async () => json({ retcode: -1, message: "风控" })
    });
    const first = await get(app, "/api/feed");
    expect(first.status).toBe(502);
    const body = (await first.json()) as Record<string, unknown>;
    expect(body.code).toBe("upstream_error");

    let lastStatus = 0;
    for (let i = 0; i < 6; i += 1) {
      lastStatus = (await get(app, "/api/feed?cursor=" + i)).status;
    }
    expect(lastStatus).toBe(503);
  });

  it("hoyolab 话题源贯通：next_cursor 为 topicIndex:lastId，扁平图带视频字段", async () => {
    const { app } = buildApp({ fetcher: hoyolabFetcher() });
    const response = await get(app, "/api/feed?provider=hoyolab&game=%E5%8E%9F%E7%A5%9E&source=topic");
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      provider: "hoyolab",
      game: "原神",
      source: "topic",
      next_cursor: "0:4711",
      has_more: true
    });
    const images = body.images as {
      url: string;
      provider: string;
      post_url: string;
      video_id: string | null;
      post_type: number;
    }[];
    expect(images[0]).toMatchObject({
      url: "https://upload-os-bbs.hoyolab.com/a.webp",
      provider: "hoyolab",
      post_url: "https://www.hoyolab.com/article/47065045",
      video_id: null,
      post_type: 0
    });

    // 绝区零没有 Cos 话题来源 → 400
    const rejected = await get(
      app,
      "/api/feed?provider=hoyolab&game=%E7%BB%9D%E5%8C%BA%E9%9B%B6&source=topic"
    );
    expect(rejected.status).toBe(400);
  });

  it("x provider：428 字符的长复合游标不会被参数校验拒绝", async () => {
    const longCursor = "A".repeat(428);
    const app = createApp({
      providers: [new XProvider({ base: "https://x-proxy.example.com" })],
      store: new MemoryCache(),
      now: () => NOW_MS,
      limiter: new TokenBucketLimiter({ limit: 1000, windowSeconds: 60 }, () => NOW_MS),
      fetcher: async (input) => {
        const url = new URL(input);
        if (url.hostname === "x-proxy.example.com") {
          return json({ query: "#cosplay #原神", product: "Top", tweets: [], cursor: longCursor, source: "graphql" });
        }
        throw new Error("未预期的上游请求：" + input);
      }
    });
    const cursor = encodeURIComponent("0|" + longCursor);
    const response = await app.request(
      "/api/feed?provider=x&game=%E5%8E%9F%E7%A5%9E&source=hot&cursor=" + cursor,
      undefined,
      ENV
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.provider).toBe("x");
    expect(body.game).toBe("原神");
    expect(body.next_cursor).toBe("0|" + longCursor);
    expect((body.next_cursor as string).length).toBeGreaterThan(128);
  });
});

describe("/api/posts/{post_id}", () => {
  it("返回详情并带缓存标记", async () => {
    const { app } = buildApp();
    const response = await get(app, "/api/posts/80093960");
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      post_id: "80093960",
      provider: "miyoushe",
      post_url: "https://www.miyoushe.com/ys/article/80093960",
      title: "心海兔兔",
      author: "白昼泠泠",
      created_at: 1796634034,
      cached: false,
      cache: "MISS"
    });
    expect(body.stats).toEqual({ likes: 12, comments: 3, views: 4567 });
    expect((body.images as unknown[]).length).toBe(1);
    expect((body.content as { type: string }[]).map((block) => block.type)).toEqual(["text", "image"]);
  });

  it("帖子不存在返回 404 not_found", async () => {
    const { app } = buildApp({
      fetcher: miyousheFetcher({ detail: () => json({ retcode: 1101, message: "帖子不存在" }) })
    });
    const response = await get(app, "/api/posts/80093960");
    expect(response.status).toBe(404);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.code).toBe("not_found");
  });

  it("非法帖子 ID 返回 400", async () => {
    const { app } = buildApp();
    const response = await get(app, "/api/posts/abc");
    expect(response.status).toBe(400);
    expect(((await response.json()) as Record<string, unknown>).code).toBe("bad_request");
  });

  it("未知 provider 返回 400", async () => {
    const { app } = buildApp();
    const response = await get(app, "/api/posts/80093960?provider=weibo");
    expect(response.status).toBe(400);
  });
});

describe("/api/image 与 /api/download", () => {
  it("白名单图片流式透传，带 1 天缓存头", async () => {
    const { app } = buildApp();
    const response = await get(
      app,
      "/api/image?url=" + encodeURIComponent("https://upload-bbs.miyoushe.com/a.jpg")
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  });

  it("非白名单地址返回 400", async () => {
    const { app } = buildApp();
    const response = await get(app, "/api/image?url=" + encodeURIComponent("https://evil.com/a.jpg"));
    expect(response.status).toBe(400);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.code).toBe("bad_request");
  });

  it("上游返回非图片 → 502", async () => {
    const { app } = buildApp({
      fetcher: async () =>
        new Response("not an image", { status: 200, headers: { "Content-Type": "text/html" } })
    });
    const response = await get(
      app,
      "/api/image?url=" + encodeURIComponent("https://upload-bbs.miyoushe.com/a.jpg")
    );
    expect(response.status).toBe(502);
    expect(((await response.json()) as Record<string, unknown>).code).toBe("upstream_error");
  });

  it("download 返回 attachment 与安全文件名", async () => {
    const { app } = buildApp();
    const response = await get(
      app,
      "/api/download?url=" + encodeURIComponent("https://bbs.hycdn.cn/path/%E5%8E%9F%E5%9B%BE.webp")
    );
    expect(response.status).toBe(200);
    const disposition = response.headers.get("Content-Disposition") ?? "";
    expect(disposition).toContain("attachment");
    expect(disposition).toContain("filename*=UTF-8''");
    expect(disposition).toContain(".webp");
  });

  it("download 超过 20 MB 上限 → 502", async () => {
    const { app } = buildApp({
      fetcher: async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "Content-Type": "image/jpeg", "Content-Length": String(21 * 1024 * 1024) }
        })
    });
    const response = await get(
      app,
      "/api/download?url=" + encodeURIComponent("https://upload-bbs.miyoushe.com/a.jpg")
    );
    expect(response.status).toBe(502);
    expect(((await response.json()) as Record<string, unknown>).detail).toContain("20 MB");
  });

  it("重定向到非白名单地址 → 502", async () => {
    const { app } = buildApp({
      fetcher: async () =>
        new Response(null, { status: 302, headers: { Location: "https://evil.com/a.jpg" } })
    });
    const response = await get(
      app,
      "/api/image?url=" + encodeURIComponent("https://upload-bbs.miyoushe.com/a.jpg")
    );
    expect(response.status).toBe(502);
  });
});

describe("限流", () => {
  it("超限返回 429 + Retry-After + X-RateLimit-*", async () => {
    const { app } = buildApp({ limiterLimit: 2 });
    expect((await get(app, "/api/health")).status).toBe(200);
    expect((await get(app, "/api/health")).status).toBe(200);
    const denied = await get(app, "/api/health");
    expect(denied.status).toBe(429);
    expect(denied.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(denied.headers.get("X-RateLimit-Limit")).toBe("2");
    expect(denied.headers.get("X-RateLimit-Remaining")).toBe("0");
    expect(denied.headers.get("X-RateLimit-Reset")).toMatch(/^\d+$/);
    const body = (await denied.json()) as Record<string, unknown>;
    expect(body.code).toBe("rate_limited");
  });
});

describe("文档接口", () => {
  it("/api/openapi.json 返回 OpenAPI 3 文档", async () => {
    const { app } = buildApp();
    const response = await get(app, "/api/openapi.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    const spec = (await response.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(spec.openapi).toBe("3.0.3");
    expect(Object.keys(spec.paths)).toEqual(
      expect.arrayContaining([
        "/api/health",
        "/api/meta",
        "/api/feed",
        "/api/posts/{post_id}",
        "/api/image",
        "/api/download",
        "/api/openapi.json",
        "/api/docs.md"
      ])
    );
  });

  it("/api/docs.md 返回 Markdown", async () => {
    const { app } = buildApp();
    const response = await get(app, "/api/docs.md");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/markdown");
    const text = await response.text();
    // 线上文档由 docs/API.md 同步而来（scripts/sync-docs.mjs），断言真实标题与规模
    expect(text).toContain("Cos 画廊 API");
    expect(text.length).toBeGreaterThan(5000);
    expect(text).toContain("/api/feed");
  });
});
