import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CacheService,
  D1CacheStore,
  LayeredCache,
  MemoryCache,
  resetInflight,
  type CacheEntry,
  type D1DatabaseLike
} from "../src/lib/cache";
import { feedCacheKey, metaCacheKey, normalizeCursor, normalizeKeyword, postCacheKey } from "../src/lib/cachekeys";
import { keywordsCacheKey } from "../src/lib/keywords";
import { sha256Hex } from "../src/lib/hash";

const NOW_MS = 1796634034000;
const NOW = Math.floor(NOW_MS / 1000);

function entry(payload: unknown, ttl = 600, createdAt = NOW): CacheEntry {
  return { payload, status: 200, createdAt, expiresAt: createdAt + ttl };
}

describe("缓存键", () => {
  it("feed 键 = sha256(cg2 + UTF-8 字节长度前缀编码)", async () => {
    const key = await feedCacheKey({
      provider: "miyoushe",
      source: "hot",
      game: "原神",
      keyword: " 心海 ",
      cursor: " 12 ",
      keywords: ["胡桃", "kigurumi"]
    });
    const expected = await sha256Hex('cg2:2:v24:feed8:miyoushe3:hot6:原神6:心海2:1221:["胡桃","kigurumi"]');
    expect(key).toBe(expected);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it("缺省 keyword/cursor/keywords 归一化为空串与 []，null/none/undefined 游标归一化为 null", async () => {
    const key = await feedCacheKey({ provider: "kuro", source: "latest", game: "鸣潮" });
    expect(key).toBe(await sha256Hex('cg2:2:v24:feed4:kuro6:latest6:鸣潮0:0:2:[]'));
    expect(normalizeCursor("  ")).toBeNull();
    expect(normalizeCursor(" 7 ")).toBe("7");
    expect(normalizeCursor("NULL")).toBeNull();
    expect(normalizeCursor("None")).toBeNull();
    expect(normalizeCursor("undefined")).toBeNull();
    expect(() => normalizeCursor("x".repeat(2049))).toThrowError(/游标/);
    expect(normalizeKeyword(undefined)).toBe("");
  });

  it("含 '|' 的碰撞对不再产生相同键", async () => {
    const a = await feedCacheKey({ provider: "kuro", source: "search", game: "鸣潮", keyword: "foo|bar", cursor: "baz" });
    const b = await feedCacheKey({ provider: "kuro", source: "search", game: "鸣潮", keyword: "foo", cursor: "bar|baz" });
    expect(a).not.toBe(b);
  });

  it("keywords 归一化后按 ASCII 逗号 join（保留大小写与顺序）", async () => {
    expect(keywordsCacheKey(undefined)).toBe("");
    expect(keywordsCacheKey([])).toBe("");
    expect(keywordsCacheKey([" #Cosplay ", "cosplay", "胡桃"])).toBe("Cosplay,胡桃");
    expect(keywordsCacheKey("＃胡桃, Kigurumi,,kigurumi")).toBe("胡桃,Kigurumi");
  });

  it("keywords 不同 / 顺序不同 / 有无 keywords 均不命中同一缓存", async () => {
    const base = { provider: "miyoushe", source: "hot", game: "原神", cursor: "5" };
    const withKeywords = await feedCacheKey({ ...base, keywords: ["胡桃", "kigurumi"] });
    // 归一化等价（去 #、去空白、去重、逗号串）命中同一键
    expect(
      await feedCacheKey({ ...base, keywords: [" #胡桃 ", " kigurumi ", "胡桃"] })
    ).toBe(withKeywords);
    expect(await feedCacheKey({ ...base, keywords: ["#胡桃,kigurumi"] })).toBe(withKeywords);
    // 关键词集合 / 顺序 / 大小写 / 有无不同 → 不同键（缓存键保留首次出现的原大小写与顺序）
    expect(await feedCacheKey({ ...base, keywords: ["kigurumi", "胡桃"] })).not.toBe(withKeywords);
    expect(await feedCacheKey({ ...base, keywords: ["胡桃", "KIGURUMI"] })).not.toBe(withKeywords);
    expect(await feedCacheKey({ ...base, keywords: ["胡桃"] })).not.toBe(withKeywords);
    expect(await feedCacheKey({ ...base })).not.toBe(withKeywords);
    expect(await feedCacheKey({ ...base })).toBe(
      await feedCacheKey({ ...base, keywords: [] })
    );
  });

  it("post 键 = sha256(cg2:v2-post 编码)，meta 键带 meta:v2 前缀", async () => {
    const key = await postCacheKey("skland", " 6546680 ");
    expect(key).toBe(await sha256Hex("cg2:2:v24:post6:skland7:6546680"));
    expect(key).not.toBe(await feedCacheKey({ provider: "skland", source: "post", game: "6546680" }));
    const metaKey = await metaCacheKey("miyoushe,skland,kuro,hoyolab", "catalog-v1", "1");
    expect(metaKey.startsWith("meta:v2:")).toBe(true);
    expect(metaKey).toMatch(/^meta:v2:[0-9a-f]{64}$/);
    expect(await metaCacheKey("miyoushe", "catalog-v1", "1")).not.toBe(metaKey);
    expect(await metaCacheKey("miyoushe,skland,kuro,hoyolab", "catalog-v2", "1")).not.toBe(
      metaKey
    );
    expect(await metaCacheKey("miyoushe,skland,kuro,hoyolab", "catalog-v1", "2")).not.toBe(
      metaKey
    );
  });
});

describe("MemoryCache / LayeredCache", () => {
  it("写入后可读，且返回副本（不污染内部状态）", async () => {
    const cache = new MemoryCache();
    await cache.put("k", entry({ value: 1 }));
    const first = await cache.get("k");
    expect(first?.payload).toEqual({ value: 1 });
    (first!.payload as { value: number }).value = 2;
    expect((await cache.get("k"))?.payload).toEqual({ value: 1 });
  });

  it("逐层读取并向上提升", async () => {
    const l1 = new MemoryCache();
    const l2 = new MemoryCache();
    await l2.put("k", entry({ remote: true }));
    const layered = new LayeredCache([l1, l2]);
    expect((await layered.get("k"))?.payload).toEqual({ remote: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await l1.get("k")).not.toBeNull();
  });

  it("单层异常不影响其它层", async () => {
    const broken = {
      get: async () => {
        throw new Error("boom");
      },
      put: async () => {
        throw new Error("boom");
      },
      delete: async () => {
        throw new Error("boom");
      }
    };
    const healthy = new MemoryCache();
    const layered = new LayeredCache([broken, healthy]);
    await layered.put("k", entry("ok"));
    expect((await layered.get("k"))?.payload).toBe("ok");
  });
});

describe("D1CacheStore", () => {
  class FakeD1 {
    readonly rows = new Map<string, { payload: string; status: number; expires_at: number; created_at: number }>();
    readonly queries: string[] = [];

    prepare(query: string): unknown {
      this.queries.push(query);
      const rows = this.rows;
      let values: unknown[] = [];
      const statement = {
        bind(...next: unknown[]) {
          values = next;
          return statement;
        },
        async first() {
          const key = String(values[0]);
          const row = rows.get(key);
          return row ? { cache_key: key, ...row } : null;
        },
        async run() {
          if (query.startsWith("INSERT")) {
            const [key, payload, status, expiresAt, createdAt] = values as [string, string, number, number, number];
            rows.set(key, { payload, status, expires_at: expiresAt, created_at: createdAt });
          } else if (query.includes("expires_at <")) {
            const threshold = Number(values[0]);
            for (const [key, row] of [...rows.entries()]) {
              if (row.expires_at < threshold) rows.delete(key);
            }
          } else if (query.startsWith("DELETE")) {
            rows.delete(String(values[0]));
          }
          return { success: true };
        }
      };
      return statement;
    }
  }

  it("写入/读取往返，payload 以 JSON 文本落库", async () => {
    const db = new FakeD1();
    const store = new D1CacheStore(db as unknown as D1DatabaseLike);
    const key = await feedCacheKey({ provider: "miyoushe", source: "hot", game: "原神" });
    await store.put(key, entry({ posts: [{ post_id: "1" }] }));
    expect(db.queries[0]).toContain("INSERT INTO api_cache");
    expect(db.rows.get(key)?.payload).toBe(JSON.stringify({ posts: [{ post_id: "1" }] }));

    const loaded = await store.get(key);
    expect(loaded).toEqual(entry({ posts: [{ post_id: "1" }] }));
  });

  it("缺失返回 null；损坏 JSON 返回 null", async () => {
    const db = new FakeD1();
    const store = new D1CacheStore(db as unknown as D1DatabaseLike);
    expect(await store.get("missing")).toBeNull();
    db.rows.set("bad", { payload: "{oops", status: 200, expires_at: NOW, created_at: NOW });
    expect(await store.get("bad")).toBeNull();
  });

  it("purgeExpired 删除过期行", async () => {
    const db = new FakeD1();
    const store = new D1CacheStore(db as unknown as D1DatabaseLike);
    db.rows.set("old", { payload: "{}", status: 200, expires_at: 1, created_at: 1 });
    await store.purgeExpired(NOW);
    expect(db.rows.size).toBe(0);
  });
});

describe("CacheService（SWR）", () => {
  beforeEach(() => {
    resetInflight();
  });

  it("首次 MISS 回源并落缓存，第二次 HIT 不问上游", async () => {
    const store = new MemoryCache();
    const service = new CacheService({ store, waitUntil: () => undefined, now: () => NOW_MS });
    const fetcher = vi.fn(async () => ({ value: "upstream" }));

    const first = await service.load("k", 600, fetcher);
    expect(first.state).toBe("MISS");
    expect(first.cached).toBe(false);
    expect(first.payload).toEqual({ value: "upstream" });
    expect(fetcher).toHaveBeenCalledTimes(1);

    const second = await service.load("k", 600, fetcher);
    expect(second.state).toBe("HIT");
    expect(second.cached).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("过期后先返回旧值 STALE，并 waitUntil 后台刷新", async () => {
    const store = new MemoryCache();
    let now = NOW_MS;
    const backgrounds: Promise<unknown>[] = [];
    const service = new CacheService({
      store,
      waitUntil: (promise) => backgrounds.push(promise),
      now: () => now
    });
    await store.put("k", entry({ value: "old" }, 600, NOW - 700));
    const fetcher = vi.fn(async () => ({ value: "new" }));

    const result = await service.load("k", 600, fetcher);
    expect(result.state).toBe("STALE");
    expect(result.payload).toEqual({ value: "old" });
    expect(backgrounds).toHaveLength(1);

    now = NOW_MS;
    await Promise.all(backgrounds);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await store.get("k"))?.payload).toEqual({ value: "new" });
  });

  it("refresh=1 跳过缓存（BYPASS）并回写", async () => {
    const store = new MemoryCache();
    const service = new CacheService({ store, waitUntil: () => undefined, now: () => NOW_MS });
    await store.put("k", entry({ value: "old" }));
    const fetcher = vi.fn(async () => ({ value: "fresh" }));
    const result = await service.load("k", 600, fetcher, { refresh: true });
    expect(result.state).toBe("BYPASS");
    expect(result.payload).toEqual({ value: "fresh" });
    expect((await store.get("k"))?.payload).toEqual({ value: "fresh" });
  });

  it("回源失败但有旧值 → STALE-ERROR；无旧值 → 抛出", async () => {
    const store = new MemoryCache();
    const service = new CacheService({ store, waitUntil: () => undefined, now: () => NOW_MS });
    await store.put("k", entry({ value: "old" }));
    const failing = async () => {
      throw new Error("upstream down");
    };
    const fallback = await service.load("k", 600, failing, { refresh: true });
    expect(fallback.state).toBe("STALE-ERROR");
    expect(fallback.payload).toEqual({ value: "old" });

    await expect(service.load("missing", 600, failing)).rejects.toThrow("upstream down");
  });

  it("同键并发 miss 只回源一次（single-flight）", async () => {
    const store = new MemoryCache();
    const service = new CacheService({ store, waitUntil: () => undefined, now: () => NOW_MS });
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { value: "once" };
    };
    const [a, b] = await Promise.all([service.load("k", 600, fetcher), service.load("k", 600, fetcher)]);
    expect(calls).toBe(1);
    expect(a.payload).toEqual({ value: "once" });
    expect(b.payload).toEqual({ value: "once" });
  });

  it("fetchedAt 由 createdAt 派生（+08:00）", async () => {
    const store = new MemoryCache();
    const service = new CacheService({ store, waitUntil: () => undefined, now: () => NOW_MS });
    const result = await service.load("k", 600, async () => "x");
    expect(CacheService.fetchedAt(result.entry)).toBe("2026-12-07T17:00:34+08:00");
  });
});
