"""Bilibili 专栏（bilibili）provider：匿名 Cookie、搜索参数、详情解析/降级、过滤映射、游标与错误映射。

全部走 httpx.MockTransport（FakeUpstream 假 B 站接口），测试进程不产生任何外网连接。
"""

from __future__ import annotations

import asyncio
import dataclasses

import httpx
import pytest
import pytest_asyncio
from conftest import (
    BILIBILI_B3,
    BILIBILI_B4,
    BILIBILI_DEGRADE_ID,
    BILIBILI_DETAIL_ONLY_ID,
    BILIBILI_GUEST_COOKIE,
    BILIBILI_HSR_ID,
    BILIBILI_MISSING_ID,
    BILIBILI_NO_COS_ID,
    BILIBILI_NO_IMAGE_ID,
    BILIBILI_NON_ARTICLE_ID,
    BILIBILI_OTHER_GAME_ID,
    BILIBILI_PHOTO_IDS,
    BILIBILI_REFERER,
    BILIBILI_SILVER_ID,
    BILIBILI_WUWA_ID,
    FakeUpstream,
    bilibili_image_url,
    bilibili_opus_detail,
    bilibili_paragraph_images,
    bilibili_paragraph_text,
    bilibili_search_item,
    bilibili_search_payload,
    bilibili_state_page,
    make_settings,
)

from cosgallery.constants import (
    DEFAULT_USER_AGENT,
    IMAGE_WHITELIST,
    NUMERIC_POST_ID_PROVIDERS,
)
from cosgallery.errors import InvalidCursorError, UpstreamError
from cosgallery.providers.base import Provider
from cosgallery.providers.bilibili import (
    COSPLAY_ID,
    COSPLAY_NAME,
    FINGER_URL,
    GAME_ALIASES,
    GAME_ORDER,
    GUEST_TTL_SECONDS,
    MAX_PAGE,
    MAX_REQUESTS_PER_FEED,
    MIN_PAGE_POSTS,
    QUERY_POOLS,
    SEARCH_URL,
    BilibiliProvider,
    _clean_title,
    _extract_initial_state,
    _image_url,
    _parse_cursor,
    _parse_opus_detail,
    _parse_search_cursor,
    _post_title,
    _prescreen_ok,
    _topic_tags,
    post_url,
    reset_detail_cache,
    reset_guest_cache,
)
from cosgallery.security import VIDEO_HOSTS, validate_image_url

#: 详情页图片（默认 10 条原神帖：http:// 与 // 各一张，必须归一化成 https://）
DETAIL_IMAGES_0 = [
    "https://i0.hdslb.com/bfs/article/detail0-0.jpg",
    "https://i1.hdslb.com/bfs/article/detail0-1.jpg",
]


@pytest.fixture(autouse=True)
def _fresh_caches():
    """匿名 Cookie 与专栏详情都是模块级缓存：每个用例前后都清空，避免互相影响。"""

    reset_guest_cache()
    reset_detail_cache()
    yield
    reset_guest_cache()
    reset_detail_cache()


@pytest_asyncio.fixture
async def providers(tmp_path, fake_upstream: FakeUpstream):
    transport = httpx.MockTransport(fake_upstream.handler)
    created = []

    def make(**overrides):
        provider = BilibiliProvider(make_settings(tmp_path, **overrides), transport=transport)
        created.append(provider)
        return provider

    try:
        yield make
    finally:
        for provider in created:
            await provider.aclose()


def game_of(provider, name: str):
    return provider.list_meta().game(name)


def last_query_cursor(game_id: str) -> str:
    """查询池最后一个 query 的首页游标（用完就不会再切下一个 query）。"""

    return f"{len(QUERY_POOLS[game_id]) - 1}|1|0"


def search_requests(upstream: FakeUpstream) -> list[httpx.Request]:
    return [r for r in upstream.bilibili_requests if r.url.path == "/x/web-interface/search/type"]


# ---------------------------------------------------------------------------
# meta：10 个分区 / 固定来源顺序（与 X、微博完全一致）
# ---------------------------------------------------------------------------
def test_meta_games_sources_and_cosplay(providers):
    provider = providers()
    assert isinstance(provider, Provider)  # 满足 providers/base.py 的 Protocol
    meta = provider.list_meta()
    assert meta.id == "bilibili"
    assert meta.name == "Bilibili"
    assert [game.id for game in meta.games] == [*GAME_ORDER, COSPLAY_ID]
    assert [game.id for game in meta.games] == [
        "原神",
        "绝区零",
        "星穹铁道",
        "鸣潮",
        "终末地",
        "白银之城",
        "异环",
        "蔚蓝档案",
        "明日方舟",
        "cosplay",
    ]
    for game in meta.games:
        assert [source.id for source in game.sources] == ["hot", "latest", "search"]
        assert [source.label for source in game.sources] == ["热门", "最新", "搜索"]
    cosplay = meta.game(COSPLAY_ID)
    assert cosplay is not None
    assert cosplay.name == COSPLAY_NAME
    # 分区 / 别名与 X、微博共用同一份定义
    assert GAME_ALIASES["原神"] == meta.game("原神").aliases
    assert meta.game("Genshin").id == "原神"
    assert meta.game("ZZZ").id == "绝区零"
    assert meta.game("星铁").id == "星穹铁道"


def test_whitelist_and_numeric_ids(providers):
    provider = providers()
    assert (provider.image_hosts, provider.image_suffixes) == IMAGE_WHITELIST["bilibili"]
    assert IMAGE_WHITELIST["bilibili"][0] == frozenset(
        {"i0.hdslb.com", "i1.hdslb.com", "i2.hdslb.com", "i3.hdslb.com"}
    )
    assert IMAGE_WHITELIST["bilibili"][1] == (".hdslb.com",)
    assert "bilibili" in NUMERIC_POST_ID_PROVIDERS
    assert "bilibili" not in VIDEO_HOSTS  # 专栏没有视频
    url = "https://i0.hdslb.com/bfs/article/detail0-0.jpg"
    assert validate_image_url(url, "bilibili") == url
    assert validate_image_url("https://sub.hdslb.com/a.jpg") == "https://sub.hdslb.com/a.jpg"
    with pytest.raises(ValueError):
        validate_image_url("https://evil.example.com/a.jpg", "bilibili")
    with pytest.raises(ValueError):
        validate_image_url("http://i0.hdslb.com/a.jpg", "bilibili")


