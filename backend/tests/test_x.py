"""X (Twitter) provider：meta、搜索参数、过滤、视频映射、游标、错误映射与白名单。

全部走 httpx.MockTransport（FakeUpstream 假 X-Proxy），测试进程不产生任何外网连接，
也不接触任何 X Cookie（cosgallery 只认 X-Proxy）。
"""

from __future__ import annotations

import httpx
import pytest
import pytest_asyncio
from conftest import (
    X_BA_TWEET_ID,
    X_MISSING_TWEET_ID,
    X_NO_COS_TWEET_ID,
    X_OTHER_GAME_TWEET_ID,
    X_PHOTO_TWEET_ID,
    X_PLAIN_TWEET_ID,
    X_PROXY_BASE,
    X_PROXY_HOST,
    X_SENSITIVE_TWEET_ID,
    X_SILVER_COS_TWEET_ID,
    X_SILVER_NO_COS_TWEET_ID,
    X_TAG_COS_TWEET_ID,
    X_VIDEO_TWEET_ID,
    X_WUWA_TWEET_ID,
    FakeUpstream,
    make_settings,
    x_photo_media,
    x_search_payload,
    x_tweet,
    x_video_media,
)

from cosgallery.constants import MAX_CURSOR_LENGTH
from cosgallery.errors import UpstreamError
from cosgallery.providers.base import Provider, flatten_images
from cosgallery.providers.x import (
    COSPLAY_ID,
    COSPLAY_NAME,
    GAME_ALIASES,
    GAME_ORDER,
    MAX_REQUESTS_PER_FEED,
    MIN_PAGE_POSTS,
    QUERY_POOLS,
    SOURCE_PRODUCTS,
    XProvider,
    _hashtags,
    build_search_query,
    has_cos,
    matches_alias,
    media_url,
    parse_count,
)
from cosgallery.security import validate_image_url

#: 默认页里原神分区应收录的帖子（10 条图片帖按顺序 + 1 条视频帖）
GENSHIN_PHOTO_IDS = [f"2124455279358247{i:02d}" for i in range(10)]


@pytest_asyncio.fixture
async def providers(tmp_path, fake_upstream: FakeUpstream):
    transport = httpx.MockTransport(fake_upstream.handler)
    created = []

    def make(**overrides):
        provider = XProvider(make_settings(tmp_path, **overrides), transport=transport)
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
# meta：10 个分区 / 固定来源顺序
# ---------------------------------------------------------------------------
def test_meta_games_sources_and_cosplay(providers):
    provider = providers()
    assert isinstance(provider, Provider)  # 满足 providers/base.py 的 Protocol
    meta = provider.list_meta()
    assert meta.id == "x"
    assert meta.name == "X (Twitter)"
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
    # 每个分区：hot 在前（默认来源）、latest 其后、search 放最后
    for game in meta.games:
        assert [source.id for source in game.sources] == ["hot", "latest", "search"]
        assert [source.label for source in game.sources] == ["热门", "最新", "搜索"]

    cosplay = meta.game(COSPLAY_ID)
    assert cosplay is not None
    assert cosplay.name == COSPLAY_NAME

    # 游戏名 / 别名解析
    assert meta.game("原神").id == "原神"
    assert meta.game("Genshin").id == "原神"
    assert meta.game("星铁").id == "星穹铁道"
    assert meta.game("ZZZ").id == "绝区零"
    # 白银之城插在终末地之后、异环之前；各语言/写法别名都能解析到同一分区
    assert GAME_ORDER.index("白银之城") == GAME_ORDER.index("终末地") + 1
    assert GAME_ORDER.index("异环") == GAME_ORDER.index("白银之城") + 1
    for alias in (
        "白银之城",
        "白银城",
        "白銀之城",
        "白銀の城",
        "SilverPalace",
        "silver palace",
        "실버팰리스",
        "シルバーパレス",
    ):
        assert meta.game(alias).id == "白银之城"
    assert meta.game(None).id == "原神"  # 省略 game -> 第一个分区


def test_source_products_mapping():
    assert SOURCE_PRODUCTS == {"hot": "top", "latest": "latest"}
    assert MIN_PAGE_POSTS == 8
    assert MAX_REQUESTS_PER_FEED == 3


