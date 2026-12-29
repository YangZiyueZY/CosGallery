/**
 * 两层缓存 + SWR（契约第 5 节 / REFORM-PLAN 附录 A）。
 *
 * L0  进程内 Map（单 isolate 内最快，随实例销毁）
 * L1  Cache API（caches.default，跨请求、按 COLO；命中免读 D1）
 * L2  D1 表 api_cache（跨 COLO 持久，抗刷新、成本低）
 *
 * 只缓存 JSON（帖子元数据 + 图片直链），绝不缓存图片字节。
 */

import { isoFromUnixSeconds } from "./time";

export type CacheState = "HIT" | "MISS" | "STALE" | "STALE-ERROR" | "BYPASS";

export interface CacheEntry<T = unknown> {
  payload: T;
  /** 上游 HTTP 状态（200）。 */
  status: number;
  /** 最近一次成功回源的 Unix 秒（= fetched_at）。 */
  createdAt: number;
  /** 过期时间 Unix 秒。 */
  expiresAt: number;
}

export interface CacheStore {
  get(key: string): Promise<CacheEntry | null>;
  put(key: string, entry: CacheEntry): Promise<void>;
  delete(key: string): Promise<void>;
}

function cloneEntry(entry: CacheEntry): CacheEntry {
  return JSON.parse(JSON.stringify(entry)) as CacheEntry;
}

/** 进程内缓存；生产做 L0，测试做独立 store。 */
export class MemoryCache implements CacheStore {
  private readonly map = new Map<string, CacheEntry>();

  constructor(private readonly maxEntries = 512) {}

  async get(key: string): Promise<CacheEntry | null> {
    const entry = this.map.get(key);
    return entry ? cloneEntry(entry) : null;
  }

  async put(key: string, entry: CacheEntry): Promise<void> {
    this.map.delete(key);
    this.map.set(key, cloneEntry(entry));
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }
}

/** L1：Cache API。包体带 expiresAt 以便 SWR 判定与过期回落。 */
export class CacheApiStore implements CacheStore {
  constructor(
    private readonly cache: Cache,
    private readonly origin = "https://cosgallery.cache"
  ) {}

  private cacheUrl(key: string): string {
    return `${this.origin}/${key}`;
  }

  async get(key: string): Promise<CacheEntry | null> {
    const cached = await this.cache.match(new Request(this.cacheUrl(key), { method: "GET" }));
    if (!cached) return null;
    try {
      return (await cached.json()) as CacheEntry;
    } catch {
      return null;
    }
  }

