"""SPEC 8.6（v2）：/api/image 图片流式代理——白名单、不落盘、上游失败 502、Content-Type 透传。

v2 起图片展示默认直连源站，本接口仅作被墙/防盗链兜底：纯字节流式透传，绝不写磁盘。
"""

from __future__ import annotations

import asyncio

import httpx

from conftest import LARGE_IMAGE_BYTES

ALLOWED = "https://upload-bbs.miyoushe.com/upload/proxy/one.jpg"
BAD_URLS = [
    "http://upload-bbs.miyoushe.com/upload/proxy/one.jpg",  # 非 https
    "https://example.com/upload/proxy/one.jpg",
    "https://upload-bbs.miyoushe.com.evil.com/a.jpg",
    "https://evilmiyoushe.com/a.jpg",
    "https://upload-bbs.mihoyo.com@evil.com/a.jpg",
    "",
    "ftp://upload-bbs.miyoushe.com/a.jpg",
]


async def test_image_whitelist_rejections(api):
    for url in BAD_URLS:
        response = await api.client.get("/api/image", params={"url": url})
        assert response.status_code == 400, (url, response.status_code, response.text)
        assert response.json()["detail"] == "不支持的图片地址"
    assert api.upstream.image_count == 0


async def test_image_whitelisted_hosts(api):
    for url in (
        "https://upload-bbs.miyoushe.com/a.jpg",
        "https://upload-bbs.mihoyo.com/b.jpg",
        "https://bbs.miyoushe.com/c.jpg",
        "https://upload-bbs.mihoyo.com/d.jpg",
    ):
        response = await api.client.get("/api/image", params={"url": url})
        assert response.status_code == 200, (url, response.text)
    assert api.upstream.image_count == 4


async def test_image_streams_bytes_with_headers(api):
    response = await api.client.get("/api/image", params={"url": ALLOWED})
    assert response.status_code == 200
    assert response.content == api.upstream.image_bytes
    # Content-Type 透传上游
    assert response.headers["content-type"] == "image/jpeg"
    # 不缓存（避免「下载到本地」的误解）
    assert response.headers["cache-control"] == "no-store"
    assert "max-age" not in response.headers["cache-control"]
    # 上游给出 Content-Length 时透传
    assert response.headers["content-length"] == str(len(api.upstream.image_bytes))
    assert api.upstream.image_count == 1


async def test_image_is_never_cached_on_disk(api):
    """第二次请求同一 URL 仍会打上游，且临时目录内没有任何新增文件。"""

    before = api.snapshot()
    first = await api.client.get("/api/image", params={"url": ALLOWED})
    second = await api.client.get("/api/image", params={"url": ALLOWED})
    after = api.snapshot()

    assert first.status_code == second.status_code == 200
    assert first.content == second.content == api.upstream.image_bytes
    # 无磁盘缓存：两次都访问上游
    assert api.upstream.image_count == 2
    # 临时目录（data/、data/downloads/）没有任何新增文件
    assert after == before
    assert api.image_files() == []
    assert not (api.tmp_path / "data" / "cache").exists()


async def test_image_content_type_passthrough(api):
    api.upstream.image_content_type = "image/png"
    url = "https://upload-bbs.miyoushe.com/upload/proxy/pic.PNG"
    response = await api.client.get("/api/image", params={"url": url})
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"
    assert api.image_files() == []


async def test_image_service_streams_in_chunks(api):
    """服务层：大图按 64 KiB 分块读取（流式），且不落盘。"""

    api.upstream.image_bytes = LARGE_IMAGE_BYTES
    before = api.snapshot()

    stream = await api.ctx.images.open(ALLOWED)
    try:
        assert stream.content_type == "image/jpeg"
        assert stream.content_length == len(LARGE_IMAGE_BYTES)
        chunks = [chunk async for chunk in stream.iter_bytes()]
    finally:
        await stream.aclose()

    assert sum(len(chunk) for chunk in chunks) == len(LARGE_IMAGE_BYTES)
    assert len(chunks) > 1, f"应分块读取，实际 {len(chunks)} 块"
    assert max(len(chunk) for chunk in chunks) <= 64 * 1024
    assert api.snapshot() == before
    assert api.image_files() == []


async def test_image_http_stream_large_body(api):
    """HTTP 层：大图完整透传，且响应结束后没有残留进行中的流。"""

    api.upstream.image_bytes = LARGE_IMAGE_BYTES
    response = await api.client.get("/api/image", params={"url": ALLOWED})
    assert response.status_code == 200
    assert response.content == LARGE_IMAGE_BYTES
    await asyncio.sleep(0.05)
    assert api.ctx.images.inflight == 0
    assert api.image_files() == []


async def test_image_upstream_failure_is_502(api):
    api.upstream.image_status = 500
    before = api.snapshot()
    response = await api.client.get("/api/image", params={"url": ALLOWED})
    assert response.status_code == 502
    assert response.json()["detail"] == "图片拉取失败，请稍后重试"
    # 失败不留任何半成品
    assert api.snapshot() == before
    assert api.image_files() == []

    # 上游恢复后重试成功
    api.upstream.image_status = 200
    retry = await api.client.get("/api/image", params={"url": ALLOWED})
    assert retry.status_code == 200
    assert retry.content == api.upstream.image_bytes


async def test_image_selected_url_failure(api):
    broken = "https://upload-bbs.miyoushe.com/upload/proxy/broken.jpg"
    api.upstream.fail_urls = {broken}
    response = await api.client.get("/api/image", params={"url": broken})
    assert response.status_code == 502
    assert response.json()["detail"] == "图片拉取失败，请稍后重试"


async def test_image_concurrent_single_flight(api):
    """同一 URL 并发请求只打一次上游（进行中的流共享）。"""

    api.upstream.image_delay = 0.1
    responses = await asyncio.gather(
        *[api.client.get("/api/image", params={"url": ALLOWED}) for _ in range(5)]
    )
    assert all(response.status_code == 200 for response in responses)
    assert all(response.content == api.upstream.image_bytes for response in responses)
    assert api.upstream.image_count == 1


async def test_image_timeout_maps_to_502(api):
    """上游抛 httpx 异常 -> 502 中文 detail（不泄露堆栈）。"""

    async def failing_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("timed out", request=request)

    # 用公开的 reconfigure(transport=...) 热切换到故障 transport
    await api.ctx.client.reconfigure(
        api.ctx.settings, transport=httpx.MockTransport(failing_handler)
    )
    response = await api.client.get("/api/image", params={"url": ALLOWED})
    assert response.status_code == 502
    assert response.json()["detail"] == "图片拉取失败，请稍后重试"