# ---------------------------------------------------------------------------
# 请求构造：X-Proxy 地址、q / f 参数、#话题 查询
# ---------------------------------------------------------------------------
async def test_feed_uses_x_proxy_host_and_top_product(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")

    request = fake_upstream.x_requests[-1]
    assert request.url.host == X_PROXY_HOST
    assert request.url.path == "/api/search"
    params = request.url.params
    assert params["q"] == "#cosplay #原神"  # query 池第一个（#话题 搜索原样发出）
    assert params["f"] == "top"  # hot -> f=top
    assert "cursor" not in params  # 首页不带 cursor
    assert params["q"] == QUERY_POOLS["原神"][0]

    assert len(page.posts) == 11  # 10 张图片帖 + 1 条视频帖（其余被过滤/去重）
    assert page.posts[0]["post_id"] == X_PHOTO_TWEET_ID
    # 已够 8 条：只请求一次；当前 query 还有后续 query 池 -> next_cursor 指向池 1
    assert len(fake_upstream.x_requests) == 1
    assert page.next_cursor == "1|"
    assert page.has_more is True


async def test_feed_latest_product(providers, fake_upstream):
    provider = providers()
    before = len(fake_upstream.x_requests)
    await provider.feed(game_of(provider, "星穹铁道"), "latest")
    # 命中率低时 feed 会继续往后翻 query，但每一次请求的 f 都是 latest
    requests = fake_upstream.x_requests[before:]
    assert requests
    assert all(request.url.params["f"] == "latest" for request in requests)
    assert requests[0].url.params["q"] == QUERY_POOLS["星穹铁道"][0]


async def test_every_partition_has_query_pool_and_aliases():
    assert set(QUERY_POOLS) == set(GAME_ALIASES) | {COSPLAY_ID}
    assert [QUERY_POOLS["原神"][0], QUERY_POOLS["cosplay"][0]] == [
        "#cosplay #原神",
        "cosplay",
    ]
    assert QUERY_POOLS["cosplay"] == ("cosplay", "#cosplay", "cos", "#cos #cosplay", "#cosplay cos")
    assert QUERY_POOLS["异环"][2] == "#cosplay #NTE"
    assert GAME_ALIASES["蔚蓝档案"] == (
        "蔚蓝档案",
        "蔚藍檔案",
        "碧蓝档案",
        "碧藍檔案",
        "bluearchive",
        "ブルアカ",
        "ブルーアーカイブ",
    )
    assert GAME_ALIASES["白银之城"] == (
        "白银之城",
        "白银城",
        "白銀之城",
        "白銀の城",
        "silverpalace",
        "silver palace",
        "실버팰리스",
        "シルバーパレス",
    )
    assert QUERY_POOLS["白银之城"] == (
        "#cosplay #白银之城",
        "cosplay 白银之城",
        "#cosplay #SilverPalace",
        "SilverPalace cosplay",
        "#cosplay #白銀の城",
        "#cosplay #실버팰리스",
    )
    assert len(GAME_ORDER) == 9
    assert len(GAME_ALIASES) == 9
    assert len(QUERY_POOLS) == 10


# ---------------------------------------------------------------------------
# 搜索来源（search）：查询词补全 / 分区过滤 / 原始 cursor
# ---------------------------------------------------------------------------
def test_search_source_in_every_partition(providers):
    meta = providers().list_meta()
    for game in meta.games:
        assert [source.id for source in game.sources][-1] == "search"
        assert game.source("search").label == "搜索"
    # 默认来源仍是 hot（search 只加在最后，不改变默认）
    assert meta.games[0].sources[0].id == "hot"


@pytest.mark.parametrize(
    ("partition", "keyword", "expected"),
    [
        ("原神", "胡桃", "胡桃 cosplay 原神"),
        ("原神", "cosplay 胡桃", "cosplay 胡桃 原神"),
        # 已有 cos 词 + 命中了分区别名 -> 原样发出
        ("原神", "Genshin 胡桃 cos", "Genshin 胡桃 cos"),
        ("原神", "原神 胡桃 cosplay", "原神 胡桃 cosplay"),
        ("鸣潮", "长离", "长离 cosplay 鸣潮"),
        ("白银之城", "胡桃", "胡桃 cosplay 白银之城"),
        ("白银之城", "SilverPalace 胡桃", "SilverPalace 胡桃 cosplay"),
        ("白银之城", "실버팰리스 胡桃 cos", "실버팰리스 胡桃 cos"),
        # cosplay 综合分区不追加游戏名
        (COSPLAY_ID, "原神摄影", "原神摄影 cosplay"),
        (COSPLAY_ID, "cos 摄影", "cos 摄影"),
        ("原神", "   ", ""),
    ],
)
def test_build_search_query(providers, partition, keyword, expected):
    provider = providers()
    assert build_search_query(game_of(provider, partition), keyword) == expected


async def test_search_uses_keyword_and_latest_product(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "search", keyword="胡桃")

    request = fake_upstream.x_requests[-1]
    assert request.url.path == "/api/search"
    assert request.url.params["q"] == "胡桃 cosplay 原神"
    assert request.url.params["f"] == "latest"  # search 固定 latest（不是 hot 的 top）
    assert "cursor" not in request.url.params
    # 过滤规则不变：仍只收原神分区的 cos 帖
    assert [post["post_id"] for post in page.posts] == [*GENSHIN_PHOTO_IDS, X_VIDEO_TWEET_ID]
    assert page.next_cursor is None  # 假上游没有下一页
    assert page.has_more is False


async def test_search_still_filters_by_partition(providers, fake_upstream):
    provider = providers()

    cosplay = await provider.feed(game_of(provider, COSPLAY_ID), "search", keyword="cos")
    assert fake_upstream.x_requests[-1].url.params["q"] == "cos"  # 综合分区不追加游戏名
    assert [post["post_id"] for post in cosplay.posts] == [
        X_OTHER_GAME_TWEET_ID,
        X_TAG_COS_TWEET_ID,
    ]

    wuwa = await provider.feed(game_of(provider, "鸣潮"), "search", keyword="长离")
    assert fake_upstream.x_requests[-1].url.params["q"] == "长离 cosplay 鸣潮"
    assert [post["post_id"] for post in wuwa.posts] == [X_WUWA_TWEET_ID]


async def test_search_uses_raw_cursor_and_skips_empty_pages(providers, fake_upstream):
    # 第 1 页过滤后为空 -> 继续按 X-Proxy 的原始 cursor 往后翻
    fake_upstream.x_search = []
    fake_upstream.x_cursor = "CUR-A"
    fake_upstream.x_search_pages["CUR-A"] = x_search_payload(
        [
            x_tweet(
                tweet_id="2124455279358249444",
                text="胡桃 cosplay 原神 検索",
                media=[x_photo_media("search-0", 0)],
            )
        ],
        cursor="CUR-B",
    )
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "search", keyword="胡桃")

    assert len(fake_upstream.x_requests) == 2
    first, second = fake_upstream.x_requests
    assert first.url.params["q"] == "胡桃 cosplay 原神"
    assert "cursor" not in first.url.params
    assert second.url.params["cursor"] == "CUR-A"
    assert [post["post_id"] for post in page.posts] == ["2124455279358249444"]
    # search 的 next_cursor 就是上游原始 cursor（不是 hot/latest 的「序号|cursor」）
    assert page.next_cursor == "CUR-B"
    assert page.has_more is True

    # 用原始 cursor 继续翻页：直接透传，不做复合编码
    fake_upstream.x_search_pages["CUR-B"] = x_search_payload([], cursor=None)
    tail = await provider.feed(
        game_of(provider, "原神"), "search", keyword="胡桃", cursor="CUR-B"
    )
    assert fake_upstream.x_requests[-1].url.params["cursor"] == "CUR-B"
    assert tail.posts == []
    assert tail.next_cursor is None
    assert tail.has_more is False


