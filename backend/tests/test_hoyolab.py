"""HoYoLAB provider：请求参数、游标、视频帖跳过、详情归一化与白名单。

全部走 httpx.MockTransport（FakeUpstream），测试进程不产生任何外网连接；
代理相关用例只校验配置解析与「配了代理仍然走 MockTransport」。
"""

from __future__ import annotations

import httpx
import pytest
import pytest_asyncio
from conftest import (
    HOYOLAB_HOST,
    HOYOLAB_POST_ID,
    HOYOLAB_TOPIC_ID,
    HOYOLAB_TOPIC_ID_2,
    HOYOLAB_TOPIC_ID_HSR,
    HOYOLAB_VIDEO_POST_ID,
    FakeUpstream,
    hoyolab_detail_payload,
    hoyolab_image_url,
    hoyolab_topic_payload,
    hoyolab_video_detail_payload,
    hoyolab_video_only_payload,
    make_settings,
)

from cosgallery.config import Settings
from cosgallery.constants import DEFAULT_USER_AGENT
from cosgallery.errors import UpstreamError
from cosgallery.providers.base import Provider, flatten_images
from cosgallery.providers.hoyolab import (
    COS_KEYWORD,
    GAME_IDS,
    ORDER_TYPE_LATEST,
    PAGE_SIZE,
    SCENE_GENERAL,
    TOPIC_IDS,
    HoyolabProvider,
    proxy_url,
)
from cosgallery.security import validate_image_url


@pytest_asyncio.fixture
async def providers(tmp_path, fake_upstream: FakeUpstream):
    transport = httpx.MockTransport(fake_upstream.handler)
    created = []

    def make(**overrides):
        provider = HoyolabProvider(make_settings(tmp_path, **overrides), transport=transport)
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
# meta：游戏顺序 / 别名 / 来源顺序 / 话题映射
# ---------------------------------------------------------------------------
def test_meta_games_sources_and_topics(providers):
    provider = providers()
    assert isinstance(provider, Provider)  # 满足 providers/base.py 的 Protocol
    meta = provider.list_meta()
    assert meta.id == "hoyolab"
    assert meta.name == "HoYoLAB"
    assert [game.id for game in meta.games] == ["原神", "绝区零", "星穹铁道"]

    genshin = meta.game("原神")
    assert genshin is not None
    assert genshin.name == "原神"
    for alias in ("Genshin Impact", "Genshin", "GI", "原"):
        assert genshin.matches(alias)
    # 每个游戏的 sources 顺序 = 前端默认来源顺序（第一个是默认）
    assert [source.id for source in genshin.sources] == ["topic", "cos", "search"]
    assert [source.label for source in genshin.sources] == ["Cos 话题", "Cos 搜索", "搜索"]

    zzz = meta.game("ZZZ")
    assert zzz is not None and zzz.name == "绝区零"
    assert [source.id for source in zzz.sources] == ["cos", "search"]

    hsr = meta.game("星铁")
    assert hsr is not None and hsr.name == "星穹铁道"
    assert [source.id for source in hsr.sources] == ["topic", "cos", "search"]
    for alias in ("Honkai: Star Rail", "HSR"):
        assert hsr.matches(alias)

    assert GAME_IDS == {"原神": 2, "绝区零": 8, "星穹铁道": 6}
    assert TOPIC_IDS == {"原神": (358, 942), "星穹铁道": (418333,), "绝区零": ()}
    assert "topic" not in [source.id for source in zzz.sources]


# ---------------------------------------------------------------------------
# 搜索 / Cos 搜索：参数、headers、分页游标
# ---------------------------------------------------------------------------
async def test_cos_search_params_and_headers(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "cos")

    request = fake_upstream.hoyolab_requests[-1]
    assert request.url.host == HOYOLAB_HOST
    assert request.url.path == "/community/search/wapi/search/post"
    params = request.url.params
    assert params["keyword"] == COS_KEYWORD
    assert params["game_id"] == "2"
    assert params["page_size"] == str(PAGE_SIZE)
    assert params["page_num"] == "1"
    assert params["scene"] == SCENE_GENERAL
    assert params["order_type"] == str(ORDER_TYPE_LATEST)

    headers = request.headers
    assert headers["user-agent"] == DEFAULT_USER_AGENT
    assert headers["accept"] == "application/json"
    assert headers["referer"] == "https://www.hoyolab.com/"
    assert headers["origin"] == "https://www.hoyolab.com"
    assert headers["x-rpc-language"] == "zh-cn"

    assert page.next_cursor == "2"
    assert page.has_more is True


