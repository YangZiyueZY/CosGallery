import { describe, expect, it } from "vitest";
import { TokenBucketLimiter, rateLimitHeaders } from "../src/lib/ratelimit";

const NOW_MS = 1796634034000;

describe("TokenBucketLimiter", () => {
  it("放行到容量上限，随后拒绝并给出 Retry-After", () => {
    const limiter = new TokenBucketLimiter({ limit: 3, windowSeconds: 60 }, () => NOW_MS);
    expect(limiter.check("1.1.1.1").allowed).toBe(true);
    expect(limiter.check("1.1.1.1").allowed).toBe(true);
    const third = limiter.check("1.1.1.1");
    expect(third.allowed).toBe(true);
    expect(third.remaining).toBe(0);

    const denied = limiter.check("1.1.1.1");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfter).toBeGreaterThanOrEqual(1);
    expect(denied.limit).toBe(3);
    expect(denied.remaining).toBe(0);
  });

  it("按窗口匀速补充令牌", () => {
    let now = NOW_MS;
    const limiter = new TokenBucketLimiter({ limit: 4, windowSeconds: 4 }, () => now);
    for (let i = 0; i < 4; i += 1) expect(limiter.check("ip").allowed).toBe(true);
    expect(limiter.check("ip").allowed).toBe(false);

    now += 1000; // 1 秒 = 1 个令牌
    expect(limiter.check("ip").allowed).toBe(true);
    expect(limiter.check("ip").allowed).toBe(false);
  });

  it("不同 IP 互不影响", () => {
    const limiter = new TokenBucketLimiter({ limit: 1, windowSeconds: 60 }, () => NOW_MS);
    expect(limiter.check("a").allowed).toBe(true);
    expect(limiter.check("a").allowed).toBe(false);
    expect(limiter.check("b").allowed).toBe(true);
  });

  it("reset 清空桶", () => {
    const limiter = new TokenBucketLimiter({ limit: 1, windowSeconds: 60 }, () => NOW_MS);
    limiter.check("a");
    expect(limiter.check("a").allowed).toBe(false);
    limiter.reset();
    expect(limiter.check("a").allowed).toBe(true);
  });

  it("rateLimitHeaders 输出契约头（429 才带 Retry-After）", () => {
    const headers = rateLimitHeaders({
      allowed: true,
      limit: 120,
      remaining: 42,
      reset: 1796634094,
      retryAfter: 0
    });
    expect(headers).toEqual({
      "X-RateLimit-Limit": "120",
      "X-RateLimit-Remaining": "42",
      "X-RateLimit-Reset": "1796634094"
    });

    const denied = rateLimitHeaders({
      allowed: false,
      limit: 120,
      remaining: 0,
      reset: 1796634094,
      retryAfter: 2
    });
    expect(denied["Retry-After"]).toBe("2");
  });
});