async def test_search_empty_pages_stop_after_three_requests(providers, fake_upstream):
    fake_upstream.x_search = []
    fake_upstream.x_cursor = "CUR-A"
    fake_upstream.x_search_pages["CUR-A"] = x_search_payload([], cursor="CUR-B")
    fake_upstream.x_search_pages["CUR-B"] = x_search_payload([], cursor="CUR-C")
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "search", keyword="胡桃")

    assert len(fake_upstream.x_requests) == MAX_REQUESTS_PER_FEED  # 最多往后翻 3 页
    assert page.posts == []
    assert page.next_cursor == "CUR-C"  # 预算用尽：透出当前 cursor，前端可继续翻
    assert page.has_more is True


async def test_search_requires_keyword(providers, fake_upstream):
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "search")
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "search", keyword="   ")
    assert fake_upstream.x_requests == []  # 空关键词绝不发请求


async def test_search_tags_and_text(providers):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "search", keyword="胡桃")
    video = page.posts[-1]
    assert video["tags"] == ["原神"]  # 正文 hashtag（去掉 #）
    assert video["text"] == "原神 cosplay 動画 #原神"

    detail = await provider.post_detail(X_VIDEO_TWEET_ID)
    assert detail["tags"] == ["原神"]


def test_hashtag_extraction():
    assert _hashtags("#cos #原神 #コスプレ") == ["cos", "原神", "コスプレ"]
    assert _hashtags("#cos #cos #原神") == ["cos", "原神"]  # 去重
    assert _hashtags("cosplay 没有话题") == []
    assert _hashtags("") == []

