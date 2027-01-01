"""微博（weibo）provider：游客 Cookie、搜索参数、过滤/标签映射、视频帖、转发帖、游标与错误映射。

全部走 httpx.MockTransport（FakeUpstream 假微博接口），测试进程不产生任何外网连接。
"""

from __future__ import annotations

from urllib.parse import parse_qs

import httpx
import pytest
import pytest_asyncio
from conftest import (
    WEIBO_AD_POST_ID,
    WEIBO_GUEST_COOKIE,
    WEIBO_HOST,
    WEIBO_MISSING_POST_ID,
    WEIBO_NO_COS_POST_ID,
    WEIBO_OTHER_GAME_POST_ID,
    WEIBO_PHOTO_IDS,
    WEIBO_PLAIN_POST_ID,
    WEIBO_RETWEET_POST_ID,
    WEIBO_TAG_COS_POST_ID,
    WEIBO_VIDEO_COVER,
    WEIBO_VIDEO_POST_ID,
    WEIBO_VISITOR_BODY,
    WEIBO_WUWA_POST_ID,
    FakeUpstream,
    make_settings,
    weibo_pics,
    weibo_search_payload,
    weibo_status,
    weibo_video_page,
)

from cosgallery.constants import (
    DEFAULT_USER_AGENT,
    IMAGE_WHITELIST,
    NUMERIC_POST_ID_PROVIDERS,
)
from cosgallery.errors import InvalidCursorError, UpstreamError
from cosgallery.providers.base import Provider, flatten_images
from cosgallery.providers.weibo import (
    COSPLAY_ID,
    COSPLAY_NAME,
    GAME_ALIASES,
    GAME_ORDER,
    GUEST_TTL_SECONDS,
    MAX_PAGE,
    MAX_REQUESTS_PER_FEED,
    MIN_PAGE_POSTS,
    QUERY_POOLS,
    VISITOR_URL,
    WeiboProvider,
    _created_at,
    _parse_page_cursor,
    _parse_search_cursor,
    _parse_visitor_cookie,
    _pic_image,
    _plain_text,
    _tags,
    _title,
    reset_guest_cache,
)
from cosgallery.security import VIDEO_HOSTS, validate_image_url, validate_video_url
from cosgallery.services import ImageService

#: 默认搜索页收录进「原神」分区的帖子（10 条图帖 + 视频帖 + 转发帖）
GENSHIN_IDS = [*WEIBO_PHOTO_IDS, WEIBO_VIDEO_POST_ID, WEIBO_RETWEET_POST_ID]


@pytest.fixture(autouse=True)
def _fresh_guest_cache():
    """游客 Cookie 是模块级缓存：每个用例前后都清空，避免用例互相影响。"""

    reset_guest_cache()
    yield
    reset_guest_cache()


@pytest_asyncio.fixture
async def providers(tmp_path, fake_upstream: FakeUpstream):
    transport = httpx.MockTransport(fake_upstream.handler)
    created = []

    def make(**overrides):
        provider = WeiboProvider(make_settings(tmp_path, **overrides), transport=transport)
        created.append(provider)
        return provider

    try:
        yield make
    finally:
        for provider in created:
            await provider.aclose()


def game_of(provider, name: str):
    return provider.list_meta().game(name)


def wb_url(status_id: str, uid: str = "9000000001") -> str:
    """post_url 规则：https://weibo.com/{user.id}/{mblogid}（假数据的 mblogid = wb + id 末 7 位）。"""

    return f"https://weibo.com/{uid}/wb{status_id[-7:]}"


# ---------------------------------------------------------------------------
# meta：10 个分区 / 固定来源顺序（与 X 源完全一致）
# ---------------------------------------------------------------------------
def test_meta_games_sources_and_cosplay(providers):
    provider = providers()
    assert isinstance(provider, Provider)  # 满足 providers/base.py 的 Protocol
    meta = provider.list_meta()
    assert meta.id == "weibo"
    assert meta.name == "微博"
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
    # 分区/别名与 X 源共用同一份定义
    assert GAME_ALIASES["原神"] == meta.game("原神").aliases
    assert meta.game("原神").id == "原神"
    assert meta.game("Genshin").id == "原神"
    assert meta.game("ZZZ").id == "绝区零"
    assert meta.game("星铁").id == "星穹铁道"


def test_whitelist_video_hosts_and_numeric_ids(providers):
    provider = providers()
    assert (provider.image_hosts, provider.image_suffixes) == IMAGE_WHITELIST["weibo"]
    assert IMAGE_WHITELIST["weibo"][0] == frozenset(
        {"wx1.sinaimg.cn", "wx2.sinaimg.cn", "wx3.sinaimg.cn", "wx4.sinaimg.cn"}
    )
    assert IMAGE_WHITELIST["weibo"][1] == (".sinaimg.cn",)
    assert "weibo" in NUMERIC_POST_ID_PROVIDERS
    assert "f.video.weibocdn.com" in VIDEO_HOSTS
    assert validate_image_url("https://wx3.sinaimg.cn/orj480/x.jpg", "weibo")
    with pytest.raises(ValueError):
        validate_image_url("https://evil.example.com/x.jpg", "weibo")
    with pytest.raises(ValueError):
        validate_image_url("http://wx3.sinaimg.cn/x.jpg", "weibo")


