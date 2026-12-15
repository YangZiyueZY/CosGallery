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
    MIYOUSHE_VIDEO_COVER,
    MIYOUSHE_VIDEO_POST_ID,
    MIYOUSHE_VOD_SPECS,
    MIYOUSHE_VOD_URLS,
    SKLAND_TOKEN,
    VOD_ACCESS_KEY_SECRET,
    VOD_HOST,
    VOD_PLAY_URL,
    VOD_PLAY_URL_HLS,
    VOD_SECURITY_TOKEN,
    FakeUpstream,
    kuro_play_auth,
    kuro_search_payload,
    kuro_video_detail_payload,
    kuro_video_list_payload,
    make_settings,
    miyoushe_video_detail_payload,
    miyoushe_video_list_payload,
    skland_feed_payload,
    skland_search_payload,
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
    assert detail["tags"] == ["Cosplay", "cos正片"]
    assert detail["video"] is None


async def test_miyoushe_detail_missing_returns_none(providers, fake_upstream):
    provider = providers(MiyousheProvider)
    fake_upstream.miyoushe_detail = None
    assert await provider.post_detail("80000000") is None

# ---------------------------------------------------------------------------
# 米游社：标签（topics）与视频帖（vod_list）
# ---------------------------------------------------------------------------
async def test_miyoushe_feed_tags_and_text(providers, fake_upstream):
    provider = providers(MiyousheProvider)
    page = await provider.feed(game_of(provider, "原神"), "hot")
    post = page.posts[0]
    assert post["tags"] == ["Cosplay", "cos正片"]
    assert post["text"] == "米游社正文 0"
    assert post["post_type"] == 0
    assert post["video"] is None

    search = await provider.feed(game_of(provider, "原神"), "search", keyword="cos")
    searched = search.posts[0]
    assert searched["tags"] == ["Cosplay", "cos正片"]
    assert searched["text"] == "米游社搜索正文 0"


async def test_miyoushe_video_feed_post(providers, fake_upstream):
    fake_upstream.miyoushe_list = miyoushe_video_list_payload()
    provider = providers(MiyousheProvider)
    page = await provider.feed(game_of(provider, "原神"), "hot")

    assert [post["post_id"] for post in page.posts] == [MIYOUSHE_VIDEO_POST_ID]
    post = page.posts[0]
    assert post["post_type"] == 2
    # 视频帖 feed 的 video 元信息：id 用 post_id，宽高取所选档位（1080P）
    assert post["video"] == {
        "id": MIYOUSHE_VIDEO_POST_ID,
        "cover": MIYOUSHE_VIDEO_COVER,
        "width": 1080,
        "height": 1920,
    }
    # images 只放封面一张，画廊不会整帖消失
    assert post["images"] == [
        {"url": MIYOUSHE_VIDEO_COVER, "width": 1080, "height": 1920}
    ]
    assert post["image_count"] == 1
    assert post["cover"] == MIYOUSHE_VIDEO_COVER
    assert post["tags"] == ["cos正片", "令人心动的COS"]
    assert post["text"] == "视频帖正文"

    flat = flatten_images(page.posts)
    assert [(image["url"], image["video_id"], image["post_type"]) for image in flat] == [
        (MIYOUSHE_VIDEO_COVER, MIYOUSHE_VIDEO_POST_ID, 2)
    ]


async def test_miyoushe_video_detail_block(providers, fake_upstream):
    fake_upstream.miyoushe_detail = miyoushe_video_detail_payload()
    provider = providers(MiyousheProvider)
    detail = await provider.post_detail(MIYOUSHE_VIDEO_POST_ID)

    assert detail is not None
    assert detail["images"] == []  # 视频帖详情不放封面
    assert detail["video"] == {
        "id": MIYOUSHE_VIDEO_POST_ID,
        "cover": MIYOUSHE_VIDEO_COVER,
        "width": 1080,
        "height": 1920,
        "duration": 20,  # 19967ms -> 四舍五入 20 秒
        "url": MIYOUSHE_VOD_URLS["1080P"],
    }
    assert detail["content"] == [
        {"type": "text", "text": "视频帖正文"},
        {
            "type": "video",
            "url": MIYOUSHE_VOD_URLS["1080P"],
            "cover": MIYOUSHE_VIDEO_COVER,
            "width": 1080,
            "height": 1920,
            "duration": 20,
        },
    ]
    assert detail["tags"] == ["cos正片", "令人心动的COS"]
    assert detail["stats"] == {"likes": 100, "comments": 2, "views": 18378}