# ---------------------------------------------------------------------------
# 匿名 buvid Cookie：铸造参数 / 缓存 / 单飞 / 风控重铸
# ---------------------------------------------------------------------------
async def test_guest_cookie_minted_once_and_sent(providers, fake_upstream):
    provider = providers()
    game = game_of(provider, "原神")
    await provider.feed(game, "hot")
    await provider.feed(game, "latest")

    assert len(fake_upstream.bilibili_finger_requests) == 1  # 缓存命中，只铸造一次
    finger = fake_upstream.bilibili_finger_requests[0]
    assert finger.url.path == "/x/frontend/finger/spi"
    assert str(finger.url).startswith(FINGER_URL)
    assert finger.headers["user-agent"] == DEFAULT_USER_AGENT
    assert "cookie" not in finger.headers
    assert GUEST_TTL_SECONDS == 6 * 60 * 60

    search = search_requests(fake_upstream)[-1]
    cookie = search.headers["cookie"]
    assert cookie.startswith(f"{BILIBILI_GUEST_COOKIE}; b_nut=")
    assert f"buvid4={BILIBILI_B4}" in cookie
    assert search.headers["referer"] == BILIBILI_REFERER
    assert search.headers["accept"] == "application/json"
    assert search.headers["user-agent"] == DEFAULT_USER_AGENT


async def test_guest_cookie_is_single_flight(providers, fake_upstream):
    provider = providers()
    fake_upstream.feed_delay = 0.05
    game = game_of(provider, "原神")
    await asyncio.gather(*(provider.feed(game, "hot") for _ in range(4)))
    assert len(fake_upstream.bilibili_finger_requests) == 1


async def test_reset_guest_cache_forces_new_mint(providers, fake_upstream):
    provider = providers()
    game = game_of(provider, "原神")
    await provider.feed(game, "hot")
    assert len(fake_upstream.bilibili_finger_requests) == 1
    reset_guest_cache()
    await provider.feed(game, "latest")
    assert len(fake_upstream.bilibili_finger_requests) == 2


async def test_guest_cookie_risk_code_re_mints_and_retries_once(providers, fake_upstream):
    """code=-352（风控）：清缓存重铸 Cookie 后重试一次即成功。"""

    provider = providers()
    fake_upstream.bilibili_code_once = -352
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert [post["post_id"] for post in page.posts] == BILIBILI_PHOTO_IDS[:MIN_PAGE_POSTS]
    assert len(fake_upstream.bilibili_finger_requests) == 2
    assert len(search_requests(fake_upstream)) == 2


@pytest.mark.parametrize("code", [-352, -509, -412])
async def test_guest_cookie_always_risk_code_raises(providers, fake_upstream, code):
    provider = providers()
    fake_upstream.bilibili_code = code
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "hot")
    assert len(fake_upstream.bilibili_finger_requests) == 2  # 只重试一次
    assert len(search_requests(fake_upstream)) == 2


async def test_non_risk_code_raises_without_retry(providers, fake_upstream):
    provider = providers()
    fake_upstream.bilibili_code = -400
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "hot")
    assert len(fake_upstream.bilibili_finger_requests) == 1
    assert len(search_requests(fake_upstream)) == 1


@pytest.mark.parametrize("status", [500, 403, 412])
async def test_search_http_failure_raises(providers, fake_upstream, status):
    provider = providers()
    fake_upstream.bilibili_status = status
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "hot")
    assert len(search_requests(fake_upstream)) == 2  # 重铸 Cookie 重试一次后仍失败


async def test_search_non_json_raises(providers, fake_upstream):
    provider = providers()
    fake_upstream.bilibili_bad_json = True
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "hot")


async def test_guest_cookie_mint_failure_raises(providers, fake_upstream):
    provider = providers()
    fake_upstream.bilibili_finger_status = 500
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "hot")
    assert search_requests(fake_upstream) == []  # 没有 Cookie 就不去搜


@pytest.mark.parametrize(
    "payload",
    [
        {"code": 0, "data": {"b_4": "only-b4"}},
        {"code": 0, "data": {"b_3": "   "}},
        {"code": -400, "data": {"b_3": "x", "b_4": "y"}},
        {"code": 0, "data": "oops"},
    ],
)
async def test_guest_cookie_bad_payload_raises(tmp_path, payload):
    transport = httpx.MockTransport(lambda request: httpx.Response(200, json=payload))
    provider = BilibiliProvider(make_settings(tmp_path), transport=transport)
    try:
        with pytest.raises(UpstreamError):
            await provider._guest_cookie()
    finally:
        await provider.aclose()


# ---------------------------------------------------------------------------
# 搜索参数
# ---------------------------------------------------------------------------
async def test_hot_and_latest_search_params(providers, fake_upstream):
    provider = providers()
    game = game_of(provider, "原神")
    await provider.feed(game, "hot")
    hot = search_requests(fake_upstream)[-1]
    assert hot.url.params["search_type"] == "article"
    assert hot.url.params["keyword"] == QUERY_POOLS["原神"][0]
    assert hot.url.params["page"] == "1"
    assert hot.url.params["order"] == "click"  # 热门 = 最多点击

    await provider.feed(game, "latest")
    latest = search_requests(fake_upstream)[-1]
    assert latest.url.params["order"] == "pubdate"  # 最新 = 最新发布
    assert latest.url.params["keyword"] == QUERY_POOLS["原神"][0]
    assert str(latest.url).startswith(SEARCH_URL)


