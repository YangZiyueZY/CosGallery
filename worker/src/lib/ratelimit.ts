/**
 * 进程内（Worker isolate）per-IP 令牌桶。
 *
 * 说明：Workers 的 isolate 分布在不同 COLO，限流只在单 isolate 内生效，
 * 因此生产环境应叠加 Cloudflare Rate Limiting Rules（见 README）。
 * 这里的作用是给单点突发流量兜底，并对 429 返回契约要求的响应头。
 */

export interface RateLimitRule {
  /** 桶容量 = 时间窗内允许的请求数。 */
  limit: number;
  /** 桶注满所需秒数（窗口）。 */
  windowSeconds: number;
}

export interface RateLimitVerdict {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** 桶再次注满的 Unix 秒（X-RateLimit-Reset）。 */
  reset: number;
  /** 被拒时建议等待的秒数（Retry-After）。 */
  retryAfter: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

const MAX_BUCKETS = 20_000;

export class TokenBucketLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly rule: RateLimitRule;

  constructor(
    rule: RateLimitRule,
    private readonly now: () => number = Date.now
  ) {
    this.rule = { limit: Math.max(1, Math.floor(rule.limit)), windowSeconds: Math.max(1, rule.windowSeconds) };
  }

  get config(): RateLimitRule {
    return { ...this.rule };
  }

  private ratePerSecond(): number {
    return this.rule.limit / this.rule.windowSeconds;
  }

  check(key: string, cost = 1): RateLimitVerdict {
    const nowMs = this.now();
    const nowSec = nowMs / 1000;
    const rate = this.ratePerSecond();
    const bucket = this.buckets.get(key) ?? { tokens: this.rule.limit, updatedAt: nowSec };
    const elapsed = Math.max(0, nowSec - bucket.updatedAt);
    const tokens = Math.min(this.rule.limit, bucket.tokens + elapsed * rate);
    const allowed = tokens >= cost;
    const nextTokens = allowed ? tokens - cost : tokens;

    bucket.tokens = nextTokens;
    bucket.updatedAt = nowSec;
    this.buckets.set(key, bucket);
    this.prune(nowSec);

    const remaining = Math.max(0, Math.floor(nextTokens));
    const secondsToFull = rate > 0 ? Math.ceil((this.rule.limit - nextTokens) / rate) : 0;
    const secondsToToken = rate > 0 ? Math.ceil(Math.max(0, cost - nextTokens) / rate) : this.rule.windowSeconds;

    return {
      allowed,
      limit: this.rule.limit,
      remaining,
      reset: Math.floor(nowSec + secondsToFull),
      retryAfter: allowed ? 0 : Math.max(1, secondsToToken)
    };
  }

  reset(): void {
    this.buckets.clear();
  }

  private prune(nowSec: number): void {
    if (this.buckets.size <= MAX_BUCKETS) return;
    const idleLimit = nowSec - this.rule.windowSeconds * 4;
    for (const [key, bucket] of this.buckets) {
      if (bucket.updatedAt < idleLimit) this.buckets.delete(key);
    }
  }
}

/** 契约要求的 X-RateLimit-* / Retry-After 头。 */
export function rateLimitHeaders(verdict: RateLimitVerdict): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(verdict.limit),
    "X-RateLimit-Remaining": String(verdict.remaining),
    "X-RateLimit-Reset": String(verdict.reset)
  };
  if (!verdict.allowed) headers["Retry-After"] = String(verdict.retryAfter);
  return headers;
}