# ---------------------------------------------------------------------------
# 游客 Cookie：铸造参数 / 缓存 / 失效重铸
# ---------------------------------------------------------------------------
async def test_guest_cookie_mint_form_and_cache(providers, fake_upstream):
    provider = providers()
    await provider.feed(game_of(provider, "原神"), "hot")
    assert len(fake_upstream.weibo_visitor_requests) == 1
    request = fake_upstream.weibo_visitor_requests[0]
    assert str(request.url) == VISITOR_URL
    assert request.method == "POST"
    form = parse_qs(request.content.decode(), keep_blank_values=True)
    assert form["cb"] == ["visitor_gray_callback"]
    assert form["ver"] == ["20250916"]
    assert form["from"] == ["weibo"]
    assert form["webdriver"] == ["false"]
    assert form["tid"] == [""]
    assert form["return_url"] == ["https://m.weibo.cn/"]
    assert form["request_id"][0].isdigit() and len(form["request_id"][0]) == 13
    assert form["rid"] == form["request_id"]
    assert request.headers["content-type"] == "application/x-www-form-urlencoded; charset=UTF-8"
    assert request.headers["origin"] == "https://visitor.passport.weibo.cn"
    assert request.headers["referer"].startswith(
        "https://visitor.passport.weibo.cn/visitor/visitor?entry=sinawap"
    )
    assert request.headers["user-agent"].startswith("Mozilla/5.0 (iPhone")
    # 同一份游客 Cookie 在 TTL 内复用（不重复铸造）
    await provider.feed(game_of(provider, "原神"), "latest")
    assert len(fake_upstream.weibo_visitor_requests) == 1
    assert GUEST_TTL_SECONDS == 6 * 60 * 60


async def test_reset_guest_cache_forces_new_mint(providers, fake_upstream):
    provider = providers()
    await provider.feed(game_of(provider, "原神"), "hot")
    assert len(fake_upstream.weibo_visitor_requests) == 1
    reset_guest_cache()
    await provider.feed(game_of(provider, "原神"), "latest")
    assert len(fake_upstream.weibo_visitor_requests) == 2


def test_visitor_cookie_parsing():
    assert _parse_visitor_cookie(WEIBO_VISITOR_BODY) == WEIBO_GUEST_COOKIE
    assert _parse_visitor_cookie("<html>visitor system</html>") == ""


async def test_guest_cookie_expired_once_re_mints_and_retries(providers, fake_upstream):
    fake_upstream.weibo_expired_once = True
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert [post["post_id"] for post in page.posts] == GENSHIN_IDS
    # ok=-100 -> 清缓存重铸一次 -> 重试一次
    assert len(fake_upstream.weibo_requests) == 2
    assert len(fake_upstream.weibo_visitor_requests) == 2
    assert all(r.headers["cookie"] == WEIBO_GUEST_COOKIE for r in fake_upstream.weibo_requests)


async def test_guest_cookie_always_expired_raises(providers, fake_upstream):
    fake_upstream.weibo_expired = True
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "hot")
    assert len(fake_upstream.weibo_requests) == 2  # 只重试一次，不无限重铸
    with pytest.raises(UpstreamError):
        await provider.post_detail(WEIBO_PHOTO_IDS[0])


@pytest.mark.parametrize("failure", ["status", "body"])
async def test_visitor_mint_failure_raises(providers, fake_upstream, failure):
    if failure == "status":
        fake_upstream.weibo_visitor_status = 500
    else:
        fake_upstream.weibo_visitor_body = "<html>visitor system</html>"
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "hot")
    assert fake_upstream.weibo_requests == []


# ---------------------------------------------------------------------------
# 搜索参数：xsort=hot / latest 不传 / 查询词与 keywords
# ---------------------------------------------------------------------------
async def test_hot_and_latest_request_params(providers, fake_upstream):
    provider = providers()
    await provider.feed(game_of(provider, "原神"), "hot")
    request = fake_upstream.weibo_requests[-1]
    assert request.url.host == WEIBO_HOST
    assert request.url.path == "/ajax/statuses/search"
    assert request.url.params["q"] == QUERY_POOLS["原神"][0]
    assert request.url.params["page"] == "1"
    assert request.url.params["xsort"] == "hot"
    assert request.headers["cookie"] == WEIBO_GUEST_COOKIE
    assert request.headers["referer"] == "https://weibo.com/"
    assert request.headers["accept"] == "application/json"
    assert request.headers["user-agent"] == DEFAULT_USER_AGENT

    await provider.feed(game_of(provider, "原神"), "latest")
    latest = fake_upstream.weibo_requests[-1]
    assert latest.url.params["q"] == QUERY_POOLS["原神"][0]
    assert latest.url.params["page"] == "1"
    assert "xsort" not in latest.url.params