@pytest.mark.parametrize(
    ("definitions", "expected"),
    [
        # 1080P 优先（即使有更大的 2K 也不选）
        (("480P", "720P", "1080P", "2K"), "1080P"),
        # 没有 1080P -> 最高可用
        (("480P", "720P"), "720P"),
        # 2K 永不选 -> 退到 480P
        (("480P", "2K"), "480P"),
    ],
)
async def test_miyoushe_video_resolution_selection(
    providers, fake_upstream, definitions, expected
):
    fake_upstream.miyoushe_detail = miyoushe_video_detail_payload(definitions=definitions)
    provider = providers(MiyousheProvider)
    detail = await provider.post_detail(MIYOUSHE_VIDEO_POST_ID)

    width, height, _bitrate = MIYOUSHE_VOD_SPECS[expected]
    assert detail["video"]["url"] == MIYOUSHE_VOD_URLS[expected]
    assert detail["video"]["width"] == width
    assert detail["video"]["height"] == height


async def test_miyoushe_video_only_2k_degrades_without_url(providers, fake_upstream):
    """只有 2K 档位时按策略不出直链：video.url 为空串，回退封面宽高，详情照常 200。"""

    fake_upstream.miyoushe_detail = miyoushe_video_detail_payload(definitions=("2K",))
    provider = providers(MiyousheProvider)
    detail = await provider.post_detail(MIYOUSHE_VIDEO_POST_ID)

    assert detail["video"] == {
        "id": MIYOUSHE_VIDEO_POST_ID,
        "cover": MIYOUSHE_VIDEO_COVER,
        "width": 1080,  # 没有可用档位 -> 用封面宽高
        "height": 1920,
        "duration": 20,
        "url": "",
    }
    assert detail["content"][-1]["type"] == "video"
    assert detail["content"][-1]["url"] == ""


async def test_miyoushe_video_without_vod_still_marks_video(providers, fake_upstream):
    """view_type=5 但 vod_list 为空：仍按视频帖返回，只是没有播放直链。"""

    payload = miyoushe_video_detail_payload()
    payload["data"]["post"]["vod_list"] = []
    fake_upstream.miyoushe_detail = payload
    provider = providers(MiyousheProvider)
    detail = await provider.post_detail(MIYOUSHE_VIDEO_POST_ID)

    assert detail["video"]["url"] == ""
    assert detail["video"]["width"] == 1080
    assert detail["images"] == []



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
    fake_upstream.skland_feed = skland_feed_payload(page_token="tok-page-3")
    provider = providers(SklandProvider)
    page = await provider.feed(game_of(provider, "终末地"), "hot", cursor="tok-page-2")
    params = fake_upstream.skland_requests[-1].url.params
    assert params["pageToken"] == "tok-page-2"
    assert params["sortType"] == "1"
    assert page.next_cursor == "tok-page-3"

    # 上游游标没有推进（next == 当前 cursor）-> 停止翻页，避免前端死循环
    stuck = await provider.feed(game_of(provider, "终末地"), "hot", cursor="tok-page-3")
    assert stuck.next_cursor is None
    assert stuck.has_more is False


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
    assert detail["tags"] == ["创作者应援", "赫拉格"]


async def test_skland_missing_item_returns_none(providers, fake_upstream):
    provider = providers(SklandProvider)
    fake_upstream.skland_item = None
    assert await provider.post_detail("6540000") is None

# ---------------------------------------------------------------------------
# 森空岛：搜索 / 标签（entry.tags）与正文（caption 富文本）
# ---------------------------------------------------------------------------
async def test_skland_search_params_and_paging(providers, fake_upstream):
    provider = providers(SklandProvider)
    page = await provider.feed(game_of(provider, "终末地"), "search", keyword="cos")

    request = fake_upstream.skland_requests[-1]
    assert request.url.path == "/web/v2/search/item"
    params = request.url.params
    assert params["keyword"] == "cos"
    assert params["gameId"] == "3"
    assert params["pageSize"] == "10"
    assert params["sortType"] == "2"
    assert "pageToken" not in params  # 首页不带 pageToken
    assert [post["post_id"] for post in page.posts] == ["6570000", "6570001"]
    assert page.next_cursor == "2"  # 上游返回下一页页码字符串
    assert page.has_more is True

    # 搜索同样走 _get：签名与实现同公式、token 在 cred 里
    headers = request.headers
    query = (
        request.url.query.decode()
        if isinstance(request.url.query, bytes)
        else request.url.query
    )
    assert headers["sign"] == sign(SKLAND_TOKEN, request.url.path, query, int(headers["timestamp"]))
    assert headers["cred"] == SKLAND_TOKEN

    # 第二页：pageToken=2；上游 hasMore=false -> 到底
    fake_upstream.skland_search_pages["2"] = skland_search_payload(
        has_more=False, page_token=""
    )
    second = await provider.feed(
        game_of(provider, "终末地"), "search", keyword="cos", cursor="2"
    )
    assert fake_upstream.skland_requests[-1].url.params["pageToken"] == "2"
    assert second.has_more is False
    assert second.next_cursor is None

    # 明日方舟 = 1，终末地 = 3
    await provider.feed(game_of(provider, "明日方舟"), "search", keyword="cos")
    assert fake_upstream.skland_requests[-1].url.params["gameId"] == "1"


