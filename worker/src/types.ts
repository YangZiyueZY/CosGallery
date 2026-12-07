import type { Context } from "hono";
import type { CacheService, CacheState, CacheStore } from "./lib/cache";
import type { ProviderHealthRegistry } from "./lib/health";
import type { Env } from "./env";
import type { FetchLike, Provider } from "./providers/base";

export interface Services {
  providers: Provider[];
  providerById: Map<string, Provider>;
  store: CacheStore;
  cache: CacheService;
  waitUntil: (promise: Promise<unknown>) => void;
  now: () => number;
  fetcher: FetchLike;
  timeoutMs: number;
  imageMaxBytes: number;
  ttl: { feed: number; post: number; meta: number };
  health: ProviderHealthRegistry;
}

export interface Variables {
  requestId: string;
  cacheState: CacheState;
  rateLimitHeaders: Record<string, string>;
  services: Services;
}

export type AppEnv = { Bindings: Env; Variables: Variables };

export type AppContext = Context<AppEnv>;