# ---------------------------------------------------------------------------
# 过滤：sensitive / 纯文字 / 无 cos / 分区归类 / 综合分区
# ---------------------------------------------------------------------------
async def test_feed_filters_and_maps_posts(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    ids = [post["post_id"] for post in page.posts]

    assert ids == [*GENSHIN_PHOTO_IDS, X_VIDEO_TWEET_ID]
    for skipped in (
        X_SENSITIVE_TWEET_ID,  # sensitive=true
        X_PLAIN_TWEET_ID,  # 没有 media 的纯文字帖
        X_NO_COS_TWEET_ID,  # 与 cos 无关
        X_WUWA_TWEET_ID,  # 鸣潮
        X_BA_TWEET_ID,  # 蔚蓝档案
        X_SILVER_COS_TWEET_ID,  # 白银之城
        X_SILVER_NO_COS_TWEET_ID,  # 白银之城但没有 cos
        X_OTHER_GAME_TWEET_ID,  # 其他游戏
        X_TAG_COS_TWEET_ID,  # cos 但没有原神别名
    ):
        assert skipped not in ids

    photo_post = page.posts[0]
    assert photo_post["provider"] == "x"
    assert photo_post["post_id"] == X_PHOTO_TWEET_ID
    assert photo_post["post_url"] == f"https://x.com/coser0/status/{X_PHOTO_TWEET_ID}"
    assert photo_post["author"] == "X 作者 coser0"
    assert photo_post["post_type"] == 0
    assert photo_post["video"] is None
    assert photo_post["image_count"] == 2
    assert photo_post["images"] == [
        {
            "url": X_PROXY_BASE + "/media/pbs.twimg.com/media/gs0-0?format=jpg&name=large",
            "width": 1200,
            "height": 1600,
        },
        {
            "url": X_PROXY_BASE + "/media/pbs.twimg.com/media/gs0-1?format=jpg&name=large",
            "width": 1200,
            "height": 1600,
        },
    ]
    assert photo_post["cover"] == photo_post["images"][0]["url"]
    # 二步筛选字段：正文纯文本 + hashtag（本贴没有话题标签）
    assert photo_post["tags"] == []
    assert photo_post["text"] == "Genshin cosplay 原神コス 0 &amp; more\n第二行不参与标题"


async def test_feed_other_game_partitions(providers, fake_upstream):
    provider = providers()

    before = len(fake_upstream.x_requests)
    wuwa = await provider.feed(game_of(provider, "鸣潮"), "hot")
    assert [post["post_id"] for post in wuwa.posts] == [X_WUWA_TWEET_ID]
    assert fake_upstream.x_requests[before].url.params["q"] == QUERY_POOLS["鸣潮"][0]

    blue = await provider.feed(game_of(provider, "蔚蓝档案"), "hot")
    assert [post["post_id"] for post in blue.posts] == [X_BA_TWEET_ID]


async def test_feed_silver_palace_partition_and_cos_exclusion(providers, fake_upstream):
    """白银之城 Cos 帖归入白银之城分区；无 cos 帖被过滤；Cosplay 综合排除白银之城。"""

    aliases = (
        "白银之城",
        "白银城",
        "白銀之城",
        "白銀の城",
        "SilverPalace",
        "silver palace",
        "실버팰리스",
        "シルバーパレス",
    )
    tweets = [
        x_tweet(
            tweet_id=f"21244552793582495{i:02d}",
            text=f"{alias} cosplay 作品 {i}",
            media=[x_photo_media(f"silver{i}", 0)],
        )
        for i, alias in enumerate(aliases)
    ]
    tweets.append(
        x_tweet(
            tweet_id="2124455279358249599",
            text="白银之城 新角色 PV SilverPalace",
            media=[x_photo_media("silver-nocos", 0)],
        )
    )
    fake_upstream.x_search = tweets
    provider = providers()

    silver = await provider.feed(game_of(provider, "白银之城"), "hot")
    assert [post["post_id"] for post in silver.posts] == [
        f"21244552793582495{i:02d}" for i in range(len(aliases))
    ]
    assert "2124455279358249599" not in [post["post_id"] for post in silver.posts]
    assert len(fake_upstream.x_requests) == 1  # 8 条 >= MIN_PAGE_POSTS
    assert fake_upstream.x_requests[0].url.params["q"] == QUERY_POOLS["白银之城"][0]
    assert fake_upstream.x_requests[0].url.params["f"] == "top"
    assert silver.next_cursor == "1|"

    # Cosplay 综合分区：所有命中白银之城的 cos 帖与无 cos 帖都被排除
    cosplay = await provider.feed(game_of(provider, COSPLAY_ID), "hot")
    assert cosplay.posts == []
    assert len(fake_upstream.x_requests) == 1 + MAX_REQUESTS_PER_FEED
    assert cosplay.next_cursor == "3|"


async def test_cosplay_partition_excludes_known_games(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "cosplay"), "hot")

    # 只收「其他游戏」与「纯 #cos」的 cos 帖；9 个游戏（含白银之城）的帖子全部排除
    assert [post["post_id"] for post in page.posts] == [
        X_OTHER_GAME_TWEET_ID,
        X_TAG_COS_TWEET_ID,
    ]
    assert X_SILVER_COS_TWEET_ID not in [post["post_id"] for post in page.posts]
    assert X_SILVER_NO_COS_TWEET_ID not in [post["post_id"] for post in page.posts]
    assert page.posts[0]["title"] == "碧蓝航线 cosplay 企业"
    # 2 条 < 8：继续同 query 下一页 / 切下一个 query，最多 3 次请求
    assert len(fake_upstream.x_requests) == MAX_REQUESTS_PER_FEED
    assert page.next_cursor == "3|"
    assert page.has_more is True


