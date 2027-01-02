"""基础接口契约：health / meta / 文档 / 统一响应头 / 裁剪后的 404。"""

from __future__ import annotations

import pytest


async def test_health(api):
    response = await api.client.get("/api/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["api_version"] == "1"
    assert set(body) == {"status", "version", "api_version", "now", "uptime"}
    assert isinstance(body["uptime"], float | int)


async def test_meta_shape(api):
    response = await api.client.get("/api/meta")
    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"app", "version", "api_version", "providers", "limits", "channels"}
    assert body["api_version"] == "1"
    assert body["limits"] == {"max_count": 500, "default_count": None}
    # v1.7 兼容加字段：根级 channels 为静态分区表（当前仅米游社透出），附带 provider / game 归属
    assert [item["provider"] for item in body["channels"]] == ["miyoushe"] * 5
    assert {
        (item["game"], item["id"], item["label"]) for item in body["channels"]
    } == {
        ("原神", 49, "COS"),
        ("崩坏3", 4, "同人图"),
        ("星穹铁道", 62, "COS"),
        ("大别野", 47, "COS"),
        ("绝区零", 65, "COS"),
    }

    providers = {item["id"]: item for item in body["providers"]}
    assert list(providers) == [
        "miyoushe",
        "skland",
        "kuro",
        "qq",
        "weibo",
        "bilibili",
        "hoyolab",
        "x",
    ]
    assert providers["miyoushe"]["name"] == "米游社"
    assert providers["skland"]["name"] == "森空岛"
    assert providers["kuro"]["name"] == "库街区"
    assert providers["qq"]["name"] == "QQ 频道"
    assert [game["id"] for game in providers["qq"]["games"]] == [
        "原神",
        "绝区零",
        "蔚蓝档案",
        "鸣潮",
    ]
    assert providers["weibo"]["name"] == "微博"
    assert providers["bilibili"]["name"] == "Bilibili"
    assert providers["hoyolab"]["name"] == "HoYoLAB"
    assert providers["x"]["name"] == "X (Twitter)"

    miyoushe_games = [game["id"] for game in providers["miyoushe"]["games"]]
    assert miyoushe_games == ["原神", "崩坏3", "星穹铁道", "大别野", "绝区零"]
    assert [game["id"] for game in providers["skland"]["games"]] == ["明日方舟", "终末地"]
    assert [game["id"] for game in providers["kuro"]["games"]] == ["鸣潮"]
    assert [game["id"] for game in providers["x"]["games"]] == [
        "原神",
        "绝区零",
        "星穹铁道",
        "鸣潮",
        "终末地",
        "白银之城",
        "异环",
        "蔚蓝档案",
        "明日方舟",
        "cosplay",
    ]

    # 微博复用 X 的分区定义（9 个游戏 + cosplay 综合）与来源顺序
    assert [game["id"] for game in providers["weibo"]["games"]] == [
        game["id"] for game in providers["x"]["games"]
    ]
    # Bilibili 专栏同样复用 X 的分区定义与来源顺序
    assert [game["id"] for game in providers["bilibili"]["games"]] == [
        game["id"] for game in providers["x"]["games"]
    ]
    assert [
        [source["id"] for source in game["sources"]]
        for game in providers["bilibili"]["games"]
    ] == [["hot", "latest", "search"] for _ in providers["bilibili"]["games"]]
    assert [
        [source["id"] for source in game["sources"]]
        for game in providers["weibo"]["games"]
    ] == [["hot", "latest", "search"] for _ in providers["weibo"]["games"]]

    genshin = providers["miyoushe"]["games"][0]
    assert genshin["name"] == "原神"
    assert "OP" in genshin["aliases"]
    # 游戏级 channels：只给有分区枚举的游戏（当前仅米游社 5 个游戏）
    assert genshin["channels"] == [{"id": 49, "label": "COS", "name": "COS"}]
    assert all("channels" in game for game in providers["miyoushe"]["games"])
    assert all(
        "channels" not in game
        for provider_id, provider in providers.items()
        if provider_id != "miyoushe"
        for game in provider["games"]
    )
    source_ids = [source["id"] for source in genshin["sources"]]
    assert source_ids == ["hot", "latest", "daily", "weekly", "monthly", "search"]
    assert all({"id", "label"} <= set(source) for source in genshin["sources"])

    # 2026-12-30：精品接口上游已下线，所有游戏均不再暴露 curated
    bh3 = providers["miyoushe"]["games"][1]
    assert "curated" not in [source["id"] for source in bh3["sources"]]
    # 森空岛 / 库街区 / X：热门 + 最新 + 搜索（hot 是默认来源，search 放最后）
    skland_sources = providers["skland"]["games"][0]["sources"]
    assert [source["id"] for source in skland_sources] == ["hot", "latest", "search"]
    assert [source["label"] for source in skland_sources] == ["热门", "最新", "搜索"]

    kuro_sources = providers["kuro"]["games"][0]["sources"]
    assert [source["id"] for source in kuro_sources] == ["hot", "latest", "search"]

    x_sources = providers["x"]["games"][-1]["sources"]
    assert [source["id"] for source in x_sources] == ["hot", "latest", "search"]
    assert [source["label"] for source in x_sources] == ["热门", "最新", "搜索"]
    # 10 个分区（9 个游戏 + cosplay 综合）都开放搜索
    assert all(
        "search" in [source["id"] for source in game["sources"]]
        for game in providers["x"]["games"]
    )


