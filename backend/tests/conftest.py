"""pytest 公共 fixture：完全隔离（tmp_path）+ 假上游（httpx.MockTransport）。

- 每个用例用独立 tmp_path 构造 Settings(base_dir=tmp_path)，SQLite 缓存也只写临时目录；
- 三个 provider 的上游（米游社 / 森空岛 / 库街区）与图片 CDN 全部由 FakeUpstream 应答，
  测试进程**不产生任何外网连接**；
- proxy 置空，避免误走真实代理。
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

import httpx
import pytest
import pytest_asyncio

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from cosgallery.app import create_app  # noqa: E402
from cosgallery.config import Settings  # noqa: E402
from cosgallery.services import AppContext  # noqa: E402

#: 假图片字节（1x1 PNG）
IMAGE_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)

MIYOUSHE_HOST = "bbs-api.mihoyo.com"
SKLAND_HOST = "zonai.skland.com"
KURO_HOST = "api.kurobbs.com"

SKLAND_TOKEN = "0123456789abcdef0123456789abcdef"

#: 假视频帖 / 假 STS 凭证 / 假 VOD（全部固定值，便于独立复算签名）
KURO_VIDEO_ID = "00d9067ff63971f1816ce7e6d47b0102"
KURO_VIDEO_POST_ID = "1570099999999999999"
KURO_VIDEO_COVER = "https://prod-alicdn-community.kurobbs.com/forum/k-video-cover.jpg"
VOD_REGION = "cn-shanghai"
VOD_HOST = f"vod.{VOD_REGION}.aliyuncs.com"
VOD_ACCESS_KEY_ID = "STSFAKEACCESSKEYID"
VOD_ACCESS_KEY_SECRET = "FakeAccessKeySecretForTests"
VOD_SECURITY_TOKEN = "FakeSecurityTokenForTests"
VOD_PLAY_URL = "https://prod-alicdn-community.kurobbs.com/video/k-video-1080.mp4"
VOD_PLAY_URL_LOW = "https://prod-alicdn-community.kurobbs.com/video/k-video-720.mp4"
VOD_PLAY_URL_HLS = "https://prod-alicdn-community.kurobbs.com/video/k-video.m3u8"
VOD_PLAY_URL_HLS_SD = "https://prod-alicdn-community.kurobbs.com/video/k-video-sd.m3u8"


def vod_signature(params: dict[str, str], secret: str = VOD_ACCESS_KEY_SECRET) -> str:
    """独立复算阿里云 RPC HMAC-SHA1 签名（与 provider 实现分开写）。"""

    canonical = "&".join(
        f"{quote(str(key), safe='~')}={quote(str(value), safe='~')}"
        for key, value in sorted(params.items())
    )
    string_to_sign = "GET&%2F&" + quote(canonical, safe="~")
    digest = hmac.new(
        (secret + "&").encode("utf-8"), string_to_sign.encode("utf-8"), hashlib.sha1
    ).digest()
    return base64.b64encode(digest).decode("ascii")


def kuro_play_auth(*, padded: bool = True) -> str:
    """构造 refreshPlayCode 的 playAuth（base64 的 STS 凭证 JSON）。"""

    meta = {
        "AccessKeyId": VOD_ACCESS_KEY_ID,
        "AccessKeySecret": VOD_ACCESS_KEY_SECRET,
        "SecurityToken": VOD_SECURITY_TOKEN,
        "Region": VOD_REGION,
        "PlayDomain": "prod-alicdn-community.kurobbs.com",
        "VideoMeta": {
            "VideoId": KURO_VIDEO_ID,
            "CoverURL": KURO_VIDEO_COVER,
            "Duration": "12.345",
        },
    }
    encoded = base64.b64encode(json.dumps(meta).encode("utf-8")).decode("ascii")
    return encoded if padded else encoded.rstrip("=")


def miyoushe_image_url(tag: str, index: int, sub: int = 0) -> str:
    return f"https://upload-bbs.miyoushe.com/upload/{tag}/{index:03d}-{sub:02d}.jpg"


def miyoushe_list_payload(
    count: int = 4,
    *,
    images_per_post: int = 2,
    last_id: Any = 2,
    is_last: bool = False,
    start: int = 0,
) -> dict[str, Any]:
    items = []
    for i in range(start, start + count):
        urls = [miyoushe_image_url("hot", i, j) for j in range(images_per_post)]
        items.append(
            {
                "post": {
                    "post_id": 80000000 + i,
                    "subject": f"米游社作品 {i}",
                    "images": urls,
                    "cover": urls[0] if urls else "",
                    "created_at": 1796000000 + i,
                },
                "user": {"nickname": f"米游社作者{i}"},
            }
        )
    return {"retcode": 0, "data": {"list": items, "last_id": last_id, "is_last": is_last}}


def miyoushe_search_payload(count: int = 2) -> dict[str, Any]:
    return {
        "retcode": 0,
        "data": {
            "posts": [
                {
                    "post": {
                        "post_id": 81000000 + i,
                        "subject": f"搜索结果 {i}",
                        "images": [miyoushe_image_url("search", i)],
                        "cover": miyoushe_image_url("search", i),
                        "created_at": 1796100000 + i,
                    },
                    "user": {"nickname": "搜索作者"},
                }
                for i in range(count)
            ],
            "last_id": None,
            "is_last": True,
        },
    }


def miyoushe_detail_payload(
    post_id: str = "80000000", *, forum_id: int = 49
) -> dict[str, Any]:
    urls = [miyoushe_image_url("detail", 0), miyoushe_image_url("detail", 1)]
    return {
        "retcode": 0,
        "data": {
            "post": {
                "post": {
                    "post_id": post_id,
                    "f_forum_id": forum_id,
                    "subject": "米游社详情标题",
                    "content": '{"describe":"正文描述"}',
                    "images": urls,
                    "created_at": 1796000000,
                },
                "forum": {"id": forum_id, "name": "COS"},
                "user": {"nickname": "详情作者", "uid": "123"},
                "stat": {"view_num": 100, "like_num": 20, "reply_num": 5},
                "image_list": [
                    {"url": urls[0], "width": 2160, "height": 3840},
                    {"url": urls[1], "width": 1080, "height": 1920},
                ],
            }
        },
    }


def skland_feed_payload(
    count: int = 3, *, has_more: bool = True, page_token: str = "tok-page-2"
) -> dict[str, Any]:
    items = []
    for i in range(count):
        url = f"https://bbs.hycdn.cn/image/common/2026120{i}/sk{i}.webp"
        items.append(
            {
                "item": {
                    "id": str(6540000 + i),
                    "title": f"森空岛作品 {i}",
                    "imageList": [
                        {"url": url, "width": "8144", "height": "5424", "format": "webp"}
                    ],
                    "publishedAtTs": str(1796000000 + i),
                    "cover": {"url": url},
                },
                "user": {"nickname": f"森空岛作者{i}"},
            }
        )
    return {
        "code": 0,
        "data": {
            "list": items,
            "pageToken": page_token if has_more else "",
            "hasMore": has_more,
        },
    }


def skland_item_payload(post_id: str = "6540000") -> dict[str, Any]:
    url = "https://bbs.hycdn.cn/image/common/20261208/sk-detail.webp"
    return {
        "code": 0,
        "data": {
            "item": {
                "id": post_id,
                "title": "森空岛详情标题",
                "imageList": [
                    {"url": url, "width": "8144", "height": "5424", "format": "webp"}
                ],
                "publishedAtTs": "1796500000",
            },
            "user": {"nickname": "森空岛详情作者"},
            "itemRts": {"liked": "949", "commented": "8"},
        },
    }


def kuro_list_payload(count: int = 2, *, has_next: bool = True) -> dict[str, Any]:
    posts = []
    for i in range(count):
        url = f"https://prod-alicdn-community.kurobbs.com/forum/k{i}.jpg"
        posts.append(
            {
                "postId": str(1570000000000000000 + i),
                "postTitle": f"库街区作品 {i}",
                "postContent": f"库街区正文 {i}",
                "imgContent": [{"url": url, "imgWidth": 1441, "imgHeight": 1920}],
                "createTimestamp": str(1796000000000 + i),
                "userName": f"库街区作者{i}",
                "likeCount": 19054,
                "commentCount": 325,
                "browseCount": "38388",
            }
        )
    return {"code": 200, "data": {"postList": posts, "hasNext": 1 if has_next else 0}}


def kuro_detail_payload(post_id: str = "1570000000000000000") -> dict[str, Any]:
    image_url = "https://prod-alicdn-community.kurobbs.com/forum/k-detail.jpg"
    return {
        "code": 200,
        "data": {
            "postDetail": {
                "id": post_id,
                "postTitle": "库街区详情标题",
                "postContent": [
                    {
                        "contentType": 2,
                        "url": image_url,
                        "imgWidth": 1441,
                        "imgHeight": 1920,
                    },
                    {"contentType": 1, "content": "库街区详情正文"},
                ],
                "createTimestamp": "1796000000000",
                "userName": "库街区详情作者",
                "likeCount": 19054,
                "commentCount": 325,
                "browseCount": "38388",
            }
        },
    }


def kuro_video_list_payload() -> dict[str, Any]:
    """视频帖 + 普通图文帖混合的列表（视频帖 imgContent 为空，只有 coverImages）。"""

    normal_image = "https://prod-alicdn-community.kurobbs.com/forum/k-normal.jpg"
    posts = [
        {
            "postId": KURO_VIDEO_POST_ID,
            "postTitle": "库街区视频作品",
            "postType": 2,
            "videoId": KURO_VIDEO_ID,
            "imgContent": [],
            "imgCount": 0,
            "coverImages": [
                {"url": KURO_VIDEO_COVER, "imgWidth": 720, "imgHeight": 1280}
            ],
            "createTimestamp": "1796000000000",
            "userName": "库街区视频作者",
            "likeCount": 11,
            "commentCount": 2,
            "browseCount": "300",
        },
        {
            "postId": "1570000000000000001",
            "postTitle": "库街区图文作品",
            "postType": 0,
            "imgContent": [
                {"url": normal_image, "imgWidth": 1441, "imgHeight": 1920}
            ],
            "imgCount": 1,
            "createTimestamp": "1796000000001",
            "userName": "库街区图文作者",
            "likeCount": 12,
            "commentCount": 3,
            "browseCount": "400",
        },
    ]
    return {"code": 200, "data": {"postList": posts, "hasNext": 0}}


def kuro_video_detail_payload(post_id: str = KURO_VIDEO_POST_ID) -> dict[str, Any]:
    """视频帖详情：只有 videoId + coverImages，没有播放地址。"""

    return {
        "code": 200,
        "data": {
            "postDetail": {
                "id": post_id,
                "postTitle": "库街区视频详情标题",
                "postType": 2,
                "videoId": KURO_VIDEO_ID,
                # 上游这两个宽高是字符串且经常是错的，provider 应优先用播放信息
                "videoWidth": "360",
                "videoHeight": "640",
                "coverImages": [
                    {"url": KURO_VIDEO_COVER, "imgWidth": 720, "imgHeight": 1280}
                ],
                "postContent": [{"contentType": 1, "content": "库街区视频正文"}],
                "createTimestamp": "1796000000000",
                "userName": "库街区视频作者",
                "likeCount": 100,
                "commentCount": 2,
                "browseCount": "3000",
            }
        },
    }


def vod_play_payload() -> dict[str, Any]:
    """阿里云 VOD GetPlayInfo 的成功响应：低清 mp4 / 高清 m3u8 / 高清 mp4。"""

    return {
        "RequestId": "fake-vod-request",
        "VideoBase": {
            "VideoId": KURO_VIDEO_ID,
            "Title": "fake video",
            "Duration": "12.345",
            "CoverURL": KURO_VIDEO_COVER,
        },
        "PlayInfoList": {
            "PlayInfo": [
                {
                    "PlayURL": VOD_PLAY_URL_LOW,
                    "Width": "720",
                    "Height": "1280",
                    "Duration": "12.345",
                    "Format": "mp4",
                    "Bitrate": "800",
                },
                {
                    "PlayURL": VOD_PLAY_URL_HLS,
                    "Width": "1080",
                    "Height": "1920",
                    "Duration": "12.345",
                    "Format": "m3u8",
                    "Bitrate": "2400",
                },
                {
                    "PlayURL": VOD_PLAY_URL,
                    "Width": "1080",
                    "Height": "1920",
                    "Duration": "12.345",
                    "Format": "mp4",
                    "Bitrate": "2000",
                },
            ]
        },
    }


def vod_play_payload_hls_only() -> dict[str, Any]:
    """只有 HLS 转码的视频（线上约两成）：PlayInfoList 全是 m3u8。"""

    return {
        "RequestId": "fake-vod-request",
        "VideoBase": {
            "VideoId": KURO_VIDEO_ID,
            "Title": "fake hls video",
            "Duration": "16.3664",
            "CoverURL": KURO_VIDEO_COVER,
        },
        "PlayInfoList": {
            "PlayInfo": [
                {
                    "PlayURL": VOD_PLAY_URL_HLS_SD,
                    "Width": "720",
                    "Height": "1280",
                    "Duration": "16.3664",
                    "Format": "m3u8",
                    "Bitrate": "1655",
                },
                {
                    "PlayURL": VOD_PLAY_URL_HLS,
                    "Width": "1080",
                    "Height": "1920",
                    "Duration": "16.3664",
                    "Format": "m3u8",
                    "Bitrate": "3127",
                },
            ]
        },
    }


@dataclass
class FakeUpstream:
    """可编程的假上游：三个 provider + 图片 CDN。"""

    #: 米游社
    miyoushe_list: dict[str, Any] = field(default_factory=miyoushe_list_payload)
    miyoushe_search: dict[str, Any] = field(default_factory=miyoushe_search_payload)
    miyoushe_detail: dict[str, Any] | None = field(default_factory=miyoushe_detail_payload)
    miyoushe_status: int = 200
    miyoushe_retcode: int = 0
    #: 森空岛
    skland_feed: dict[str, Any] = field(default_factory=skland_feed_payload)
    skland_item: dict[str, Any] | None = field(default_factory=skland_item_payload)
    skland_unauthorized_once: bool = False
    skland_token_status: int = 200
    #: 库街区
    kuro_list: dict[str, Any] = field(default_factory=kuro_list_payload)
    kuro_detail: dict[str, Any] | None = field(default_factory=kuro_detail_payload)
    kuro_retry_once: bool = False
    #: 库街区视频：refreshPlayCode 的 playAuth 与失败注入
    kuro_play_auth: str | None = None
    kuro_play_auth_status: int = 200
    kuro_play_auth_code: int = 200
    #: 阿里云 VOD：ok / error（错误码）/ empty（空列表）/ http（非 200）
    vod_mode: str = "ok"
    vod_http_status: int = 200
    #: 图片 CDN
    image_bytes: bytes = IMAGE_BYTES
    image_status: int = 200
    image_content_type: str = "image/jpeg"
    image_content_length: str | None = None
    image_redirect: bool = False
    image_delay: float = 0.0
    #: 通用延迟（列表接口，用于单飞测试）
    feed_delay: float = 0.0
    #: 观测
    requests: list[httpx.Request] = field(default_factory=list)
    skland_token_calls: int = 0
    image_requests: list[httpx.Request] = field(default_factory=list)
    miyoushe_requests: list[httpx.Request] = field(default_factory=list)
    skland_requests: list[httpx.Request] = field(default_factory=list)
    kuro_requests: list[httpx.Request] = field(default_factory=list)
    vod_requests: list[httpx.Request] = field(default_factory=list)
    vod_signatures: list[bool] = field(default_factory=list)
    _skland_denied: bool = False
    _kuro_denied: bool = False

    @property
    def vod_signature_ok(self) -> bool | None:
        """最近一次 VOD 请求的签名是否通过独立复算校验。"""

        return self.vod_signatures[-1] if self.vod_signatures else None

    def reset(self) -> None:
        self.__init__()  # type: ignore[misc]

    # ---- MockTransport handler -----------------------------------------
    async def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        host = request.url.host or ""
        if host == MIYOUSHE_HOST:
            return await self._miyoushe(request)
        if host == SKLAND_HOST:
            return await self._skland(request)
        if host == KURO_HOST:
            return await self._kuro(request)
        if host == VOD_HOST:
            return await self._vod(request)
        return await self._image(request)

    async def _miyoushe(self, request: httpx.Request) -> httpx.Response:
        self.miyoushe_requests.append(request)
        if self.feed_delay:
            await asyncio.sleep(self.feed_delay)
        path = request.url.path.rsplit("/", 1)[-1]
        if self.miyoushe_status != 200:
            return httpx.Response(self.miyoushe_status, text="upstream failure")
        if path == "forumGoodPostFullList":
            return httpx.Response(404, text="not found")
        if self.miyoushe_retcode != 0:
            return httpx.Response(
                200, json={"retcode": self.miyoushe_retcode, "message": "boom", "data": {}}
            )
        if path == "getPostFull":
            if self.miyoushe_detail is None:
                return httpx.Response(
                    200,
                    json={"retcode": 1102, "message": "post not exist", "data": None},
                )
            return httpx.Response(200, json=self.miyoushe_detail)
        if path == "searchPosts":
            return httpx.Response(200, json=self.miyoushe_search)
        return httpx.Response(200, json=self.miyoushe_list)

    async def _skland(self, request: httpx.Request) -> httpx.Response:
        self.skland_requests.append(request)
        path = request.url.path
        if path == "/web/v1/auth/refresh":
            self.skland_token_calls += 1
            if self.skland_token_status != 200:
                return httpx.Response(self.skland_token_status, text="token failure")
            return httpx.Response(200, json={"code": 0, "data": {"token": SKLAND_TOKEN}})
        if self.skland_unauthorized_once and not self._skland_denied:
            self._skland_denied = True
            return httpx.Response(401, json={"code": 10000, "message": "请求异常"})
        if self.feed_delay:
            await asyncio.sleep(self.feed_delay)
        if path == "/web/v2/home/index":
            return httpx.Response(200, json=self.skland_feed)
        if path == "/web/v2/item":
            if self.skland_item is None:
                return httpx.Response(400, json={"code": 1019, "message": "内容找不到了"})
            return httpx.Response(200, json=self.skland_item)
        return httpx.Response(404, json={"code": 1019, "message": "内容找不到了"})

    async def _kuro(self, request: httpx.Request) -> httpx.Response:
        self.kuro_requests.append(request)
        if self.feed_delay:
            await asyncio.sleep(self.feed_delay)
        path = request.url.path
        if self.kuro_retry_once and not self._kuro_denied:
            self._kuro_denied = True
            return httpx.Response(200, json={"code": 220, "message": "访问令牌不能为空"})
        if path == "/forum/video/refreshPlayCode":
            return self._kuro_play_auth()
        if path == "/forum/list":
            return httpx.Response(200, json=self.kuro_list)
        if path == "/forum/getPostDetail":
            if self.kuro_detail is None:
                return httpx.Response(200, json={"code": 10000, "msg": "参数错误"})
            return httpx.Response(200, json=self.kuro_detail)
        return httpx.Response(404, json={"code": 10000})

    def _kuro_play_auth(self) -> httpx.Response:
        if self.kuro_play_auth_status != 200:
            return httpx.Response(self.kuro_play_auth_status, text="playAuth failure")
        if self.kuro_play_auth_code != 200:
            return httpx.Response(
                200, json={"code": self.kuro_play_auth_code, "msg": "取播放凭证失败"}
            )
        auth = self.kuro_play_auth if self.kuro_play_auth is not None else kuro_play_auth()
        return httpx.Response(200, json={"code": 200, "data": {"playAuth": auth}})

    async def _vod(self, request: httpx.Request) -> httpx.Response:
        self.vod_requests.append(request)
        params = dict(request.url.params)
        actual = params.pop("Signature", "")
        self.vod_signatures.append(actual == vod_signature(params))
        if self.vod_http_status != 200:
            return httpx.Response(self.vod_http_status, text="vod failure")
        if not self.vod_signatures[-1]:
            return httpx.Response(
                400, json={"Code": "SignatureDoesNotMatch", "Message": "bad signature"}
            )
        if self.vod_mode == "hls_only":
            # 真机行为：没有 mp4 时 Aliyun 直接 404；hls 才有 PlayInfoList
            if params.get("Formats") == "mp4":
                return httpx.Response(
                    404, json={"Code": "InvalidVideo.NotFound", "Message": "no mp4"}
                )
            return httpx.Response(200, json=vod_play_payload_hls_only())
        if self.vod_mode == "error":
            return httpx.Response(
                200,
                json={
                    "Code": "InvalidSecurityToken.Expired",
                    "Message": "The security token you provided has expired.",
                    "RequestId": "fake-vod-request",
                },
            )
        if self.vod_mode == "empty":
            return httpx.Response(
                200,
                json={"RequestId": "fake-vod-request", "PlayInfoList": {"PlayInfo": []}},
            )
        return httpx.Response(200, json=vod_play_payload())

    async def _image(self, request: httpx.Request) -> httpx.Response:
        self.image_requests.append(request)
        if self.image_delay:
            await asyncio.sleep(self.image_delay)
        if self.image_redirect:
            return httpx.Response(
                302, headers={"location": "https://127.0.0.1/internal.jpg"}
            )
        if self.image_status != 200:
            return httpx.Response(self.image_status, content=b"image boom")
        headers = {"content-type": self.image_content_type}
        if self.image_content_length is not None:
            headers["content-length"] = self.image_content_length
        return httpx.Response(200, content=self.image_bytes, headers=headers)


@dataclass
class ApiBundle:
    """一个用例的隔离环境。"""

    client: httpx.AsyncClient
    app: Any
    settings: Settings
    upstream: FakeUpstream
    tmp_path: Path

    @property
    def ctx(self) -> AppContext:
        return self.app.state.ctx


BASE_SETTINGS: dict[str, Any] = {
    "proxy": "",
    "timeout": 5.0,
    "concurrency": 4,
    "feed_ttl": 600,
    "post_ttl": 1800,
    "meta_ttl": 86400,
    # 测试默认给足配额，避免用例之间互相触发限流
    "rate_limit_capacity": 10000,
    "rate_limit_refill_per_sec": 10000.0,
}


def make_settings(base_dir: Path, **overrides: Any) -> Settings:
    kwargs = dict(BASE_SETTINGS)
    kwargs.update(overrides)
    return Settings(base_dir=base_dir, **kwargs)


async def build_bundle(
    tmp_path: Path, upstream: FakeUpstream, **overrides: Any
) -> tuple[ApiBundle, Callable[[], Any]]:
    settings = make_settings(tmp_path, **overrides)
    app = create_app(settings, transport=httpx.MockTransport(upstream.handler))
    await app.state.ctx.ensure_ready()
    client = httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    )
    bundle = ApiBundle(
        client=client, app=app, settings=settings, upstream=upstream, tmp_path=tmp_path
    )

    async def cleanup() -> None:
        await client.aclose()
        await app.state.ctx.stop()

    return bundle, cleanup


@pytest.fixture
def fake_upstream() -> FakeUpstream:
    return FakeUpstream()


@pytest_asyncio.fixture
async def api(tmp_path: Path, fake_upstream: FakeUpstream):
    bundle, cleanup = await build_bundle(tmp_path, fake_upstream)
    try:
        yield bundle
    finally:
        await cleanup()


@pytest_asyncio.fixture
async def api_factory(tmp_path: Path, fake_upstream: FakeUpstream):
    """按需构造多个隔离应用（可覆盖任意 Settings 字段）。"""

    cleanups: list[Callable[[], Any]] = []

    async def _make(**overrides: Any) -> ApiBundle:
        base = tmp_path / f"env{len(cleanups)}"
        bundle, cleanup = await build_bundle(base, fake_upstream, **overrides)
        cleanups.append(cleanup)
        return bundle

    try:
        yield _make
    finally:
        for cleanup in cleanups:
            await cleanup()