# ---------------------------------------------------------------------------
# 视频帖映射：post_type=2 / video / 只放封面
# ---------------------------------------------------------------------------
async def test_video_feed_mapping(providers):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    video_post = page.posts[-1]
    poster = X_PROXY_BASE + "/media/pbs.twimg.com/amplify_video_thumb/gv0.jpg"

    assert video_post["post_id"] == X_VIDEO_TWEET_ID
    assert video_post["post_type"] == 2
    assert video_post["video"] == {
        "id": X_VIDEO_TWEET_ID,
        "cover": poster,
        "width": 720,
        "height": 1280,
    }
    # 视频帖不混入普通 photo：images 只有封面
    assert video_post["images"] == [{"url": poster, "width": 720, "height": 1280}]
    assert video_post["image_count"] == 1
    assert video_post["cover"] == poster
    assert video_post["tags"] == ["原神"]  # 正文里的 #原神
    assert video_post["text"] == "原神 cosplay 動画 #原神"

    flat = flatten_images(page.posts)
    video_images = [image for image in flat if image["video_id"] == X_VIDEO_TWEET_ID]
    assert len(video_images) == 1
    assert video_images[0]["post_type"] == 2
    assert video_images[0]["url"] == poster
    assert all(
        image["video_id"] is None and image["post_type"] == 0
        for image in flat
        if image["video_id"] != X_VIDEO_TWEET_ID
    )


async def test_video_without_poster_is_skipped(providers, fake_upstream):
    fake_upstream.x_search = [
        x_tweet(
            tweet_id="2124455279358248888",
            text="原神 cosplay 无封面视频",
            media=[x_video_media("noposter", with_poster=False)],
        )
    ]
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert page.posts == []


# ---------------------------------------------------------------------------
# 媒体绝对地址 / 标题
# ---------------------------------------------------------------------------
def test_media_url_helper():
    assert media_url(X_PROXY_BASE, "/media/a.jpg") == X_PROXY_BASE + "/media/a.jpg"
    assert media_url(X_PROXY_BASE, "media/a.jpg") == X_PROXY_BASE + "/media/a.jpg"
    assert media_url(X_PROXY_BASE, "https://cdn.example/a.jpg") == "https://cdn.example/a.jpg"
    assert media_url(X_PROXY_BASE, None) == ""
    assert media_url(X_PROXY_BASE + "/", "/media/a.jpg") == X_PROXY_BASE + "/media/a.jpg"


