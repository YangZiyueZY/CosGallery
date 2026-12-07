import { describe, expect, it } from "vitest";
import { CacheApiStore, LayeredCache, MemoryCache, type CacheEntry } from "../src/lib/cache";
import { CacheApiStringCache, LayeredStringCache, MemoryStringCache } from "../src/lib/stringcache";

/** 最小 Cache API 假实现（Workers 的 caches.default 不可在 Node 里直接跑）。 */
class FakeCache {
  readonly store = new Map<string, { body: string; headers: Record<string, string> }>();

  async match(request: Request): Promise<Response | undefined> {
    const hit = this.store.get(request.url);
    if (!hit) return undefined;
    return new Response(hit.body, { headers: hit.headers });
  }

  async put(request: Request, response: Response): Promise<void> {
    const body = await response.text();
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    this.store.set(request.url, { body, headers });
  }

  async delete(request: Request): Promise<boolean> {
    return this.store.delete(request.url);
  }
}

const NOW = 1796634034;

function entry(payload: unknown, ttl = 600): CacheEntry {
  return { payload, status: 200, createdAt: NOW, expiresAt: NOW + ttl };
}

describe("CacheApiStore（L1）", () => {
  it("写入带 Cache-Control 的 JSON 包体，读出结构完整", async () => {
    const cache = new FakeCache();
    const store = new CacheApiStore(cache as unknown as Cache);
    await store.put("key1", entry({ posts: [] }));

    const stored = cache.store.get("https://cosgallery.cache/key1");
    expect(stored).toBeDefined();
    expect(stored!.headers["cache-control"]).toMatch(/max-age=\d+/);
    expect(JSON.parse(stored!.body)).toEqual(entry({ posts: [] }));

    const loaded = await store.get("key1");
    expect(loaded).toEqual(entry({ posts: [] }));
  });

  it("缺失 / 损坏返回 null", async () => {
    const cache = new FakeCache();
    const store = new CacheApiStore(cache as unknown as Cache);
    expect(await store.get("missing")).toBeNull();
    cache.store.set("https://cosgallery.cache/bad", { body: "not-json", headers: {} });
    expect(await store.get("bad")).toBeNull();
  });

  it("delete 清掉条目", async () => {
    const cache = new FakeCache();
    const store = new CacheApiStore(cache as unknown as Cache);
    await store.put("key1", entry("x"));
    await store.delete("key1");
    expect(await store.get("key1")).toBeNull();
  });

  it("可与 MemoryCache 组成多层（L0 未命中时读 L1 并回填）", async () => {
    const cache = new FakeCache();
    const l0 = new MemoryCache();
    const l1 = new CacheApiStore(cache as unknown as Cache);
    await l1.put("k", entry({ from: "cache-api" }));
    const layered = new LayeredCache([l0, l1]);
    expect((await layered.get("k"))?.payload).toEqual({ from: "cache-api" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await l0.get("k")).not.toBeNull();
  });
});

describe("CacheApiStringCache（森空岛 token / 库街区 devCode）", () => {
  it("写入后读取，空串视为未命中", async () => {
    const cache = new FakeCache();
    const store = new CacheApiStringCache(cache as unknown as Cache);
    await store.set("skland:token", "abcdef", 1200);
    expect(await store.get("skland:token")).toBe("abcdef");
    await store.set("skland:token", "", 0);
    expect(await store.get("skland:token")).toBeNull();
  });

  it("LayeredStringCache 先内存后 Cache API", async () => {
    const cache = new FakeCache();
    const memory = new MemoryStringCache();
    const layered = new LayeredStringCache([memory, new CacheApiStringCache(cache as unknown as Cache)]);
    await layered.set("kuro:devcode", "dev-1", 60);
    expect(await memory.get("kuro:devcode")).toBe("dev-1");
    expect(await layered.get("kuro:devcode")).toBe("dev-1");
    memory.clear();
    expect(await layered.get("kuro:devcode")).toBe("dev-1");
  });
});