async def test_search_uses_keyword_pubdate_and_completion(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "search", keyword="胡桃")
    request = search_requests(fake_upstream)[-1]
    assert request.url.params["keyword"] == "胡桃 cosplay 原神"  # 自动补 cosplay + 分区游戏名
    assert request.url.params["order"] == "pubdate"
    assert request.url.params["search_type"] == "article"
    assert [post["post_id"] for post in page.posts] == BILIBILI_PHOTO_IDS[:MIN_PAGE_POSTS]
    assert page.next_cursor == "1|8"

    cos = await provider.feed(game_of(provider, "cosplay"), "search", keyword="胡桃 cosplay")
    assert cos is not None
    assert search_requests(fake_upstream)[-1].url.params["keyword"] == "胡桃 cosplay"


async def test_search_without_keyword_raises(providers, fake_upstream):
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "search")
    assert search_requests(fake_upstream) == []


async def test_unknown_source_or_game_raises(providers):
    provider = providers()
    game = game_of(provider, "原神")
    with pytest.raises(UpstreamError):
        await provider.feed(game, "bogus")
    with pytest.raises(UpstreamError):
        await provider.feed(dataclasses.replace(game, id="不存在", name="不存在"), "hot")


# ---------------------------------------------------------------------------
# 过滤 / 映射
# ---------------------------------------------------------------------------
async def test_feed_filters_and_maps_posts(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert [post["post_id"] for post in page.posts] == BILIBILI_PHOTO_IDS[:MIN_PAGE_POSTS]
    assert page.next_cursor == "0|1|8"
    assert page.has_more is True

    first = page.posts[0]
    assert first["provider"] == "bilibili"
    assert first["post_url"] == f"https://www.bilibili.com/read/cv{BILIBILI_PHOTO_IDS[0]}"
    assert first["title"] == "原神 cosplay 原神コス 0"  # 去掉 <em class="keyword"> 高亮标签
    assert "<em" not in first["title"]
    assert first["author"] == "coser0"
    assert first["created_at"] == 1796000000  # 详情 pub_ts 优先于搜索 pubdate
    assert first["text"] == "原神 cosplay 正文 0\n第二段正文 0"
    assert first["tags"] == ["原神", "cos正片"]
    assert [image["url"] for image in first["images"]] == DETAIL_IMAGES_0
    assert first["cover"] == DETAIL_IMAGES_0[0]
    assert first["image_count"] == 2
    assert first["post_type"] == 0
    assert first["video"] is None

    # 非 article / 无 cos / 其他游戏 / 无图条目都不收录
    ids = {post["post_id"] for post in page.posts}
    for skipped in (
        BILIBILI_NON_ARTICLE_ID,
        BILIBILI_NO_COS_ID,
        BILIBILI_WUWA_ID,
        BILIBILI_OTHER_GAME_ID,
        BILIBILI_SILVER_ID,
        BILIBILI_NO_IMAGE_ID,
        BILIBILI_HSR_ID,
    ):
        assert skipped not in ids


@pytest.mark.parametrize(
    ("partition", "expected"),
    [
        ("鸣潮", BILIBILI_WUWA_ID),
        ("星穹铁道", BILIBILI_HSR_ID),
        ("白银之城", BILIBILI_SILVER_ID),
        (COSPLAY_ID, BILIBILI_OTHER_GAME_ID),
    ],
)
async def test_other_partitions_only_keep_their_posts(providers, partition, expected):
    provider = providers()
    page = await provider.feed(game_of(provider, partition), "hot")
    assert [post["post_id"] for post in page.posts] == [expected]


async def test_degrade_uses_search_cover_and_desc(providers, fake_upstream):
    """详情页 404 时仍返回该文章：封面 / 摘要 / 作者 / 时间全部回退搜索结果。"""

    provider = providers()
    fake_upstream.bilibili_search = bilibili_search_payload(
        [
            bilibili_search_item(
                BILIBILI_DEGRADE_ID,
                title="原神 cosplay 详情缺失帖",
                desc="#原神# 原神 cosplay 摘要（详情页 404）",
                author="degrade",
                pubdate=1795100000,
                image_urls=[bilibili_image_url("degrade", 0)],
            )
        ]
    )
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor=last_query_cursor("原神"))
    assert [post["post_id"] for post in page.posts] == [BILIBILI_DEGRADE_ID]
    post = page.posts[0]
    assert post["cover"] == "https://i0.hdslb.com/bfs/article/degrade-0.jpg"  # // -> https://
    assert post["text"] == "#原神# 原神 cosplay 摘要（详情页 404）"
    assert post["tags"] == ["原神"]
    assert post["title"] == "原神 cosplay 详情缺失帖"
    assert post["author"] == "degrade"
    assert post["created_at"] == 1795100000  # 详情缺失 -> 回退搜索 pubdate
    assert post["image_count"] == 1
    assert page.next_cursor is None


async def test_detail_falls_back_to_viewinfo_cover_when_page_and_opus_missing(
    providers, fake_upstream
):
    """页面 404 且无 opus id 时，退到 article/viewinfo 构造封面级详情（与 Worker 一致）。"""

    provider = providers()
    fake_upstream.bilibili_viewinfo[BILIBILI_DEGRADE_ID] = {
        "code": 0,
        "message": "0",
        "data": {
            "id": int(BILIBILI_DEGRADE_ID),
            "title": "原神 cosplay 封面级",
            "author_name": "viewinfo作者",
            "mid": 123456,
            "image_urls": [bilibili_image_url("viewinfo", 0)],
            "origin_image_urls": [bilibili_image_url("viewinfo", 0)],
            "ctime": 1795200000,
            "stats": {"view": 1200, "like": 88, "reply": 6},
        },
    }
    detail = await provider.post_detail(BILIBILI_DEGRADE_ID)
    assert detail is not None
    assert detail["post_id"] == BILIBILI_DEGRADE_ID
    assert detail["title"] == "原神 cosplay 封面级"
    assert detail["author"] == "viewinfo作者"
    assert detail["created_at"] == 1795200000
    assert detail["images"] == [
        {"url": "https://i0.hdslb.com/bfs/article/viewinfo-0.jpg", "width": None, "height": None}
    ]
    assert detail["stats"] == {"likes": 88, "comments": 6, "views": 1200}


