/** 小型字符串缓存：森空岛游客 token、库街区 devCode 复用。 */

/** Cache API 实现（键为内部合成 URL，不占 D1 写额度）。 */
export class CacheApiStringCache implements StringCache {
  constructor(
    private readonly cache: Cache,
    private readonly origin = "https://cosgallery.internal"
  ) {}

  async get(key: string): Promise<string | null> {
    const cached = await this.cache.match(new Request(`${this.origin}/${key}`, { method: "GET" }));
    if (!cached) return null;
    const text = (await cached.text()).trim();
    return text === "" ? null : text;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.cache.put(
      new Request(`${this.origin}/${key}`, { method: "GET" }),
      new Response(value, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": `public, max-age=${Math.max(60, Math.floor(ttlSeconds))}`
        }
      })
    );
  }
}

export interface StringCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  delete?(key: string): Promise<void>;
}

/** 内存实现（测试 / Cache API 不可用时兜底）。 */
export class MemoryStringCache implements StringCache {
  private readonly map = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}

/** 先内存（快）再 Cache API（跨请求）；写时都写。 */
export class LayeredStringCache implements StringCache {
  constructor(private readonly layers: StringCache[]) {}

  async get(key: string): Promise<string | null> {
    for (const layer of this.layers) {
      try {
        const value = await layer.get(key);
        if (value) return value;
      } catch {
        // 忽略单层失败
      }
    }
    return null;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    for (const layer of this.layers) {
      try {
        await layer.set(key, value, ttlSeconds);
      } catch {
        // 忽略单层失败
      }
    }
  }
}