async def test_hot_keywords_are_appended_and_filter_but_keep_cursor(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot", keywords=["coser3"])
    request = fake_upstream.weibo_requests[-1]
    assert request.url.params["q"] == QUERY_POOLS["原神"][0] + " coser3"
    assert [post["post_id"] for post in page.posts] == [WEIBO_PHOTO_IDS[3]]
    assert page.next_cursor == "0|2"
    assert len(fake_upstream.weibo_requests) == 1  # 不为 keywords 0 命中额外翻页


async def test_search_query_completion(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "search", keyword="胡桃")
    request = fake_upstream.weibo_requests[-1]
    assert request.url.params["q"] == "胡桃 cosplay 原神"
    assert request.url.params["page"] == "1"
    assert "xsort" not in request.url.params
    assert page.next_cursor == "2"
    assert [post["post_id"] for post in page.posts] == GENSHIN_IDS

    # 关键词里已有 cos 词与游戏别名：不再补全
    await provider.feed(game_of(provider, "原神"), "search", keyword="cosplay 原神 胡桃")
    assert fake_upstream.weibo_requests[-1].url.params["q"] == "cosplay 原神 胡桃"

    # cosplay 综合分区不补游戏名
    await provider.feed(game_of(provider, "cosplay"), "search", keyword="胡桃")
    assert fake_upstream.weibo_requests[-1].url.params["q"] == "胡桃 cosplay"


async def test_search_keywords_are_appended_and_filter_results(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(
        game_of(provider, "原神"), "search", keyword="胡桃", keywords=["coser3"]
    )
    assert fake_upstream.weibo_requests[-1].url.params["q"] == "胡桃 coser3 cosplay 原神"
    assert [post["post_id"] for post in page.posts] == [WEIBO_PHOTO_IDS[3]]
    assert page.next_cursor == "2"

    # keywords 全部不命中：返回空但分页语义不变（不额外翻页、不改游标）
    empty = await provider.feed(
        game_of(provider, "原神"), "search", keyword="胡桃", keywords=["查无此人"]
    )
    assert empty.posts == []
    assert empty.next_cursor == "2"
    assert empty.has_more is True
    assert len(fake_upstream.weibo_requests) == 2


async def test_search_without_keyword_raises(providers, fake_upstream):
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "search")
    assert fake_upstream.weibo_requests == []


async def test_unknown_source_raises(providers):
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "topic")


# ---------------------------------------------------------------------------
# 过滤与字段映射
# ---------------------------------------------------------------------------
async def test_feed_posts_filter_and_order(providers):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    ids = [post["post_id"] for post in page.posts]
    assert ids == GENSHIN_IDS
    assert len(ids) == len(set(ids))  # 同响应内重复 id 已去重
    # 广告 / 纯文字 / 无 cos / 别区游戏 / 别的游戏分区都被跳过
    for skipped in (
        WEIBO_AD_POST_ID,
        WEIBO_PLAIN_POST_ID,
        WEIBO_NO_COS_POST_ID,
        WEIBO_WUWA_POST_ID,
        WEIBO_OTHER_GAME_POST_ID,
        WEIBO_TAG_COS_POST_ID,
    ):
        assert skipped not in ids
    first = page.posts[0]
    assert first["provider"] == "weibo"
    assert first["post_url"] == wb_url(WEIBO_PHOTO_IDS[0])
    assert first["title"] == "#原神[超话]# 原神 cosplay 原神コス 0"
    assert first["author"] == "coser0"
    assert first["created_at"] == 1798768858
    assert first["text"] == "#原神[超话]# 原神 cosplay 原神コス 0\n第二行不参与标题"
    assert first["tags"] == ["原神"]
    assert first["post_type"] == 0
    assert first["video"] is None


async def test_images_follow_pic_ids_order_and_prefer_largest(providers):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    post = page.posts[0]
    # pic_infos 的 dict 顺序与 pic_ids 相反：必须按 pic_ids 顺序取图
    assert post["images"] == [
        {"url": "https://wx1.sinaimg.cn/large/wbpic0a.jpg", "width": 1080, "height": 1920},
        {"url": "https://wx1.sinaimg.cn/large/wbpic0b.jpg", "width": 1080, "height": 1920},
        {"url": "https://wx1.sinaimg.cn/large/wbpic0c.jpg", "width": 1080, "height": 1920},
    ]
    assert post["cover"] == "https://wx1.sinaimg.cn/large/wbpic0a.jpg"
    assert post["image_count"] == 3


def test_pic_image_size_fallback():
    info = {
        "original": {"url": "http://wx2.sinaimg.cn/orj1080/pid.jpg", "width": 1, "height": 1},
        "mw2000": {"url": "https://wx2.sinaimg.cn/mw2000/pid.jpg", "width": "1080", "height": "1920"},
    }
    # http:// 的规格被拒 -> 退到 mw2000（宽高是字符串也要转 int）
    assert _pic_image({"pic_infos": {"pid": info}}, "pid") == {
        "url": "https://wx2.sinaimg.cn/mw2000/pid.jpg",
        "width": 1080,
        "height": 1920,
    }
    # 非 sinaimg 的地址一律不收
    assert _pic_image({"pic_infos": {"pid": {"largest": {"url": "https://evil.test/x.jpg"}}}}, "pid") is None
    assert _pic_image({}, "pid") is None


