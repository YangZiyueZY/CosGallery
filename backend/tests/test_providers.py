"""三个 provider 的上游解析与请求构造（全部走 MockTransport，不联网）。"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
from urllib.parse import parse_qs

import httpx
import pytest
import pytest_asyncio

from conftest import (
    KURO_VIDEO_COVER,
    KURO_VIDEO_ID,
    KURO_VIDEO_POST_ID,
    SKLAND_TOKEN,
    VOD_ACCESS_KEY_SECRET,
    VOD_HOST,
    VOD_PLAY_URL,
    VOD_PLAY_URL_HLS,
    VOD_SECURITY_TOKEN,
    FakeUpstream,
    kuro_play_auth,
    kuro_video_detail_payload,
    kuro_video_list_payload,
    make_settings,
    vod_signature,
)
from cosgallery.errors import UpstreamError
from cosgallery.providers.base import flatten_images
from cosgallery.providers.kuro import KuroProvider, video_signature
from cosgallery.providers.miyoushe import MiyousheProvider
from cosgallery.providers.skland import SklandProvider, sign


@pytest_asyncio.fixture
async def providers(tmp_path, fake_upstream: FakeUpstream):
    settings = make_settings(tmp_path)
    transport = httpx.MockTransport(fake_upstream.handler)
    created = []

    def make(cls):
        provider = cls(settings, transport=transport)
        created.append(provider)
        return provider

    try:
        yield make
    finally:
        for provider in created:
            await provider.aclose()


def game_of(provider, name: str):
    return provider.list_meta().game(name)


# ---------------------------------------------------------------------------
# 米游社
# ---------------------------------------------------------------------------
async def test_miyoushe_feed_params(providers, fake_upstream):
    provider = providers(MiyousheProvider)
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert len(page.posts) == 4
    assert page.has_more is True
    assert page.next_cursor == "2"
    params = fake_upstream.miyoushe_requests[-1].url.params
    assert params["forum_id"] == "49"
    assert params["is_hot"] == "true"

    await provider.feed(game_of(provider, "原神"), "latest")
    params = fake_upstream.miyoushe_requests[-1].url.params
    assert params["sort_type"] == "1"
    assert fake_upstream.miyoushe_requests[-1].url.path.endswith("getForumPostList")

    page = await provider.feed(game_of(provider, "原神"), "daily")
    request = fake_upstream.miyoushe_requests[-1]
    assert request.url.path.endswith("getImagePostList")
    assert request.url.params["type"] == "1"
    assert request.url.params["gids"] == "2"
    # 一次性榜单不翻页
    assert page.next_cursor is None and page.has_more is False


async def test_miyoushe_curated_unavailable(providers):
    provider = providers(MiyousheProvider)
    with pytest.raises(UpstreamError) as excinfo:
        await provider.feed(game_of(provider, "崩坏3"), "curated")
    assert "精品" in excinfo.value.detail


async def test_miyoushe_search_requires_keyword_passthrough(providers, fake_upstream):
    provider = providers(MiyousheProvider)
    page = await provider.feed(game_of(provider, "原神"), "search", keyword="心海")
    request = fake_upstream.miyoushe_requests[-1]
    assert request.url.path.endswith("searchPosts")
    assert request.url.params["keyword"] == "心海"
    assert [post["post_id"] for post in page.posts] == ["81000000", "81000001"]


async def test_miyoushe_detail_normalization(providers):
    provider = providers(MiyousheProvider)
    detail = await provider.post_detail("80000000")
    assert detail is not None
    assert detail["provider"] == "miyoushe"
    assert detail["post_url"] == "https://www.miyoushe.com/ys/article/80000000"
    assert detail["title"] == "米游社详情标题"
    assert detail["author"] == "详情作者"
    assert detail["created_at"] == 1796000000
    assert detail["images"][0] == {
        "url": "https://upload-bbs.miyoushe.com/upload/detail/000-00.jpg",
        "width": 2160,
        "height": 3840,
    }
    assert detail["content"][0] == {"type": "text", "text": "正文描述"}
    assert detail["content"][1]["type"] == "image"
    assert detail["stats"] == {"likes": 20, "comments": 5, "views": 100}


async def test_miyoushe_detail_missing_returns_none(providers, fake_upstream):
    provider = providers(MiyousheProvider)
    fake_upstream.miyoushe_detail = None
    assert await provider.post_detail("80000000") is None


# ---------------------------------------------------------------------------
# 森空岛
# ---------------------------------------------------------------------------
async def test_skland_token_cached_and_signature_valid(providers, fake_upstream):
    provider = providers(SklandProvider)
    game = game_of(provider, "终末地")
    await provider.feed(game, "latest")
    await provider.feed(game, "latest")
    assert fake_upstream.skland_token_calls == 1  # token 缓存复用

    request = fake_upstream.skland_requests[-1]
    headers = request.headers
    assert headers["platform"] == "3"
    assert headers["vName"] == "1.0.0"
    assert headers["dId"] == ""
    assert headers["cred"] == SKLAND_TOKEN
    assert headers["timestamp"].isdigit()
    # 用同一公式独立复算签名，验证 query 不含问号且与真实发送一致
    query = request.url.query.decode() if isinstance(request.url.query, bytes) else request.url.query
    expected = sign(SKLAND_TOKEN, request.url.path, query, int(headers["timestamp"]))
    assert headers["sign"] == expected
    assert len(headers["sign"]) == 32
    assert query == "gameId=3&cateId=33&sortType=2&pageSize=10&listId=" + query.split("listId=")[1].split("&")[0]

    params = request.url.params
    assert params["gameId"] == "3"
    assert params["cateId"] == "33"
    assert params["pageSize"] == "10"


async def test_skland_feed_page_token(providers, fake_upstream):
    provider = providers(SklandProvider)
    page = await provider.feed(game_of(provider, "终末地"), "hot", cursor="tok-page-2")
    params = fake_upstream.skland_requests[-1].url.params
    assert params["pageToken"] == "tok-page-2"
    assert params["sortType"] == "1"
    assert page.next_cursor == "tok-page-2"


async def test_skland_refreshes_token_on_401_once(providers, fake_upstream):
    provider = providers(SklandProvider)
    fake_upstream.skland_unauthorized_once = True
    page = await provider.feed(game_of(provider, "终末地"), "latest")
    assert len(page.posts) == 3
    assert fake_upstream.skland_token_calls == 2  # 首次 + 401 后刷新


async def test_skland_detail_normalization(providers):
    provider = providers(SklandProvider)
    detail = await provider.post_detail("6540000")
    assert detail is not None
    assert detail["post_url"] == "https://www.skland.com/article?id=6540000"
    assert detail["author"] == "森空岛详情作者"
    assert detail["images"][0]["width"] == 8144
    assert detail["stats"] == {"likes": 949, "comments": 8, "views": 0}


async def test_skland_missing_item_returns_none(providers, fake_upstream):
    provider = providers(SklandProvider)
    fake_upstream.skland_item = None
    assert await provider.post_detail("6540000") is None


# ---------------------------------------------------------------------------
# 库街区
# ---------------------------------------------------------------------------
async def test_kuro_headers_and_form(providers, fake_upstream):
    provider = providers(KuroProvider)
    page = await provider.feed(game_of(provider, "鸣潮"), "latest")
    assert len(page.posts) == 2
    assert page.next_cursor == "2"

    request = fake_upstream.kuro_requests[-1]
    headers = request.headers
    assert headers["devCode"] == headers["distinct_id"]
    assert len(headers["devCode"]) == 32
    assert headers["source"] == "h5"
    assert headers["version"] == "4.0.0"
    assert headers["token"] == ""
    assert headers["channelId"] == "10"
    assert headers["content-type"].startswith("application/x-www-form-urlencoded")

    form = parse_qs(request.content.decode())
    assert form["gameId"] == ["3"]
    assert form["forumId"] == ["17"]
    assert form["searchType"] == ["3"]
    assert form["pageIndex"] == ["1"]
    assert form["pageSize"] == ["20"]

    await provider.feed(game_of(provider, "鸣潮"), "latest", cursor="3")
    form = parse_qs(fake_upstream.kuro_requests[-1].content.decode())
    assert form["pageIndex"] == ["3"]


async def test_kuro_hot_search_type(providers, fake_upstream):
    provider = providers(KuroProvider)
    await provider.feed(game_of(provider, "鸣潮"), "hot")
    form = parse_qs(fake_upstream.kuro_requests[-1].content.decode())
    assert form["searchType"] == ["1"]


async def test_kuro_retries_with_new_devcode(providers, fake_upstream):
    provider = providers(KuroProvider)
    fake_upstream.kuro_retry_once = True
    page = await provider.feed(game_of(provider, "鸣潮"), "latest")
    assert len(page.posts) == 2
    codes = [request.headers["devCode"] for request in fake_upstream.kuro_requests]
    assert len(codes) == 2
    assert codes[0] != codes[1]


async def test_kuro_detail_normalization(providers):
    provider = providers(KuroProvider)
    detail = await provider.post_detail("1570000000000000000")
    assert detail is not None
    assert detail["post_url"] == "https://www.kurobbs.com/mc/post/1570000000000000000"
    assert detail["images"] == [
        {
            "url": "https://prod-alicdn-community.kurobbs.com/forum/k-detail.jpg",
            "width": 1441,
            "height": 1920,
        }
    ]
    assert detail["content"][-1] == {"type": "text", "text": "库街区详情正文"}
    assert detail["stats"] == {"likes": 19054, "comments": 325, "views": 38388}


async def test_kuro_missing_detail_returns_none(providers, fake_upstream):
    provider = providers(KuroProvider)
    fake_upstream.kuro_detail = None
    assert await provider.post_detail("1570000000000000000") is None


# ---------------------------------------------------------------------------
# 库街区视频帖（列表用封面兜底 + 详情两步取播放地址）
# ---------------------------------------------------------------------------
async def test_kuro_video_feed_fills_cover_and_video(providers, fake_upstream):
    fake_upstream.kuro_list = kuro_video_list_payload()
    provider = providers(KuroProvider)
    page = await provider.feed(game_of(provider, "鸣潮"), "latest")
    assert [post["post_id"] for post in page.posts] == [
        KURO_VIDEO_POST_ID,
        "1570000000000000001",
    ]

    video_post = page.posts[0]
    assert video_post["post_type"] == 2
    assert video_post["video"] == {
        "id": KURO_VIDEO_ID,
        "cover": KURO_VIDEO_COVER,
        "width": 720,
        "height": 1280,
    }
    # imgContent 为空的视频帖用 coverImages[0] 兜底一张图，画廊里才不会整帖消失
    assert video_post["images"] == [
        {"url": KURO_VIDEO_COVER, "width": 720, "height": 1280}
    ]
    assert video_post["image_count"] == 1
    assert video_post["cover"] == KURO_VIDEO_COVER

    # 非视频帖行为完全不变，只多出 post_type=0 / video=None
    normal_post = page.posts[1]
    assert normal_post["post_type"] == 0
    assert normal_post["video"] is None
    assert normal_post["image_count"] == 1
    assert normal_post["images"][0]["url"].endswith("k-normal.jpg")


async def test_kuro_video_flatten_images_fields(providers, fake_upstream):
    fake_upstream.kuro_list = kuro_video_list_payload()
    provider = providers(KuroProvider)
    page = await provider.feed(game_of(provider, "鸣潮"), "latest")
    flat = flatten_images(page.posts)
    assert len(flat) == 2
    assert flat[0]["video_id"] == KURO_VIDEO_ID
    assert flat[0]["post_type"] == 2
    assert flat[0]["url"] == KURO_VIDEO_COVER
    assert flat[1]["video_id"] is None
    assert flat[1]["post_type"] == 0


async def test_kuro_video_detail_play_url(providers, fake_upstream):
    fake_upstream.kuro_detail = kuro_video_detail_payload()
    provider = providers(KuroProvider)
    detail = await provider.post_detail(KURO_VIDEO_POST_ID)
    assert detail is not None
    assert detail["images"] == []  # images 仍是「正文图片」语义
    assert detail["video"] == {
        "id": KURO_VIDEO_ID,
        "cover": KURO_VIDEO_COVER,
        "width": 1080,  # 播放信息优先（上游 videoWidth=360 是错的）
        "height": 1920,
        "duration": 12,
        "url": VOD_PLAY_URL,
    }
    assert detail["content"] == [
        {"type": "text", "text": "库街区视频正文"},
        {
            "type": "video",
            "url": VOD_PLAY_URL,
            "cover": KURO_VIDEO_COVER,
            "width": 1080,
            "height": 1920,
            "duration": 12,
        },
    ]
    assert detail["stats"] == {"likes": 100, "comments": 2, "views": 3000}

    # 第 1 步：refreshPlayCode 用 _headers() 的同一套请求头 + videoId 表单
    refresh_requests = [
        request
        for request in fake_upstream.kuro_requests
        if request.url.path == "/forum/video/refreshPlayCode"
    ]
    assert len(refresh_requests) == 1
    assert parse_qs(refresh_requests[0].content.decode())["videoId"] == [KURO_VIDEO_ID]
    assert refresh_requests[0].headers["devCode"] == refresh_requests[0].headers["distinct_id"]
    assert refresh_requests[0].headers["source"] == "h5"
    assert refresh_requests[0].headers["content-type"].startswith(
        "application/x-www-form-urlencoded"
    )

    # 第 2 步：阿里云 VOD GetPlayInfo，签名经独立复算校验，取最大 mp4（不是 m3u8）
    assert len(fake_upstream.vod_requests) == 1
    assert fake_upstream.vod_signature_ok is True
    vod_request = fake_upstream.vod_requests[0]
    assert vod_request.url.host == VOD_HOST
    assert vod_request.url.params["Action"] == "GetPlayInfo"
    assert vod_request.url.params["Version"] == "2017-03-21"
    assert vod_request.url.params["VideoId"] == KURO_VIDEO_ID
    assert vod_request.url.params["Formats"] == "mp4"
    assert vod_request.url.params["StreamType"] == "video"
    assert vod_request.url.params["SecurityToken"] == VOD_SECURITY_TOKEN


async def test_kuro_video_detail_falls_back_to_hls(providers, fake_upstream):
    """只有 HLS 转码的视频帖：mp4 拿不到时再要 m3u8，仍给出可播放直链。"""

    fake_upstream.kuro_detail = kuro_video_detail_payload()
    fake_upstream.vod_mode = "hls_only"
    provider = providers(KuroProvider)
    detail = await provider.post_detail(KURO_VIDEO_POST_ID)

    assert detail["video"]["url"] == VOD_PLAY_URL_HLS
    assert detail["video"]["width"] == 1080
    assert detail["video"]["height"] == 1920
    assert detail["video"]["duration"] == 16  # 16.3664 -> 四舍五入到整数秒
    assert [request.url.params["Formats"] for request in fake_upstream.vod_requests] == [
        "mp4",
        "hls",
    ]
    assert fake_upstream.vod_signature_ok is True


async def test_kuro_video_play_auth_without_padding(providers, fake_upstream):
    fake_upstream.kuro_detail = kuro_video_detail_payload()
    fake_upstream.kuro_play_auth = kuro_play_auth(padded=False)
    provider = providers(KuroProvider)
    detail = await provider.post_detail(KURO_VIDEO_POST_ID)
    assert detail["video"]["url"] == VOD_PLAY_URL


@pytest.mark.parametrize(
    "mode",
    [
        "play_auth_http_error",
        "play_auth_bad_code",
        "play_auth_garbage",
        "vod_http_error",
        "vod_error_code",
        "vod_empty_list",
    ],
)
async def test_kuro_video_detail_degrades_without_url(
    providers, fake_upstream, mode, caplog
):
    """任一环节失败都必须降级为「没有 url」，详情照常返回、绝不抛异常。"""

    fake_upstream.kuro_detail = kuro_video_detail_payload()
    if mode == "play_auth_http_error":
        fake_upstream.kuro_play_auth_status = 500
    elif mode == "play_auth_bad_code":
        fake_upstream.kuro_play_auth_code = 500
    elif mode == "play_auth_garbage":
        fake_upstream.kuro_play_auth = "not-a-base64-@@@"
    elif mode == "vod_http_error":
        fake_upstream.vod_http_status = 500
    elif mode == "vod_error_code":
        fake_upstream.vod_mode = "error"
    elif mode == "vod_empty_list":
        fake_upstream.vod_mode = "empty"

    provider = providers(KuroProvider)
    with caplog.at_level(logging.WARNING, logger="cosgallery.providers.kuro"):
        detail = await provider.post_detail(KURO_VIDEO_POST_ID)
    assert caplog.records  # 降级路径必须留下 logger.warning 痕迹
    assert detail is not None
    assert detail["video"] == {
        "id": KURO_VIDEO_ID,
        "cover": KURO_VIDEO_COVER,
        "width": 720,  # 播放信息缺失时回退到封面宽高
        "height": 1280,
        "duration": None,
        "url": "",
    }
    assert detail["content"][-1] == {
        "type": "video",
        "url": "",
        "cover": KURO_VIDEO_COVER,
        "width": 720,
        "height": 1280,
        "duration": None,
    }
    assert detail["stats"] == {"likes": 100, "comments": 2, "views": 3000}


def test_video_signature_matches_reference_implementation():
    params = {
        "Action": "GetPlayInfo",
        "Version": "2017-03-21",
        "Format": "JSON",
        "VideoId": KURO_VIDEO_ID,
        "SignatureNonce": "3d6f0f0e-0000-4000-8000-000000000000",
        "Timestamp": "2026-12-13T02:00:00Z",
    }
    assert video_signature(params, VOD_ACCESS_KEY_SECRET) == vod_signature(params)
    # 需要百分号转义的值（空格 / + / & / 中文）必须转义后再参与签名
    tricky = {"Action": "GetPlayInfo", "Keyword": "视频 one+two&three", "X": "a~b c"}
    assert video_signature(tricky, "sec&ret") == vod_signature(tricky, "sec&ret")


# ---------------------------------------------------------------------------
# 签名算法单元测试（附录 C2 的公式）
# ---------------------------------------------------------------------------
def test_sign_formula_matches_spec():
    token = "tok"
    path = "/web/v2/home/index"
    query = "gameId=1&pageSize=10"
    ts = 1796661874
    body = json.dumps(
        {"platform": "3", "timestamp": str(ts), "dId": "", "vName": "1.0.0"},
        separators=(",", ":"),
    )
    message = f"{path}{query}{ts}{body}"
    expected = hashlib.md5(
        hmac.new(token.encode(), message.encode(), hashlib.sha256).hexdigest().encode()
    ).hexdigest()
    assert sign(token, path, query, ts) == expected
