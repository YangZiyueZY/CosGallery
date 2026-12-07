"""对外 API 契约：错误码、请求追踪、CORS、可选鉴权、单条查询与帖子详情。

这些用例锁定「外部项目稳定接入」所需的形状：
- 统一错误体 {"detail", "code", "request_id"}，detail 文案与旧版一致；
- 每个响应都带 X-Request-ID / X-API-Version；
- /api/health、/api/version、文档始终免鉴权；开启 COS_API_TOKEN 后其余 /api 需令牌；
- 新增的 GET 单条接口与 /api/posts/{post_id} 的行为（404 / 400 / 502 映射）。
"""

from __future__ import annotations

import re

from conftest import make_post_detail

POST_ID_URL = "https://www.miyoushe.com/ys/article/1000"


# ---------------------------------------------------------------------------
# 基础响应约定
# ---------------------------------------------------------------------------
async def test_response_headers_request_id_and_version(api):
    response = await api.client.get("/api/health")
    assert response.status_code == 200
    assert re.fullmatch(r"[0-9a-f]{12}", response.headers["X-Request-ID"])
    assert response.headers["X-API-Version"] == "1"

    # 调用方自带 request id 时原样回显，便于双方对日志
    echo = await api.client.get("/api/health", headers={"X-Request-ID": "trace-abc"})
    assert echo.headers["X-Request-ID"] == "trace-abc"


async def test_error_body_shape_and_codes(api):
    bad = await api.client.get("/api/feed", params={"game": "崩坏2"})
    assert bad.status_code == 400
    body = bad.json()
    assert body["detail"] == "暂不支持该游戏：崩坏2"
    assert body["code"] == "bad_request"
    assert body["request_id"]

    missing = await api.client.get("/api/does-not-exist")
    assert missing.status_code == 404
    assert missing.json()["code"] == "not_found"

    invalid = await api.client.get("/api/feed", params={"count": "abc"})
    assert invalid.status_code == 422
    assert invalid.json()["code"] == "validation_error"

    api.upstream.feed_status = 500
    upstream = await api.client.get("/api/feed")
    assert upstream.status_code == 502
    assert upstream.json()["code"] == "upstream_error"


async def test_version_and_meta_expose_api_version(api):
    version = (await api.client.get("/api/version")).json()
    assert version["api_version"] == "1"
    assert version["version"] == "1.0.0"

    meta = (await api.client.get("/api/meta")).json()
    assert meta["api_version"] == "1"
    assert meta["auth_required"] is False
    assert meta["post_url"]["template"].startswith("https://www.miyoushe.com/")
    assert meta["post_url"]["slugs"]["原神"] == "ys"


async def test_openapi_document_available(api):
    response = await api.client.get("/openapi.json")
    assert response.status_code == 200
    spec = response.json()
    assert spec["info"]["title"].endswith("API")
    paths = spec["paths"]
    for path in (
        "/api/health",
        "/api/version",
        "/api/meta",
        "/api/feed",
        "/api/posts/{post_id}",
        "/api/favorites",
        "/api/favorites/{favorite_id}",
        "/api/image",
        "/api/download",
        "/api/downloads",
        "/api/downloads/{download_id}",
        "/api/schedules",
        "/api/schedules/{schedule_id}",
        "/api/config",
        "/api/stats",
        "/media/{rel_path}",
    ):
        assert path in paths, path


async def test_docs_endpoints_available(api):
    """离线可用的文档入口：/api/openapi.json 与 /api/docs.md。"""

    spec = await api.client.get("/api/openapi.json")
    assert spec.status_code == 200
    assert "/api/posts/{post_id}" in spec.json()["paths"]

    markdown = await api.client.get("/api/docs.md")
    assert markdown.status_code == 200
    assert markdown.headers["content-type"].startswith("text/markdown")
    assert "## 1. 概览" in markdown.text


def test_offline_reference_page_exists():
    """前端零构建目录里带一个自托管 API 参考页（不依赖 CDN）。"""

    from pathlib import Path

    page = Path(__file__).resolve().parents[1] / "web" / "api.html"
    text = page.read_text(encoding="utf-8")
    assert "/openapi.json" in text and "/api/docs.md" in text