async def test_search_keyword_and_game_mapping(providers, fake_upstream):
    provider = providers()

    await provider.feed(game_of(provider, "星穹铁道"), "search", keyword="刻晴")
    params = fake_upstream.hoyolab_requests[-1].url.params
    assert params["keyword"] == "刻晴"
    assert params["game_id"] == "6"

    await provider.feed(game_of(provider, "绝区零"), "cos")
    params = fake_upstream.hoyolab_requests[-1].url.params
    assert params["keyword"] == COS_KEYWORD
    assert params["game_id"] == "8"


async def test_search_cursor_is_page_num(providers, fake_upstream):
    provider = providers()
    game = game_of(provider, "原神")

    first = await provider.feed(game, "cos", cursor="2")
    assert fake_upstream.hoyolab_requests[-1].url.params["page_num"] == "2"
    assert first.next_cursor is None  # 第二页 is_last=True
    assert first.has_more is False
    assert [post["post_id"] for post in first.posts] == ["47065046"]


# ---------------------------------------------------------------------------
# 列表项的归一化：视频帖跳过 / 标题去标签 / 图片解析
# ---------------------------------------------------------------------------
async def test_posts_skip_video_clean_title_and_parse_images(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "cos")

    ids = [post["post_id"] for post in page.posts]
    assert ids == [HOYOLAB_POST_ID, "47065051"]
    assert HOYOLAB_VIDEO_POST_ID not in ids  # view_type=5 的 YouTube 视频帖直接跳过

    post = page.posts[0]
    assert post["provider"] == "hoyolab"
    assert post["title"] == "原神 cosplay 精选"  # 去掉 <hoyolab> 高亮标签
    assert "<hoyolab>" not in post["title"]
    assert post["post_url"] == f"https://www.hoyolab.com/article/{HOYOLAB_POST_ID}"
    assert post["author"] == "HoYoLAB 作者"
    assert post["created_at"] == 1791849283
    assert post["post_type"] == 0
    assert post["video"] is None
    assert post["tags"] == ["Cosplay"]  # item.topics[].name
    assert post["text"] == f"HoYoLAB 正文 {HOYOLAB_POST_ID}"  # content 的 JSON describe
    assert post["image_count"] == 2
    assert post["cover"] == hoyolab_image_url("search", 0)
    assert post["images"] == [
        {"url": hoyolab_image_url("search", 0), "width": 2268, "height": 3024},
        {"url": hoyolab_image_url("search", 0, 1), "width": 1080, "height": 1920},
    ]

    # 只有 post.images（纯 URL）时回退解析，且按 URL 去重
    url_only = page.posts[1]
    assert url_only["images"] == [
        {"url": hoyolab_image_url("search", 2), "width": None, "height": None}
    ]
    assert url_only["image_count"] == 1

    flat = flatten_images(page.posts)
    assert len(flat) == 3
    assert {image["provider"] for image in flat} == {"hoyolab"}
    assert flat[0]["post_url"] == f"https://www.hoyolab.com/article/{HOYOLAB_POST_ID}"


async def test_all_video_page_stops_after_three_extra_pages(providers, fake_upstream):
    fake_upstream.hoyolab_search = hoyolab_video_only_payload(next_offset=2)
    fake_upstream.hoyolab_search_next = hoyolab_video_only_payload(next_offset=3)
    provider = providers()

    page = await provider.feed(game_of(provider, "原神"), "cos")
    assert page.posts == []
    assert len(fake_upstream.hoyolab_requests) == 4  # 首页 + 最多再翻 3 页
    # 最后一页的 next_offset=3 已过期，兜底用 page_num+1
    assert page.next_cursor == "5"
    assert page.has_more is True


# ---------------------------------------------------------------------------
# 话题聚合游标
# ---------------------------------------------------------------------------
async def test_topic_cursor_switches_to_next_topic(providers, fake_upstream):
    provider = providers()
    game = game_of(provider, "原神")

    page = await provider.feed(game, "topic")
    first = fake_upstream.hoyolab_requests[-1]
    assert first.url.path == "/community/painter/wapi/topic/post/new"
    assert first.url.params["topic_id"] == str(HOYOLAB_TOPIC_ID)
    assert first.url.params["last_id"] == "0"
    assert first.url.params["page_size"] == str(PAGE_SIZE)
    assert [post["post_id"] for post in page.posts] == ["47065060"]
    assert page.next_cursor == "1:0"  # 话题 358 到底 → 切到序号 1

    page = await provider.feed(game, "topic", cursor="1:0")
    second = fake_upstream.hoyolab_requests[-1]
    assert second.url.params["topic_id"] == str(HOYOLAB_TOPIC_ID_2)
    assert second.url.params["last_id"] == "0"
    assert page.next_cursor is None  # 原神只有两个话题
    assert page.has_more is False