async def test_video_post_mapping_in_feed(providers):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    video_post = page.posts[10]
    assert video_post["post_id"] == WEIBO_VIDEO_POST_ID
    assert video_post["post_type"] == 2
    assert video_post["video"] == {
        "id": "1034:5382464328106018",
        "cover": WEIBO_VIDEO_COVER,
        "width": None,
        "height": None,
    }
    assert video_post["images"] == [{"url": WEIBO_VIDEO_COVER, "width": None, "height": None}]
    assert video_post["image_count"] == 1
    assert video_post["cover"] == WEIBO_VIDEO_COVER
    assert video_post["tags"] == ["原神"]
    assert video_post["text"] == "原神 cosplay 動画 #原神"
    flat = flatten_images(page.posts)
    video_images = [image for image in flat if image["video_id"] == "1034:5382464328106018"]
    assert len(video_images) == 1
    assert video_images[0]["post_type"] == 2
    assert video_images[0]["url"] == WEIBO_VIDEO_COVER
    assert all(
        image["video_id"] is None
        for image in flat
        if image["video_id"] != "1034:5382464328106018"
    )


async def test_video_post_with_pictures_uses_cover_only(providers, fake_upstream):
    status = weibo_status(
        status_id="5382489066703960",
        text_raw="原神 cosplay 视频加图片",
        pic_ids=["wbvp1", "wbvp2"],
        pic_infos=weibo_pics(["wbvp1", "wbvp2"]),
        page_info=weibo_video_page(
            page_pic={"url": WEIBO_VIDEO_COVER, "width": "720", "height": "1280"}
        ),
    )
    fake_upstream.weibo_search = weibo_search_payload([status])
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    post = page.posts[0]
    assert post["post_id"] == "5382489066703960"
    assert post["post_type"] == 2
    # 图片 + 视频混合帖也按视频帖处理：images 只放封面（page_pic 是对象，宽高转 int）
    assert post["images"] == [{"url": WEIBO_VIDEO_COVER, "width": 720, "height": 1280}]
    assert post["video"] == {
        "id": "1034:5382464328106018",
        "cover": WEIBO_VIDEO_COVER,
        "width": 720,
        "height": 1280,
    }


async def test_video_post_without_cover_or_pics_is_skipped(providers, fake_upstream):
    status = weibo_status(
        status_id="5382489066703961",
        text_raw="原神 cosplay 无封面视频",
        page_info=weibo_video_page(page_pic=None),
    )
    fake_upstream.weibo_search = weibo_search_payload([status])
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert "5382489066703961" not in [post["post_id"] for post in page.posts]


async def test_retweet_expands_inner_media(providers):
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    post = page.posts[11]
    assert post["post_id"] == WEIBO_RETWEET_POST_ID
    assert post["post_url"] == wb_url(WEIBO_RETWEET_POST_ID)
    assert post["author"] == "reposter"  # 作者/ID 保留外层
    assert post["text"] == "转发微博\n// @original: 原神 cosplay 原帖 #原神#"
    assert post["title"] == "转发微博"
    assert post["tags"] == ["原神"]  # 内层标签合并进来
    assert post["images"] == [
        {"url": "https://wx1.sinaimg.cn/large/wbrt0.jpg", "width": 1080, "height": 1920}
    ]
    assert post["post_type"] == 0


async def test_title_truncated_to_80_chars(providers, fake_upstream):
    long_line = "cosplay 原神 " + "长" * 100
    fake_upstream.weibo_search = weibo_search_payload(
        [
            weibo_status(
                status_id="5382489066703962",
                text_raw=long_line,
                pic_ids=["wblong"],
                pic_infos=weibo_pics(["wblong"]),
            )
        ]
    )
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert page.posts[0]["title"] == long_line[:80]
    assert len(page.posts[0]["title"]) == 80
    assert page.posts[0]["text"] == long_line


def test_title_and_text_units():
    assert _title("", {"user": {"screen_name": "empty"}}) == "@empty"
    assert _title("  第一行  \n第二行", {"user": {"screen_name": "x"}}) == "第一行"
    assert _title("第" * 120, {}) == "第" * 80
    # text_raw 优先，零宽字符与首尾空白被清掉
    assert _plain_text({"text_raw": "  原神 cosplay\u200b \n"}) == "原神 cosplay"
    # 没有 text_raw 时清洗 text HTML：br -> 换行、剥标签、解码实体
    assert _plain_text(
        {"text": '<a href="x">#原神#</a> 正文<br />第二行 &amp; 更多<span><img src="y"/></span>'}
    ) == "#原神# 正文\n第二行 & 更多"


def test_tags_from_topic_struct_and_text():
    status = {
        "text_raw": "#原神[超话]# #cosplay# 正文 #原神#",
        "topic_struct": [{"topic_title": "原神"}, {"topic_title": "动漫cosplay"}],
    }
    # topic_struct 优先、正文话题追加、[超话] 后缀去掉、去重
    assert _tags(status) == ["原神", "动漫cosplay", "cosplay"]
    assert _tags({"text_raw": "没有话题"}) == []


