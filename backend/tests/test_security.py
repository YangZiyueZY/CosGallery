"""安全：图片 SSRF 白名单、重定向拒绝、下载 attachment 与体积上限。"""

from __future__ import annotations

import pytest
from conftest import IMAGE_BYTES

from cosgallery.security import validate_image_url

GOOD = "https://upload-bbs.miyoushe.com/upload/2026/12/07/a.jpg"
SKLAND = "https://bbs.hycdn.cn/image/common/a.webp"
KURO = "https://prod-alicdn-community.kurobbs.com/forum/a.jpg"


# ---------------------------------------------------------------------------
# 单元：validate_image_url
# ---------------------------------------------------------------------------
def test_allows_whitelisted_hosts():
    assert validate_image_url(GOOD) == GOOD
    assert validate_image_url(SKLAND) == SKLAND
    assert validate_image_url(KURO) == KURO
    assert validate_image_url("https://sub.miyoushe.com/a.jpg") == "https://sub.miyoushe.com/a.jpg"
    assert validate_image_url(GOOD, "miyoushe") == GOOD


@pytest.mark.parametrize(
    "url",
    [
        "",
        None,
        "http://upload-bbs.miyoushe.com/a.jpg",
        "ftp://upload-bbs.miyoushe.com/a.jpg",
        "https://evil.example/a.jpg",
        "https://miyoushe.com.evil.example/a.jpg",
        "https://upload-bbs.miyoushe.com.evil.example/a.jpg",
        "https://upload-bbs.miyoushe.com:8443/a.jpg",
        "https://upload-bbs.miyoushe.com:22/a.jpg",
        "https://user:pass@upload-bbs.miyoushe.com/a.jpg",
        "https://upload-bbs.miyoushe.com@evil.example/a.jpg",
        "https://upload-bbs.miyoushe.com\\@evil.example/a.jpg",
        "https://upload-bbs.miyoushe.com/a b.jpg",
        "https://upload-bbs.miyoushe.com/" + "a" * 3000,
        "https://127.0.0.1/a.jpg",
        "javascript:alert(1)",
    ],
)
def test_rejects_unsafe_urls(url):
    with pytest.raises(ValueError):
        validate_image_url(url)


def test_provider_group_isolation():
    with pytest.raises(ValueError):
        validate_image_url(SKLAND, "miyoushe")
    with pytest.raises(ValueError):
        validate_image_url(GOOD, "kuro")
    with pytest.raises(ValueError):
        validate_image_url(GOOD, "unknown-provider")


# ---------------------------------------------------------------------------
# 路由：/api/image
# ---------------------------------------------------------------------------
async def test_image_proxy_redirects_by_default(api):
    response = await api.client.get("/api/image", params={"url": GOOD}, follow_redirects=False)
    assert response.status_code == 302
    assert response.headers["location"] == GOOD
    assert response.headers["cache-control"] == "public, max-age=86400"
    assert response.headers["referrer-policy"] == "no-referrer"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["X-Cache"] == "BYPASS"
    # 302 模式不请求上游，节省服务端流量
    assert not api.upstream.image_requests


async def test_image_proxy_streams_bytes(api):
    response = await api.client.get("/api/image", params={"url": GOOD, "stream": "1"})
    assert response.status_code == 200
    assert response.content == IMAGE_BYTES
    assert response.headers["content-type"] == "image/jpeg"
    assert response.headers["cache-control"] == "public, max-age=86400"
    assert response.headers["X-Cache"] == "BYPASS"


async def test_image_proxy_rejects_non_whitelisted(api):
    response = await api.client.get("/api/image", params={"url": "https://evil.example/a.jpg"})
    assert response.status_code == 400
    body = response.json()
    assert body["code"] == "bad_request"
    assert not api.upstream.image_requests


async def test_image_proxy_provider_group(api):
    response = await api.client.get("/api/image", params={"url": SKLAND, "provider": "miyoushe"})
    assert response.status_code == 400
    ok = await api.client.get("/api/image", params={"url": SKLAND, "provider": "skland"})
    assert ok.status_code == 302
    assert ok.headers["location"] == SKLAND


async def test_image_proxy_does_not_follow_redirects(api, fake_upstream):
    fake_upstream.image_redirect = True
    response = await api.client.get("/api/image", params={"url": GOOD, "stream": "1"})
    assert response.status_code == 502
    assert response.json()["code"] == "upstream_error"
    assert len(fake_upstream.image_requests) == 1
    assert all(request.url.host != "127.0.0.1" for request in fake_upstream.image_requests)


async def test_image_proxy_rejects_non_image_content(api, fake_upstream):
    fake_upstream.image_content_type = "text/html"
    response = await api.client.get("/api/image", params={"url": GOOD, "stream": "1"})
    assert response.status_code == 502
    assert response.json()["code"] == "upstream_error"


async def test_image_proxy_upstream_error(api, fake_upstream):
    fake_upstream.image_status = 500
    response = await api.client.get("/api/image", params={"url": GOOD, "stream": "1"})
    assert response.status_code == 502
    assert response.json()["code"] == "upstream_error"


# ---------------------------------------------------------------------------
# 路由：/api/download
# ---------------------------------------------------------------------------
async def test_download_is_attachment(api, fake_upstream):
    fake_upstream.image_bytes = IMAGE_BYTES
    response = await api.client.get("/api/download", params={"url": SKLAND})
    assert response.status_code == 200
    assert response.content == IMAGE_BYTES
    assert response.headers["content-disposition"].startswith("attachment;")
    assert "a.webp" in response.headers["content-disposition"]
    assert "content-length" not in response.headers  # 契约 §4.6 不转发上游 Content-Length


async def test_download_rejects_bad_url(api):
    response = await api.client.get("/api/download", params={"url": "https://evil.example/a.jpg"})
    assert response.status_code == 400
    assert response.json()["code"] == "bad_request"


async def test_download_size_limit_by_body(api_factory, fake_upstream):
    fake_upstream.image_bytes = b"x" * 4096
    api = await api_factory(download_max_bytes=1024)
    response = await api.client.get("/api/download", params={"url": GOOD})
    assert response.status_code == 502
    assert response.json()["code"] == "upstream_error"


async def test_download_size_limit_by_declared_length(api_factory, fake_upstream):
    fake_upstream.image_bytes = b"x" * 16
    fake_upstream.image_content_length = str(64 * 1024 * 1024)
    api = await api_factory(download_max_bytes=1024)
    response = await api.client.get("/api/download", params={"url": GOOD})
    assert response.status_code == 502
    assert response.json()["code"] == "upstream_error"
