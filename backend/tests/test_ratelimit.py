"""限流：per-IP 令牌桶、429 与 X-RateLimit-* / Retry-After。"""

from __future__ import annotations

import pytest


async def test_rate_limit_headers_on_success(api):
    response = await api.client.get("/api/meta")
    assert response.status_code == 200
    assert response.headers["X-RateLimit-Limit"] == "10000"
    assert int(response.headers["X-RateLimit-Remaining"]) >= 0
    assert int(response.headers["X-RateLimit-Reset"]) > 0
    assert "Retry-After" not in response.headers


async def test_rate_limit_returns_429(api_factory):
    api = await api_factory(rate_limit_capacity=2, rate_limit_refill_per_sec=0.001)
    for _ in range(2):
        assert (await api.client.get("/api/meta")).status_code == 200

    blocked = await api.client.get("/api/meta")
    assert blocked.status_code == 429
    assert blocked.headers["X-RateLimit-Limit"] == "2"
    assert blocked.headers["X-RateLimit-Remaining"] == "0"
    assert int(blocked.headers["Retry-After"]) >= 1
    assert blocked.headers["X-Request-ID"]
    body = blocked.json()
    assert body["code"] == "rate_limited"
    assert body["detail"]
    assert body["request_id"] == blocked.headers["X-Request-ID"]


async def test_health_is_exempt_from_rate_limit(api_factory):
    api = await api_factory(rate_limit_capacity=1, rate_limit_refill_per_sec=0.001)
    for _ in range(5):
        assert (await api.client.get("/api/health")).status_code == 200


async def test_rate_limit_per_ip_with_trusted_proxy(api_factory):
    api = await api_factory(
        rate_limit_capacity=1,
        rate_limit_refill_per_sec=0.001,
        trust_proxy_headers=True,
    )
    first = await api.client.get("/api/meta", headers={"X-Forwarded-For": "10.0.0.1"})
    assert first.status_code == 200
    second = await api.client.get("/api/meta", headers={"X-Forwarded-For": "10.0.0.1"})
    assert second.status_code == 429
    # 另一个 IP 有自己的桶
    other = await api.client.get("/api/meta", headers={"X-Forwarded-For": "10.0.0.2"})
    assert other.status_code == 200


async def test_xff_ignored_when_not_trusted(api_factory):
    api = await api_factory(rate_limit_capacity=1, rate_limit_refill_per_sec=0.001)
    assert (await api.client.get("/api/meta", headers={"X-Forwarded-For": "1.1.1.1"})).status_code == 200
    assert (await api.client.get("/api/meta", headers={"X-Forwarded-For": "2.2.2.2"})).status_code == 429
