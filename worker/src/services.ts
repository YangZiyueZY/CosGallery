/** 服务装配：provider 注册、缓存层、限流器、健康度。 */

import type { CacheStore, D1DatabaseLike } from "./lib/cache";
import { CacheApiStore, CacheService, D1CacheStore, LayeredCache, MemoryCache } from "./lib/cache";
import { envInt, envStr } from "./lib/http";
import { ProviderHealthRegistry } from "./lib/health";
import { log } from "./lib/log";
import { TokenBucketLimiter } from "./lib/ratelimit";
import { createProviders, providerMap } from "./providers/catalog";
import type { FetchLike, Provider } from "./providers/base";
import type { Env } from "./env";
import type { AppContext, Services } from "./types";

export interface AppDeps {
  /** 覆盖 provider 列表（测试用）。 */
  providers?: Provider[];
  /** 覆盖缓存存储（测试用 MemoryCache）。 */
  store?: CacheStore;
  /** 覆盖时钟（测试用）。 */
  now?: () => number;
  /** 覆盖限流器（测试用）。 */
  limiter?: TokenBucketLimiter;
  /** 覆盖上游 fetch（测试用）。 */
  fetcher?: FetchLike;
}

/** L0：进程内缓存（isolate 生命周期）。 */
const memoryL0 = new MemoryCache(1024);
const healthRegistry = new ProviderHealthRegistry();

let sharedProviders: Provider[] | null = null;
let sharedProvidersToken = "";
let sharedLimiter: TokenBucketLimiter | null = null;
let sharedLimiterKey = "";

export function resolveProviders(env: Env, deps: AppDeps): Provider[] {
  if (deps.providers) return deps.providers;
  const token = envStr(env.SKLAND_TOKEN, "");
  // X-Proxy 基址也是装配参数：改了就得重建 provider，否则 isolate 会一直用旧地址。
  const xProxyBase = envStr(env.X_PROXY_BASE, "");
  const xMediaBase = envStr(env.X_MEDIA_BASE, "");
  // B 站 EdgeOne relay 同理：URL / secret 变更要重建 provider 才会生效。
  const biliRelayUrl = envStr(env.BILI_RELAY_URL, "");
  const biliRelaySecret = envStr(env.BILI_RELAY_SECRET, "");
  const key = `${token}|${xProxyBase}|${xMediaBase}|${biliRelayUrl}|${biliRelaySecret}`;
  if (!sharedProviders || sharedProvidersToken !== key) {
    sharedProviders = createProviders({
      sklandToken: token,
      xProxyBase,
      xMediaBase,
      biliRelayUrl,
      biliRelaySecret
    });
    sharedProvidersToken = key;
  }
  return sharedProviders;
}

export function resolveLimiter(env: Env, deps: AppDeps): TokenBucketLimiter {
  if (deps.limiter) return deps.limiter;
  const limit = envInt(env.RATE_LIMIT_MAX, 120, 1, 1_000_000);
  const windowSeconds = envInt(env.RATE_LIMIT_WINDOW, 60, 1, 86_400);
  const key = `${limit}:${windowSeconds}`;
  if (!sharedLimiter || sharedLimiterKey !== key) {
    sharedLimiter = new TokenBucketLimiter({ limit, windowSeconds });
    sharedLimiterKey = key;
  }
  return sharedLimiter;
}

export function resolveStore(
  env: Env,
  deps: AppDeps,
  waitUntil?: (promise: Promise<unknown>) => void
): CacheStore {
  if (deps.store) return deps.store;
  const layers: CacheStore[] = [memoryL0];
  const cachesApi = (globalThis as { caches?: CacheStorage }).caches;
  if (cachesApi && cachesApi.default) {
    layers.push(new CacheApiStore(cachesApi.default));
  }
  if (env.DB) {
    layers.push(new D1CacheStore(env.DB as unknown as D1DatabaseLike));
  }
  return new LayeredCache(layers, waitUntil);
}

export function buildServices(
  env: Env,
  deps: AppDeps,
  waitUntil: (promise: Promise<unknown>) => void
): Services {
  const providers = resolveProviders(env, deps);
  const now = deps.now ?? Date.now;
  const store = resolveStore(env, deps, waitUntil);
  const fetcher: FetchLike = deps.fetcher ?? ((input, init) => fetch(input, init));
  const cache = new CacheService({
    store,
    waitUntil,
    now,
    staleGraceSeconds: envInt(env.STALE_GRACE_SECONDS ?? env.CACHE_STALE_GRACE, 3600, 0, 30 * 86400),
    onBackgroundError: (error, key) => {
      log.warn("cache_refresh_failed", {
        key,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });
  return {
    providers,
    providerById: providerMap(providers),
    store,
    cache,
    waitUntil,
    now,
    fetcher,
    timeoutMs: envInt(env.UPSTREAM_TIMEOUT_MS, 15_000, 1_000, 60_000),
    imageMaxBytes: envInt(env.IMAGE_MAX_BYTES, 20 * 1024 * 1024, 1024, 200 * 1024 * 1024),
    ttl: {
      feed: envInt(env.FEED_TTL, 600, -1, 604_800),
      post: envInt(env.POST_TTL, 1800, -1, 604_800),
      meta: envInt(env.META_TTL, 600, -1, 2_592_000)
    },
    health: healthRegistry
  };
}

/** Cloudflare 提供 CF-Connecting-IP；本地/测试回退到常见代理头。 */
export function clientIp(c: AppContext): string {
  const direct = c.req.header("CF-Connecting-IP");
  if (direct && direct.trim()) return direct.trim();
  const forwarded = c.req.header("X-Forwarded-For");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return c.req.header("X-Real-IP")?.trim() || "unknown";
}

/** 健康度共享实例（测试可 reset）。 */
export function sharedHealth(): ProviderHealthRegistry {
  return healthRegistry;
}
