"""pytest 公共 fixture：完全隔离（tmp_path）+ 假上游（httpx.MockTransport）。

SPEC v2 设计要点（第 3、8 节）：
- 每个用例用独立的 tmp_path 构造 Settings(base_dir=tmp_path)，
  create_app(settings=...) 只读写该临时目录，绝不污染仓库内 data/。
- 上游米游社接口与图片 CDN 全部由 FakeUpstream 通过 httpx.MockTransport 应答，
  通过 monkeypatch cosgallery.services.HoyoClient 注入，测试进程不产生任何外网连接。
- proxy 在测试里显式置空，避免万一有直连请求时误走真实代理。
- v2 不再有 max_images / cache_dir：Settings 里没有这两个字段，
  图片展示走「源站直连 / 流式代理」，任何路径都不得写图片文件（用 disk_snapshot 断言）。
"""

from __future__ import annotations

import asyncio
import base64
import sys
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx
import pytest
import pytest_asyncio

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from cosgallery import services as services_module  # noqa: E402
from cosgallery.config import Settings  # noqa: E402
from cosgallery.services import AppContext  # noqa: E402

#: 上游帖子列表前缀（与 cosgallery.constants.API_BASE 一致）
API_BASE = "https://bbs-api.mihoyo.com/post/wapi/"

#: 假图片字节（1x1 PNG，仅用于验证字节透传与落盘，不校验图片内容）
IMAGE_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)

#: 大图片字节（300 KiB，> 64 KiB 分块，用于验证流式分块读取）
LARGE_IMAGE_BYTES = bytes(range(256)) * 1200

#: 图片扩展名（磁盘落盘检查只关心这些）
IMAGE_SUFFIXES = frozenset({".jpg", ".jpeg", ".png", ".webp", ".gif", ".part"})


def make_image_url(tag: str, index: int, sub: int = 0, ext: str = "jpg") -> str:
    """构造一条假图片 CDN 地址（主机在白名单内）。"""

    return f"https://upload-bbs.miyoushe.com/upload/{tag}/{index:03d}-{sub:02d}.{ext}"


def make_posts(
    count: int = 6,
    *,
    tag: str = "hot",
    images_per_post: int = 2,
    ext: str = "jpg",
    start_index: int = 0,
) -> list[dict[str, Any]]:
    """生成上游风格的 [{"post": {...}, "user": {...}}, ...] 列表。"""

    posts: list[dict[str, Any]] = []
    for i in range(start_index, start_index + count):
        urls = [make_image_url(tag, i, j, ext) for j in range(images_per_post)]
        posts.append(
            {
                "post": {
                    "post_id": 1000 + i,
                    "subject": f"Cos 作品 {tag}-{i}",
                    "images": urls,
                    "cover": urls[0] if urls else "",
                    "created_at": 1796000000 + i,
                },
                "user": {"nickname": f"作者{tag}{i}"},
            }
        )
    return posts


def make_post_detail(
    post_id: str = "1000",
    *,
    forum_id: int = 49,
    images: list[str] | None = None,
    game_id: int = 2,
) -> dict[str, Any]:
    """生成上游 getPostFull 的 data.post 结构（帖子详情接口用）。"""

    urls = images if images is not None else [make_image_url("hot", 0, 0), make_image_url("hot", 0, 1)]
    return {
        "post": {
            "post": {
                "post_id": post_id,
                "f_forum_id": forum_id,
                "game_id": game_id,
                "subject": "Cos 作品 hot-0",
                "content": '{"describe":"正文描述"}',
                "images": urls,
                "cover": urls[0] if urls else "",
                "created_at": 1796000000,
                "is_deleted": 0,
            },
            "forum": {"id": forum_id, "name": "COS", "game_id": game_id},
            "user": {"nickname": "作者hot0", "uid": "297722976"},
            "stat": {
                "view_num": 231674,
                "like_num": 20226,
                "reply_num": 865,
                "bookmark_num": 3629,
                "share_num": 600,
            },
            "topics": [{"id": 324, "name": "米游姬低成本COS"}],
            "image_list": [
                {"url": url, "width": 1834, "height": 3260, "size": "4963136", "format": "jpg"}
                for url in urls
            ],
        }
    }


def disk_snapshot(root: Path) -> dict[str, int]:
    """目录内全部文件的 {相对路径: 字节数}，用于断言「没有新增落盘文件」。"""

    snapshot: dict[str, int] = {}
    if not root.exists():
        return snapshot
    for path in sorted(root.rglob("*")):
        try:
            if path.is_file():
                snapshot[str(path.relative_to(root))] = path.stat().st_size
        except OSError:  # pragma: no cover - 并发删除
            continue
    return snapshot