def test_created_at_parses_weibo_date():
    assert _created_at({"created_at": "Fri Jan 01 10:00:58 +0800 2027"}) == 1798768858
    assert _created_at({"created_at": "not a date"}) == 0
    assert _created_at({}) == 0


# ---------------------------------------------------------------------------
# 详情
# ---------------------------------------------------------------------------
async def test_detail_photo_content_and_stats(providers, fake_upstream):
    provider = providers()
    detail = await provider.post_detail(WEIBO_PHOTO_IDS[0])
    assert detail is not None
    assert detail["provider"] == "weibo"
    assert detail["post_id"] == WEIBO_PHOTO_IDS[0]
    assert detail["post_url"] == wb_url(WEIBO_PHOTO_IDS[0])
    assert detail["title"] == "#原神[超话]# 原神 cosplay 原神コス 0"
    assert detail["author"] == "coser0"
    assert detail["created_at"] == 1798768858
    assert detail["content"][0] == {
        "type": "text",
        "text": "#原神[超话]# 原神 cosplay 原神コス 0\n第二行不参与标题",
    }
    assert detail["images"] == [
        {"url": "https://wx1.sinaimg.cn/large/wbpic0a.jpg", "width": 1080, "height": 1920},
        {"url": "https://wx1.sinaimg.cn/large/wbpic0b.jpg", "width": 1080, "height": 1920},
        {"url": "https://wx1.sinaimg.cn/large/wbpic0c.jpg", "width": 1080, "height": 1920},
    ]
    assert detail["video"] is None
    assert detail["stats"] == {"likes": 100, "comments": 1, "views": 0}
    assert detail["tags"] == ["原神"]
    request = fake_upstream.weibo_requests[-1]
    assert request.url.host == WEIBO_HOST
    assert request.url.path == "/ajax/statuses/show"
    assert request.url.params["id"] == WEIBO_PHOTO_IDS[0]
    assert request.headers["cookie"] == WEIBO_GUEST_COOKIE
    assert request.headers["referer"] == "https://weibo.com/"


async def test_detail_video_block(providers):
    provider = providers()
    detail = await provider.post_detail(WEIBO_VIDEO_POST_ID)
    assert detail is not None
    assert detail["images"] == []
    assert detail["tags"] == ["原神"]
    url = "https://f.video.weibocdn.com/o0/wb-video.mp4?label=mp4_720p"
    assert detail["video"] == {
        "id": "1034:5382464328106018",
        "cover": WEIBO_VIDEO_COVER,
        "width": None,
        "height": None,
        "duration": 21,
        "url": url,  # media_info 的 http:// 已换成 https://
    }
    assert detail["content"][0] == {"type": "text", "text": "原神 cosplay 動画 #原神"}
    assert detail["content"][-1] == {
        "type": "video",
        "url": url,
        "cover": WEIBO_VIDEO_COVER,
        "width": None,
        "height": None,
        "duration": 21,
    }
    assert detail["stats"] == {"likes": 12, "comments": 3, "views": 0}


async def test_detail_retweet_expands_inner_media(providers):
    provider = providers()
    detail = await provider.post_detail(WEIBO_RETWEET_POST_ID)
    assert detail is not None
    assert detail["post_id"] == WEIBO_RETWEET_POST_ID
    assert detail["author"] == "reposter"
    assert detail["content"][0] == {
        "type": "text",
        "text": "转发微博\n// @original: 原神 cosplay 原帖 #原神#",
    }
    assert detail["images"] == [
        {"url": "https://wx1.sinaimg.cn/large/wbrt0.jpg", "width": 1080, "height": 1920}
    ]
    assert detail["tags"] == ["原神"]


async def test_detail_title_falls_back_to_screen_name(providers, fake_upstream):
    status = weibo_status(
        status_id="5382489066703963",
        text_raw="  ",
        screen_name="empty",
        pic_ids=["wbempty"],
        pic_infos=weibo_pics(["wbempty"]),
    )
    fake_upstream.weibo_statuses["5382489066703963"] = status
    provider = providers()
    detail = await provider.post_detail("5382489066703963")
    assert detail is not None
    assert detail["title"] == "@empty"
    assert detail["author"] == "empty"


async def test_detail_missing_post_returns_none(providers, fake_upstream):
    provider = providers()
    assert await provider.post_detail(WEIBO_MISSING_POST_ID) is None
    request = fake_upstream.weibo_requests[-1]
    assert request.url.path == "/ajax/statuses/show"
    assert request.url.params["id"] == WEIBO_MISSING_POST_ID
    assert await provider.post_detail("") is None


async def test_detail_without_post_id_returns_none(providers, fake_upstream):
    fake_upstream.weibo_statuses["5382489066703964"] = {"ok": 1, "text_raw": "没有 id 的响应"}
    provider = providers()
    assert await provider.post_detail("5382489066703964") is None


# ---------------------------------------------------------------------------
# 分页游标
# ---------------------------------------------------------------------------
def test_cursor_parse_helpers():
    assert _parse_page_cursor(None, 5) == (0, 1)
    assert _parse_page_cursor("", 5) == (0, 1)
    assert _parse_page_cursor("0|2", 5) == (0, 2)
    assert _parse_page_cursor("4|20", 5) == (4, 20)
    with pytest.raises(InvalidCursorError):
        _parse_page_cursor("5|1", 5)  # queryIndex 越界
    assert _parse_search_cursor(None) == 1
    assert _parse_search_cursor("3") == 3
    with pytest.raises(InvalidCursorError):
        _parse_search_cursor("0")


