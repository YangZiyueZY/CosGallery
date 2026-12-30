"""v1.3 安全加固、响应头、缓存降级、图片重定向与流式下载测试。"""

from __future__ import annotations

import asyncio

import httpx
import pytest

from cosgallery.errors import UpstreamError
from cosgallery.store import (
    CACHE_BYPASS,
    CACHE_STALE,
    CACHE_STALE_ERROR,
    CacheStore,
    JsonCache,
)

GOOD = "https://upload-bbs.miyoushe.com/upload/a.jpg"


async def test_request_id_and_cache_control_on_errors_and_success(api):
    ok = await api.client.get("/api/health", headers={"X-Request-ID": "good_ID-1"})
    assert ok.headers["X-Request-ID"] == "good_ID-1"
    assert ok.headers["Cache-Control"] == "no-store"
    assert ok.headers["X-API-Version"] == "1"

    for bad_id in ("bad id", "x" * 65, "<script>"):
        r = await api.client.get("/api/health", headers={"X-Request-ID": bad_id})
        assert r.headers["X-Request-ID"] != bad_id
        assert 1 <= len(r.headers["X-Request-ID"]) <= 64

    missing = await api.client.get("/api/nope")
    assert missing.status_code == 404
    for h in ("X-Request-ID", "X-API-Version", "X-Cache"):
        assert h in missing.headers
    assert missing.headers["Cache-Control"] == "no-store"
    assert missing.headers["X-Frame-Options"] == "DENY"

    docs = await api.client.get("/api/docs.md")
    assert docs.status_code == 200
    assert docs.headers["Cache-Control"] == "public, max-age=300"


async def test_500_exception_has_full_headers(api, monkeypatch):
    async def boom(*args, **kwargs):
        raise RuntimeError("kaboom")

    monkeypatch.setattr(api.ctx, "meta", boom)
    resp = await api.client.get("/api/meta", headers={"Origin": "http://localhost:5173"})
    assert resp.status_code == 500
    assert resp.json()["code"] == "internal_error"
    assert resp.headers["X-Request-ID"] == resp.json()["request_id"]
    assert resp.headers["X-API-Version"] == "1"
    assert resp.headers["X-Cache"] == "BYPASS"
    assert resp.headers["Cache-Control"] == "no-store"
    assert resp.headers["X-Content-Type-Options"] == "nosniff"
    assert resp.headers["Access-Control-Allow-Origin"] == "http://localhost:5173"


async def test_health_not_rate_limited(api_factory):
    api = await api_factory(rate_limit_capacity=1, rate_limit_refill_per_sec=0.001)
    assert (await api.client.get("/api/health")).status_code == 200
    assert (await api.client.get("/api/health")).status_code == 200


async def test_skland_wildcard_domain_not_whitelisted(api):
    r = await api.client.get(
        "/api/image", params={"url": "https://other.skland.com/a.jpg", "provider": "skland"}
    )
    assert r.status_code == 400
    assert (await api.client.get("/api/image", params={"url": GOOD, "provider": "bogus"})).status_code == 400


async def test_image_manual_redirects_validated(api, fake_upstream, monkeypatch):
    from cosgallery.services import ImageService

    hops = []

    async def handler(request: httpx.Request) -> httpx.Response:
        hops.append(str(request.url))
        if len(hops) == 1:
            return httpx.Response(302, headers={"Location": "https://upload-bbs.miyoushe.com/b.jpg"})
        if len(hops) == 2:
            return httpx.Response(302, headers={"Location": "https://sub.miyoushe.com/c.jpg"})
        if len(hops) == 3:
            # 跳转到白名单外 -> 必须拒绝
            return httpx.Response(302, headers={"Location": "https://evil.example/x.jpg"})
        return httpx.Response(200, content=b"ok", headers={"Content-Type": "image/webp; charset=x"})

    transport = httpx.MockTransport(handler)
    svc = ImageService(api.settings, transport=transport)
    try:
        with pytest.raises(UpstreamError):
            await svc.open(GOOD, "miyoushe")
        assert len(hops) == 3

        # 超过 3 跳 -> 502
        hops.clear()

        async def redirect_loop(request: httpx.Request) -> httpx.Response:
            return httpx.Response(302, headers={"Location": "https://upload-bbs.miyoushe.com/loop.jpg"})

        loop_svc = ImageService(api.settings, transport=httpx.MockTransport(redirect_loop))
        try:
            with pytest.raises(UpstreamError):
                await loop_svc.open(GOOD)
        finally:
            await loop_svc.aclose()
    finally:
        await svc.aclose()