async def test_detail_only_images_are_used_when_search_has_no_cover(providers, fake_upstream):
    provider = providers()
    fake_upstream.bilibili_search = bilibili_search_payload(
        [
            bilibili_search_item(
                BILIBILI_DETAIL_ONLY_ID,
                title="原神 cosplay 详情补图帖",
                desc="#原神# 原神 cosplay 摘要（搜索无封面）",
                author="detail-only",
                pubdate=1795200000,
                image_urls=[],
            )
        ]
    )
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor=last_query_cursor("原神"))
    assert [post["post_id"] for post in page.posts] == [BILIBILI_DETAIL_ONLY_ID]
    post = page.posts[0]
    assert post["cover"] == "https://i0.hdslb.com/bfs/article/detail-only-0.jpg"
    assert post["text"] == "原神 cosplay 详情补图帖正文"
    assert post["created_at"] == 1795200000


async def test_item_without_any_image_is_skipped(providers, fake_upstream):
    provider = providers()
    fake_upstream.bilibili_search = bilibili_search_payload(
        [
            bilibili_search_item(
                BILIBILI_NO_IMAGE_ID,
                title="原神 cosplay 无图帖",
                desc="#原神# 原神 cosplay 无图",
                image_urls=[],
            )
        ]
    )
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor=last_query_cursor("原神"))
    assert page.posts == []
    assert page.next_cursor is None
    assert page.has_more is False


async def test_non_article_items_are_skipped(providers, fake_upstream):
    provider = providers()
    fake_upstream.bilibili_search = bilibili_search_payload(
        [
            bilibili_search_item(
                BILIBILI_NON_ARTICLE_ID,
                title="原神 cosplay 视频投稿",
                desc="#原神# 视频",
                kind="video",
                image_urls=[bilibili_image_url("video", 0)],
            )
        ]
    )
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor=last_query_cursor("原神"))
    assert page.posts == []
    # 非 article 在预筛选就被跳过，不会去取详情
    assert [r.url.path for r in fake_upstream.bilibili_web_requests] == []


async def test_duplicate_ids_within_one_response_are_deduped(providers, fake_upstream):
    provider = providers()
    item = bilibili_search_item(
        "9300000001",
        title="原神 cosplay 重复帖",
        desc="#原神# cosplay",
        image_urls=[bilibili_image_url("dup", 0)],
    )
    fake_upstream.bilibili_search = bilibili_search_payload([item, dict(item)])
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor=last_query_cursor("原神"))
    assert [post["post_id"] for post in page.posts] == ["9300000001"]


