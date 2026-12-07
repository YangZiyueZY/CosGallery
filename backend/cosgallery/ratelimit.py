"""per-IP 令牌桶限流（契约 §2 §4）。

- 每个客户端 IP 一个令牌桶（容量 = burst，按 rate 匀速补充）；
- 超限返回 429 + Retry-After + X-RateLimit-Limit/Remaining/Reset；
- 正常响应也带 X-RateLimit-*，便于调用方自适应。
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any, Final

#: 桶数量超过阈值时清理陈旧条目
MAX_BUCKETS: Final[int] = 20000
#: 空闲多久的桶可以被回收（秒，monotonic）
IDLE_TTL: Final[float] = 600.0


@dataclass(slots=True)
class Bucket:
    tokens: float
    updated: float


@dataclass(slots=True)
class RateDecision:
    allowed: bool
    limit: int
    remaining: int
    reset: int
    retry_after: int

    def headers(self) -> dict[str, str]:
        headers = {
            "X-RateLimit-Limit": str(self.limit),
            "X-RateLimit-Remaining": str(self.remaining),
            "X-RateLimit-Reset": str(self.reset),
        }
        if not self.allowed:
            headers["Retry-After"] = str(self.retry_after)
        return headers


class RateLimiter:
    """进程内 per-IP 令牌桶。"""

    def __init__(self, *, capacity: int, refill_per_sec: float) -> None:
        self._capacity = max(1, int(capacity))
        self._refill = max(0.001, float(refill_per_sec))
        self._buckets: dict[str, Bucket] = {}

    @property
    def size(self) -> int:
        return len(self._buckets)

    def decision(self, key: str, *, now: float | None = None) -> RateDecision:
        moment = time.monotonic() if now is None else now
        bucket = self._buckets.get(key)
        if bucket is None:
            bucket = Bucket(tokens=float(self._capacity), updated=moment)
            self._buckets[key] = bucket
            self._maybe_cleanup(moment)
        else:
            elapsed = max(0.0, moment - bucket.updated)
            if elapsed > 0:
                bucket.tokens = min(float(self._capacity), bucket.tokens + elapsed * self._refill)
                bucket.updated = moment

        allowed = bucket.tokens >= 1.0
        if allowed:
            bucket.tokens -= 1.0
        seconds_to_token = (
            0.0 if bucket.tokens >= 1.0 else (1.0 - bucket.tokens) / self._refill
        )
        retry_after = max(1, int(seconds_to_token + 0.999)) if not allowed else 0
        reset = int(time.time() + seconds_to_token)
        return RateDecision(
            allowed=allowed,
            limit=self._capacity,
            remaining=max(0, int(bucket.tokens)),
            reset=reset,
            retry_after=retry_after,
        )

    def _maybe_cleanup(self, now: float) -> None:
        if len(self._buckets) <= MAX_BUCKETS:
            return
        stale = [key for key, bucket in self._buckets.items() if now - bucket.updated > IDLE_TTL]
        for key in stale:
            self._buckets.pop(key, None)
        if len(self._buckets) > MAX_BUCKETS:
            overflow = len(self._buckets) - MAX_BUCKETS // 2
            for key in list(self._buckets)[:overflow]:
                self._buckets.pop(key, None)


def client_ip(request: Any, *, trust_proxy: bool) -> str:
    """取客户端 IP：默认用 socket 对端地址，信任反代时读 X-Forwarded-For。"""

    if trust_proxy:
        forwarded = request.headers.get("x-forwarded-for")
        if forwarded:
            first = forwarded.split(",", 1)[0].strip()
            if first:
                return first
        real = request.headers.get("x-real-ip")
        if real and real.strip():
            return real.strip()
    client = getattr(request, "client", None)
    host = getattr(client, "host", None)
    return str(host or "unknown")
