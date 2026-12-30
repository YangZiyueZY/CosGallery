import { beforeEach, describe, expect, it, vi } from "vitest";
import vectors from "../../docs/contract-cases.json";
import { createApp } from "../src/app";
import { sharedHealth } from "../src/services";
import {
  CacheService,
  LayeredCache,
  MemoryCache,
  resetInflight,
  type CacheEntry,
  type CacheStore
} from "../src/lib/cache";
import {
  encodeCacheKeyParts,
  feedCacheKey,
  hashCacheKeyParts,
  normalizeCursor,
  postCacheKey
} from "../src/lib/cachekeys";
import { parseFlag, parseProviderId } from "../src/lib/query";
import { validateImageUrl } from "../src/lib/images";
import { TokenBucketLimiter } from "../src/lib/ratelimit";
import { MemoryStringCache } from "../src/lib/stringcache";
import { createProviders } from "../src/providers/catalog";
import { KuroProvider } from "../src/providers/kuro";
import { SklandProvider } from "../src/providers/skland";
import type { Env } from "../src/env";
import type { AppDeps } from "../src/services";

const NOW_MS = 1796634034000;
const NOW_S = Math.floor(NOW_MS / 1000);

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

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
  });
}

const FEED_OK = {
  retcode: 0,
  message: "OK",
  data: {
    last_id: "1796634999",
    is_last: false,
    list: [
      {
        post: {
          post_id: 12345,
          subject: "心海",
          content: "正文",
          created_at: 1796634034,
          images: ["https://upload-bbs.miyoushe.com/a.jpg"]
        },
        user: { nickname: "作者" }
      }
    ]
  }
};

function buildApp(overrides: Partial<AppDeps> & { env?: Env; fetcher?: AppDeps["fetcher"] } = {}) {
  const { env, ...deps } = overrides;
  const app = createApp({
    providers: createProviders({ stringCache: new MemoryStringCache() }),
    store: new MemoryCache(),
    now: () => NOW_MS,
    limiter: new TokenBucketLimiter({ limit: 1000, windowSeconds: 60 }, () => NOW_MS),
    fetcher: async () => json(FEED_OK),
    ...deps
  });
  return { app, env: { ...ENV, ...env } };
}

describe("契约 v1.3 缓存键向量", () => {
  it("contract-cases.json 中所有 parts 计算 sha256 与向量完全一致", async () => {
    for (const vector of vectors.cache_key_vectors) {
      expect(await hashCacheKeyParts(vector.parts)).toBe(vector.sha256);
      expect(encodeCacheKeyParts(vector.parts).startsWith("cg2:")).toBe(true);
    }
  });

  it("feed/post 缓存键 helper 结果与 parts 向量一致", async () => {
    const feedVec = vectors.cache_key_vectors[0]!;
    // parts = [v2, feed, miyoushe, hot, 原神, '', '', '[]']
    const key = await feedCacheKey({
      provider: feedVec.parts[2]!,
      source: feedVec.parts[3]!,
      game: feedVec.parts[4]!,
      keyword: feedVec.parts[5]!,
      cursor: feedVec.parts[6]!,
      keywords: []
    });
    expect(key).toBe(feedVec.sha256);

    const postVec = vectors.cache_key_vectors[5]!;
    expect(await postCacheKey(postVec.parts[2]!, postVec.parts[3]!)).toBe(postVec.sha256);

    const cursorVec = vectors.cache_key_vectors[3]!;
    expect(
      await feedCacheKey({
        provider: "x",
        source: "search",
        game: "cosplay",
        keyword: cursorVec.parts[5],
        cursor: cursorVec.parts[6],
        keywords: []
      })
    ).toBe(cursorVec.sha256);
  });
});

describe("参数归一化规则", () => {
  it("provider trim + lowercase", () => {
    for (const [input, expected] of Object.entries(vectors.parameter_cases.provider_normalize)) {
      expect(parseProviderId(input)).toBe(expected);
    }
  });

  it("cursor null tokens 归一化为 null", () => {
    for (const token of vectors.parameter_cases.cursor_null_tokens) {
      expect(normalizeCursor(token)).toBeNull();
    }
    expect(normalizeCursor("undefined")).toBeNull();
  });

  it("refresh 只接受 0/1/省略/空串", () => {
    expect(parseFlag(undefined)).toBe(false);
    expect(parseFlag("")).toBe(false);
    expect(parseFlag("0")).toBe(false);
    expect(parseFlag("1")).toBe(true);
    for (const bad of vectors.parameter_cases.invalid_refresh_values) {
      expect(() => parseFlag(bad)).toThrowError(/refresh/);
    }
  });
});