async def test_keywords_are_appended_to_query_and_filter_results(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot", keywords=["coser"])
    assert search_requests(fake_upstream)[-1].url.params["keyword"] == (
        f"{QUERY_POOLS['原神'][0]} coser"
    )
    # AND 校验用合并后的 title / text / tags / author；cursor 沿用原有分页结果
    assert len(page.posts) == MIN_PAGE_POSTS
    assert page.next_cursor == "0|1|8"


async def test_keywords_match_search_desc_even_when_detail_text_present(providers):
    """keywords 校验必须包含搜索 desc（与 Worker 一致），即使详情正文不含该词。"""

    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot", keywords=["摘要"])
    assert len(page.posts) == MIN_PAGE_POSTS
    assert "摘要" not in page.posts[0]["text"]


async def test_search_keywords_zero_hits_keep_cursor_without_extra_page(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(
        game_of(provider, "原神"), "search", keyword="胡桃", keywords=["不存在的关键词"]
    )
    assert page.posts == []
    assert page.next_cursor == "1|8"  # 不因 0 命中额外翻页
    assert len(search_requests(fake_upstream)) == 1


# ---------------------------------------------------------------------------
# 游标
# ---------------------------------------------------------------------------
def test_parse_cursor_units():
    assert _parse_cursor(None) == (0, 1, 0)
    assert _parse_cursor("") == (0, 1, 0)
    assert _parse_cursor("0|1|0") == (0, 1, 0)
    assert _parse_cursor("2|7|13") == (2, 7, 13)
    assert _parse_search_cursor(None) == (1, 0)
    assert _parse_search_cursor("") == (1, 0)
    assert _parse_search_cursor("3|5") == (3, 5)
    for bad in ("abc", "0", "0|1", "1|0", "0|0|0", "0|1|", "-1|1|0", "0|1|0|0", "|1|0"):
        with pytest.raises(InvalidCursorError):
            _parse_cursor(bad)
    for bad in ("1", "0|0", "abc", "1|0|0", "|0", "1|", "-1|0"):
        with pytest.raises(InvalidCursorError):
            _parse_search_cursor(bad)


@pytest.mark.parametrize(
    "cursor",
    ["abc", "0", "0|1", "1|0", "0|0|0", "0|1|", "-1|1|0", "0|1|0|0", "0|1|x", "|1|0"],
)
async def test_invalid_hot_cursor_raises(providers, fake_upstream, cursor):
    provider = providers()
    with pytest.raises(InvalidCursorError):
        await provider.feed(game_of(provider, "原神"), "hot", cursor=cursor)
    assert search_requests(fake_upstream) == []


@pytest.mark.parametrize("cursor", ["1", "0|0", "abc", "1|0|0", "|0", "1|", "-1|0"])
async def test_invalid_search_cursor_raises(providers, fake_upstream, cursor):
    provider = providers()
    with pytest.raises(InvalidCursorError):
        await provider.feed(game_of(provider, "原神"), "search", keyword="胡桃", cursor=cursor)
    assert search_requests(fake_upstream) == []


async def test_cursor_offset_continues_same_page(providers, fake_upstream):
    provider = providers()
    items = [
        bilibili_search_item(
            f"91000000{i:02d}",
            title=f"原神 cosplay 分页 {i}",
            desc="#原神# cosplay",
            image_urls=[bilibili_image_url(f"page{i}", 0)],
        )
        for i in range(12)
    ]
    fake_upstream.bilibili_search = bilibili_search_payload(items)
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor="0|1|4")
    assert [post["post_id"] for post in page.posts] == [f"91000000{i:02d}" for i in range(4, 12)]
    request = search_requests(fake_upstream)[-1]
    assert request.url.params["page"] == "1"  # 同一页，从 offset 继续
    assert request.url.params["keyword"] == QUERY_POOLS["原神"][0]
    assert page.next_cursor == "1|1|0"  # 本页用完 -> 下一个 query 首页


async def test_cursor_moves_to_next_page_when_page_exhausted(providers, fake_upstream):
    provider = providers()
    first = [
        bilibili_search_item(
            "9400000001",
            title="原神 cosplay 第一页",
            desc="#原神# cosplay",
            image_urls=[bilibili_image_url("p1", 0)],
        ),
        bilibili_search_item(
            "9400000002",
            title="原神 cosplay 第一页 2",
            desc="#原神# cosplay",
            image_urls=[bilibili_image_url("p1b", 0)],
        ),
    ]
    second = [
        bilibili_search_item(
            f"94000001{i:02d}",
            title=f"原神 cosplay 第二页 {i}",
            desc="#原神# cosplay",
            image_urls=[bilibili_image_url(f"p2-{i}", 0)],
        )
        for i in range(8)
    ]
    key = QUERY_POOLS["原神"][0]
    fake_upstream.bilibili_search_pages = {
        f"{key}|1": bilibili_search_payload(first, page=1, num_pages=2),
        f"{key}|2": bilibili_search_payload(second, page=2, num_pages=2),
    }
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert [post["post_id"] for post in page.posts] == [
        "9400000001",
        "9400000002",
        *[f"94000001{i:02d}" for i in range(6)],
    ]
    assert page.next_cursor == "0|2|6"  # 第二页还剩 2 条没处理
    assert len(search_requests(fake_upstream)) == 2
    assert search_requests(fake_upstream)[-1].url.params["page"] == "2"


async def test_cursor_switches_to_next_query_when_query_exhausted(providers, fake_upstream):
    provider = providers()
    second_query = QUERY_POOLS["原神"][1]
    items = [
        bilibili_search_item(
            f"95000000{i:02d}",
            title=f"原神 cosplay 下一个查询 {i}",
            desc="#原神# cosplay",
            image_urls=[bilibili_image_url(f"q{i}", 0)],
        )
        for i in range(8)
    ]
    fake_upstream.bilibili_search_pages = {
        f"{QUERY_POOLS['原神'][0]}|1": bilibili_search_payload([], num_pages=1),
        f"{second_query}|1": bilibili_search_payload(items, num_pages=1),
    }
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert [post["post_id"] for post in page.posts] == [f"95000000{i:02d}" for i in range(8)]
    assert page.next_cursor == "2|1|0"  # 第二个 query 整页用完 -> 切到第三个 query
    requests = search_requests(fake_upstream)
    assert len(requests) == 2
    assert requests[-1].url.params["keyword"] == second_query
    assert requests[-1].url.params["page"] == "1"


async def test_pool_exhausted_returns_none(providers, fake_upstream):
    provider = providers()
    fake_upstream.bilibili_search = bilibili_search_payload([], num_pages=1)
    page = await provider.feed(
        game_of(provider, "原神"), "hot", cursor=last_query_cursor("原神")
    )
    assert page.posts == []
    assert page.next_cursor is None
    assert page.has_more is False
    assert len(search_requests(fake_upstream)) == 1


async def test_query_index_out_of_range_returns_empty_page(providers, fake_upstream):
    provider = providers()
    cursor = f"{len(QUERY_POOLS['原神'])}|1|0"
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor=cursor)
    assert page.posts == []
    assert page.next_cursor is None
    assert page.has_more is False
    assert search_requests(fake_upstream) == []  # 不抛错也不打上游


async def test_page_above_max_page_returns_empty_page(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor=f"0|{MAX_PAGE + 1}|0")
    assert page.posts == []
    assert page.next_cursor is None
    assert search_requests(fake_upstream) == []


async def test_feed_stops_after_max_requests(providers, fake_upstream):
    provider = providers()
    fake_upstream.bilibili_search = bilibili_search_payload([], num_pages=MAX_PAGE)
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert page.posts == []
    assert len(search_requests(fake_upstream)) == MAX_REQUESTS_PER_FEED
    assert page.next_cursor == "0|4|0"  # 预算用尽，游标指向下一次该取的页
    assert page.has_more is True


async def test_search_pagination_cursor_roundtrip(providers, fake_upstream):
    provider = providers()
    game = game_of(provider, "原神")
    first = await provider.feed(game, "search", keyword="胡桃")
    assert first.next_cursor == "1|8"

    second = await provider.feed(game, "search", keyword="胡桃", cursor=first.next_cursor)
    assert second.posts == [] or second.posts  # 结构正确即可，下面是关键断言
    assert search_requests(fake_upstream)[-1].url.params["page"] == "1"
    # 默认搜索页只有一页：offset 用尽后不再翻页
    assert second.next_cursor is None
    assert second.has_more is False


