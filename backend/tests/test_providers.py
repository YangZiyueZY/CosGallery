"""三个 provider 的上游解析与请求构造（全部走 MockTransport，不联网）。"""

from __future__ import annotations

import hashlib
import hmac
import json
from urllib.parse import parse_qs

import httpx
import pytest
import pytest_asyncio

from conftest import SKLAND_TOKEN, FakeUpstream, make_settings
from cosgallery.errors import UpstreamError
from cosgallery.providers.kuro import KuroProvider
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