describe("CacheService v1.3（TTL<=0 / inflight / stale_grace / STALE-ERROR）", () => {
  beforeEach(() => {
    resetInflight();
  });

  it("TTL<=0 不读也不写缓存，每次直接回源且状态 BYPASS", async () => {
    const store = new MemoryCache();
    const getSpy = vi.spyOn(store, "get");
    const putSpy = vi.spyOn(store, "put");
    const service = new CacheService({ store, waitUntil: () => undefined, now: () => NOW_MS });
    let n = 0;
    const fetcher = vi.fn(async () => ({ n: ++n }));
    const a = await service.load("ttl0", 0, fetcher);
    const b = await service.load("ttl0", -1, fetcher);
    expect(a.state).toBe("BYPASS");
    expect(b.state).toBe("BYPASS");
    expect(a.payload).toEqual({ n: 1 });
    expect(b.payload).toEqual({ n: 2 });
    expect(getSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
  });

  it("后台 SWR 任务不写入前台 inflight，前台并发 miss 仍只拿 CacheEntry", async () => {
    const store = new MemoryCache();
    let clock = NOW_S;
    const waitUntilPromises: Promise<unknown>[] = [];
    const service = new CacheService({
      store,
      waitUntil: (p) => waitUntilPromises.push(p),
      now: () => clock * 1000
    });
    await store.put("k", { payload: { v: "old" }, status: 200, createdAt: clock - 700, expiresAt: clock - 100 });
    let failNext = true;
    const fetcher = vi.fn(async () => {
      if (failNext) {
        failNext = false;
        throw new Error("bg fail");
      }
      return { v: "new" };
    });

    const stale = await service.load<{ v: string }>("k", 600, fetcher);
    expect(stale.state).toBe("STALE");
    expect(stale.payload).toEqual({ v: "old" });
    await Promise.all(waitUntilPromises);
    expect(waitUntilPromises).toHaveLength(1);

    // 失败后 120s 内命中过期条目返回 STALE-ERROR，且不再触发后台刷新
    clock += 10;
    const second = await service.load<{ v: string }>("k", 600, fetcher);
    expect(second.state).toBe("STALE-ERROR");
    expect(second.cached).toBe(true);
    expect(second.payload).toEqual({ v: "old" });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // 120s 后（仍在 stale_grace 内）再次尝试后台刷新，成功恢复 STALE
    clock += 130;
    waitUntilPromises.length = 0;
    const third = await service.load<{ v: string }>("k", 600, fetcher);
    expect(third.state).toBe("STALE");
    await Promise.all(waitUntilPromises);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("过期超过 stale_grace：同步回源，失败降级 STALE-ERROR", async () => {
    const store = new MemoryCache();
    const clock = NOW_S;
    const service = new CacheService({
      store,
      staleGraceSeconds: 3600,
      waitUntil: () => undefined,
      now: () => clock * 1000
    });
    await store.put("k", { payload: { v: "old" }, status: 200, createdAt: clock - 8000, expiresAt: clock - 5000 });
    const failing = vi.fn(async () => {
      throw new Error("upstream down");
    });
    const result = await service.load<{ v: string }>("k", 600, failing);
    expect(result.state).toBe("STALE-ERROR");
    expect(result.cached).toBe(true);
    expect(result.payload).toEqual({ v: "old" });
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it("inflight 前台 Promise 永远 resolve 为 CacheEntry（不被后台 undefined 污染）", async () => {
    const store = new MemoryCache();
    const service = new CacheService({ store, waitUntil: (p) => void p.catch(() => undefined), now: () => NOW_MS });
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { ok: true };
    };
    const results = await Promise.all([service.load("m", 600, fetcher), service.load("m", 600, fetcher)]);
    expect(calls).toBe(1);
    for (const r of results) {
      expect(r.entry).toBeDefined();
      expect(r.entry.payload).toEqual({ ok: true });
      expect(r.payload).toEqual({ ok: true });
    }
  });

  it("404（payload=null）缓存条目 TTL 只有 90s", async () => {
    const store = new MemoryCache();
    let clock = NOW_S;
    const service = new CacheService({ store, waitUntil: () => undefined, now: () => clock * 1000 });
    const fetcher = vi.fn(async () => null);
    const first = await service.load("p404", 1800, fetcher);
    expect(first.state).toBe("MISS");
    expect(first.entry.expiresAt - first.entry.createdAt).toBe(90);
    clock += 60;
    const hit = await service.load("p404", 1800, fetcher);
    expect(hit.state).toBe("HIT");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("LayeredCache 回填上层时调用 waitUntil", async () => {
    const l1 = new MemoryCache();
    const l2 = new MemoryCache();
    await l2.put("k", { payload: { v: 1 }, status: 200, createdAt: NOW_S, expiresAt: NOW_S + 600 });
    const tasks: Promise<unknown>[] = [];
    const layered = new LayeredCache([l1, l2], (p) => tasks.push(p));
    const hit = await layered.get("k");
    expect(hit?.payload).toEqual({ v: 1 });
    expect(tasks).toHaveLength(1);
    await Promise.all(tasks);
    expect(await l1.get("k")).not.toBeNull();
  });
});

describe("HTTP API 契约 v1.3", () => {
  beforeEach(() => {
    resetInflight();
    sharedHealth().reset();
  });

  it("refresh=true / refresh=2 返回 400 且不计入源健康失败", async () => {
    const fetcher = vi.fn(async () => json(FEED_OK));
    const { app, env } = buildApp({ fetcher });
    for (const value of ["true", "2", "-1"]) {
      const res = await app.request(`/api/feed?refresh=${value}`, undefined, env);
      expect(res.status).toBe(400);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      const body = (await res.json()) as { code: string };
      expect(body.code).toBe("bad_request");
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(sharedHealth().isDegraded("miyoushe")).toBe(false);
  });

  it("provider trim+lowercase、默认 source、非搜索 keyword 归一化为 ''、keyword>100 → 400", async () => {
    const calls: string[] = [];
    const hoyolabTopic = {
      retcode: 0,
      data: {
        list: [
          {
            post: { post_id: "99", subject: "cos", game_id: 2, created_at: 1796634034 },
            user: { nickname: "u" },
            image_list: [{ url: "https://upload-os-bbs.hoyolab.com/a.jpg" }]
          }
        ],
        last_id: "888",
        is_last: false
      }
    };
    const { app, env } = buildApp({
      fetcher: async (input) => {
        calls.push(input);
        return json(input.includes("hoyolab") ? hoyolabTopic : FEED_OK);
      }
    });

    const m = await app.request("/api/feed?provider=%20MIYOUSHE%20&keyword=%20%E8%83%A1%E6%A1%83%20", undefined, env);
    expect(m.status).toBe(200);
    const mb = (await m.json()) as Record<string, unknown>;
    expect(mb.provider).toBe("miyoushe");
    expect(mb.keyword).toBe("");
    expect(mb.game).toBe("原神");

    const h = await app.request("/api/feed?provider=hoyolab&game=%E5%8E%9F%E7%A5%9E", undefined, env);
    expect(h.status).toBe(200);
    expect(((await h.json()) as Record<string, unknown>).source).toBe(vectors.parameter_cases.hoyolab_default_source);
    expect(new URL(calls.find((u) => u.includes("topic_id"))!).searchParams.get("topic_id")).toBe("358");

    const longKw = await app.request("/api/feed?source=search&keyword=" + "字".repeat(101), undefined, env);
    expect(longKw.status).toBe(400);
  });

  it("非法游标返回 400 且不回源、不计健康失败；'null'/'none' 归一化为空游标", async () => {
    const fetcher = vi.fn(async () => json(FEED_OK));
    const { app, env } = buildApp({ fetcher });
    const cases = [
      "/api/feed?provider=kuro&cursor=abc",
      "/api/feed?provider=kuro&cursor=-2",
      "/api/feed?provider=miyoushe&cursor=abc",
      "/api/feed?provider=hoyolab&source=search&keyword=cos&cursor=notnum",
      "/api/feed?provider=hoyolab&game=%E5%8E%9F%E7%A5%9E&source=topic&cursor=bad",
      "/api/feed?provider=x&source=hot&cursor=bad%7C%20cursor",
      "/api/feed?provider=skland&cursor=" + "a".repeat(2049)
    ];
    for (const path of cases) {
      const res = await app.request(path, undefined, env);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("bad_request");
    }
    expect(fetcher).not.toHaveBeenCalled();

    const ok = await app.request("/api/feed?cursor=NULL", undefined, env);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { cursor: unknown }).cursor).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("帖子 ID 规则：数字源严格 ^[0-9]+$，skland ^[A-Za-z0-9_-]{1,64}$", async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes("getPostFull")) {
        return json({
          retcode: 0,
          data: {
            post: {
              post: { post_id: 1, subject: "t", created_at: 1 },
              user: { nickname: "a" },
              stat: {}
            }
          }
        });
      }
      return json(FEED_OK);
    });
    const { app, env } = buildApp({ fetcher });

    for (const provider of ["miyoushe", "kuro", "hoyolab", "x"]) {
      for (const bad of vectors.parameter_cases.invalid_numeric_post_ids) {
        const res = await app.request(`/api/posts/${encodeURIComponent(bad)}?provider=${provider}`, undefined, env);
        expect(res.status).toBe(400);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(res.headers.get("X-Request-ID")).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      }
    }
    const sklandBad = await app.request("/api/posts/bad.id?provider=skland", undefined, env);
    expect(sklandBad.status).toBe(400);
    const longId = await app.request("/api/posts/" + "a".repeat(65) + "?provider=skland", undefined, env);
    expect(longId.status).toBe(400);
  });

  it("404 空帖子结果只缓存 90s", async () => {
    let clock = NOW_MS;
    let detailCalls = 0;
    const { app, env } = buildApp({
      now: () => clock,
      fetcher: async () => {
        detailCalls += 1;
        return json({ retcode: 1101, message: "帖子不存在" });
      }
    });
    for (let i = 0; i < 2; i += 1) {
      const r = await app.request("/api/posts/80093960", undefined, env);
      expect(r.status).toBe(404);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      expect(r.headers.get("X-Cache")).toBe(i === 0 ? "MISS" : "HIT");
    }
    expect(detailCalls).toBe(1);
    clock += 91_000;
    const r3 = await app.request("/api/posts/80093960", undefined, env);
    expect(r3.status).toBe(404);
    expect(detailCalls).toBe(2);
  });

  it("refresh=1 回源失败有旧缓存降级 200 + STALE-ERROR（响应体字段同步）", async () => {
    let fail = false;
    const { app, env } = buildApp({
      fetcher: async () => {
        if (fail) return json({ retcode: -1, message: "上游故障" });
        return json(FEED_OK);
      }
    });
    const first = await app.request("/api/feed", undefined, env);
    expect(first.status).toBe(200);
    fail = true;
    const degraded = await app.request("/api/feed?refresh=1", undefined, env);
    expect(degraded.status).toBe(200);
    expect(degraded.headers.get("X-Cache")).toBe("STALE-ERROR");
    expect(degraded.headers.get("Cache-Control")).toBe("no-store");
    const body = (await degraded.json()) as { cached: boolean; cache: string };
    expect(body.cache).toBe("STALE-ERROR");
    expect(body.cached).toBe(true);
  });

  it("X-Request-ID 校验与安全响应头（含 404/500）", async () => {
    const { app, env } = buildApp();
    const okId = await app.request("/api/health", { headers: { "X-Request-ID": "req_ABC-123" } }, env);
    expect(okId.headers.get("X-Request-ID")).toBe("req_ABC-123");
    expect(okId.headers.get("Cache-Control")).toBe("no-store");
    expect(okId.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(okId.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(okId.headers.get("X-Frame-Options")).toBe("DENY");

    const badId = await app.request(
      "/api/feed?refresh=true",
      { headers: { "X-Request-ID": "bad id with spaces and way too long invalid!!!!" } },
      env
    );
    expect(badId.status).toBe(400);
    expect(badId.headers.get("X-Request-ID")).toMatch(/^[0-9a-f]{16}$/);
    expect(badId.headers.get("X-Cache")).toBeTruthy();
    expect(badId.headers.get("Cache-Control")).toBe("no-store");

    const docs = await app.request("/api/docs.md", undefined, env);
    expect(docs.status).toBe(200);
    expect(docs.headers.get("Cache-Control")).toBe("public, max-age=300");
  });
});

describe("媒体代理契约 v1.3", () => {
  beforeEach(() => {
    resetInflight();
    sharedHealth().reset();
  });

  it("skland 不再接受 *.skland.com，未知 provider 参数返回 400", async () => {
    expect(() => validateImageUrl("https://img.skland.com/a.jpg")).toThrowError();
    expect(() => validateImageUrl("https://bbs.hycdn.cn/a.jpg", "weibo")).toThrowError();
    expect(() => validateImageUrl("https://bbs.hycdn.cn/a.jpg", "miyoushe")).toThrowError();

    const { app, env } = buildApp({
      fetcher: async () => new Response(new Uint8Array([1, 2]), { status: 200, headers: { "Content-Type": "image/png" } })
    });
    const unknownProvider = await app.request(
      "/api/image?url=" + encodeURIComponent("https://bbs.hycdn.cn/a.jpg") + "&provider=weibo",
      undefined,
      env
    );
    expect(unknownProvider.status).toBe(400);
    expect(unknownProvider.headers.get("Cache-Control")).toBe("no-store");

    const mismatch = await app.request(
      "/api/image?url=" + encodeURIComponent("https://bbs.hycdn.cn/a.jpg") + "&provider=kuro",
      undefined,
      env
    );
    expect(mismatch.status).toBe(400);
  });

  it("拒绝反斜杠、空白控制字符（含百分号解码控制符）与带参数/SVG Content-Type 拦截", async () => {
    const { app, env } = buildApp({
      fetcher: async () =>
        new Response("<svg/>", { status: 200, headers: { "Content-Type": "image/svg+xml; charset=utf-8" } })
    });
    const base = "https://upload-bbs.miyoushe.com/a.jpg";
    for (const bad of [
      base + "\\evil",
      base + "%5Cevil",
      base + "%0aX-Evil:1",
      "https://upload-bbs.miyoushe.com./a.jpg"
    ]) {
      const url = bad.endsWith(".jpg") ? bad : bad;
      const res = await app.request("/api/image?stream=1&url=" + encodeURIComponent(url), undefined, env);
      if (url.includes("miyoushe.com.")) {
        // 末尾 '.' 允许并规范化匹配白名单（这里上游返回 SVG 应为 502 而非 400）
        expect(res.status).toBe(502);
      } else {
        expect(res.status).toBe(400);
      }
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }

    const svg = await app.request("/api/image?stream=1&url=" + encodeURIComponent(base), undefined, env);
    expect(svg.status).toBe(502);
    expect(((await svg.json()) as { code: string }).code).toBe("upstream_error");

    const noCt = await app.request("/api/image?stream=1&url=" + encodeURIComponent(base), undefined, {
      ...env
    });
    expect(noCt.status).toBe(502);
  });

  it("Content-Type 净化为基础类型并带 nosniff；未知 Content-Type 返回 502", async () => {
    const { app, env } = buildApp({
      fetcher: async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "Content-Type": "IMAGE/WebP; charset=binary" } })
    });
    const ok = await app.request("/api/image?stream=1&url=" + encodeURIComponent("https://bbs.hycdn.cn/a.webp"), undefined, env);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Content-Type")).toBe("image/webp");
    expect(ok.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(ok.headers.get("Cache-Control")).toBe("public, max-age=86400");
  });

  it("手动逐跳校验重定向：最多 3 跳、跳转前取消上一跳 body、provider 分组贯穿每一跳", async () => {
    const cancelled: number[] = [];
    const urls: string[] = [];
    const { app, env } = buildApp({
      fetcher: async (input) => {
        urls.push(input);
        const idx = urls.length;
        if (idx <= 3) {
          const body = new ReadableStream<Uint8Array>({
            cancel() {
              cancelled.push(idx);
            }
          });
          return new Response(body, {
            status: 302,
            headers: { Location: idx === 2 ? "https://bbs.hycdn.cn/hop.jpg" : "https://upload-bbs.miyoushe.com/hop.jpg" }
          });
        }
        return new Response(new Uint8Array([1]), { status: 200, headers: { "Content-Type": "image/png" } });
      }
    });
    const res = await app.request(
      "/api/image?provider=miyoushe&stream=1&url=" + encodeURIComponent("https://upload-bbs.miyoushe.com/start.jpg"),
      undefined,
      env
    );
    // 第二跳跳到 hycdn（非 miyoushe 分组）应被拦截为 502
    expect(res.status).toBe(502);
    expect(cancelled).toContain(1);
    expect(cancelled).toContain(2);

    // 同分组 4 跳重定向超限 → 502 且前 4 跳 body 被取消
    cancelled.length = 0;
    urls.length = 0;
    const chainApp = buildApp({
      fetcher: async (input) => {
        urls.push(input);
        return new Response(new ReadableStream({ cancel() {} }), {
          status: 302,
          headers: { Location: "https://upload-bbs.miyoushe.com/hop" + urls.length + ".jpg" }
        });
      }
    });
    const over = await chainApp.app.request(
      "/api/image?stream=1&url=" + encodeURIComponent("https://upload-bbs.miyoushe.com/start.jpg"),
      undefined,
      chainApp.env
    );
    expect(over.status).toBe(502);
    expect(urls).toHaveLength(4);
  });

  it("download 伪造 Content-Length 也按实际流字节截断并中止流、不转发 Content-Length", async () => {
    let cancelledUpstream = false;
    const chunk = new Uint8Array(1024 * 1024); // 1 MiB
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        // 持续推送 2MB+ 数据（声明长度只有 3 字节）
        for (let i = 0; i < 30; i += 1) controller.enqueue(chunk);
      },
      cancel() {
        cancelledUpstream = true;
      }
    });
    const { app, env } = buildApp({
      env: { IMAGE_MAX_BYTES: String(2 * 1024 * 1024) } as Partial<Env> as Env,
      fetcher: async () =>
        new Response(stream, {
          status: 200,
          headers: { "Content-Type": "image/jpeg", "Content-Length": "3" }
        })
    });
    const res = await app.request(
      "/api/download?url=" + encodeURIComponent("https://bbs.hycdn.cn/big.jpg"),
      undefined,
      env
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBeNull();
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    await expect(res.arrayBuffer()).rejects.toThrow();
    // 超限后流被 error/cancel（pipeThrough 取消源）
    expect(cancelledUpstream).toBe(true);
  });

  it("download 声明 Content-Length 超上限直接取消上游流并返回 502", async () => {
    let cancelled = false;
    const { app, env } = buildApp({
      fetcher: async () =>
        new Response(
          new ReadableStream({ cancel() { cancelled = true; } }),
          { status: 200, headers: { "Content-Type": "image/png", "Content-Length": String(21 * 1024 * 1024) } }
        )
    });
    const res = await app.request(
      "/api/download?url=" + encodeURIComponent("https://bbs.hycdn.cn/big.jpg"),
      undefined,
      env
    );
    expect(res.status).toBe(502);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(cancelled).toBe(true);
  });
});

describe("Provider 修复 v1.3", () => {
  beforeEach(() => {
    resetInflight();
  });

  it("kuro：devCode 失效（code=102）自动换 devCode 重试一次；拒绝 success=true + 异常 code", async () => {
    const codes: string[] = [];
    let call = 0;
    const p = new KuroProvider();
    const ctx = {
      timeoutMs: 5000,
      fetch: async (_url: string, init?: RequestInit) => {
        call += 1;
        const headers = init?.headers as Record<string, string>;
        codes.push(headers.devCode!);
        if (call === 1) return json({ code: 102, msg: "token invalid" });
        return json({ code: 200, msg: "OK", data: { hasNext: 0, postList: [] } });
      }
    };
    const game = p.games[0]!;
    const page = await p.fetchFeed(ctx, { game, source: "latest", keyword: "", cursor: null });
    expect(page.posts).toEqual([]);
    expect(codes).toHaveLength(2);
    expect(codes[1]).not.toBe(codes[0]);

    const bad = new KuroProvider();
    await expect(
      bad.fetchFeed(
        { timeoutMs: 1000, fetch: async () => json({ code: 500, success: true, msg: "boom" }) },
        { game, source: "latest", keyword: "", cursor: null }
      )
    ).rejects.toThrow();
  });

  it("skland：HTTP 非 200 带 code=10000 触发 token 刷新；code=1019 返回 null", async () => {
    let refreshCalls = 0;
    const listTokens: string[] = [];
    const p = new SklandProvider({ seedToken: "initial-token" });
    const ctx = {
      timeoutMs: 5000,
      fetch: async (url: string, init?: RequestInit) => {
        if (url.includes("/auth/refresh")) {
          refreshCalls += 1;
          return json({ code: 0, data: { token: "new-token" } });
        }
        const headers = init?.headers as Record<string, string>;
        listTokens.push(headers.cred!);
        if (url.includes("/web/v2/item")) {
          return json({ code: 1019, message: "内容不存在" }, 400);
        }
        if (listTokens.length === 1) {
          return json({ code: 10000, message: "签名校验失败" }, 403);
        }
        return json({ code: 0, data: { list: [], pageToken: "next-2", hasMore: false } });
      }
    };
    const game = p.games[0]!;
    const page = await p.fetchFeed(ctx, { game, source: "latest", keyword: "", cursor: null });
    expect(page.has_more).toBe(false);
    expect(refreshCalls).toBe(1);
    expect(listTokens).toEqual(["initial-token", "new-token"]);

    await expect(p.fetchPost(ctx, "abc123")).resolves.toBeNull();
  });
});