def image_files(root: Path) -> list[Path]:
    """目录内所有图片/临时分片文件（用于断言图片不落盘）。"""

    if not root.exists():
        return []
    return [
        path
        for path in sorted(root.rglob("*"))
        if path.is_file() and path.suffix.lower() in IMAGE_SUFFIXES
    ]


@dataclass
class FakeUpstream:
    """可编程的假米游社上游（帖子列表 + 图片字节）。"""

    items: list[dict[str, Any]] = field(default_factory=lambda: make_posts(6))
    search_items: list[dict[str, Any]] = field(default_factory=lambda: make_posts(3, tag="search"))
    #: feed 层故障开关
    feed_status: int = 200
    feed_retcode: int = 0
    #: 图片层故障开关
    image_status: int = 200
    image_delay: float = 0.0
    image_bytes: bytes = IMAGE_BYTES
    image_content_type: str = "image/jpeg"
    fail_urls: set[str] = field(default_factory=set)
    #: 单帖详情：None 表示上游返回 retcode 1102（post not exist）
    post_detail: dict[str, Any] | None = field(default_factory=make_post_detail)
    post_missing_retcode: int = 1102
    #: 观测数据
    feed_requests: list[httpx.Request] = field(default_factory=list)
    image_requests: list[httpx.Request] = field(default_factory=list)

    # ---- 观测辅助 -------------------------------------------------------
    @property
    def feed_paths(self) -> list[str]:
        return [request.url.path.rsplit("/", 1)[-1] for request in self.feed_requests]

    @property
    def feed_count(self) -> int:
        return len(self.feed_requests)

    @property
    def image_count(self) -> int:
        return len(self.image_requests)

    def last_feed_query(self) -> httpx.QueryParams:
        assert self.feed_requests, "没有收到任何 feed 请求"
        return self.feed_requests[-1].url.params

    # ---- MockTransport handler ------------------------------------------
    async def handler(self, request: httpx.Request) -> httpx.Response:
        host = request.url.host
        if host == "bbs-api.mihoyo.com":
            self.feed_requests.append(request)
            path = request.url.path.rsplit("/", 1)[-1]
            if self.feed_status != 200:
                return httpx.Response(self.feed_status, text="upstream failure")
            if path == "forumGoodPostFullList":
                # 精品接口上游固定 404（SPEC 第 4 节）
                return httpx.Response(404, text="not found")
            if path == "getPostFull":
                if self.post_detail is None:
                    return httpx.Response(
                        200,
                        json={
                            "retcode": self.post_missing_retcode,
                            "message": "post not exist",
                            "data": None,
                        },
                    )
                return httpx.Response(
                    200,
                    json={"retcode": 0, "message": "OK", "data": self.post_detail},
                )
            if self.feed_retcode != 0:
                return httpx.Response(
                    200, json={"retcode": self.feed_retcode, "message": "boom", "data": {}}
                )
            if path == "searchPosts":
                return httpx.Response(
                    200,
                    json={"retcode": 0, "message": "OK", "data": {"posts": self.search_items}},
                )
            return httpx.Response(
                200,
                json={"retcode": 0, "message": "OK", "data": {"list": self.items}},
            )

        # 图片 CDN（upload-bbs.*.miyoushe.com 等）
        self.image_requests.append(request)
        if self.image_delay:
            await asyncio.sleep(self.image_delay)
        if str(request.url) in self.fail_urls:
            return httpx.Response(500, content=b"image boom")
        if self.image_status != 200:
            return httpx.Response(self.image_status, content=b"image boom")
        return httpx.Response(
            200,
            content=self.image_bytes,
            headers={"content-type": self.image_content_type},
        )


@dataclass
class ApiBundle:
    """一个用例的隔离环境：ASGI 客户端 + Settings/上下文 + 假上游。"""

    client: httpx.AsyncClient
    app: Any
    settings: Settings
    upstream: FakeUpstream
    tmp_path: Path

    @property
    def ctx(self) -> AppContext:
        return self.app.state.ctx

    @property
    def current_settings(self) -> Settings:
        """当前生效的 Settings（PUT /api/config 后会换成新对象）。"""

        return self.ctx.settings

    def snapshot(self) -> dict[str, int]:
        return disk_snapshot(self.tmp_path)

    def image_files(self) -> list[Path]:
        return image_files(self.tmp_path)

    async def wait_task(
        self, task_id: str, *, timeout: float = 5.0, interval: float = 0.02
    ) -> dict[str, Any]:
        """轮询 /api/tasks/{id} 直到 done/error。"""

        deadline = time.monotonic() + timeout
        last: dict[str, Any] | None = None
        while time.monotonic() < deadline:
            response = await self.client.get(f"/api/tasks/{task_id}")
            assert response.status_code == 200, response.text
            last = response.json()
            if last["status"] in {"done", "error"}:
                return last
            await asyncio.sleep(interval)
        raise AssertionError(f"下载任务 {task_id} 未在 {timeout}s 内结束：{last}")