@pytest.mark.parametrize("ctype", ["", "image/svg+xml", "text/html", "image/svg+xml; charset=utf-8"])
async def test_image_rejects_svg_and_missing_or_bad_content_type(api_factory, ctype):
    async def handler(request: httpx.Request) -> httpx.Response:
        headers = {"Content-Type": ctype} if ctype else {}
        return httpx.Response(200, content=b"<svg/>", headers=headers)

    api = await api_factory()
    api.ctx.images._client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler), follow_redirects=False
    )
    r = await api.client.get("/api/image", params={"url": GOOD, "stream": "1"})
    assert r.status_code == 502
    assert r.headers["Cache-Control"] == "no-store"
    assert r.headers["X-Content-Type-Options"] == "nosniff"


async def test_download_stream_truncates_without_content_length(api, monkeypatch):
    closed = {"flag": False}

    class FakeStream:
        content_type = "image/png"
        content_length = None
        final_url = GOOD

        async def iter_bytes(self, chunk_size=None):
            yield b"a" * 700
            yield b"b" * 700  # 第二块后总量 1400 > 1024，应截断到 1024 并停止
            yield b"c" * 700

        async def aclose(self):
            closed["flag"] = True

    monkeypatch.setattr(api.ctx.images, "open", lambda *a, **kw: asyncio.sleep(0, result=FakeStream()))
    api.settings.download_max_bytes = 1024
    resp = await api.client.get("/api/download", params={"url": GOOD})
    assert resp.status_code == 200
    assert len(resp.content) == 1024
    assert closed["flag"] is True
    assert "content-length" not in resp.headers
    assert resp.headers["Cache-Control"] == "public, max-age=86400"


def test_download_max_bytes_upper_bound():
    from pydantic import ValidationError

    from cosgallery.config import Settings

    with pytest.raises(ValidationError):
        Settings(download_max_bytes=101 * 1024 * 1024)


async def test_ttl_zero_never_reads_or_writes(tmp_path):
    store = CacheStore(tmp_path / "db.sqlite")
    await store.open()
    try:
        await store.put("k", {"v": "cached"}, ttl=600)
        cache = JsonCache(store)
        calls = {"n": 0}

        async def loader():
            calls["n"] += 1
            return {"v": "fresh"}

        res = await cache.get_or_load("k", loader, ttl=0)
        assert res.cache == CACHE_BYPASS and res.payload == {"v": "fresh"}
        # ttl<=0 不读不写，原缓存值不变
        assert (await store.get("k")).payload == {"v": "cached"}
    finally:
        await store.close()


async def test_404_detail_cached_only_90_seconds(tmp_path):
    store = CacheStore(tmp_path / "db.sqlite")
    await store.open()
    try:
        cache = JsonCache(store)

        async def loader():
            return {"detail": None}

        await cache.get_or_load("p404", loader, ttl=1800, is_not_found=lambda p: p["detail"] is None)
        entry = await store.get("p404")
        assert entry is not None
        assert 80 <= entry.expires_at - entry.created_at <= 90
    finally:
        await store.close()


async def test_swr_background_failure_marks_stale_error(tmp_path):
    store = CacheStore(tmp_path / "db.sqlite")
    await store.open()
    try:
        await store.put("k", {"v": "old"}, ttl=0)  # 已过期但在 3600s 宽限内
        cache = JsonCache(store, stale_grace=3600)

        async def bad_loader():
            raise UpstreamError("boom")

        first = await cache.get_or_load("k", bad_loader, ttl=600)
        assert first.cache == CACHE_STALE
        await cache.wait_background()

        # 后台刷新失败后，后续命中过期条目返回 STALE-ERROR
        second = await cache.get_or_load("k", bad_loader, ttl=600)
        assert second.cache == CACHE_STALE_ERROR
        assert second.payload == {"v": "old"}
        assert second.cached is True

        # 超过宽限则同步回源，失败回落旧值
        await store.put("k2", {"v": "old"}, ttl=-10000)
        degraded = await cache.get_or_load("k2", bad_loader, ttl=600)
        assert degraded.cache == CACHE_STALE_ERROR
    finally:
        await store.close()