@pytest.mark.parametrize(
    "cursor",
    ["abc", "0", "9|", "-1|1", "1.5|2", "|2", "0|0", "abc|1", "0 2|1", "99|1"],
)
async def test_invalid_hot_cursor_raises(providers, fake_upstream, cursor):
    provider = providers()
    with pytest.raises(InvalidCursorError):
        await provider.feed(game_of(provider, "原神"), "hot", cursor=cursor)
    assert fake_upstream.weibo_requests == []


@pytest.mark.parametrize("cursor", ["abc", "0", "1.5", "0|2", "-1", "2 3"])
async def test_invalid_search_cursor_raises(providers, fake_upstream, cursor):
    provider = providers()
    with pytest.raises(InvalidCursorError):
        await provider.feed(game_of(provider, "原神"), "search", keyword="胡桃", cursor=cursor)
    assert fake_upstream.weibo_requests == []


async def test_hot_cursor_page_roundtrip(providers, fake_upstream):
    pool = QUERY_POOLS["原神"]
    page2 = weibo_search_payload(
        [
            weibo_status(
                status_id=f"53824890667039{i:02d}",
                text_raw=f"原神 cosplay 第 2 页 {i}",
                pic_ids=[f"wbpage2-{i}"],
                pic_infos=weibo_pics([f"wbpage2-{i}"]),
            )
            for i in range(9)
        ]
    )
    fake_upstream.weibo_search_pages[f"{pool[0]}|2"] = page2
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor="0|2")
    assert len(fake_upstream.weibo_requests) == 1
    request = fake_upstream.weibo_requests[-1]
    assert request.url.params["q"] == pool[0]
    assert request.url.params["page"] == "2"
    assert request.url.params["xsort"] == "hot"
    assert [post["post_id"] for post in page.posts] == [
        f"53824890667039{i:02d}" for i in range(9)
    ]
    assert page.next_cursor == "0|3"


async def test_hot_cursor_switches_to_next_query_when_page_empty(providers, fake_upstream):
    pool = QUERY_POOLS["原神"]
    fake_upstream.weibo_search_pages[f"{pool[0]}|1"] = weibo_search_payload([])
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    first, second = fake_upstream.weibo_requests
    assert first.url.params["q"] == pool[0]
    assert first.url.params["page"] == "1"
    assert second.url.params["q"] == pool[1]
    assert second.url.params["page"] == "1"
    assert page.next_cursor == "1|2"
    assert [post["post_id"] for post in page.posts] == GENSHIN_IDS


async def test_hot_cursor_stops_at_max_page(providers, fake_upstream):
    pool = QUERY_POOLS["原神"]
    assert MAX_PAGE == 20
    fake_upstream.weibo_search_pages[f"{pool[0]}|{MAX_PAGE}"] = weibo_search_payload(
        [
            weibo_status(
                status_id="5382489066703950",
                text_raw="原神 cosplay 最后一页",
                pic_ids=["wblast"],
                pic_infos=weibo_pics(["wblast"]),
            )
        ]
    )
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot", cursor=f"0|{MAX_PAGE}")
    first, second = fake_upstream.weibo_requests
    assert first.url.params["page"] == str(MAX_PAGE)
    # 第 20 页到底：切下一个 query 的第 1 页
    assert second.url.params["page"] == "1"
    assert second.url.params["q"] == pool[1]
    assert page.next_cursor == "1|2"


async def test_hot_cursor_pool_exhausted_returns_none(providers, fake_upstream):
    pool = QUERY_POOLS["cosplay"]
    fake_upstream.weibo_search_pages[f"{pool[-1]}|1"] = weibo_search_payload([])
    provider = providers()
    page = await provider.feed(game_of(provider, "cosplay"), "hot", cursor=f"{len(pool) - 1}|1")
    assert len(fake_upstream.weibo_requests) == 1
    assert page.posts == []
    assert page.next_cursor is None
    assert page.has_more is False


async def test_feed_stops_after_max_requests(providers, fake_upstream):
    pool = QUERY_POOLS["原神"]
    for index in (1, 2, 3):
        fake_upstream.weibo_search_pages[f"{pool[0]}|{index}"] = weibo_search_payload(
            [
                weibo_status(
                    status_id=f"53824890667039{index}0",
                    text_raw=f"原神 cosplay 少 {index}",
                    pic_ids=[f"wbfew{index}"],
                    pic_infos=weibo_pics([f"wbfew{index}"]),
                )
            ]
        )
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "hot")
    assert len(fake_upstream.weibo_requests) == MAX_REQUESTS_PER_FEED
    assert [post["post_id"] for post in page.posts] == [
        f"53824890667039{i}0" for i in (1, 2, 3)
    ]
    assert len(page.posts) < MIN_PAGE_POSTS
    assert page.next_cursor == "0|4"