  async put(key: string, entry: CacheEntry): Promise<void> {
    // 过期后仍保留 7 天，供上游故障时回落（STALE-ERROR）。
    const retention = Math.max(3600, entry.expiresAt - Math.floor(Date.now() / 1000) + 7 * 86400);
    const response = new Response(JSON.stringify(entry), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${retention}`
      }
    });
    await this.cache.put(new Request(this.cacheUrl(key), { method: "GET" }), response);
  }

  async delete(key: string): Promise<void> {
    await this.cache.delete(new Request(this.cacheUrl(key), { method: "GET" }));
  }
}

/** 只依赖 D1 的极小子集，便于测试注入假实现。 */
export interface D1Row {
  cache_key: string;
  payload: string;
  status: number;
  expires_at: number;
  created_at: number;
}

export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  first<T = unknown>(): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1StatementLike;
}

/** L2：D1 api_cache（表结构与后端同构）。 */
export class D1CacheStore implements CacheStore {
  constructor(private readonly db: D1DatabaseLike) {}

  async get(key: string): Promise<CacheEntry | null> {
    const row = await this.db
      .prepare("SELECT cache_key, payload, status, expires_at, created_at FROM api_cache WHERE cache_key = ?")
      .bind(key)
      .first<D1Row>();
    if (!row) return null;
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload) as unknown;
    } catch {
      return null;
    }
    return {
      payload,
      status: Number(row.status) || 200,
      createdAt: Number(row.created_at) || 0,
      expiresAt: Number(row.expires_at) || 0
    };
  }

  async put(key: string, entry: CacheEntry): Promise<void> {
    await this.db
      .prepare(
        "INSERT INTO api_cache (cache_key, payload, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, status = excluded.status, " +
          "expires_at = excluded.expires_at, created_at = excluded.created_at"
      )
      .bind(key, JSON.stringify(entry.payload), entry.status, entry.expiresAt, entry.createdAt)
      .run();
  }

  async delete(key: string): Promise<void> {
    await this.db.prepare("DELETE FROM api_cache WHERE cache_key = ?").bind(key).run();
  }

  /** Cron 清理：删除过期超过 retainSeconds 的行。 */
  async purgeExpired(olderThanUnix: number): Promise<unknown> {
    return this.db.prepare("DELETE FROM api_cache WHERE expires_at < ?").bind(olderThanUnix).run();
  }
}

/** 组合多层：读时向上提升，写时逐层写入（单层失败不影响其它层）。 */
export class LayeredCache implements CacheStore {
  constructor(
    private readonly layers: CacheStore[],
    private readonly waitUntil?: (promise: Promise<unknown>) => void
  ) {}

  async get(key: string): Promise<CacheEntry | null> {
    for (let index = 0; index < this.layers.length; index += 1) {
      const entry = await this.safe(() => this.layers[index]!.get(key));
      if (!entry) continue;
      for (let upper = 0; upper < index; upper += 1) {
        const promotion = this.safe(() => this.layers[upper]!.put(key, entry));
        if (this.waitUntil) {
          this.waitUntil(promotion);
        } else {
          void promotion;
        }
      }
      return entry;
    }
    return null;
  }

  async put(key: string, entry: CacheEntry): Promise<void> {
    for (const layer of this.layers) {
      await this.safe(() => layer.put(key, entry));
    }
  }

  async delete(key: string): Promise<void> {
    for (const layer of this.layers) {
      await this.safe(() => layer.delete(key));
    }
  }

  private async safe<T>(operation: () => Promise<T>): Promise<T | null> {
    try {
      return await operation();
    } catch {
      return null;
    }
  }
}

export interface CacheServiceOptions {
  store: CacheStore;
  waitUntil: (promise: Promise<unknown>) => void;
  now?: () => number;
  staleGraceSeconds?: number;
  onBackgroundError?: (error: unknown, key: string) => void;
}

export const DEFAULT_STALE_GRACE_SECONDS = 3600;
export const BACKGROUND_FAILURE_TTL_SECONDS = 120;
export const NOT_FOUND_CACHE_TTL_SECONDS = 90;

export interface LoadOptions {
  /** true = 跳过缓存（refresh=1），但仍会回写。 */
  refresh?: boolean;
  /** 上层已判定不再调用时用于取消后台刷新（预留）。 */
}

export interface LoadResult<T> {
  payload: T;
  state: CacheState;
  entry: CacheEntry<T>;
  /** 是否来自缓存（HIT/STALE/STALE-ERROR）。 */
  cached: boolean;
}

/** 同键并发前台 miss 只回源一次（单 isolate 内，只存 Promise<CacheEntry>）。 */
const inflight = new Map<string, Promise<CacheEntry>>();
/** 后台 SWR 刷新任务单独记录，绝不混入前台 inflight。 */
const refreshing = new Map<string, Promise<void>>();
/** 后台刷新失败标记（key -> 失败时刻 Unix 秒），短期内抑制重复刷新并标记 STALE-ERROR。 */
const failedRefreshes = new Map<string, number>();

export function resetInflight(): void {
  inflight.clear();
  refreshing.clear();
  failedRefreshes.clear();
}

export class CacheService {
  private readonly store: CacheStore;
  private readonly waitUntil: (promise: Promise<unknown>) => void;
  private readonly now: () => number;
  private readonly staleGraceSeconds: number;
  private readonly onBackgroundError?: (error: unknown, key: string) => void;

  constructor(options: CacheServiceOptions) {
    this.store = options.store;
    this.waitUntil = options.waitUntil;
    this.now = options.now ?? Date.now;
    this.staleGraceSeconds = Math.max(0, options.staleGraceSeconds ?? DEFAULT_STALE_GRACE_SECONDS);
    this.onBackgroundError = options.onBackgroundError;
  }

  private nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  /** 回源并落缓存。 */
  private async fetchAndStore<T>(
    key: string,
    ttlSeconds: number,
    fetcher: () => Promise<T>,
    store = true
  ): Promise<CacheEntry<T>> {
    const payload = await fetcher();
    const createdAt = this.nowSeconds();
    const effectiveTtl =
      payload === null || payload === undefined
        ? Math.min(ttlSeconds, NOT_FOUND_CACHE_TTL_SECONDS)
        : ttlSeconds;
    const entry: CacheEntry<T> = {
      payload,
      status: payload === null || payload === undefined ? 404 : 200,
      createdAt,
      expiresAt: createdAt + Math.max(0, effectiveTtl)
    };
    if (store && ttlSeconds > 0) {
      try {
        await this.store.put(key, entry);
      } catch {
        // 缓存写失败不能影响响应
      }
    }
    return entry;
  }

  private async readEntry(key: string): Promise<CacheEntry | null> {
    try {
      return await this.store.get(key);
    } catch {
      return null;
    }
  }

  /**
   * 读缓存 / SWR：
   * - ttl<=0 或 refresh=1 → 不读缓存直接回源（refresh=1 失败有旧值降级 STALE-ERROR）
   * - 命中未过期 → HIT
   * - 命中已过期但在 stale_grace 内 → STALE 后台刷新；近期刷新失败 → STALE-ERROR 且暂停重刷
   * - 过期超 stale_grace → 同步回源，失败有旧值降级 STALE-ERROR
   * - 未命中 → MISS（同键并发只回源一次）
   */
  async load<T>(key: string, ttlSeconds: number, fetcher: () => Promise<T>, options: LoadOptions = {}): Promise<LoadResult<T>> {
    const nowSeconds = this.nowSeconds();

    if (ttlSeconds <= 0 && !options.refresh) {
      const entry = await this.singleFlight(key, ttlSeconds, fetcher, false);
      return { payload: entry.payload, state: "BYPASS", entry, cached: false };
    }

    if (options.refresh) {
      try {
        const entry = await this.singleFlight(key, ttlSeconds, fetcher, ttlSeconds > 0);
        return { payload: entry.payload, state: "BYPASS", entry, cached: false };
      } catch (error) {
        const fallback = await this.readEntry(key);
        if (fallback) {
          return {
            payload: fallback.payload as T,
            state: "STALE-ERROR",
            entry: fallback as CacheEntry<T>,
            cached: true
          };
        }
        throw error;
      }
    }

    const cached = await this.readEntry(key);
    if (cached && cached.expiresAt > nowSeconds) {
      return { payload: cached.payload as T, state: "HIT", entry: cached as CacheEntry<T>, cached: true };
    }
    if (cached) {
      const failedAt = failedRefreshes.get(key);
      const recentlyFailed =
        failedAt !== undefined && nowSeconds - failedAt < BACKGROUND_FAILURE_TTL_SECONDS;
      if (nowSeconds - cached.expiresAt <= this.staleGraceSeconds) {
        if (recentlyFailed) {
          return {
            payload: cached.payload as T,
            state: "STALE-ERROR",
            entry: cached as CacheEntry<T>,
            cached: true
          };
        }
        this.refreshInBackground(key, ttlSeconds, fetcher);
        return { payload: cached.payload as T, state: "STALE", entry: cached as CacheEntry<T>, cached: true };
      }
      // 超出宽限：同步回源，失败回落旧值
      try {
        const entry = await this.singleFlight(key, ttlSeconds, fetcher, true);
        return { payload: entry.payload, state: "MISS", entry, cached: false };
      } catch {
        failedRefreshes.set(key, nowSeconds);
        return {
          payload: cached.payload as T,
          state: "STALE-ERROR",
          entry: cached as CacheEntry<T>,
          cached: true
        };
      }
    }

    const entry = await this.singleFlight(key, ttlSeconds, fetcher, true);
    return { payload: entry.payload, state: "MISS", entry, cached: false };
  }

  private singleFlight<T>(
    key: string,
    ttlSeconds: number,
    fetcher: () => Promise<T>,
    store: boolean
  ): Promise<CacheEntry<T>> {
    const running = inflight.get(key);
    if (running) return running as Promise<CacheEntry<T>>;
    const task = this.fetchAndStore(key, ttlSeconds, fetcher, store).finally(() => {
      if (inflight.get(key) === task) inflight.delete(key);
    }) as Promise<CacheEntry>;
    inflight.set(key, task);
    return task as Promise<CacheEntry<T>>;
  }

  private refreshInBackground<T>(key: string, ttlSeconds: number, fetcher: () => Promise<T>): void {
    if (refreshing.has(key) || inflight.has(key)) return;
    const task = this.singleFlight(key, ttlSeconds, fetcher, true)
      .then(() => {
        failedRefreshes.delete(key);
      })
      .catch((error: unknown) => {
        failedRefreshes.set(key, this.nowSeconds());
        this.onBackgroundError?.(error, key);
      })
      .finally(() => {
        if (refreshing.get(key) === task) refreshing.delete(key);
      });
    refreshing.set(key, task);
    this.waitUntil(task);
  }

  /** 供响应体回填 fetched_at。 */
  static fetchedAt(entry: CacheEntry): string {
    return isoFromUnixSeconds(entry.createdAt);
  }
}