#: 构造隔离 Settings 的公共默认值（v2：无 max_images / cache_dir）
BASE_SETTINGS: dict[str, Any] = {
    "proxy": "",
    "timeout": 5.0,
    "cache_ttl": 600,
    "concurrency": 4,
    "image_mode": "direct",
    "download_dir": "data/downloads",
}


def make_settings(base_dir: Path, **overrides: Any) -> Settings:
    kwargs = dict(BASE_SETTINGS)
    kwargs.update(overrides)
    return Settings(base_dir=base_dir, **kwargs)


@pytest.fixture
def fake_upstream() -> FakeUpstream:
    return FakeUpstream()


@pytest_asyncio.fixture
async def api(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_upstream: FakeUpstream
) -> AsyncIterator[ApiBundle]:
    """隔离的应用实例：临时 base_dir + 假上游 transport。"""

    settings = make_settings(tmp_path)
    transport = httpx.MockTransport(fake_upstream.handler)
    real_client_cls = services_module.HoyoClient

    # AppContext 只会以 HoyoClient(settings) 的形式构造客户端，替换成注入 MockTransport 的实例
    monkeypatch.setattr(
        services_module, "HoyoClient", lambda resolved: real_client_cls(resolved, transport=transport)
    )

    from cosgallery.app import create_app

    app = create_app(settings=settings)
    ctx: AppContext = app.state.ctx
    # ASGITransport 不跑 lifespan，这里显式初始化（幂等），确保 DB/调度/下载 worker 就绪
    await ctx.ensure_ready()

    asgi = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=asgi, base_url="http://testserver") as client:
        bundle = ApiBundle(
            client=client,
            app=app,
            settings=settings,
            upstream=fake_upstream,
            tmp_path=tmp_path,
        )
        try:
            yield bundle
        finally:
            await ctx.stop()


@pytest_asyncio.fixture
async def api_factory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_upstream: FakeUpstream
):
    """按需构造多个隔离应用（可覆盖任意 Settings 字段），用于 settings 相关用例。"""

    from cosgallery.app import create_app

    created: list[tuple[Any, httpx.AsyncClient]] = []
    real_client_cls = services_module.HoyoClient

    async def _make(**overrides: Any) -> ApiBundle:
        base = tmp_path / f"env{len(created)}"
        settings = make_settings(base, **overrides)
        transport = httpx.MockTransport(fake_upstream.handler)

        monkeypatch.setattr(
            services_module,
            "HoyoClient",
            lambda resolved: real_client_cls(resolved, transport=transport),
        )
        app = create_app(settings=settings)
        await app.state.ctx.ensure_ready()
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        )
        created.append((app, client))
        return ApiBundle(
            client=client,
            app=app,
            settings=settings,
            upstream=fake_upstream,
            tmp_path=base,
        )

    try:
        yield _make
    finally:
        for app, client in created:
            await client.aclose()
            await app.state.ctx.stop()


@pytest_asyncio.fixture
async def api_no_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_upstream: FakeUpstream
) -> AsyncIterator[ApiBundle]:
    """cache_ttl=0 的变体：验证关闭 feed 缓存后的行为。"""

    settings = make_settings(tmp_path, cache_ttl=0)
    transport = httpx.MockTransport(fake_upstream.handler)
    real_client_cls = services_module.HoyoClient
    monkeypatch.setattr(
        services_module, "HoyoClient", lambda resolved: real_client_cls(resolved, transport=transport)
    )

    from cosgallery.app import create_app

    app = create_app(settings=settings)
    ctx: AppContext = app.state.ctx
    await ctx.ensure_ready()
    asgi = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=asgi, base_url="http://testserver") as client:
        bundle = ApiBundle(
            client=client,
            app=app,
            settings=settings,
            upstream=fake_upstream,
            tmp_path=tmp_path,
        )
        try:
            yield bundle
        finally:
            await ctx.stop()