async def test_cosplay_partition_only_keeps_other_games(providers, fake_upstream):
    provider = providers()
    page = await provider.feed(game_of(provider, "cosplay"), "hot")
    # 9 个游戏分区的 cos 帖全部排除，只留「其他游戏」与纯 #cos
    assert [post["post_id"] for post in page.posts] == [
        WEIBO_OTHER_GAME_POST_ID,
        WEIBO_TAG_COS_POST_ID,
    ]
    assert page.posts[0]["title"] == "碧蓝航线 cosplay 企业"
    # 2 条 < 8：继续同 query 下一页，最多 3 次请求
    assert len(fake_upstream.weibo_requests) == MAX_REQUESTS_PER_FEED
    assert page.next_cursor == "0|4"
    assert page.has_more is True


async def test_search_pagination_cursor(providers, fake_upstream):
    provider = providers()
    await provider.feed(game_of(provider, "原神"), "search", keyword="胡桃", cursor="2")
    request = fake_upstream.weibo_requests[-1]
    assert request.url.params["page"] == "2"
    assert request.url.params["q"] == "胡桃 cosplay 原神"
    assert "xsort" not in request.url.params


async def test_search_last_page_returns_none(providers, fake_upstream):
    fake_upstream.weibo_search_pages["胡桃 cosplay 原神|2"] = weibo_search_payload([])
    provider = providers()
    page = await provider.feed(game_of(provider, "原神"), "search", keyword="胡桃", cursor="2")
    assert page.posts == []
    assert page.next_cursor is None
    assert page.has_more is False


async def test_search_cursor_at_max_page_returns_none(providers, fake_upstream):
    fake_upstream.weibo_search_pages[f"胡桃 cosplay 原神|{MAX_PAGE}"] = weibo_search_payload(
        [
            weibo_status(
                status_id="5382489066703970",
                text_raw="原神 cosplay 搜索最后一页",
                pic_ids=["wbslast"],
                pic_infos=weibo_pics(["wbslast"]),
            )
        ]
    )
    provider = providers()
    page = await provider.feed(
        game_of(provider, "原神"), "search", keyword="胡桃", cursor=str(MAX_PAGE)
    )
    assert len(page.posts) == 1
    assert page.next_cursor is None
    assert page.has_more is False


# ---------------------------------------------------------------------------
# 错误映射
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("status", [401, 429, 500, 502])
async def test_upstream_failure_raises(providers, fake_upstream, status):
    fake_upstream.weibo_status = status
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "hot")
    with pytest.raises(UpstreamError):
        await provider.post_detail(WEIBO_PHOTO_IDS[0])


async def test_non_json_response_raises(providers, fake_upstream):
    fake_upstream.weibo_bad_json = True
    provider = providers()
    with pytest.raises(UpstreamError):
        await provider.feed(game_of(provider, "原神"), "hot")
    with pytest.raises(UpstreamError):
        await provider.post_detail(WEIBO_PHOTO_IDS[0])


# ---------------------------------------------------------------------------
# 路由层集成：/api/feed、/api/posts、媒体中转
# ---------------------------------------------------------------------------
async def test_api_meta_feed_and_detail_for_weibo(api):
    meta = await api.client.get("/api/meta")
    weibo_meta = {item["id"]: item for item in meta.json()["providers"]}["weibo"]
    assert weibo_meta["name"] == "微博"
    assert [game["id"] for game in weibo_meta["games"]] == [*GAME_ORDER, COSPLAY_ID]
    assert weibo_meta["games"][-1]["name"] == COSPLAY_NAME
    assert [source["id"] for source in weibo_meta["games"][0]["sources"]] == [
        "hot",
        "latest",
        "search",
    ]

    feed = await api.client.get(
        "/api/feed", params={"provider": "weibo", "game": "原神", "source": "hot", "count": 3}
    )
    assert feed.status_code == 200
    body = feed.json()
    assert body["provider"] == "weibo"
    assert body["game"] == "原神"
    assert body["source"] == "hot"
    assert body["next_cursor"] == "0|2"
    assert body["has_more"] is True
    assert [post["post_id"] for post in body["posts"]] == GENSHIN_IDS
    assert body["images"][0]["provider"] == "weibo"
    assert body["images"][0]["url"] == "https://wx1.sinaimg.cn/large/wbpic0a.jpg"
    assert body["images"][0]["post_url"] == wb_url(WEIBO_PHOTO_IDS[0])
    assert len(body["images"]) == 3  # count 截断

    detail = await api.client.get(f"/api/posts/{WEIBO_PHOTO_IDS[0]}", params={"provider": "weibo"})
    assert detail.status_code == 200
    assert detail.json()["stats"] == {"likes": 100, "comments": 1, "views": 0}

    search = await api.client.get(
        "/api/feed",
        params={"provider": "weibo", "game": "原神", "source": "search", "keyword": "胡桃"},
    )
    assert search.status_code == 200
    assert search.json()["keyword"] == "胡桃"
    assert api.upstream.weibo_requests[-1].url.params["q"] == "胡桃 cosplay 原神"

    missing_kw = await api.client.get(
        "/api/feed", params={"provider": "weibo", "game": "原神", "source": "search"}
    )
    assert missing_kw.status_code == 400
    assert missing_kw.json()["code"] == "bad_request"


