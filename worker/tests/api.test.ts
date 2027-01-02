import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import type { AppDeps } from "../src/services";
import { buildServices, sharedHealth } from "../src/services";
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
  META_TTL: "600",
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
          content: "列表正文",
          cover: "https://upload-bbs.miyoushe.com/cover.jpg",
          created_at: 1796634034,
          topics: [
            { id: 1, name: "Cosplay" },
            { id: 2, name: "cos正片" },
            { id: 3, name: "坏灭肇始之时" },
            { id: 4, name: "安娜丝塔夏" }
          ],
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

/** 米游社 searchPosts 样本：用于二步筛选（关键词 + 返回前 AND 校验）。 */
const MIYOUSHE_SEARCH_SAMPLE = {
  retcode: 0,
  message: "OK",
  data: {
    posts: [
      {
        // title 命中 胡桃 + kigurumi
        post: {
          post_id: 90000001,
          subject: "胡桃 kigurumi 出图",
          content: "搜索正文",
          cover: "https://upload-bbs.miyoushe.com/s1.jpg",
          created_at: 1796634034,
          images: ["https://upload-bbs.miyoushe.com/s1.jpg"]
        },
        user: { nickname: "白昼泠泠" },
        topics: [{ id: 1, name: "Cosplay" }]
      },
      {
        // title 命中 胡桃、author 命中 kigurumi
        post: {
          post_id: 90000002,
          subject: "胡桃 出图",
          content: "正文",
          cover: "https://upload-bbs.miyoushe.com/s2.jpg",
          created_at: 1796634034,
          images: ["https://upload-bbs.miyoushe.com/s2.jpg"]
        },
        user: { nickname: "kigurumi 作者" },
        topics: [{ id: 1, name: "Cosplay" }]
      },
      {
        // 两个关键词都不命中 → 应被丢弃
        post: {
          post_id: 90000003,
          subject: "普通出图",
          content: "正文",
          cover: "https://upload-bbs.miyoushe.com/s3.jpg",
          created_at: 1796634034,
          images: ["https://upload-bbs.miyoushe.com/s3.jpg"]
        },
        user: { nickname: "普通作者" },
        topics: [{ id: 1, name: "Cosplay" }]
      },
      {
        // title 命中 kigurumi、text/tags 命中 胡桃
        post: {
          post_id: 90000004,
          subject: "kigurumi 出图",
          content: "胡桃 正文",
          cover: "https://upload-bbs.miyoushe.com/s4.jpg",
          created_at: 1796634034,
          images: ["https://upload-bbs.miyoushe.com/s4.jpg"]
        },
        user: { nickname: "kigurumi 作者" },
        topics: [{ id: 4, name: "#胡桃" }]
      }
    ],
    last_id: 1796635000,
    is_last: false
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

function miyousheFetcher(
  overrides: {
    feed?: () => Response;
    search?: () => Response;
    detail?: () => Response;
    /** 记录实际打到的上游 URL（断言拼接后的 query / 回退路径用）。 */
    calls?: string[];
  } = {}
): FetchLike {
  return async (input) => {
    overrides.calls?.push(input);
    const url = new URL(input);
    if (url.hostname === "bbs-api.mihoyo.com") {
      if (url.pathname.endsWith("/searchPosts")) {
        return overrides.search ? overrides.search() : json(MIYOUSHE_SEARCH_SAMPLE);
      }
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
  it("暴露八个源、游戏与来源，并做缓存", async () => {
    const { app } = buildApp();
    const first = await get(app, "/api/meta");
    expect(first.status).toBe(200);
    expect(first.headers.get("X-Cache")).toBe("MISS");
    const meta = (await first.json()) as {
      app: string;
      version: string;
      api_version: string;
      providers: {
        id: string;
        name: string;
        games: {
          id: string;
          sources: { id: string; label: string }[];
          channels?: { id: string | number; label: string; name: string }[];
        }[];
      }[];
      limits: { max_count: number; default_count: number | null };
      channels: { id: string | number; label: string; name: string; provider: string; game: string }[];
    };
    expect(meta.app).toBe("Cos 画廊");
    expect(meta.limits).toEqual({ max_count: 500, default_count: null });
    expect(meta.providers.map((provider) => provider.id)).toEqual([
      "miyoushe",
      "skland",
      "kuro",
      "qq",
      "weibo",
      "bilibili",
      "hoyolab",
      "x"
    ]);

    const miyoushe = meta.providers[0]!;
    expect(miyoushe.games.map((game) => game.id)).toEqual(["原神", "崩坏3", "星穹铁道", "大别野", "绝区零"]);
    // v1.7 兼容加字段：根级 channels 与 games[].channels（静态表，仅米游社透出）
    expect(meta.channels).toContainEqual({
      id: 49,
      label: "COS",
      name: "COS",
      provider: "miyoushe",
      game: "原神"
    });
    expect(meta.channels).toHaveLength(5);
    expect(miyoushe.games[0]!.channels).toEqual([{ id: 49, label: "COS", name: "COS" }]);
    expect(miyoushe.games[1]!.channels).toEqual([{ id: 4, label: "同人图", name: "同人图" }]);
    for (const provider of meta.providers.slice(1)) {
      for (const game of provider.games) {
        expect(game.channels).toBeUndefined();
      }
    }
    // 原神不支持精品（与后端 GOOD_UNSUPPORTED_GAMES 一致）
    expect(miyoushe.games[0]!.sources.map((source) => source.id)).toEqual([
      "hot",
      "latest",
      "daily",
      "weekly",
      "monthly",
      "search"
    ]);
    expect(miyoushe.games[1]!.sources.map((source) => source.id)).not.toContain("curated");
    expect(meta.providers[1]!.games.map((game) => game.id)).toEqual(["明日方舟", "终末地"]);
    for (const game of meta.providers[1]!.games) {
      expect(game.sources.map((source) => source.id)).toEqual(["hot", "latest", "search"]);
      expect(game.sources.map((source) => source.label)).toEqual(["热门", "最新", "搜索"]);
    }
    expect(meta.providers[2]!.games.map((game) => game.id)).toEqual(["鸣潮"]);
    expect(meta.providers[2]!.games[0]!.sources.map((source) => source.id)).toEqual([
      "hot",
      "latest",
      "search"
    ]);
    // QQ 频道：原神 / 绝区零 / 蔚蓝档案 / 鸣潮，仅 hot / latest
    expect(meta.providers[3]!.id).toBe("qq");
    expect(meta.providers[3]!.games.map((game) => game.id)).toEqual(["原神", "绝区零", "蔚蓝档案", "鸣潮"]);
    for (const game of meta.providers[3]!.games) {
      expect(game.sources.map((source) => source.id)).toEqual(["hot", "latest"]);
    }

    // 微博：10 个分区（与 X 源一致：9 款游戏 + cosplay 综合），每个分区固定 [热门, 最新, 搜索]
    expect(meta.providers[4]!.id).toBe("weibo");
    expect(meta.providers[4]!.name).toBe("微博");
    expect(meta.providers[4]!.games.map((game) => game.id)).toEqual([
      "原神",
      "绝区零",
      "星穹铁道",
      "鸣潮",
      "终末地",
      "白银之城",
      "异环",
      "蔚蓝档案",
      "明日方舟",
      "cosplay"
    ]);
    for (const game of meta.providers[4]!.games) {
      expect(game.sources.map((source) => source.id)).toEqual(["hot", "latest", "search"]);
      expect(game.sources.map((source) => source.label)).toEqual(["热门", "最新", "搜索"]);
    }

    // Bilibili 专栏：10 个分区（与 X / 微博一致：9 款游戏 + cosplay 综合），每个分区固定 [热门, 最新, 搜索]
    expect(meta.providers[5]!.id).toBe("bilibili");
    expect(meta.providers[5]!.name).toBe("Bilibili");
    expect(meta.providers[5]!.games.map((game) => game.id)).toEqual([
      "原神",
      "绝区零",
      "星穹铁道",
      "鸣潮",
      "终末地",
      "白银之城",
      "异环",
      "蔚蓝档案",
      "明日方舟",
      "cosplay"
    ]);
    for (const game of meta.providers[5]!.games) {
      expect(game.sources.map((source) => source.id)).toEqual(["hot", "latest", "search"]);
      expect(game.sources.map((source) => source.label)).toEqual(["热门", "最新", "搜索"]);
    }

    // HoYoLAB：原神 / 绝区零 / 星穹铁道；绝区零没有 cos 话题，只有 cos 搜索 + 搜索
    expect(meta.providers[6]!.id).toBe("hoyolab");
    expect(meta.providers[6]!.name).toBe("HoYoLAB");
    expect(meta.providers[6]!.games.map((game) => game.id)).toEqual(["原神", "绝区零", "星穹铁道"]);
    expect(meta.providers[6]!.games[0]!.sources.map((source) => source.id)).toEqual(["topic", "cos", "search"]);
    expect(meta.providers[6]!.games[1]!.sources.map((source) => source.id)).toEqual(["cos", "search"]);
    expect(meta.providers[6]!.games[2]!.sources.map((source) => source.id)).toEqual(["topic", "cos", "search"]);

    // X（Twitter）：10 个分区（9 款游戏 + cosplay 综合），每个分区固定 [热门, 最新, 搜索]
    expect(meta.providers[7]!.id).toBe("x");
    expect(meta.providers[7]!.name).toBe("X (Twitter)");
    expect(meta.providers[7]!.games.map((game) => game.id)).toEqual([
      "原神",
      "绝区零",
      "星穹铁道",
      "鸣潮",
      "终末地",
      "白银之城",
      "异环",
      "蔚蓝档案",
      "明日方舟",
      "cosplay"
    ]);
    for (const game of meta.providers[7]!.games) {
      expect(game.sources.map((source) => source.id)).toEqual(["hot", "latest", "search"]);
      expect(game.sources.map((source) => source.label)).toEqual(["热门", "最新", "搜索"]);
    }

    const second = await get(app, "/api/meta");
    expect(second.headers.get("X-Cache")).toBe("HIT");
  });

  it("未配置 META_TTL 时默认 600 秒", () => {
    const services = buildServices({} as Env, {}, () => {});
    expect(services.ttl.meta).toBe(600);
  });

  it("游戏目录变化后自动换键，不复用旧缓存", async () => {
    const providers = createProviders({ stringCache: new MemoryStringCache() });
    const { app } = buildApp({ providers });
    const first = await get(app, "/api/meta");
    expect(first.headers.get("X-Cache")).toBe("MISS");
    const second = await get(app, "/api/meta");
    expect(second.headers.get("X-Cache")).toBe("HIT");

    const x = providers.find((provider) => provider.id === "x")!;
    x.games.push({
      id: "新分区",
      name: "新分区",
      aliases: ["new-zone"],
      sources: [{ id: "hot", label: "热门" }]
    });
    const third = await get(app, "/api/meta");
    expect(third.headers.get("X-Cache")).toBe("MISS");
    const body = (await third.json()) as {
      providers: { id: string; games: { id: string }[] }[];
    };
    expect(
      body.providers.find((provider) => provider.id === "x")!.games.map((game) => game.id)
    ).toContain("新分区");
    const fourth = await get(app, "/api/meta");
    expect(fourth.headers.get("X-Cache")).toBe("HIT");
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
      keywords: [],
      count: null,
      cursor: null,
      next_cursor: "1796634034",
      has_more: true,
      cached: false,
      cache: "MISS"
    });
    expect(body.fetched_at).toBe("2026-12-07T17:00:34+08:00");

    const posts = body.posts as {
      post_id: string;
      images: { url: string }[];
      tags: string[];
      text: string;
      post_type: number;
      video: unknown;
    }[];
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      post_id: "80093960",
      tags: ["Cosplay", "cos正片", "坏灭肇始之时", "安娜丝塔夏"],
      text: "列表正文",
      post_type: 0,
      video: null
    });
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
    const unknownProvider = await get(app, "/api/feed?provider=unknown");
    expect(unknownProvider.status).toBe(400);
    expect(((await unknownProvider.json()) as Record<string, unknown>).code).toBe("bad_request");

    const unknownGame = await get(app, "/api/feed?game=不存在");
    expect(unknownGame.status).toBe(400);

    const badSource = await get(app, "/api/feed?game=星穹铁道&source=curated");
    expect(badSource.status).toBe(400);

    const noKeyword = await get(app, "/api/feed?source=search");
    expect(noKeyword.status).toBe(400);
    expect(((await noKeyword.json()) as Record<string, unknown>).detail).toContain("keyword");

    // 六家都开放 search：缺 keyword 一律 400（校验发生在回源之前，不触发上游请求）。
    for (const provider of ["skland", "kuro", "weibo", "bilibili", "hoyolab", "x"]) {
      const response = await get(app, `/api/feed?provider=${provider}&source=search`);
      expect(response.status).toBe(400);
      expect(((await response.json()) as Record<string, unknown>).detail).toContain("keyword");
    }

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

  it("x provider search：keyword 自动补全、f=latest、next_cursor 用原始 cursor", async () => {
    const app = createApp({
      providers: [new XProvider({ base: "https://x-proxy.example.com" })],
      store: new MemoryCache(),
      now: () => NOW_MS,
      limiter: new TokenBucketLimiter({ limit: 1000, windowSeconds: 60 }, () => NOW_MS),
      fetcher: async (input) => {
        const url = new URL(input);
        expect(url.searchParams.get("q")).toBe("胡桃 cosplay 原神");
        expect(url.searchParams.get("f")).toBe("latest");
        expect(url.searchParams.get("cursor")).toBe("RAW-CURSOR");
        return json({
          query: "胡桃 cosplay 原神",
          product: "Latest",
          tweets: [
            {
              id: "1234567890123456789",
              url: "https://x.com/coser/status/1234567890123456789",
              createdAt: "2026-12-10T16:01:46.000Z",
              text: "胡桃 cosplay #原神",
              author: { name: "Cos 玩家", screenName: "coser" },
              stats: { likes: 1, replies: 0, views: "10" },
              media: [
                {
                  type: "photo",
                  src: "/media/pbs.twimg.com/media/AAA.jpg",
                  poster: null,
                  width: 1200,
                  height: 1600
                }
              ],
              sensitive: false
            }
          ],
          cursor: "RAW-NEXT",
          source: "graphql"
        });
      }
    });
    const response = await app.request(
      "/api/feed?provider=x&game=%E5%8E%9F%E7%A5%9E&source=search&keyword=%E8%83%A1%E6%A1%83&cursor=RAW-CURSOR",
      undefined,
      ENV
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      source: string;
      next_cursor: string | null;
      has_more: boolean;
      posts: { post_id: string; tags: string[]; text: string; post_type: number }[];
    };
    expect(body.source).toBe("search");
    expect(body.next_cursor).toBe("RAW-NEXT");
    expect(body.has_more).toBe(true);
    expect(body.posts).toHaveLength(1);
    expect(body.posts[0]).toMatchObject({
      post_id: "1234567890123456789",
      tags: ["原神"],
      text: "胡桃 cosplay #原神",
      post_type: 0
    });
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

  it("keywords：拼进上游搜索词（hot 回退 searchPosts）、AND 校验丢弃、响应回显；count 只截断 images", async () => {
    const calls: string[] = [];
    const { app } = buildApp({ fetcher: miyousheFetcher({ calls }) });
    const response = await get(
      app,
      "/api/feed?keywords=" + encodeURIComponent("胡桃, kigurumi") + "&count=1"
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!);
    expect(url.pathname.endsWith("/searchPosts")).toBe(true);
    expect(url.searchParams.get("keyword")).toBe("cosplay 胡桃 kigurumi");
    expect(url.searchParams.get("gids")).toBe("2");
    expect(url.searchParams.get("size")).toBe("50");

    const body = (await response.json()) as {
      provider: string;
      source: string;
      keyword: string;
      keywords: string[];
      posts: { post_id: string; tags: string[]; text: string }[];
      images: unknown[];
      next_cursor: string | null;
      has_more: boolean;
    };
    expect(body).toMatchObject({
      provider: "miyoushe",
      source: "hot",
      keyword: "",
      keywords: ["胡桃", "kigurumi"],
      next_cursor: "1796635000",
      has_more: true
    });
    // 普通帖 90000003 两个关键词都不命中 → 丢弃
    expect(body.posts.map((post) => post.post_id)).toEqual(["90000001", "90000002", "90000004"]);
    // tags/text 用于校验且原样返回
    expect(body.posts[0]!.tags).toEqual(["Cosplay"]);
    expect(body.posts[2]!.text).toBe("胡桃 正文");
    // count 仍只截断扁平 images，不截断 posts
    expect(body.posts).toHaveLength(3);
    expect(body.images).toHaveLength(1);
  });

  it("source=search + keywords：上游 keyword = 用户搜索词 + keywords，校验只针对用户 keywords", async () => {
    const calls: string[] = [];
    const { app } = buildApp({ fetcher: miyousheFetcher({ calls }) });
    const response = await get(
      app,
      "/api/feed?source=search&keyword=" +
        encodeURIComponent("胡桃") +
        "&keywords=" +
        encodeURIComponent("kigurumi")
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!);
    expect(url.pathname.endsWith("/searchPosts")).toBe(true);
    expect(url.searchParams.get("keyword")).toBe("胡桃 kigurumi");

    const body = (await response.json()) as {
      keyword: string;
      keywords: string[];
      posts: { post_id: string }[];
    };
    expect(body.keyword).toBe("胡桃");
    expect(body.keywords).toEqual(["kigurumi"]);
    // 只校验用户 kigurumi：90000001(title)、90000002(author)、90000004(title)；90000003 不命中
    expect(body.posts.map((post) => post.post_id)).toEqual(["90000001", "90000002", "90000004"]);
  });

  it("keywords 超限 / 非法返回 400 bad_request（回源前校验）；合法边界通过", async () => {
    const calls: string[] = [];
    const { app } = buildApp({ fetcher: miyousheFetcher({ calls }) });

    const tooMany = Array.from({ length: 21 }, (_, index) => `k${index}`).join(",");
    const many = await get(app, "/api/feed?keywords=" + encodeURIComponent(tooMany));
    expect(many.status).toBe(400);
    const manyBody = (await many.json()) as Record<string, unknown>;
    expect(manyBody.code).toBe("bad_request");
    expect(String(manyBody.detail)).toContain("20");

    const long = await get(app, "/api/feed?keywords=" + encodeURIComponent("a".repeat(65)));
    expect(long.status).toBe(400);
    const longBody = (await long.json()) as Record<string, unknown>;
    expect(longBody.code).toBe("bad_request");
    expect(String(longBody.detail)).toContain("64");

    // source=search 缺 keyword：即使带 keywords 仍 400
    const noKeyword = await get(app, "/api/feed?source=search&keywords=" + encodeURIComponent("胡桃"));
    expect(noKeyword.status).toBe(400);
    expect(String(((await noKeyword.json()) as Record<string, unknown>).detail)).toContain("keyword");

    // 以上校验都发生在回源之前
    expect(calls).toHaveLength(0);

    // 合法边界：20 个关键词、64 字符关键词 → 200，仍然回源 searchPosts
    const twenty = Array.from({ length: 20 }, (_, index) => `k${index}`).join(",");
    const allowed = await get(app, "/api/feed?keywords=" + encodeURIComponent(twenty));
    expect(allowed.status).toBe(200);
    expect(((await allowed.json()) as { keywords: string[] }).keywords).toHaveLength(20);

    const edge = await get(app, "/api/feed?keywords=" + encodeURIComponent("a".repeat(64)));
    expect(edge.status).toBe(200);
    expect(((await edge.json()) as { keywords: string[] }).keywords).toEqual(["a".repeat(64)]);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(new URL(call).pathname.endsWith("/searchPosts")).toBe(true);
    }
  });

  it("keywords 缓存键隔离：不同 keywords 不共享缓存，归一化等价命中，空 = 无 keywords", async () => {
    const calls: string[] = [];
    const { app } = buildApp({ fetcher: miyousheFetcher({ calls }) });

    const first = await get(app, "/api/feed?keywords=" + encodeURIComponent("胡桃，kigurumi"));
    expect(first.headers.get("X-Cache")).toBe("MISS");
    expect(((await first.json()) as { keywords: string[] }).keywords).toEqual(["胡桃", "kigurumi"]);

    const same = await get(
      app,
      "/api/feed?keywords=" + encodeURIComponent(" #胡桃 , kigurumi ")
    );
    expect(same.headers.get("X-Cache")).toBe("HIT");
    const sameBody = (await same.json()) as { keywords: string[]; cached: boolean };
    expect(sameBody.keywords).toEqual(["胡桃", "kigurumi"]);
    expect(sameBody.cached).toBe(true);

    // 顺序不同 → 不同缓存键
    const other = await get(app, "/api/feed?keywords=" + encodeURIComponent("kigurumi,胡桃"));
    expect(other.headers.get("X-Cache")).toBe("MISS");

    // 无 keywords 与空 keywords 等价（同一缓存键）
    const none = await get(app, "/api/feed");
    expect(none.headers.get("X-Cache")).toBe("MISS");
    const empty = await get(app, "/api/feed?keywords=" + encodeURIComponent("  "));
    expect(empty.headers.get("X-Cache")).toBe("HIT");

    expect(calls).toHaveLength(3);
  });

  it("cursor 与 keywords 一起透传并参与缓存键", async () => {
    const calls: string[] = [];
    const { app } = buildApp({ fetcher: miyousheFetcher({ calls }) });
    const first = await get(app, "/api/feed?keywords=" + encodeURIComponent("胡桃"));
    expect(first.headers.get("X-Cache")).toBe("MISS");

    const second = await get(
      app,
      "/api/feed?keywords=" + encodeURIComponent("胡桃") + "&cursor=55"
    );
    expect(second.headers.get("X-Cache")).toBe("MISS");
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1]!).searchParams.get("last_id")).toBe("55");

    const third = await get(
      app,
      "/api/feed?keywords=" + encodeURIComponent("胡桃") + "&cursor=55"
    );
    expect(third.headers.get("X-Cache")).toBe("HIT");
    expect(calls).toHaveLength(2);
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
    const response = await get(app, "/api/posts/80093960?provider=unknown");
    expect(response.status).toBe(400);
  });
});