async def test_search_moves_to_next_page(providers, fake_upstream):
    provider = providers()
    first = [
        bilibili_search_item(
            "9600000001",
            title="原神 cosplay 搜索第一页",
            desc="#原神# cosplay",
            image_urls=[bilibili_image_url("s1", 0)],
        )
    ]
    second = [
        bilibili_search_item(
            f"96000001{i:02d}",
            title=f"原神 cosplay 搜索第二页 {i}",
            desc="#原神# cosplay",
            image_urls=[bilibili_image_url(f"s2-{i}", 0)],
        )
        for i in range(8)
    ]
    key = "胡桃 cosplay 原神"
    fake_upstream.bilibili_search_pages = {
        f"{key}|1": bilibili_search_payload(first, page=1, num_pages=2),
        f"{key}|2": bilibili_search_payload(second, page=2, num_pages=2),
    }
    page = await provider.feed(game_of(provider, "原神"), "search", keyword="胡桃")
    assert [post["post_id"] for post in page.posts] == [
        "9600000001",
        *[f"96000001{i:02d}" for i in range(7)],
    ]
    assert page.next_cursor == "2|7"
    assert search_requests(fake_upstream)[-1].url.params["page"] == "2"


# ---------------------------------------------------------------------------
# 详情（专栏页 __INITIAL_STATE__ 解析 / 降级 / 缓存）
# ---------------------------------------------------------------------------
async def test_detail_text_images_stats_and_tags(providers, fake_upstream):
    provider = providers()
    detail = await provider.post_detail(BILIBILI_PHOTO_IDS[0])
    assert detail is not None
    assert detail["provider"] == "bilibili"
    assert detail["post_id"] == BILIBILI_PHOTO_IDS[0]
    assert detail["post_url"] == f"https://www.bilibili.com/read/cv{BILIBILI_PHOTO_IDS[0]}"
    assert detail["title"] == "原神 cosplay 原神コス 0"
    assert detail["author"] == "coser0"
    assert detail["created_at"] == 1796000000
    assert detail["content"][0] == {
        "type": "text",
        "text": "原神 cosplay 正文 0\n第二段正文 0",
    }
    assert [block["url"] for block in detail["content"][1:]] == DETAIL_IMAGES_0
    assert [image["url"] for image in detail["images"]] == DETAIL_IMAGES_0
    assert detail["images"][0]["width"] == 1080
    assert detail["images"][0]["height"] == 1920
    assert detail["stats"] == {"likes": 100, "comments": 10, "views": 0}
    assert detail["tags"] == ["原神", "cos正片"]
    assert detail["video"] is None

    request = fake_upstream.bilibili_web_requests[-1]
    assert request.url.path == f"/read/cv{BILIBILI_PHOTO_IDS[0]}/"
    assert request.url.params["from"] == "search"
    assert request.headers["referer"] == BILIBILI_REFERER
    assert request.headers["user-agent"] == DEFAULT_USER_AGENT
    assert request.headers["cookie"].startswith(f"buvid3={BILIBILI_B3}")


async def test_detail_falls_back_to_opus_api_when_page_has_no_detail(providers, fake_upstream):
    """页面只有跳转壳（无 detail）时，用最终 URL 的 opus_id 调 opus/detail 兜底。"""

    provider = providers()
    cv_id = "9200000000"
    opus_id = "1050000000000000001"
    fake_upstream.bilibili_redirects = {cv_id: opus_id}
    fake_upstream.bilibili_opus_pages = {opus_id: bilibili_state_page(None, extra="<div>跳转壳</div>")}
    fake_upstream.bilibili_opus_details = {
        opus_id: {
            "code": 0,
            "message": "0",
            "data": {
                "item": bilibili_opus_detail(
                    cv_id,
                    opus_id=opus_id,
                    title="opus 兜底标题",
                    author="opus作者",
                    pub_ts=1796500000,
                    paragraphs=[
                        bilibili_paragraph_text("opus 兜底正文"),
                        bilibili_paragraph_images(
                            [
                                {
                                    "url": "http://i2.hdslb.com/bfs/article/opus-0.jpg",
                                    "width": 720,
                                    "height": 1280,
                                }
                            ]
                        ),
                    ],
                    topics=["原神"],
                    like=7,
                    comment=2,
                )
            },
        }
    }
    detail = await provider.post_detail(cv_id)
    assert detail is not None
    assert detail["post_id"] == cv_id
    assert detail["title"] == "opus 兜底标题"
    assert detail["author"] == "opus作者"
    assert detail["created_at"] == 1796500000
    assert detail["content"][0] == {"type": "text", "text": "opus 兜底正文"}
    assert [image["url"] for image in detail["images"]] == [
        "https://i2.hdslb.com/bfs/article/opus-0.jpg"
    ]
    assert detail["stats"] == {"likes": 7, "comments": 2, "views": 0}
    assert detail["tags"] == ["原神"]
    # 第一次 /read/cv<id>/（302 到 /opus/<id>）-> /opus/<id> 页面 -> opus/detail API
    assert [r.url.path for r in fake_upstream.bilibili_web_requests] == [
        f"/read/cv{cv_id}/",
        f"/opus/{opus_id}",
    ]
    api_call = fake_upstream.bilibili_requests[-1]
    assert api_call.url.path == "/x/polymer/web-dynamic/v1/opus/detail"
    assert api_call.url.params["id"] == opus_id
    assert api_call.url.params["timezone_offset"] == "-480"


async def test_detail_shell_page_without_opus_url_returns_none(providers, fake_upstream):
    provider = providers()
    fake_upstream.bilibili_pages["9200000001"] = "<html><body>3318 字节跳转壳</body></html>"
    assert await provider.post_detail("9200000001") is None


async def test_detail_missing_page_returns_none(providers, fake_upstream):
    provider = providers()
    assert await provider.post_detail(BILIBILI_MISSING_ID) is None