async def test_title_decodes_entities_and_first_line(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    # 第一行 + HTML 实体解码（&amp; -> &）；第二行不参与标题
    assert page.posts[0]["title"] == "Genshin cosplay 原神コス 0 & more"


async def test_title_and_author_fallbacks(providers, fake_upstream):
    fake_upstream.x_search = [
        x_tweet(
            tweet_id="2124455279358247777",
            text="原神 cosplay 有标题\n第二行不参与标题",
            screen_name="hanako",
            name="",
            media=[x_photo_media("fallback", 0)],
        )
    ]
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert [post["title"] for post in page.posts] == ["原神 cosplay 有标题"]
    # author.name 为空 -> 回退 @screenName
    assert page.posts[0]["author"] == "@hanako"


# ---------------------------------------------------------------------------
# 详情：正文 / 图片 / 视频块 / stats
# ---------------------------------------------------------------------------
async def test_detail_photo_content_and_stats(providers, fake_upstream):
    provider = providers()
    detail = await provider.post_detail(X_PHOTO_TWEET_ID)
    assert detail is not None
    assert detail["provider"] == "x"
    assert detail["post_id"] == X_PHOTO_TWEET_ID
    assert detail["post_url"] == f"https://x.com/coser0/status/{X_PHOTO_TWEET_ID}"
    assert detail["title"] == "Genshin cosplay 原神コス 0 & more"
    assert detail["author"] == "X 作者 coser0"
    assert detail["created_at"] == 1796918506  # 2026-12-10T16:01:46Z
    assert detail["content"][0] == {
        "type": "text",
        "text": "Genshin cosplay 原神コス 0 &amp; more\n第二行不参与标题",
    }
    assert detail["content"][1] == {
        "type": "image",
        "url": X_PROXY_BASE + "/media/pbs.twimg.com/media/gs0-0?format=jpg&name=large",
        "width": 1200,
        "height": 1600,
    }
    assert detail["images"] == [
        {
            "url": X_PROXY_BASE + "/media/pbs.twimg.com/media/gs0-0?format=jpg&name=large",
            "width": 1200,
            "height": 1600,
        },
        {
            "url": X_PROXY_BASE + "/media/pbs.twimg.com/media/gs0-1?format=jpg&name=large",
            "width": 1200,
            "height": 1600,
        },
    ]
    assert detail["video"] is None
    # views 是 "64.6K" 字符串
    assert detail["stats"] == {"likes": 2150, "comments": 3, "views": 64600}

    request = fake_upstream.x_requests[-1]
    assert request.url.path == f"/api/tweet/{X_PHOTO_TWEET_ID}"
    assert request.url.host == X_PROXY_HOST


async def test_detail_video_block(providers, fake_upstream):
    provider = providers()
    detail = await provider.post_detail(X_VIDEO_TWEET_ID)
    assert detail is not None
    poster = X_PROXY_BASE + "/media/pbs.twimg.com/amplify_video_thumb/gv0.jpg"
    url = (
        X_PROXY_BASE
        + "/media/video.twimg.com/ext_tw_video/gv0/pu/vid/720x1280/gv0.mp4"
    )
    assert detail["images"] == []  # images 只放普通 photo
    assert detail["tags"] == ["原神"]
    assert detail["video"] == {
        "id": X_VIDEO_TWEET_ID,
        "cover": poster,
        "width": 720,
        "height": 1280,
        "duration": 12,  # 12345ms -> 12 秒
        "url": url,
    }
    assert detail["content"][0] == {"type": "text", "text": "原神 cosplay 動画 #原神"}
    assert detail["content"][-1] == {
        "type": "video",
        "url": url,
        "cover": poster,
        "width": 720,
        "height": 1280,
        "duration": 12,
    }
    assert detail["stats"] == {"likes": 2150, "comments": 3, "views": 64600}


async def test_detail_title_falls_back_to_screen_name(providers, fake_upstream):
    tweet = x_tweet(
        tweet_id="2124455279358247779",
        text="   \n   ",
        screen_name="empty",
        name="",
        media=[x_photo_media("empty", 0)],
    )
    fake_upstream.x_details[tweet["id"]] = {"tweet": tweet, "replies": []}
    provider = providers()
    detail = await provider.post_detail(tweet["id"])
    assert detail is not None
    assert detail["title"] == "@empty"  # 正文为空 -> 标题回退 @screenName
    assert detail["author"] == "@empty"


async def test_detail_404_returns_none(providers, fake_upstream):
    provider = providers()
    assert await provider.post_detail(X_MISSING_TWEET_ID) is None
    request = fake_upstream.x_requests[-1]
    assert request.url.path == f"/api/tweet/{X_MISSING_TWEET_ID}"


def test_parse_count_views():
    assert parse_count("64.6K") == 64600
    assert parse_count("1.2M") == 1200000
    assert parse_count("3,456") == 3456
    assert parse_count("1234") == 1234
    assert parse_count(88) == 88
    assert parse_count("1.5万") == 15000
    assert parse_count(None) == 0
    assert parse_count("") == 0
    assert parse_count("not-a-number") == 0


# ---------------------------------------------------------------------------
# 游标：query 轮换 / 长游标 / 非法游标
# ---------------------------------------------------------------------------
def _genshin_page(count: int, start: int, *, cursor: str | None) -> dict:
    return x_search_payload(
        [
            x_tweet(
                tweet_id=f"2124455279358249{start + i:03d}",
                text=f"原神 cosplay 第{start + i}条",
                media=[x_photo_media(f"rot{start + i}", 0)],
            )
            for i in range(count)
        ],
        cursor=cursor,
    )


async def test_cursor_same_query_then_next_query(providers, fake_upstream):
    pool = QUERY_POOLS["原神"]
    fake_upstream.x_search_by_query[pool[0]] = _genshin_page(3, 1, cursor="CUR-A")
    fake_upstream.x_search_pages["CUR-A"] = _genshin_page(8, 4, cursor=None)

    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")

    assert [post["post_id"] for post in page.posts] == [
        f"2124455279358249{i:03d}" for i in range(1, 12)
    ]
    # 两页都来自同一个 query；第二页带上游 cursor
    assert len(fake_upstream.x_requests) == 2
    first, second = fake_upstream.x_requests
    assert first.url.params["q"] == pool[0]
    assert second.url.params["q"] == pool[0]
    assert "cursor" not in first.url.params
    assert second.url.params["cursor"] == "CUR-A"
    # query 用尽（cursor=None）且条数不足 -> 指向下一个 query，空 cursor
    assert page.next_cursor == "1|"
    assert page.has_more is True


async def test_cursor_follows_composite_cursor(providers, fake_upstream):
    pool = QUERY_POOLS["原神"]
    # 池 1 一页就够 8 条 -> 只请求一次，next_cursor 指向池 2
    fake_upstream.x_search_by_query[pool[1]] = _genshin_page(9, 10, cursor=None)

    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor="1|")
    assert len(fake_upstream.x_requests) == 1
    request = fake_upstream.x_requests[-1]
    assert request.url.params["q"] == pool[1]
    assert "cursor" not in request.url.params
    assert page.next_cursor == "2|"


async def test_feed_stops_after_three_requests(providers, fake_upstream):
    pool = QUERY_POOLS["原神"]
    fake_upstream.x_search_by_query[pool[0]] = _genshin_page(1, 1, cursor="CUR-A")
    fake_upstream.x_search_pages["CUR-A"] = _genshin_page(1, 2, cursor="CUR-B")
    fake_upstream.x_search_pages["CUR-B"] = _genshin_page(1, 3, cursor="CUR-C")

    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert len(fake_upstream.x_requests) == MAX_REQUESTS_PER_FEED
    assert [post["post_id"] for post in page.posts] == [
        "2124455279358249001",
        "2124455279358249002",
        "2124455279358249003",
    ]
    # 预算用尽：把当前 query 的下一个 X cursor 透出（不丢进度）
    assert page.next_cursor == "0|CUR-C"


async def test_last_query_exhausted_returns_none(providers, fake_upstream):
    fake_upstream.x_search_by_query[QUERY_POOLS["cosplay"][-1]] = _genshin_page(
        1, 20, cursor=None
    )
    provider = providers()
    page = await provider.feed(game_of(provider, "cosplay"), "hot", cursor="4|")
    assert page.next_cursor is None
    assert page.has_more is False
    assert fake_upstream.x_requests[-1].url.params["q"] == QUERY_POOLS["cosplay"][-1]