async def test_refresh_failure_falls_back_to_stale_error(tmp_path):
    store = CacheStore(tmp_path / "db.sqlite")
    await store.open()
    try:
        await store.put("k", {"v": "old"}, ttl=600)
        cache = JsonCache(store)

        async def bad_loader():
            raise UpstreamError("boom")

        res = await cache.get_or_load("k", bad_loader, ttl=600, refresh=True)
        assert res.cache == CACHE_STALE_ERROR and res.cached is True
        with pytest.raises(UpstreamError):
            await cache.get_or_load("missing", bad_loader, ttl=600, refresh=True)
    finally:
        await store.close()


async def test_cache_close_cancels_and_finishes_quickly(tmp_path):
    store = CacheStore(tmp_path / "db.sqlite")
    await store.open()
    await cache_store_wait(store)
    cache = JsonCache(store)

    async def hang():
        await asyncio.sleep(80)
        return {}

    task = asyncio.create_task(cache.get_or_load("slow", hang, ttl=60))
    await asyncio.sleep(0.05)
    await asyncio.wait_for(cache.close(), timeout=2)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    await store.close()


async def cache_store_wait(store: CacheStore) -> None:
    assert (await store.count()) == 0


async def test_cache_store_wal_and_close_race(tmp_path):
    store = CacheStore(tmp_path / "db.sqlite")
    await store.open()
    tasks = [asyncio.create_task(store.put(f"k{i}", {"i": i}, ttl=10)) for i in range(5)]
    await store.close()
    await asyncio.gather(*tasks, return_exceptions=True)
    # 关闭后读返回 None、写安全跳过不抛错
    assert await store.get("k0") is None
    await store.put("after-close", {"x": 1}, ttl=10)


async def test_refresh_1_upstream_failure_degrades_via_route(api, fake_upstream):
    p1 = await api.client.get("/api/feed", params={"provider": "miyoushe"})
    assert p1.status_code == 200 and p1.json()["cache"] == "MISS"

    fake_upstream.miyoushe_status = 500
    r = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "refresh": 1}
    )
    assert r.status_code == 200
    assert r.headers["X-Cache"] == "STALE-ERROR"
    assert r.json()["cache"] == "STALE-ERROR"
    assert r.json()["cached"] is True

    # 无旧值时 refresh=1 仍返回 502
    miss = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "source": "search", "keyword": "unique-none"}
    )
    assert miss.status_code == 502


async def test_provider_health_breaker_after_5_failures(api, fake_upstream):

    for _ in range(5):
        fake_upstream.miyoushe_status = 500
        r = await api.client.get(
            "/api/feed",
            params={"provider": "miyoushe", "source": "search", "keyword": f"q{_}"},
        )
        assert r.status_code == 502

    # 第 6 次触发降级 503，即便有参数错误也先报 400（参数校验在健康检查之前）
    r6 = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "source": "search", "keyword": "q6"}
    )
    assert r6.status_code == 503 and r6.json()["code"] == "upstream_unavailable"
    bad = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "cursor": "bad!!"}
    )
    assert bad.status_code == 400


async def test_kuro_generic_10000_param_error_not_404_unless_msg_matches(api, fake_upstream, monkeypatch):

    p = api.ctx.providers["kuro"]
    # msg 为风控/签名错误时 10000 不应当 404
    fake_body = {"code": 10000, "msg": "设备环境异常，请重新登录"}

    async def fake_send(path, form):
        return 200, fake_body

    monkeypatch.setattr(p, "_send", fake_send)
    with pytest.raises(UpstreamError):
        await p.post_detail("1234567890")


async def test_hoyolab_missing_message_maps_to_404(api, fake_upstream):
    fake_upstream.hoyolab_retcode = 12345
    # FakeUpstream 写死 message='boom'，这里直接用 mock transport 自定义消息
    async def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"retcode": 0, "message": "帖子不存在或已删除", "data": None})

    from cosgallery.providers.hoyolab import HoyolabProvider

    p = HoyolabProvider(api.settings, transport=httpx.MockTransport(handler))
    try:
        assert await p.post_detail("123") is None
        assert len(api.upstream.hoyolab_requests) >= 0
    finally:
        await p.aclose()