@pytest.mark.parametrize("post_id", ["", "abc", "cv9000000000", "12a", "１２３", "😀"])
async def test_detail_non_numeric_id_returns_none(providers, fake_upstream, post_id):
    provider = providers()
    assert await provider.post_detail(post_id) is None
    assert fake_upstream.bilibili_web_requests == []


async def test_detail_is_cached_and_reset_clears_it(providers, fake_upstream):
    provider = providers()
    first = await provider.post_detail(BILIBILI_PHOTO_IDS[0])
    second = await provider.post_detail(BILIBILI_PHOTO_IDS[0])
    assert first == second
    assert len(fake_upstream.bilibili_web_requests) == 1

    reset_detail_cache()
    third = await provider.post_detail(BILIBILI_PHOTO_IDS[0])
    assert third is not None
    assert len(fake_upstream.bilibili_web_requests) == 2


async def test_detail_single_flight_for_same_article(providers, fake_upstream):
    provider = providers()
    fake_upstream.feed_delay = 0.05
    results = await asyncio.gather(
        *(provider.post_detail(BILIBILI_PHOTO_IDS[0]) for _ in range(3))
    )
    assert all(result is not None for result in results)
    assert len(fake_upstream.bilibili_web_requests) == 1


async def test_feed_detail_failure_does_not_break_page(providers, fake_upstream):
    """详情页全部 404：整页仍按搜索封面/摘要返回，不抛错。"""

    provider = providers()
    fake_upstream.bilibili_pages = {}
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert [post["post_id"] for post in page.posts] == BILIBILI_PHOTO_IDS[:MIN_PAGE_POSTS]
    assert page.posts[0]["cover"] == "https://i0.hdslb.com/bfs/article/gs0-0.jpg"
    assert page.posts[0]["text"] == "#原神# 原神 cosplay 摘要 0"
    assert page.posts[0]["author"] == "coser0"
    assert page.posts[0]["created_at"] == 1795000000


# ---------------------------------------------------------------------------
# 纯函数
# ---------------------------------------------------------------------------
def test_extract_initial_state_handles_braces_in_strings():
    html = '<script>window.__INITIAL_STATE__={"detail":{"id_str":"1","text":"}brace{"}};</script>'
    state = _extract_initial_state(html)
    assert state is not None
    assert state["detail"]["text"] == "}brace{"
    spaced = '<script>window.__INITIAL_STATE__ = {"detail": {"id_str": "2"}};</script>'
    assert _extract_initial_state(spaced)["detail"]["id_str"] == "2"
    assert _extract_initial_state("<html></html>") is None
    assert _extract_initial_state("window.__INITIAL_STATE__=null;") is None
    assert _extract_initial_state("") is None


def test_topic_tags_strip_super_topic_suffix():
    assert _topic_tags("#原神# cosplay #原神[超话]# #cos正片#") == ["原神", "cos正片"]
    assert _topic_tags("没有话题", "") == []


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("//i0.hdslb.com/bfs/article/a.jpg", "https://i0.hdslb.com/bfs/article/a.jpg"),
        ("http://i1.hdslb.com/bfs/article/b.jpg", "https://i1.hdslb.com/bfs/article/b.jpg"),
        ("https://i2.hdslb.com/bfs/article/c.jpg", "https://i2.hdslb.com/bfs/article/c.jpg"),
        ("/bfs/article/d.jpg", ""),
        ("ftp://i0.hdslb.com/e.jpg", ""),
        ("", ""),
    ],
)
def test_image_url_normalization(raw, expected):
    assert _image_url(raw) == expected


def test_post_title_fallbacks():
    assert _post_title("搜索标题", None, "正文", "作者") == "搜索标题"
    assert _post_title("", {"title": "详情标题"}, "正文", "作者") == "详情标题"
    assert _post_title("", None, "正文第一行\n第二行", "作者") == "正文第一行"
    assert _post_title("", None, "", "作者") == "@作者"
    assert _post_title("", None, "", "") == ""


def test_title_truncated_to_80_codepoints():
    long_title = "原神 cosplay " + "长" * 100
    assert len(_clean_title(long_title)) == 80
    assert _clean_title('<em class="keyword">原神</em> cosplay') == "原神 cosplay"


def test_post_url_requires_digits():
    assert post_url("9000000000") == "https://www.bilibili.com/read/cv9000000000"
    assert post_url("abc") == ""


def test_prescreen_accepts_only_matching_partitions():
    genshin = bilibili_search_item("1", title="原神 cosplay 测试", desc="")
    assert _prescreen_ok(genshin, "原神") is True
    assert _prescreen_ok(genshin, COSPLAY_ID) is False  # 命中游戏别名 -> 不进综合分区
    assert _prescreen_ok(genshin, "鸣潮") is False
    no_cos = bilibili_search_item("1", title="原神 新版本前瞻", desc="")
    assert _prescreen_ok(no_cos, "原神") is False
    video = bilibili_search_item("1", title="原神 cosplay 视频", desc="", kind="video")
    assert _prescreen_ok(video, "原神") is False
    other = bilibili_search_item("1", title="碧蓝航线 cosplay", desc="")
    assert _prescreen_ok(other, COSPLAY_ID) is True


def test_parse_opus_detail_requires_dict():
    assert _parse_opus_detail(None, "123") is None
    assert _parse_opus_detail("x", "123") is None
    info = _parse_opus_detail({}, "123")
    assert info is not None and info["post_id"] == "123"


