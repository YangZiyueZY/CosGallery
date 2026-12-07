"""缓存层：SQLite 持久化 + TTL / SWR / 单飞 / 降级。"""

from __future__ import annotations

import asyncio

import pytest
import pytest_asyncio

from cosgallery.errors import UpstreamError
from cosgallery.store import (
    CACHE_BYPASS,
    CACHE_HIT,
    CACHE_MISS,
    CACHE_STALE,
    CACHE_STALE_ERROR,
    CacheStore,
    JsonCache,
)


@pytest_asyncio.fixture
async def store(tmp_path):
    cache_store = CacheStore(tmp_path / "data" / "app.db")
    await cache_store.open()
    try:
        yield cache_store
    finally:
        await cache_store.close()


@pytest_asyncio.fixture
async def cache(store):
    return JsonCache(store)


async def test_store_roundtrip(store):
    await store.put("k1", {"hello": "世界"}, ttl=60)
    entry = await store.get("k1")
    assert entry is not None
    assert entry.payload == {"hello": "世界"}
    assert entry.status == 200
    assert entry.expires_at > entry.created_at
    assert await store.count() == 1
    assert await store.get("missing") is None


async def test_hit_skips_loader(store, cache):
    calls = {"n": 0}

    async def loader():
        calls["n"] += 1
        return {"value": calls["n"]}

    first = await cache.get_or_load("key", loader, ttl=60)
    assert first.cache == CACHE_MISS
    assert first.cached is False
    second = await cache.get_or_load("key", loader, ttl=60)
    assert second.cache == CACHE_HIT
    assert second.cached is True
    assert second.payload == {"value": 1}
    assert calls["n"] == 1


async def test_expired_returns_stale_then_refreshes(store, cache):
    await store.put("key", {"value": "old"}, ttl=0)
    calls = {"n": 0}

    async def loader():
        calls["n"] += 1
        return {"value": "new"}

    result = await cache.get_or_load("key", loader, ttl=600)
    assert result.cache == CACHE_STALE
    assert result.payload == {"value": "old"}

    await cache.wait_background()
    assert calls["n"] == 1
    entry = await store.get("key")
    assert entry is not None and entry.payload == {"value": "new"}

    fresh = await cache.get_or_load("key", loader, ttl=600)
    assert fresh.cache == CACHE_HIT
    assert fresh.payload == {"value": "new"}


async def test_singleflight_only_hits_upstream_once(cache):
    calls = {"n": 0}

    async def loader():
        calls["n"] += 1
        await asyncio.sleep(0.05)
        return {"value": calls["n"]}

    results = await asyncio.gather(
        *(cache.get_or_load("same-key", loader, ttl=600) for _ in range(5))
    )
    assert calls["n"] == 1
    assert all(result.cache == CACHE_MISS for result in results)
    assert {result.payload["value"] for result in results} == {1}


async def test_upstream_failure_falls_back_to_stale(store, cache):
    # 旧值已超出 SWR 宽限（过期很久）：同步回源，失败时回落旧值并标记 STALE-ERROR
    await store.put("key", {"value": "old"}, ttl=-10000)

    async def loader():
        raise UpstreamError("boom")

    result = await cache.get_or_load("key", loader, ttl=600)
    assert result.cache == CACHE_STALE_ERROR
    assert result.payload == {"value": "old"}
    assert result.cached is True


async def test_upstream_failure_without_stale_raises(cache):
    async def loader():
        raise UpstreamError("boom")

    with pytest.raises(UpstreamError):
        await cache.get_or_load("no-cache", loader, ttl=600)
    assert await cache.store.get("no-cache") is None


async def test_refresh_bypasses_and_updates(store, cache):
    await store.put("key", {"value": "v1"}, ttl=600)
    assert (await cache.get_or_load("key", None, ttl=600)).cache == CACHE_HIT  # type: ignore[arg-type]

    async def loader():
        return {"value": "v2"}

    result = await cache.get_or_load("key", loader, ttl=600, refresh=True)
    assert result.cache == CACHE_BYPASS
    assert result.payload == {"value": "v2"}
    entry = await store.get("key")
    assert entry is not None and entry.payload == {"value": "v2"}


async def test_ttl_zero_disables_cache(cache):
    calls = {"n": 0}

    async def loader():
        calls["n"] += 1
        return {"value": calls["n"]}

    first = await cache.get_or_load("key", loader, ttl=0)
    second = await cache.get_or_load("key", loader, ttl=0)
    assert first.cache == CACHE_BYPASS and second.cache == CACHE_BYPASS
    assert calls["n"] == 2
    assert await cache.store.get("key") is None


async def test_purge_removes_expired_rows(store):
    await store.put("old", {"value": 1}, ttl=-10000)
    await store.put("fresh", {"value": 2}, ttl=600)
    removed = await store.purge(keep_seconds=0)
    assert removed == 1
    assert await store.count() == 1
    assert await store.get("fresh") is not None

async def test_legacy_tables_are_dropped(tmp_path):
    import sqlite3

    path = tmp_path / "data" / "app.db"
    path.parent.mkdir(parents=True)
    legacy = sqlite3.connect(path)
    for table in ("favorites", "downloads", "schedules"):
        legacy.execute(f"CREATE TABLE {table} (id INTEGER PRIMARY KEY)")
    legacy.commit()
    legacy.close()

    store = CacheStore(path)
    await store.open()
    try:
        names = {
            row[0]
            for row in sqlite3.connect(path).execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            )
        }
    finally:
        await store.close()
    assert "api_cache" in names
    assert not ({"favorites", "downloads", "schedules"} & names)