async def test_skland_search_requires_keyword(providers):
    provider = providers(SklandProvider)
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "明日方舟"), "search")


async def test_skland_tags_and_text(providers):
    provider = providers(SklandProvider)
    page = await provider.feed(game_of(provider, "终末地"), "latest")
    post = page.posts[0]
    assert post["tags"] == ["创作者应援", "赫拉格"]
    assert post["text"] == "森空岛正文 0 尾巴"  # caption 富文本块拼成纯文本

    search = await provider.feed(game_of(provider, "终末地"), "search", keyword="cos")
    assert search.posts[0]["tags"] == ["创作者应援", "赫拉格"]
    assert search.posts[0]["text"] == "森空岛正文 0 尾巴"

    detail = await provider.post_detail("6540000")
    assert detail["tags"] == ["创作者应援", "赫拉格"]
    assert detail["content"][0] == {"type": "text", "text": "森空岛正文 9 尾巴"}
    assert detail["content"][1]["type"] == "image"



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
    assert detail["tags"] == ["Cosplay", "清宵"]


async def test_kuro_missing_detail_returns_none(providers, fake_upstream):
    provider = providers(KuroProvider)
    fake_upstream.kuro_detail = None
    assert await provider.post_detail("1570000000000000000") is None

# ---------------------------------------------------------------------------
# 库街区：搜索（去 <em> 高亮）/ 标签与正文 / postType 归一化
# ---------------------------------------------------------------------------
async def test_kuro_search_params_and_em_cleanup(providers, fake_upstream):
    provider = providers(KuroProvider)
    page = await provider.feed(game_of(provider, "鸣潮"), "search", keyword="心月狐")

    request = fake_upstream.kuro_requests[-1]
    assert request.url.path == "/forum/search/v2/post"
    form = parse_qs(request.content.decode())
    assert form["keyword"] == ["心月狐"]
    assert form["gameId"] == ["3"]
    assert form["forumId"] == ["17"]
    assert form["pageSize"] == ["20"]
    assert form["pageIndex"] == ["1"]

    # 无图的纯文字帖被跳过（假数据 3 条只剩 2 条）
    assert [post["post_id"] for post in page.posts] == [
        "1574960234655563710",
        "1574960234655563810",
    ]
    first = page.posts[0]
    assert first["title"] == "到底是选COS心月狐还是COS绯雪呢 1"  # <em> 高亮已清掉
    assert "<em>" not in first["title"]
    assert first["text"] == "好难选 cos 正文 1"
    assert first["tags"] == ["Cosplay"]
    assert first["post_type"] == 0  # 上游 postType=1 -> 契约的 0

    video = page.posts[1]
    assert video["post_type"] == 2
    assert video["video"] == {
        "id": KURO_VIDEO_ID,
        "cover": "https://prod-alicdn-community.kurobbs.com/forum/k-search-video.jpg",
        "width": 720,
        "height": 1280,
    }
    assert video["tags"] == ["清宵"]

    assert page.next_cursor == "2"
    assert page.has_more is True


async def test_kuro_search_paging(providers, fake_upstream):
    fake_upstream.kuro_search_pages["2"] = kuro_search_payload(has_next=False, page=2)
    provider = providers(KuroProvider)
    page = await provider.feed(game_of(provider, "鸣潮"), "search", keyword="cos", cursor="2")

    form = parse_qs(fake_upstream.kuro_requests[-1].content.decode())
    assert form["pageIndex"] == ["2"]
    assert [post["post_id"] for post in page.posts] == [
        "1574960234655563720",
        "1574960234655563820",
    ]
    assert page.has_more is False
    assert page.next_cursor is None


@pytest.mark.parametrize("cursor", ["abc", "1.5"])
async def test_kuro_search_invalid_cursor_raises(providers, cursor):
    provider = providers(KuroProvider)
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "鸣潮"), "search", keyword="cos", cursor=cursor)


async def test_kuro_search_requires_keyword(providers):
    provider = providers(KuroProvider)
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "鸣潮"), "search")


async def test_kuro_empty_page_stops_paging(providers, fake_upstream):
    """整页都是纯文字帖（被过滤空）+ hasNext=1：不能继续翻页，避免前端死循环。"""

    fake_upstream.kuro_list = {"code": 200, "data": {"postList": [], "hasNext": 1}}
    provider = providers(KuroProvider)
    page = await provider.feed(game_of(provider, "鸣潮"), "latest")
    assert page.posts == []
    assert page.next_cursor is None
    assert page.has_more is False


async def test_kuro_feed_tags_text_and_post_type(providers):
    provider = providers(KuroProvider)
    page = await provider.feed(game_of(provider, "鸣潮"), "latest")
    post = page.posts[0]
    assert post["tags"] == ["Cosplay"]
    assert post["text"] == "库街区正文 0"
    assert post["post_type"] == 0  # 上游普通图文帖 postType=1

    detail = await provider.post_detail("1570000000000000000")
    assert detail["tags"] == ["Cosplay", "清宵"]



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