async def test_topic_last_id_cursor_roundtrip(providers, fake_upstream):
    fake_upstream.hoyolab_topics[HOYOLAB_TOPIC_ID] = hoyolab_topic_payload(
        last_id="topic-358-cursor", is_last=False
    )
    provider = providers()
    game = game_of(provider, "原神")

    page = await provider.feed(game, "topic")
    assert page.next_cursor == "0:topic-358-cursor"

    again = await provider.feed(game, "topic", cursor="0:topic-358-cursor")
    request = fake_upstream.hoyolab_requests[-1]
    assert request.url.params["topic_id"] == str(HOYOLAB_TOPIC_ID)
    assert request.url.params["last_id"] == "topic-358-cursor"
    # 上游 last_id 没有推进：停止翻页，避免前端死循环
    assert again.next_cursor is None


async def test_topic_filters_video_and_other_games(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "topic")
    # 假数据里混了一帖视频帖（view_type=5）与一帖星穹铁道（game_id=6）的帖子
    assert [post["post_id"] for post in page.posts] == ["47065060"]
    assert all(post["images"] for post in page.posts)

    hsr = await provider.feed(game_of(provider, "星穹铁道"), "topic")
    request = fake_upstream.hoyolab_requests[-1]
    assert request.url.params["topic_id"] == str(HOYOLAB_TOPIC_ID_HSR)
    assert [post["post_id"] for post in hsr.posts] == ["47065060"]
    assert hsr.next_cursor is None


@pytest.mark.parametrize("cursor", ["bogus", "2:0", "0:", "x:0", "0:bad id"])
async def test_invalid_topic_cursor_raises(providers, cursor):
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "topic", cursor=cursor)


@pytest.mark.parametrize("cursor", ["abc", "0", "-1", "1.5"])
async def test_invalid_search_cursor_raises(providers, cursor):
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "cos", cursor=cursor)


# ---------------------------------------------------------------------------
# 详情：正文 / 图片 / 统计
# ---------------------------------------------------------------------------
async def test_detail_text_images_and_stats(providers, fake_upstream):
    provider = providers()
    detail = await provider.post_detail(HOYOLAB_POST_ID)
    assert detail is not None
    assert detail["provider"] == "hoyolab"
    assert detail["post_id"] == HOYOLAB_POST_ID
    assert detail["post_url"] == f"https://www.hoyolab.com/article/{HOYOLAB_POST_ID}"
    assert detail["title"] == "原神 cosplay 详情"
    assert detail["author"] == "Kaguya"
    assert detail["created_at"] == 1791849283
    assert detail["content"][0] == {"type": "text", "text": "详情正文描述"}
    assert detail["content"][1] == {
        "type": "image",
        "url": hoyolab_image_url("detail", 0),
        "width": 2268,
        "height": 3024,
    }
    assert detail["images"] == [
        {"url": hoyolab_image_url("detail", 0), "width": 2268, "height": 3024},
        {"url": hoyolab_image_url("detail", 1), "width": 1080, "height": 1920},
    ]
    assert detail["stats"] == {"likes": 12, "comments": 3, "views": 456}
    assert detail["video"] is None
    assert detail["tags"] == ["Cosplay"]  # data.post.topics[].name

    request = fake_upstream.hoyolab_requests[-1]
    assert request.url.path == "/community/post/wapi/getPostFull"
    assert request.url.params["post_id"] == HOYOLAB_POST_ID


async def test_detail_content_falls_back_to_html_stripped_text(providers, fake_upstream):
    payload = hoyolab_detail_payload()
    payload["data"]["post"]["post"]["content"] = "<p>不是 JSON 的正文</p><br/>"
    fake_upstream.hoyolab_detail = payload
    provider = providers()

    detail = await provider.post_detail(HOYOLAB_POST_ID)
    assert detail is not None
    assert detail["content"][0] == {"type": "text", "text": "不是 JSON 的正文"}


async def test_detail_video_post_returns_without_images(providers, fake_upstream):
    """视频帖详情：image_list 为空也照常返回（不 502），video 为 None。"""

    fake_upstream.hoyolab_detail = hoyolab_video_detail_payload()
    provider = providers()
    detail = await provider.post_detail(HOYOLAB_VIDEO_POST_ID)
    assert detail is not None
    assert detail["images"] == []
    assert detail["video"] is None
    assert detail["content"] == [{"type": "text", "text": "视频帖正文"}]
    assert detail["stats"] == {"likes": 1, "comments": 0, "views": 2}
    assert detail["tags"] == []  # 视频帖详情没有 topics


async def test_detail_missing_post_returns_none(providers, fake_upstream):
    fake_upstream.hoyolab_detail = None
    provider = providers()
    assert await provider.post_detail(HOYOLAB_POST_ID) is None