async def test_cors_preflight_allowed(api):
    response = await api.client.options(
        "/api/feed",
        headers={
            "Origin": "https://example.com",
            "Access-Control-Request-Method": "GET",
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] in {"*", "https://example.com"}


# ---------------------------------------------------------------------------
# 可选鉴权（COS_API_TOKEN）
# ---------------------------------------------------------------------------
async def test_auth_token_protects_api_but_not_health(api_factory):
    env = await api_factory(api_token="s3cr3t")

    assert (await env.client.get("/api/health")).status_code == 200
    assert (await env.client.get("/api/version")).status_code == 200

    denied = await env.client.get("/api/favorites")
    assert denied.status_code == 401
    assert denied.json()["code"] == "unauthorized"
    assert denied.headers["WWW-Authenticate"] == "Bearer"
    # 鉴权拒绝也要带追踪信息，便于对日志
    assert denied.json()["request_id"] == denied.headers["X-Request-ID"]
    assert denied.headers["X-API-Version"] == "1"

    bearer = await env.client.get(
        "/api/favorites", headers={"Authorization": "Bearer s3cr3t"}
    )
    assert bearer.status_code == 200

    api_key = await env.client.get("/api/favorites", headers={"X-API-Key": "s3cr3t"})
    assert api_key.status_code == 200

    wrong = await env.client.get(
        "/api/favorites", headers={"Authorization": "Bearer nope"}
    )
    assert wrong.status_code == 401


# ---------------------------------------------------------------------------
# 单帖详情
# ---------------------------------------------------------------------------
async def test_post_detail_normalized(api):
    response = await api.client.get("/api/posts/1000")
    assert response.status_code == 200
    body = response.json()
    assert body["post_id"] == "1000"
    assert body["post_url"] == POST_ID_URL
    assert body["game"] == "原神"
    assert body["forum_id"] == 49
    assert body["forum_name"] == "COS"
    assert body["title"] == "Cos 作品 hot-0"
    assert body["author"] == "作者hot0"
    assert body["author_uid"] == "297722976"
    assert body["created_at"] == 1796000000
    assert body["content"] == "正文描述"
    assert len(body["images"]) == 2
    assert body["image_details"][0]["width"] == 1834
    assert body["image_details"][0]["size"] == 4963136
    assert body["topics"] == [{"id": 324, "name": "米游姬低成本COS"}]
    assert body["stats"]["views"] == 231674
    assert body["stats"]["likes"] == 20226
    assert body["deleted"] is False
    assert body["cached"] is False

    # 第二次命中服务端缓存；refresh=1 强制回源
    cached = (await api.client.get("/api/posts/1000")).json()
    assert cached["cached"] is True
    calls = len(api.upstream.feed_requests)
    await api.client.get("/api/posts/1000", params={"refresh": 1})
    assert len(api.upstream.feed_requests) == calls + 1


async def test_post_detail_missing_is_404(api):
    api.upstream.post_detail = None
    response = await api.client.get("/api/posts/00000000")
    assert response.status_code == 404
    assert response.json()["detail"] == "帖子不存在或已删除"
    assert response.json()["code"] == "not_found"


async def test_post_detail_requires_numeric_id(api):
    response = await api.client.get("/api/posts/abc")
    assert response.status_code == 400
    assert response.json()["code"] == "bad_request"


# ---------------------------------------------------------------------------
# 分页与单条查询
# ---------------------------------------------------------------------------
async def test_favorites_pagination_and_single(api):
    urls = [
        "https://upload-bbs.miyoushe.com/upload/page/one.jpg",
        "https://upload-bbs.miyoushe.com/upload/page/two.jpg",
        "https://upload-bbs.miyoushe.com/upload/page/three.jpg",
    ]
    for index, url in enumerate(urls):
        created = await api.client.post(
            "/api/favorites",
            json={"image_url": url, "post_id": "1000", "game": "原神", "kind": "热门"},
        )
        assert created.status_code == 201
        if index == 0:
            first_id = created.json()["id"]

    page1 = (await api.client.get("/api/favorites", params={"limit": 2})).json()
    assert page1["total"] == 3
    assert len(page1["items"]) == 2
    assert page1["limit"] == 2
    assert page1["has_more"] is True

    page2 = (
        await api.client.get("/api/favorites", params={"limit": 2, "offset": 2})
    ).json()
    assert len(page2["items"]) == 1
    assert page2["has_more"] is False

    # 省略 limit 时保持旧语义：返回全部
    everything = (await api.client.get("/api/favorites")).json()
    assert everything["limit"] is None
    assert len(everything["items"]) == 3

    single = await api.client.get(f"/api/favorites/{first_id}")
    assert single.status_code == 200
    assert single.json()["post_url"] == POST_ID_URL

    gone = await api.client.get("/api/favorites/9999")
    assert gone.status_code == 404
    assert gone.json()["code"] == "not_found"


async def test_download_archive_single(api):
    created = await api.client.post(
        "/api/download",
        json={
            "image_url": "https://upload-bbs.miyoushe.com/upload/single/one.jpg",
            "game": "原神",
            "kind": "热门",
            "post_id": "1000",
        },
    )
    assert created.status_code == 202
    await api.wait_task(created.json()["task_id"])

    listing = (await api.client.get("/api/downloads")).json()
    item = listing["items"][0]
    assert item["post_url"] == POST_ID_URL

    single = await api.client.get(f"/api/downloads/{item['id']}")
    assert single.status_code == 200
    assert single.json()["image_url"] == item["image_url"]

    missing = await api.client.get("/api/downloads/9999")
    assert missing.status_code == 404
    assert missing.json()["code"] == "not_found"


async def test_schedule_single(api):
    created = await api.client.post(
        "/api/schedules",
        json={"game": "原神", "kind": "热门", "time": "09:30", "count": 4, "download": False},
    )
    assert created.status_code == 201
    schedule_id = created.json()["id"]

    single = await api.client.get(f"/api/schedules/{schedule_id}")
    assert single.status_code == 200
    assert single.json()["time"] == "09:30"

    missing = await api.client.get("/api/schedules/9999")
    assert missing.status_code == 404
    assert missing.json()["code"] == "not_found"


async def test_media_missing_returns_structured_404(api):
    response = await api.client.get("/media/原神/热门/nope.jpg")
    assert response.status_code == 404
    body = response.json()
    assert body["detail"] == "文件不存在"
    assert body["code"] == "not_found"
