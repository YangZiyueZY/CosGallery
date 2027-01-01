"""契约 v1.3 共享向量与参数归一化测试（读取 docs/contract-cases.json）。"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from cosgallery.utils import sha256_key

VECTORS_PATH = Path(__file__).resolve().parents[2] / "docs" / "contract-cases.json"


def _vectors() -> dict:
    return json.loads(VECTORS_PATH.read_text(encoding="utf-8"))


def test_cache_key_vectors_match_shared_contract():
    data = _vectors()
    assert len(data["cache_key_vectors"]) == 7
    for vector in data["cache_key_vectors"]:
        assert sha256_key(*vector["parts"]) == vector["sha256"]


def test_cache_key_pipe_collision_resistant():
    parts_a = ["v2", "feed", "kuro", "search", "鸣潮", "foo|bar", "baz", "[]"]
    parts_b = ["v2", "feed", "kuro", "search", "鸣潮", "foo", "bar|baz", "[]"]
    assert sha256_key(*parts_a) != sha256_key(*parts_b)
    assert sha256_key("foo|bar", "baz") != sha256_key("foo", "bar|baz")


async def test_provider_and_source_and_keyword_normalization(api):
    resp = await api.client.get(
        "/api/feed", params={"provider": " MIYOUSHE ", "game": "原神", "keyword": "  ignored  "}
    )
    assert resp.status_code == 200
    assert resp.json()["provider"] == "miyoushe"
    assert resp.json()["keyword"] == ""
    assert resp.json()["source"] == "hot"

    # HoYoLAB 默认 source 取 sources[0] = topic
    hoyo = await api.client.get("/api/feed", params={"provider": "HOYOLAB"})
    assert hoyo.status_code == 200
    assert hoyo.json()["source"] == "topic"

    # 显式非法 source -> 400
    bad_source = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "source": "nope"}
    )
    assert bad_source.status_code == 400


@pytest.mark.parametrize("value", ["true", "2", "-1", "yes"])
async def test_refresh_invalid_values_are_400(api, value):
    resp = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "refresh": value}
    )
    assert resp.status_code == 400
    assert resp.json()["code"] == "bad_request"
    post = await api.client.get(
        "/api/posts/123", params={"provider": "miyoushe", "refresh": value}
    )
    assert post.status_code == 400


@pytest.mark.parametrize("post_id", ["abc", "１２３", "原神", "12a", " 12 "])
async def test_numeric_post_ids_rejected(api, post_id):
    for provider in ("miyoushe", "kuro", "hoyolab", "weibo", "bilibili", "x"):
        resp = await api.client.get(f"/api/posts/{post_id}", params={"provider": provider})
        assert resp.status_code == 400, (provider, post_id)
    assert api.upstream.x_requests == [] or all(
        "/api/tweet/" not in r.url.path for r in api.upstream.x_requests
    )


async def test_skland_post_id_rule(api):
    assert (await api.client.get("/api/posts/abc_1-2", params={"provider": "skland"})).status_code == 200
    assert (await api.client.get("/api/posts/中文", params={"provider": "skland"})).status_code == 400
    assert (await api.client.get("/api/posts/" + "a" * 65, params={"provider": "skland"})).status_code == 400


@pytest.mark.parametrize(
    "provider,cursor",
    [
        ("kuro", "abc"),
        ("kuro", "0"),
        ("kuro", "-2"),
        ("hoyolab", "bogus"),
        ("hoyolab", "1.5"),
        ("miyoushe", "abc"),
        ("skland", "bad token with space"),
        ("bilibili", "abc"),
        ("bilibili", "0|1"),
        ("bilibili", "1|0"),
    ],
)
async def test_invalid_cursors_return_400_not_502(api, provider, cursor):
    resp = await api.client.get(
        "/api/feed", params={"provider": provider, "cursor": cursor}
    )
    assert resp.status_code == 400
    assert resp.json()["code"] == "bad_request"
    assert api.upstream.miyoushe_requests == []


async def test_invalid_x_cursor_returns_400(api):
    for cursor in ["9|x", "-1|abc", "|abc"]:
        resp = await api.client.get(
            "/api/feed", params={"provider": "x", "source": "hot", "cursor": cursor}
        )
        assert resp.status_code == 400
        assert resp.json()["code"] == "bad_request"
    assert api.upstream.x_requests == []


@pytest.mark.parametrize("token", ["null", "NULL", "None", "undefined", "  "])
async def test_cursor_null_tokens_normalize_to_none(api, token):
    resp = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "cursor": f" {token} "}
    )
    assert resp.status_code == 200
    assert resp.json()["cursor"] is None


async def test_game_id_echo_and_keyword_max(api):
    # X 的 game.name == game.id == 'cosplay'；用 skland 终末地等验证 id 字段存在
    r = await api.client.get("/api/feed", params={"provider": "x", "game": "原神"})
    assert r.json()["game"] == "原神"
    long_kw = await api.client.get(
        "/api/feed",
        params={"provider": "miyoushe", "source": "search", "keyword": "a" * 101},
    )
    assert long_kw.status_code == 400
    ok_kw = await api.client.get(
        "/api/feed",
        params={"provider": "miyoushe", "source": "search", "keyword": " " + "a" * 100 + " "},
    )
    assert ok_kw.status_code == 200
    assert ok_kw.json()["keyword"] == "a" * 100


async def test_count_out_of_range_and_openapi_paths(api):
    for c in (-1, 501):
        r = await api.client.get("/api/feed", params={"count": c})
        assert r.status_code == 400
    spec = (await api.client.get("/api/openapi.json")).json()
    assert len(spec["paths"]) == 9
    params = {p["name"]: p for p in spec["paths"]["/api/feed"]["get"]["parameters"]}
    assert params["count"]["schema"]["minimum"] == 0
    assert params["count"]["schema"]["maximum"] == 500