async def test_long_x_cursor_roundtrip(providers, fake_upstream):
    """X 的 GraphQL cursor 实测 428 字符：复合游标必须能原样透传。"""

    long_cursor = "D" + "A" * 427
    assert len(long_cursor) == 428
    fake_upstream.x_search_pages[long_cursor] = _genshin_page(9, 30, cursor=None)

    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor=f"0|{long_cursor}")
    assert len(fake_upstream.x_requests) == 1
    request = fake_upstream.x_requests[-1]
    assert request.url.params["cursor"] == long_cursor
    assert [post["post_id"] for post in page.posts] == [
        f"2124455279358249{30 + i:03d}" for i in range(9)
    ]
    assert page.next_cursor == "1|"
    # 后端游标上限必须放得下「索引 + 428 字符 cursor」
    assert len(f"0|{long_cursor}") <= MAX_CURSOR_LENGTH


@pytest.mark.parametrize("cursor", ["abc", "0", "9|", "-1|", "1.5|", "|DAAD"])
async def test_invalid_cursor_raises(providers, cursor):
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "hot", cursor=cursor)


async def test_empty_cursor_after_pipe_is_first_page(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor="0|")
    request = fake_upstream.x_requests[-1]
    assert "cursor" not in request.url.params
    assert len(page.posts) == 11


# ---------------------------------------------------------------------------
# 错误映射 / 未配置
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("status", [401, 429, 500, 502])
async def test_upstream_failure_raises(providers, fake_upstream, status):
    fake_upstream.x_status = status
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "hot")
    with pytest.raises(UpstreamError):
        await provider.post_detail(X_PHOTO_TWEET_ID)


async def test_non_json_response_raises(providers, fake_upstream):
    fake_upstream.x_bad_json = True
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "hot")
    with pytest.raises(UpstreamError):
        await provider.post_detail(X_PHOTO_TWEET_ID)


async def test_unconfigured_base_raises(tmp_path, fake_upstream):
    transport = httpx.MockTransport(fake_upstream.handler)
    provider = XProvider(make_settings(tmp_path, x_proxy_base=""), transport=transport)
    try:
        with pytest.raises(UpstreamError) as excinfo:
            await provider.feed(game_of(provider, "原神"), "hot")
        assert excinfo.value.detail == "未配置 X-Proxy（COS_X_PROXY_BASE）"
        with pytest.raises(UpstreamError):
            await provider.post_detail(X_PHOTO_TWEET_ID)
    finally:
        await provider.aclose()
    assert fake_upstream.x_requests == []  # 未配置时绝不发请求（更不会直连 x.com）


async def test_unknown_source_or_game_raises(providers):
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "search")


# ---------------------------------------------------------------------------
# 白名单：X 媒体不进 /api/image
# ---------------------------------------------------------------------------
def test_x_media_not_in_image_whitelist(providers):
    provider = providers()
    assert provider.image_hosts == frozenset()
    assert provider.image_suffixes == ()
    url = X_PROXY_BASE + "/media/pbs.twimg.com/media/gs0-0?format=jpg&name=large"
    with pytest.raises(ValueError):
        validate_image_url(url)
    with pytest.raises(ValueError):
        validate_image_url(url, "x")


# ---------------------------------------------------------------------------
# 过滤规则单元测试
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("cosplay", True),
        ("COSPLAY 原神", True),
        ("a cosplayer here", True),
        ("コスプレ", True),
        ("#cos #原神", True),
        ("今日はcosの日", True),
        ("cos 摄影", True),
        ("cosplay 原神", True),
        ("cosine wave", False),
        ("cosmopolitan", False),
        ("原神 写真", False),
        ("", False),
    ],
)
def test_has_cos(text, expected):
    assert has_cos(text) is expected


@pytest.mark.parametrize(
    ("text", "alias", "expected"),
    [
        ("Genshin Impact cosplay", "genshin", True),
        ("#GenshinImpact cosplay", "genshinimpact", True),
        ("原神cos 摄影", "原神", True),
        ("鳴潮 cosplay", "鳴潮", True),
        ("鸣潮 cosplay", "鸣潮", True),
        ("Wuthering Waves", "wutheringwaves", True),
        ("WuWa cosplay", "wuwa", True),
        ("neverness-to-everness cos", "neverness to everness", True),
        ("neverness to everness cos", "neverness-to-everness", True),
        ("NTE cosplay", "nte", True),
        ("internet cosplay", "nte", False),
        ("Blue Archive cosplay", "bluearchive", True),  # 去分隔符形式互相匹配
        ("internet", "nte", False),
        ("ブルアカ cosplay", "ブルアカ", True),
        ("スターレイル コスプレ", "スターレイル", True),
        ("Genshin Impact", "genshinimpact", True),  # 去分隔符形式互相匹配
        ("SilverPalace cosplay", "silverpalace", True),
        ("silver palace cosplay", "silver palace", True),
        ("silver-palace cosplay", "silverpalace", True),
        ("Silver Palace cosplay", "silverpalace", True),  # 去分隔符形式互相匹配
        ("실버팰리스 cosplay", "실버팰리스", True),
        ("シルバーパレス cosplay", "シルバーパレス", True),
        ("白銀の城 cosplay", "白銀の城", True),
        ("白銀之城 cosplay", "白銀之城", True),
        ("白银城 cosplay", "白银城", True),
        ("silverpale cosplay", "silverpalace", False),
    ],
)
def test_matches_alias(text, alias, expected):
    assert matches_alias(text, alias) is expected