# ---------------------------------------------------------------------------
# 路由层集成：/api/feed、/api/posts、媒体中转
# ---------------------------------------------------------------------------
async def test_api_meta_feed_and_detail_for_bilibili(api):
    meta = await api.client.get("/api/meta")
    providers_list = meta.json()["providers"]
    assert [item["id"] for item in providers_list] == [
        "miyoushe",
        "skland",
        "kuro",
        "qq",
        "weibo",
        "bilibili",
        "hoyolab",
        "x",
    ]
    bili_meta = next(item for item in providers_list if item["id"] == "bilibili")
    assert bili_meta["name"] == "Bilibili"
    assert [game["id"] for game in bili_meta["games"]] == [*GAME_ORDER, COSPLAY_ID]
    assert bili_meta["games"][-1]["name"] == COSPLAY_NAME
    assert [source["id"] for source in bili_meta["games"][0]["sources"]] == [
        "hot",
        "latest",
        "search",
    ]

    feed = await api.client.get(
        "/api/feed",
        params={"provider": "bilibili", "game": "原神", "source": "hot", "count": 3},
    )
    assert feed.status_code == 200
    body = feed.json()
    assert body["provider"] == "bilibili"
    assert body["game"] == "原神"
    assert body["source"] == "hot"
    assert body["next_cursor"] == "0|1|8"
    assert body["has_more"] is True
    assert [post["post_id"] for post in body["posts"]] == BILIBILI_PHOTO_IDS[:MIN_PAGE_POSTS]
    assert body["images"][0]["provider"] == "bilibili"
    assert body["images"][0]["url"] == DETAIL_IMAGES_0[0]
    assert body["images"][0]["post_url"] == f"https://www.bilibili.com/read/cv{BILIBILI_PHOTO_IDS[0]}"
    assert len(body["images"]) == 3  # count 截断

    detail = await api.client.get(
        f"/api/posts/{BILIBILI_PHOTO_IDS[0]}", params={"provider": "bilibili"}
    )
    assert detail.status_code == 200
    assert detail.json()["stats"] == {"likes": 100, "comments": 10, "views": 0}

    search = await api.client.get(
        "/api/feed",
        params={"provider": "bilibili", "game": "原神", "source": "search", "keyword": "胡桃"},
    )
    assert search.status_code == 200
    assert search.json()["keyword"] == "胡桃"
    assert api.upstream.bilibili_requests[-1].url.params["keyword"] == "胡桃 cosplay 原神"

    missing_kw = await api.client.get(
        "/api/feed", params={"provider": "bilibili", "game": "原神", "source": "search"}
    )
    assert missing_kw.status_code == 400
    assert missing_kw.json()["code"] == "bad_request"


async def test_api_missing_post_is_404(api):
    response = await api.client.get(
        f"/api/posts/{BILIBILI_MISSING_ID}", params={"provider": "bilibili"}
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


@pytest.mark.parametrize(
    "params",
    [
        {"source": "hot", "cursor": "0"},
        {"source": "hot", "cursor": "0|1"},
        {"source": "hot", "cursor": "abc"},
        {"source": "hot", "cursor": "-1|1|0"},
        {"source": "hot", "cursor": "0|0|0"},
        {"source": "latest", "cursor": "1|0|0|0"},
        {"source": "search", "keyword": "胡桃", "cursor": "abc"},
        {"source": "search", "keyword": "胡桃", "cursor": "0|0"},
        {"source": "search", "keyword": "胡桃", "cursor": "1|0|0"},
    ],
)
async def test_api_invalid_bilibili_cursors_are_400(api, params):
    response = await api.client.get(
        "/api/feed", params={"provider": "bilibili", "game": "原神", **params}
    )
    assert response.status_code == 400
    assert response.json()["code"] == "bad_request"
    assert api.upstream.bilibili_requests == []


async def test_api_valid_bilibili_cursors_are_accepted(api):
    hot = await api.client.get(
        "/api/feed",
        params={"provider": "bilibili", "game": "原神", "source": "hot", "cursor": "0|2|3"},
    )
    assert hot.status_code == 200
    hot_searches = [
        r for r in api.upstream.bilibili_requests if r.url.path.endswith("/search/type")
    ]
    assert hot_searches[-1].url.params["page"] == "2"
    search = await api.client.get(
        "/api/feed",
        params={
            "provider": "bilibili",
            "game": "原神",
            "source": "search",
            "keyword": "胡桃",
            "cursor": "2|5",
        },
    )
    assert search.status_code == 200
    search_requests = [
        r for r in api.upstream.bilibili_requests if r.url.path.endswith("/search/type")
    ]
    assert search_requests[-1].url.params["page"] == "2"


@pytest.mark.parametrize("post_id", ["abc", "cv9000000000", "12a", " 12 "])
async def test_api_bilibili_post_id_must_be_numeric(api, post_id):
    response = await api.client.get(f"/api/posts/{post_id}", params={"provider": "bilibili"})
    assert response.status_code == 400
    assert api.upstream.bilibili_requests == []


async def test_api_image_redirects_bilibili_cdn_without_stream(api):
    """B 站图片 CDN 有 ACAO + 强缓存：/api/image 默认 302 直连，不强制流式、不带 Referer。"""

    url = DETAIL_IMAGES_0[0]
    response = await api.client.get("/api/image", params={"url": url})
    assert response.status_code == 302
    assert response.headers["location"] == url
    assert api.upstream.image_requests == []

    by_provider = await api.client.get("/api/image", params={"url": url, "provider": "bilibili"})
    assert by_provider.status_code == 302

    streamed = await api.client.get("/api/image", params={"url": url, "stream": "1"})
    assert streamed.status_code == 200
    assert streamed.headers["content-type"].startswith("image/jpeg")
    assert "referer" not in api.upstream.image_requests[-1].headers

    sub = await api.client.get("/api/image", params={"url": "https://sub.hdslb.com/a.jpg"})
    assert sub.status_code == 302
    bad = await api.client.get("/api/image", params={"url": "https://evil.example.com/a.jpg"})
    assert bad.status_code == 400


async def test_api_download_accepts_bilibili_cdn(api):
    response = await api.client.get(
        "/api/download", params={"url": DETAIL_IMAGES_0[0], "provider": "bilibili"}
    )
    assert response.status_code == 200
    assert response.headers["content-disposition"].startswith("attachment;")
    assert "referer" not in api.upstream.image_requests[-1].headers