async def test_api_missing_post_is_404(api):
    response = await api.client.get(
        f"/api/posts/{WEIBO_MISSING_POST_ID}", params={"provider": "weibo"}
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


@pytest.mark.parametrize(
    "params",
    [
        {"source": "hot", "cursor": "0"},
        {"source": "hot", "cursor": "0|"},
        {"source": "hot", "cursor": "abc"},
        {"source": "hot", "cursor": "-1|2"},
        {"source": "latest", "cursor": "1|0"},
        {"source": "search", "keyword": "胡桃", "cursor": "abc"},
        {"source": "search", "keyword": "胡桃", "cursor": "0"},
        {"source": "search", "keyword": "胡桃", "cursor": "0|2"},
    ],
)
async def test_api_invalid_weibo_cursors_are_400(api, params):
    response = await api.client.get(
        "/api/feed", params={"provider": "weibo", "game": "原神", **params}
    )
    assert response.status_code == 400
    assert response.json()["code"] == "bad_request"
    assert api.upstream.weibo_requests == []


async def test_api_valid_weibo_cursors_are_accepted(api):
    hot = await api.client.get(
        "/api/feed",
        params={"provider": "weibo", "game": "原神", "source": "hot", "cursor": "0|2"},
    )
    assert hot.status_code == 200
    assert api.upstream.weibo_requests[-1].url.params["page"] == "2"
    search = await api.client.get(
        "/api/feed",
        params={
            "provider": "weibo",
            "game": "原神",
            "source": "search",
            "keyword": "胡桃",
            "cursor": "2",
        },
    )
    assert search.status_code == 200
    assert api.upstream.weibo_requests[-1].url.params["page"] == "2"


@pytest.mark.parametrize("post_id", ["abc", "wb6703600", "12a", " 12 "])
async def test_api_weibo_post_id_must_be_numeric(api, post_id):
    response = await api.client.get(f"/api/posts/{post_id}", params={"provider": "weibo"})
    assert response.status_code == 400
    assert api.upstream.weibo_requests == []


async def test_api_image_forces_stream_for_sinaimg_without_provider(api):
    """微博图片必须流式透传：前端只传 url(+stream=1)、不带 provider 也不能 302。"""

    url = "https://wx1.sinaimg.cn/large/wbpic0a.jpg"
    forced = await api.client.get("/api/image", params={"url": url})
    assert forced.status_code == 200
    assert forced.headers["content-type"].startswith("image/jpeg")
    assert api.upstream.image_requests[-1].headers["referer"] == "https://weibo.com/"

    streamed = await api.client.get("/api/image", params={"url": url, "stream": "1"})
    assert streamed.status_code == 200
    assert api.upstream.image_requests[-1].headers["referer"] == "https://weibo.com/"

    by_provider = await api.client.get("/api/image", params={"url": url, "provider": "weibo"})
    assert by_provider.status_code == 200
    assert api.upstream.image_requests[-1].headers["referer"] == "https://weibo.com/"


async def test_api_image_still_redirects_other_providers(api):
    response = await api.client.get(
        "/api/image", params={"url": "https://upload-bbs.miyoushe.com/upload/a.jpg"}
    )
    assert response.status_code == 302
    assert api.upstream.image_requests == []


async def test_api_download_sends_weibo_referer(api):
    response = await api.client.get(
        "/api/download", params={"url": "https://wx2.sinaimg.cn/large/wbpic1a.jpg"}
    )
    assert response.status_code == 200
    assert response.headers["content-disposition"].startswith("attachment;")
    assert api.upstream.image_requests[-1].headers["referer"] == "https://weibo.com/"


async def test_api_video_allows_weibocdn_and_sends_referer(api, fake_upstream):
    fake_upstream.image_content_type = "video/mp4"
    url = "https://f.video.weibocdn.com/o0/wb-video.mp4?label=mp4_720p"
    response = await api.client.get("/api/video", params={"url": url})
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("video/mp4")
    assert fake_upstream.image_requests[-1].headers["referer"] == "https://weibo.com/"
    assert validate_video_url(url) == url
    bad = await api.client.get("/api/video", params={"url": "https://evil.example.com/a.mp4"})
    assert bad.status_code == 400


def test_image_headers_referer_only_for_weibo():
    assert (
        ImageService._image_headers("https://wx2.sinaimg.cn/large/a.jpg")["Referer"]
        == "https://weibo.com/"
    )
    assert (
        ImageService._image_headers("https://wx4.sinaimg.cn/mw2000/a.jpg", "weibo")["Referer"]
        == "https://weibo.com/"
    )
    assert "Referer" not in ImageService._image_headers("https://upload-bbs.miyoushe.com/a.jpg")


async def test_api_weibo_upstream_failure_is_502(api):
    api.upstream.weibo_status = 500
    response = await api.client.get(
        "/api/feed", params={"provider": "weibo", "game": "原神", "source": "hot"}
    )
    assert response.status_code == 502
    assert response.json()["code"] == "upstream_error"