describe("/api/image 与 /api/download", () => {
  it("默认 302 到白名单源站，不请求上游，带 1 天缓存与 no-referrer", async () => {
    let fetched = 0;
    const { app } = buildApp({
      fetcher: async () => {
        fetched += 1;
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { "Content-Type": "image/png" }
        });
      }
    });
    const target = "https://upload-bbs.miyoushe.com/a.jpg";
    const response = await get(app, "/api/image?url=" + encodeURIComponent(target));
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(target);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(fetched).toBe(0);
  });

  it("stream=1 时白名单图片流式透传，带 1 天缓存头", async () => {
    const { app } = buildApp();
    const response = await get(
      app,
      "/api/image?stream=1&url=" + encodeURIComponent("https://upload-bbs.miyoushe.com/a.jpg")
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  });

  it("stream 参数非法值返回 400", async () => {
    const { app } = buildApp();
    const response = await get(
      app,
      "/api/image?stream=2&url=" + encodeURIComponent("https://upload-bbs.miyoushe.com/a.jpg")
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as Record<string, unknown>).code).toBe("bad_request");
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
      "/api/image?stream=1&url=" + encodeURIComponent("https://upload-bbs.miyoushe.com/a.jpg")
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
      "/api/image?stream=1&url=" + encodeURIComponent("https://upload-bbs.miyoushe.com/a.jpg")
    );
    expect(response.status).toBe(502);
  });
});

describe("限流", () => {
  it("超限返回 429 + Retry-After + X-RateLimit-*", async () => {
    const { app } = buildApp({ limiterLimit: 2 });
    expect((await get(app, "/api/health")).status).toBe(200);
    expect((await get(app, "/api/health")).status).toBe(200);
    expect((await get(app, "/api/health")).status).toBe(200); // health 不计限流
    expect((await get(app, "/api/meta")).status).toBe(200);
    expect((await get(app, "/api/meta")).status).toBe(200);
    const denied = await get(app, "/api/health");
    expect(denied.status).toBe(200);
    const deniedApi = await get(app, "/api/meta");
    expect(deniedApi.status).toBe(429);
    expect(deniedApi.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(deniedApi.headers.get("X-RateLimit-Limit")).toBe("2");
    expect(deniedApi.headers.get("X-RateLimit-Remaining")).toBe("0");
    expect(deniedApi.headers.get("X-RateLimit-Reset")).toMatch(/^\d+$/);
    const body = (await deniedApi.json()) as Record<string, unknown>;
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
        "/api/video",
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