# ---------------------------------------------------------------------------
# 路由层集成：注册顺序 / /api/feed / /api/posts
# ---------------------------------------------------------------------------
async def test_api_meta_and_feed_for_x(api):
    meta = await api.client.get("/api/meta")
    providers = meta.json()["providers"]
    assert [item["id"] for item in providers] == [
        "miyoushe",
        "skland",
        "kuro",
        "qq",
        "weibo",
        "bilibili",
        "hoyolab",
        "x",
    ]
    x_meta = providers[-1]
    assert x_meta["name"] == "X (Twitter)"
    assert [game["id"] for game in x_meta["games"]] == [*GAME_ORDER, COSPLAY_ID]
    assert [source["id"] for source in x_meta["games"][0]["sources"]] == [
        "hot",
        "latest",
        "search",
    ]

    feed = await api.client.get(
        "/api/feed", params={"provider": "x", "game": "原神", "source": "hot", "count": 3}
    )
    assert feed.status_code == 200
    body = feed.json()
    assert body["provider"] == "x"
    assert body["game"] == "原神"
    assert body["source"] == "hot"
    assert body["next_cursor"] == "1|"
    assert body["has_more"] is True
    assert len(body["posts"]) == 11
    assert body["images"][0]["provider"] == "x"
    assert body["images"][0]["url"].startswith(X_PROXY_BASE + "/media/")
    assert len(body["images"]) == 3  # count 截断
    # 默认请求的查询参数
    params = api.upstream.x_requests[-1].url.params
    assert params["q"] == QUERY_POOLS["原神"][0]
    assert params["f"] == "top"

    detail = await api.client.get(
        f"/api/posts/{X_PHOTO_TWEET_ID}", params={"provider": "x"}
    )
    assert detail.status_code == 200
    assert detail.json()["stats"] == {"likes": 2150, "comments": 3, "views": 64600}


async def test_api_feed_long_cursor_accepted(api):
    """428 字符的 X cursor 组成复合游标后必须能通过 /api/feed 的游标校验。"""

    long_cursor = "0|" + "D" + "A" * 427
    api.upstream.x_search_pages[long_cursor.partition("|")[2]] = x_search_payload(
        [
            x_tweet(
                tweet_id=f"21244552793582491{i:02d}",
                text=f"原神 cosplay 长游标 {i}",
                media=[x_photo_media(f"long{i}", 0)],
            )
            for i in range(9)
        ],
        cursor=None,
    )
    response = await api.client.get(
        "/api/feed",
        params={"provider": "x", "game": "原神", "source": "latest", "cursor": long_cursor},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["cursor"] == long_cursor
    assert [post["post_id"] for post in body["posts"]] == [
        f"21244552793582491{i:02d}" for i in range(9)
    ]


async def test_api_missing_post_is_404(api):
    response = await api.client.get(
        f"/api/posts/{X_MISSING_TWEET_ID}", params={"provider": "x"}
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_api_x_upstream_failure_is_502(api):
    api.upstream.x_status = 500
    response = await api.client.get(
        "/api/feed", params={"provider": "x", "game": "原神", "source": "hot"}
    )
    assert response.status_code == 502
    assert response.json()["code"] == "upstream_error"


async def test_api_x_unconfigured_is_502(api_factory):
    bundle = await api_factory(x_proxy_base="")
    response = await bundle.client.get(
        "/api/feed", params={"provider": "x", "game": "原神", "source": "hot"}
    )
    assert response.status_code == 502
    assert "未配置 X-Proxy" in response.json()["detail"]
    assert bundle.upstream.x_requests == []


async def test_api_search_for_x(api):
    feed = await api.client.get(
        "/api/feed",
        params={
            "provider": "x",
            "game": "原神",
            "source": "search",
            "keyword": "胡桃",
            "count": 2,
        },
    )
    assert feed.status_code == 200
    body = feed.json()
    assert body["source"] == "search"
    assert body["keyword"] == "胡桃"
    assert body["posts"]
    assert body["images"][0]["provider"] == "x"
    params = api.upstream.x_requests[-1].url.params
    assert params["q"] == "胡桃 cosplay 原神"
    assert params["f"] == "latest"

    missing = await api.client.get(
        "/api/feed", params={"provider": "x", "game": "原神", "source": "search"}
    )
    assert missing.status_code == 400
    assert missing.json()["code"] == "bad_request"
