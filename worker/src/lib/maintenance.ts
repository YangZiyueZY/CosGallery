/** Cron 维护：清理 D1 里过期超过 7 天的缓存行（附录 A4：Cron 只做清理）。 */

import { D1CacheStore, type D1DatabaseLike } from "./cache";
import { log } from "./log";
import type { Env } from "../env";

const RETAIN_SECONDS = 7 * 86400;

export async function pruneExpiredCache(env: Env, nowMs: number = Date.now()): Promise<number | null> {
  if (!env.DB) return null;
  const store = new D1CacheStore(env.DB as unknown as D1DatabaseLike);
  const threshold = Math.floor(nowMs / 1000) - RETAIN_SECONDS;
  try {
    await store.purgeExpired(threshold);
    log.info("cache_pruned", { threshold });
    return threshold;
  } catch (error) {
    log.warn("cache_prune_failed", { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