def test_meta_default_ttl_is_600_seconds():
    from cosgallery.config import Settings

    assert Settings().meta_ttl == 600


async def test_meta_cache_invalidates_when_catalog_changes(api, monkeypatch):
    first = await api.client.get("/api/meta")
    assert first.headers["X-Cache"] == "MISS"
    second = await api.client.get("/api/meta")
    assert second.headers["X-Cache"] == "HIT"

    original = api.ctx.meta_payload

    def changed_payload():
        payload = original()
        payload["providers"][-1]["games"].append(
            {
                "id": "测试新分区",
                "name": "测试新分区",
                "aliases": ["test-zone"],
                "sources": [{"id": "hot", "label": "热门"}],
            }
        )
        return payload

    monkeypatch.setattr(api.ctx, "meta_payload", changed_payload)
    third = await api.client.get("/api/meta")
    assert third.headers["X-Cache"] == "MISS"
    x_games = [game["id"] for game in third.json()["providers"][-1]["games"]]
    assert "测试新分区" in x_games
    fourth = await api.client.get("/api/meta")
    assert fourth.headers["X-Cache"] == "HIT"
    assert [game["id"] for game in fourth.json()["providers"][-1]["games"]] == x_games


async def test_standard_headers(api):
    response = await api.client.get("/api/health", headers={"X-Request-ID": "abc123"})
    assert response.headers["X-Request-ID"] == "abc123"
    assert response.headers["X-API-Version"] == "1"
    assert response.headers["X-Cache"] == "BYPASS"
    assert response.headers["X-Content-Type-Options"] == "nosniff"
    assert response.headers["Referrer-Policy"] == "no-referrer"
    assert "default-src 'none'" in response.headers["Content-Security-Policy"]
    assert response.headers["X-Frame-Options"] == "DENY"


async def test_openapi_and_docs(api):
    openapi = await api.client.get("/api/openapi.json")
    assert openapi.status_code == 200
    spec = openapi.json()
    paths = set(spec["paths"])
    assert {
        "/api/health",
        "/api/meta",
        "/api/feed",
        "/api/posts/{post_id}",
        "/api/image",
        "/api/download",
        "/api/video",
    } <= paths
    # 旧功能的接口不应再出现在规范里
    for legacy in ("/api/favorites", "/api/tasks", "/api/downloads", "/api/schedules", "/api/config"):
        assert legacy not in paths

    docs = await api.client.get("/api/docs.md")
    assert docs.status_code == 200
    assert docs.headers["content-type"].startswith("text/markdown")


@pytest.mark.parametrize(
    "path",
    [
        "/api/favorites",
        "/api/downloads",
        "/api/tasks",
        "/api/schedules",
        "/api/config",
        "/api/stats",
        "/media/anything.jpg",
    ],
)
async def test_removed_endpoints_are_404(api, path):
    response = await api.client.get(path)
    assert response.status_code == 404
    body = response.json()
    assert body["code"] == "not_found"
    assert body["request_id"]


async def test_cors_whitelist(api):
    allowed = await api.client.get(
        "/api/health", headers={"Origin": "http://localhost:5173"}
    )
    assert allowed.headers.get("access-control-allow-origin") == "http://localhost:5173"

    denied = await api.client.get("/api/health", headers={"Origin": "http://evil.example"})
    assert "access-control-allow-origin" not in denied.headers