# ---------------------------------------------------------------------------
# 错误码：上游 retcode / HTTP 异常 → UpstreamError（路由层映射 502）
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("mode", ["retcode", "http"])
async def test_upstream_failure_raises(providers, fake_upstream, mode):
    if mode == "retcode":
        fake_upstream.hoyolab_retcode = 1001
    else:
        fake_upstream.hoyolab_status = 500
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "cos")
    with pytest.raises(UpstreamError):
        await provider.post_detail(HOYOLAB_POST_ID)


# ---------------------------------------------------------------------------
# 图片白名单与代理配置
# ---------------------------------------------------------------------------
def test_image_host_whitelist():
    url = hoyolab_image_url("search", 0)
    assert validate_image_url(url) == url
    assert validate_image_url(url, "hoyolab") == url
    assert validate_image_url("https://sub.hoyolab.com/a.webp") == "https://sub.hoyolab.com/a.webp"
    with pytest.raises(ValueError):
        validate_image_url(url, "miyoushe")
    with pytest.raises(ValueError):
        validate_image_url("https://upload-os-bbs.hoyolab.com.evil.example/a.webp")


def test_proxy_setting_prefers_hoyolab_proxy(tmp_path):
    direct = make_settings(tmp_path)
    assert direct.hoyolab_proxy == ""
    assert proxy_url(direct) is None

    fallback = make_settings(tmp_path, proxy="http://127.0.0.1:7897")
    assert proxy_url(fallback) == "http://127.0.0.1:7897"

    explicit = make_settings(
        tmp_path, proxy="http://10.0.0.1:1080", hoyolab_proxy="http://127.0.0.1:7897"
    )
    assert proxy_url(explicit) == "http://127.0.0.1:7897"


def test_proxy_env_variable(monkeypatch, tmp_path):
    monkeypatch.delenv("COS_PROXY", raising=False)
    monkeypatch.setenv("COS_HOYOLAB_PROXY", "http://127.0.0.1:7897")
    assert Settings.load(tmp_path).hoyolab_proxy == "http://127.0.0.1:7897"


async def test_provider_passes_proxy_to_httpx_client(tmp_path, monkeypatch):
    """构造时把 (hoyolab_proxy or proxy) 传给 httpx.AsyncClient（不发任何请求）。"""

    captured: dict[str, object] = {}
    real_init = httpx.AsyncClient.__init__

    def spy(self, *args, **kwargs):
        captured["proxy"] = kwargs.get("proxy")
        real_init(self, *args, **kwargs)

    monkeypatch.setattr(httpx.AsyncClient, "__init__", spy)
    explicit = HoyolabProvider(
        make_settings(tmp_path, hoyolab_proxy="http://127.0.0.1:7897")
    )
    try:
        assert captured["proxy"] == "http://127.0.0.1:7897"
    finally:
        await explicit.aclose()

    fallback = HoyolabProvider(make_settings(tmp_path, proxy="http://10.0.0.1:1080"))
    try:
        assert captured["proxy"] == "http://10.0.0.1:1080"
    finally:
        await fallback.aclose()


# ---------------------------------------------------------------------------
# 路由层集成：注册顺序 / 统一形状
# ---------------------------------------------------------------------------
async def test_api_feed_and_detail_for_hoyolab(api):
    feed = await api.client.get(
        "/api/feed",
        params={"provider": "hoyolab", "game": "原神", "source": "cos", "count": 2},
    )
    assert feed.status_code == 200
    body = feed.json()
    assert body["provider"] == "hoyolab"
    assert body["game"] == "原神"
    assert body["source"] == "cos"
    assert body["next_cursor"] == "2"
    assert [post["post_id"] for post in body["posts"]] == [HOYOLAB_POST_ID, "47065051"]
    image = body["images"][0]
    assert image["provider"] == "hoyolab"
    assert image["post_url"] == f"https://www.hoyolab.com/article/{HOYOLAB_POST_ID}"

    detail = await api.client.get(
        f"/api/posts/{HOYOLAB_POST_ID}", params={"provider": "hoyolab"}
    )
    assert detail.status_code == 200
    assert detail.json()["stats"] == {"likes": 12, "comments": 3, "views": 456}

    meta = await api.client.get("/api/meta")
    assert [item["id"] for item in meta.json()["providers"]] == [
        "miyoushe",
        "skland",
        "kuro",
        "qq",
        "weibo",
        "bilibili",
        "hoyolab",
        "x",
    ]


async def test_api_rejects_non_numeric_post_id(api):
    response = await api.client.get("/api/posts/6546680abc", params={"provider": "hoyolab"})
    assert response.status_code == 400
    assert response.json()["detail"] == "帖子 ID 应为数字"
