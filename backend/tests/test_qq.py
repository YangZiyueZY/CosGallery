"""QQ 频道（provider=qq）数据源与路由契约测试：全部走 MockTransport，不联网。"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from conftest import make_settings

from cosgallery.app import create_app
from cosgallery.constants import IMAGE_WHITELIST, NUMERIC_POST_ID_PROVIDERS
from cosgallery.errors import UpstreamError
from cosgallery.providers import PROVIDER_ORDER
from cosgallery.providers.base import Provider
from cosgallery.providers.qq import (
    DETAIL_URL,
    OIDB_DETAIL,
    OIDB_TIMELINE,
    TIMELINE_URL,
    QqProvider,
)
from cosgallery.security import validate_image_url

NEXT_CURSOR = "pageNum=2&top=&feedIndexAttach=1798381234567890123"
POST_ID = "B_a5c3336bbe3002001441152212853954020X60"
VIDEO_POST_ID = "B_a4dd136b6fbf0a001441152193279210260X60"
COVER_URL = (
    "https://channel.qpic.cn/psc?/channel/abc!"
    "/b=&bo=OAQoAzgEKAMWADA!&ek=1&tl=1"
)
ORIGIN_COVER_URL = COVER_URL.replace("!/b=", "!/o=")


def _text_block(text: str) -> dict[str, Any]:
    return {"text_content": {"text": text}, "type": 1}


def _feed_item(
    post_id: str = POST_ID,
    *,
    title: str = "分享图片",
    body_text: str = "胡桃 cos 正片 分享",
    images: list[dict[str, Any]] | None = None,
    videos: Any = None,
    guild_number: str | None = "yuanshen",
    tags: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "id": post_id,
        "title": {"contents": [_text_block(title)] if title else []},
        "contents": {"contents": [_text_block(body_text)] if body_text else []},
        "poster": {
            "nick": "月屿",
            "id": "144115221081687699",
            "icon": {
                "iconUrl": "https://thirdqq.qlogo.cn/g?b=oidb&k=yueyu&s=100",
                "iconUrl140": None,
                "iconUrl640": None,
            },
        },
        "createTime": "1798554533",
        "topic_contents": [{"topic_name": f"#{t}"} for t in (tags or ["#原神", "cos"])],
        "images": images
        if images is not None
        else [
            {
                "picUrl": COVER_URL,
                "width": 1080,
                "height": 808,
            },
            {
                "picUrl": "https://evil.example/x.jpg",
                "width": 10,
                "height": 10,
            },
            {
                "picUrl": "http://channel.qpic.cn/insecure.jpg",
                "width": 10,
                "height": 10,
            },
        ],
        "videos": videos if videos is not None else [],
        "channelInfo": ({"guild_number": guild_number} if guild_number else {}),
        "total_like": {"like_count": 25},
        "commentCount": 16,
        "visitorInfo": {"viewCount": 1221},
        "is_deleted": 0,
    }


def _timeline_payload(
    items: list[dict[str, Any]] | None = None,
    *,
    next_cursor: str | None = NEXT_CURSOR,
    is_finish: Any = 0,
) -> dict[str, Any]:
    return {
        "retcode": 0,
        "message": "",
        "data": {
            "vecFeed": items if items is not None else [_feed_item()],
            "feedAttchInfo": next_cursor,
            "isFinish": is_finish,
        },
    }


class FakeQqUpstream:
    def __init__(self) -> None:
        self.list_payload: dict[str, Any] = _timeline_payload()
        self.detail_payload: dict[str, Any] | None = {
            "retcode": 0,
            "message": "",
            "data": {
                "feed": _feed_item(
                    VIDEO_POST_ID,
                    title="视频标题",
                    guild_number="175g18elhs",
                    images=[],
                    videos=[
                        {
                            "fileId": "50154_abc123",
                            "playUrl": "https://qchannelvideo.photo.qq.com/a.mp4?dis_t=1",
                            "duration": 11587,
                            "width": 720,
                            "height": 1280,
                            "cover": {"picUrl": COVER_URL, "width": 720, "height": 1280},
                        }
                    ],
                )
            },
        }
        self.requests: list[tuple[httpx.Request, dict[str, Any]]] = []
        self.fail_list_once_with_status: int | None = None
        self.list_status: int = 200
        self.bad_json: bool = False
        self.timeout: bool = False

    async def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8") or "{}")
        self.requests.append((request, body))
        if request.url.path.endswith("GetChannelTimelineFeeds"):
            if self.timeout:
                raise httpx.ReadTimeout("timeout", request=request)
            if self.fail_list_once_with_status is not None:
                status = self.fail_list_once_with_status
                self.fail_list_once_with_status = None
                return httpx.Response(status, text="upstream error")
            if self.list_status != 200:
                return httpx.Response(self.list_status, text="upstream error")
            if self.bad_json:
                return httpx.Response(200, text="<html>challenge</html>")
            return httpx.Response(200, json=self.list_payload)
        if request.url.path.endswith("GetFeedDetail"):
            if self.detail_payload is None:
                return httpx.Response(
                    200, json={"retcode": 10000, "message": "feed not found"}
                )
            return httpx.Response(200, json=self.detail_payload)
        return httpx.Response(404)


@pytest.fixture
async def qq_env(tmp_path: Path):
    upstream = FakeQqUpstream()
    transport = httpx.MockTransport(upstream.handler)
    provider = QqProvider(make_settings(tmp_path), transport=transport)
    app = create_app(make_settings(tmp_path / "app"), transport=transport)
    await app.state.ctx.ensure_ready()
    client = httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    )
    try:
        yield provider, upstream, client
    finally:
        await client.aclose()
        await app.state.ctx.stop()
        await provider.aclose()


def test_registration_meta_and_whitelist():
    assert PROVIDER_ORDER == (
        "miyoushe",
        "skland",
        "kuro",
        "qq",
        "weibo",
        "bilibili",
        "hoyolab",
        "x",
    )
    assert "qq" not in NUMERIC_POST_ID_PROVIDERS
    p = QqProvider(make_settings(Path("/tmp/qq-meta-test")))
    meta = p.list_meta()
    assert meta.id == "qq" and meta.name == "QQ 频道"
    assert [g.id for g in meta.games] == ["原神", "绝区零", "蔚蓝档案", "鸣潮"]
    assert all([s.id for s in g.sources] == ["hot", "latest"] for g in meta.games)
    assert meta.game("ys").id == "原神"
    assert meta.game("BA").id == "蔚蓝档案"
    assert meta.game("碧蓝档案").id == "蔚蓝档案"
    assert meta.game("ZZZ").id == "绝区零"
    assert p.image_hosts == frozenset(
        {
            "channel.qpic.cn",
            "channelr.photo.store.qq.com",
            "thirdqq.qlogo.cn",
            "qqchannel-profile-1251316161.file.myqcloud.com",
        }
    )
    assert p.image_suffixes == (".qpic.cn",)
    assert isinstance(p, Provider)
    assert validate_image_url(ORIGIN_COVER_URL, "qq") == ORIGIN_COVER_URL
    with pytest.raises(ValueError):
        validate_image_url("https://evil.example/a.jpg", "qq")
    assert IMAGE_WHITELIST["qq"] == (p.image_hosts, p.image_suffixes)


async def test_meta_endpoint_and_no_search(qq_env):
    _, _, client = qq_env
    body = (await client.get("/api/meta")).json()
    assert [item["id"] for item in body["providers"]] == list(PROVIDER_ORDER)
    qq = next(item for item in body["providers"] if item["id"] == "qq")
    assert qq["name"] == "QQ 频道"
    assert [g["id"] for g in qq["games"]] == ["原神", "绝区零", "蔚蓝档案", "鸣潮"]
    assert all(
        [s["id"] for s in g["sources"]] == ["hot", "latest"] for g in qq["games"]
    )
    # QQ 不支持 search 来源
    r = await client.get(
        "/api/feed",
        params={"provider": "qq", "source": "search", "keyword": "cos"},
    )
    assert r.status_code == 400


@pytest.mark.parametrize(
    ("game_name", "source", "slug", "guild_id", "channel_id", "sort_option"),
    [
        ("原神", "hot", "yuanshen", "89342641637123638", "639769143", 0),
        ("绝区零", "latest", "juequling", "648976054002844239", "659682811", 1),
        ("蔚蓝档案", "hot", "bluearchive", "588795364019942392", "652757409", 0),
        ("鸣潮", "latest", "175g18elhs", "23067561667544296", "41475461", 1),
    ],
)
async def test_feed_hot_latest_bodies_and_headers(
    qq_env, game_name, source, slug, guild_id, channel_id, sort_option
):
    provider, upstream, _ = qq_env
    game = provider.list_meta().game(game_name)
    page = await provider.feed(game, source, cursor=NEXT_CURSOR)
    assert len(page.posts) == 1
    assert page.next_cursor == NEXT_CURSOR
    assert page.has_more is True
    req, body = upstream.requests[-1]
    assert str(req.url) == TIMELINE_URL
    assert req.headers["x-oidb"] == OIDB_TIMELINE
    assert req.headers["x-qq-client-appid"] == "537246381"
    assert req.headers["origin"] == "https://pd.qq.com"
    assert req.headers["referer"] == f"https://pd.qq.com/g/{slug}?subc={channel_id}&type=7"
    assert "p_uin=" in req.headers["cookie"]
    assert body == {
        "count": 10,
        "from": 7,
        "guild_number": slug,
        "channelSign": {"guild_id": guild_id, "channel_id": channel_id},
        "feedAttchInfo": NEXT_CURSOR,
        "sortOption": sort_option,
        "need_top_info": True,
        "render_sticker": True,
    }


async def test_feed_image_parsing_and_title_fallbacks(qq_env):
    provider, upstream, _ = qq_env
    long_text = "这是一段很长很长的正文描述，用来验证分享图片标题回退到正文前四十字的效果哦真的超过四十个字了呢"
    items = [
        _feed_item(
            title="分享图片",
            body_text=long_text,
            guild_number="bluearchive",
            tags=["#蔚蓝档案", "#cos", "碧蓝档案"],
        ),
        _feed_item(POST_ID + "1", title="", body_text="   "),
        _feed_item(
            POST_ID + "2",
            title="  胡桃   正片  ",
            body_text="line1\n  line2",
            guild_number="unknown-slug",
        ),
    ]
    # 修正 tags 双 # 场景
    items[0]["topic_contents"] = [{"topic_name": "#蔚蓝档案"}, {"topic_name": "cos"}]
    upstream.list_payload = _timeline_payload(items, is_finish=1)
    game = provider.list_meta().game("原神")
    page = await provider.feed(game, "hot")
    assert page.has_more is False  # isFinish=1
    assert page.next_cursor == NEXT_CURSOR

    first = page.posts[0]
    assert first["provider"] == "qq"
    assert first["title"] == long_text[:40]
    assert first["text"] == long_text
    assert first["author"] == "月屿"
    assert first["created_at"] == 1798554533
    assert first["tags"] == ["蔚蓝档案", "cos"]
    assert first["post_type"] == 0 and first["video"] is None
    assert first["images"] == [
        {"url": ORIGIN_COVER_URL, "width": 1080, "height": 808}
    ]
    assert first["cover"] == ORIGIN_COVER_URL
    # channelInfo.guild_number 属于已知 4 个 slug 时优先使用
    assert first["post_url"] == f"https://pd.qq.com/g/bluearchive/post/{POST_ID}"

    second = page.posts[1]
    assert second["title"] == "QQ 频道帖子"

    third = page.posts[2]
    assert third["title"] == "胡桃 正片"
    assert third["text"] == "line1 line2"
    # 非已知 slug 回退到当前 game 的 slug
    assert third["post_url"] == f"https://pd.qq.com/g/yuanshen/post/{POST_ID}2"


async def test_feed_video_list_and_dict_and_cover_fill(qq_env):
    provider, upstream, _ = qq_env
    video_entry = {
        "fileId": "",  # 空 fileId 回退 post_id
        "width": 720,
        "height": 1280,
        "cover": {"picUrl": COVER_URL, "width": 720, "height": 1280},
    }
    items = [
        _feed_item("B_" + "1" * 38, images=[], videos=[video_entry]),
        _feed_item(POST_ID, images=[], videos={"v1": video_entry}),
    ]
    upstream.list_payload = _timeline_payload(items, next_cursor=None)
    page = await provider.feed(provider.list_meta().game("鸣潮"), "hot")
    assert page.has_more is False
    for post in page.posts:
        assert post["post_type"] == 2
        assert post["video"]["id"] == post["post_id"]
        assert post["video"]["cover"] == ORIGIN_COVER_URL
        assert post["video"]["width"] == 720 and post["video"]["height"] == 1280
        # images 为空时用封面补进 images
        assert post["images"] == [
            {"url": ORIGIN_COVER_URL, "width": 720, "height": 1280}
        ]


async def test_route_cursor_with_ampersand_and_equals_and_invalid_400(qq_env):
    provider, upstream, client = qq_env
    assert provider is not None
    ok = await client.get(
        "/api/feed",
        params={"provider": "qq", "game": "原神", "cursor": NEXT_CURSOR},
    )
    assert ok.status_code == 200
    assert ok.json()["cursor"] == NEXT_CURSOR
    assert ok.json()["next_cursor"] == NEXT_CURSOR
    assert upstream.requests[-1][1]["feedAttchInfo"] == NEXT_CURSOR

    calls_before = len(upstream.requests)
    for bad in ("bad token", "a\nb", "a\x00b", "游标中文"):
        resp = await client.get(
            "/api/feed", params={"provider": "qq", "cursor": bad}
        )
        assert resp.status_code == 400, bad
        assert resp.json()["code"] == "bad_request"
    assert len(upstream.requests) == calls_before


async def test_post_detail_video_playurl_duration_and_stats(qq_env):
    provider, upstream, client = qq_env
    detail = await provider.post_detail(VIDEO_POST_ID)
    assert detail is not None
    assert detail["post_id"] == VIDEO_POST_ID
    assert detail["provider"] == "qq"
    assert detail["post_url"] == f"https://pd.qq.com/g/175g18elhs/post/{VIDEO_POST_ID}"
    assert detail["title"] == "视频标题"
    assert detail["stats"] == {"likes": 25, "comments": 16, "views": 1221}
    assert detail["video"]["url"].startswith("https://qchannelvideo.photo.qq.com/")
    assert detail["video"]["duration"] == 12  # 11587ms -> 12s
    assert detail["video"]["id"] == "50154_abc123"
    assert detail["video"]["cover"] == ORIGIN_COVER_URL
    assert detail["images"] == [
        {"url": ORIGIN_COVER_URL, "width": 720, "height": 1280}
    ]
    video_blocks = [b for b in detail["content"] if b["type"] == "video"]
    assert len(video_blocks) == 1 and video_blocks[0]["url"] == detail["video"]["url"]

    req, body = upstream.requests[-1]
    assert str(req.url) == DETAIL_URL
    assert req.headers["x-oidb"] == OIDB_DETAIL
    assert body == {
        "feedId": VIDEO_POST_ID,
        "from": 2,
        "detail_type": 1,
        "content_type": 2,
    }

    via_api = await client.get(
        f"/api/posts/{VIDEO_POST_ID}", params={"provider": "qq"}
    )
    assert via_api.status_code == 200
    assert via_api.json()["video"]["url"] == detail["video"]["url"]


async def test_detail_not_found_returns_none_and_route_404(qq_env):
    provider, upstream, client = qq_env
    upstream.detail_payload = None  # retcode=10000
    assert await provider.post_detail("B_" + "0" * 38) is None

    resp = await client.get(
        f"/api/posts/{POST_ID}", params={"provider": "qq", "refresh": "1"}
    )
    assert resp.status_code == 404
    assert resp.json()["code"] == "not_found"

    # 非法 post_id（空格/中文）在路由预校验直接 400，不打上游
    before = len(upstream.requests)
    bad = await client.get("/api/posts/中文", params={"provider": "qq"})
    assert bad.status_code == 400
    assert len(upstream.requests) == before


@pytest.mark.parametrize("mode", ["http", "html", "timeout", "retcode"])
async def test_upstream_errors_raise_and_retry_once(qq_env, mode):
    provider, upstream, client = qq_env
    if mode == "http":
        upstream.list_status = 503
    elif mode == "html":
        upstream.bad_json = True
    elif mode == "timeout":
        upstream.timeout = True
    else:
        upstream.list_payload = {"retcode": 4000, "message": "need login"}

    before = len(upstream.requests)
    resp = await client.get(
        "/api/feed", params={"provider": "qq", "refresh": "1"}
    )
    assert resp.status_code == 502
    expected_calls = 1 if mode == "retcode" else 2
    assert len(upstream.requests) - before == expected_calls

    with pytest.raises(UpstreamError):
        await provider.feed(provider.list_meta().game("原神"), "hot")


async def test_retry_recovers_on_second_attempt(qq_env):
    provider, upstream, _ = qq_env
    upstream.fail_list_once_with_status = 502
    page = await provider.feed(provider.list_meta().game("原神"), "hot")
    assert len(page.posts) == 1
    assert len(upstream.requests) == 2


async def test_keywords_filter_and_and_cursor_preserved(qq_env):
    provider, upstream, client = qq_env
    items = [
        _feed_item(POST_ID, body_text="胡桃 cos 正片", tags=["#原神"]),
        _feed_item(POST_ID + "2", body_text="刻晴 cos 正片", tags=["#原神"]),
    ]
    upstream.list_payload = _timeline_payload(items)
    game = provider.list_meta().game("原神")
    page = await provider.feed(game, "hot", keywords=["胡桃", "原神"])
    assert [p["post_id"] for p in page.posts] == [POST_ID]
    assert page.next_cursor == NEXT_CURSOR and page.has_more is True

    # 直接搜索关键词（即使传 keyword 参数也不触发上游搜索，只走 hot/latest）
    via_api = await client.get(
        "/api/feed",
        params={"provider": "qq", "keywords": "刻晴,cos"},
    )
    assert via_api.status_code == 200
    body = via_api.json()
    assert [p["post_id"] for p in body["posts"]] == [POST_ID + "2"]
    assert all(p["provider"] == "qq" for p in body["images"])
    req, sent = upstream.requests[-1]
    assert str(req.url).endswith("GetChannelTimelineFeeds?bkn&_v=1.0.1")
    assert "sortOption" in sent and "keyword" not in sent


async def test_author_info_avatar_from_poster(qq_env):
    """QQ 频道：发帖人头像取 poster.icon.iconUrl（uid = poster.id，nickname = poster.nick）。"""

    provider, upstream, client = qq_env
    page = await provider.feed(provider.list_meta().game("原神"), "latest")
    assert page.posts[0]["author_info"] == {
        "uid": "144115221081687699",
        "nickname": "月屿",
        "avatar": "https://thirdqq.qlogo.cn/g?b=oidb&k=yueyu&s=100",
    }
    detail = await client.get(f"/api/posts/{VIDEO_POST_ID}", params={"provider": "qq"})
    assert detail.status_code == 200
    assert detail.json()["author_info"] == {
        "uid": "144115221081687699",
        "nickname": "月屿",
        "avatar": "https://thirdqq.qlogo.cn/g?b=oidb&k=yueyu&s=100",
    }

