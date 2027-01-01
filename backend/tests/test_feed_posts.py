"""feed / posts 契约：四源统一形状、count 截断、游标、缓存与 400/404 错误。"""

from __future__ import annotations

import pytest
from conftest import (
    BILIBILI_PHOTO_IDS,
    HOYOLAB_POST_ID,
    KURO_VIDEO_COVER,
    KURO_VIDEO_ID,
    KURO_VIDEO_POST_ID,
    MIYOUSHE_VIDEO_COVER,
    MIYOUSHE_VIDEO_POST_ID,
    MIYOUSHE_VOD_URLS,
    VOD_PLAY_URL,
    WEIBO_PHOTO_IDS,
    X_PHOTO_TWEET_ID,
    kuro_video_detail_payload,
    kuro_video_list_payload,
    miyoushe_video_detail_payload,
    miyoushe_video_list_payload,
)

REQUIRED_FEED_KEYS = {
    "provider",
    "game",
    "source",
    "keyword",
    "keywords",
    "count",
    "cursor",
    "next_cursor",
    "has_more",
    "fetched_at",
    "cached",
    "cache",
    "posts",
    "images",
}

REQUIRED_POST_KEYS = {
    "post_id",
    "provider",
    "post_url",
    "title",
    "author",
    "created_at",
    "cover",
    "images",
    "image_count",
    # 视频帖支持（kuro / miyoushe / x）：普通帖固定 post_type=0 / video=None
    "post_type",
    "video",
    # 二步筛选用：帖子标签 + 正文纯文本
    "tags",
    "text",
}

REQUIRED_FLAT_IMAGE_KEYS = {
    "url",
    "post_id",
    "post_url",
    "title",
    "author",
    "provider",
    "index",
    "total",
    "width",
    "height",
    "video_id",
    "post_type",
}


async def test_feed_miyoushe_contract(api):
    response = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "game": "原神", "source": "hot", "count": 3}
    )
    assert response.status_code == 200
    body = response.json()
    assert set(body) == REQUIRED_FEED_KEYS
    assert body["provider"] == "miyoushe"
    assert body["game"] == "原神"
    assert body["source"] == "hot"
    assert body["count"] == 3
    assert body["cursor"] is None
    assert body["cache"] == "MISS"
    assert body["cached"] is False
    assert body["next_cursor"] == "2"
    assert body["has_more"] is True

    assert len(body["posts"]) == 4
    post = body["posts"][0]
    assert set(post) == REQUIRED_POST_KEYS
    assert post["provider"] == "miyoushe"
    assert post["post_url"] == "https://www.miyoushe.com/ys/article/80000000"
    assert post["image_count"] == 2
    # 非库街区源：形状一致但永远 post_type=0 / video=None
    assert post["post_type"] == 0
    assert post["video"] is None

    # count=3 只截断扁平图片列表，posts 仍是整页
    assert len(body["images"]) == 3
    image = body["images"][0]
    assert set(image) == REQUIRED_FLAT_IMAGE_KEYS
    assert image["provider"] == "miyoushe"
    assert image["post_id"] == "80000000"
    assert image["index"] == 1
    assert image["total"] == 2
    assert image["video_id"] is None
    assert image["post_type"] == 0

    # 第二次请求命中缓存，不再打上游
    calls = len(api.upstream.miyoushe_requests)
    cached = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "game": "原神", "source": "hot", "count": 3}
    )
    assert cached.status_code == 200
    assert cached.json()["cache"] == "HIT"
    assert cached.json()["cached"] is True
    assert len(api.upstream.miyoushe_requests) == calls
    assert cached.headers["X-Cache"] == "HIT"


async def test_feed_count_zero_means_all(api):
    response = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "source": "latest", "count": 0}
    )
    body = response.json()
    assert body["count"] is None
    assert len(body["images"]) == 8  # 4 帖 × 2 图


async def test_feed_cursor_is_forwarded(api):
    response = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "source": "hot", "cursor": "2"}
    )
    body = response.json()
    assert body["cursor"] == "2"
    last_request = api.upstream.miyoushe_requests[-1]
    assert last_request.url.params["last_id"] == "2"


async def test_feed_skland_contract(api):
    response = await api.client.get(
        "/api/feed", params={"provider": "skland", "game": "终末地", "source": "latest"}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["provider"] == "skland"
    assert body["game"] == "终末地"
    assert body["next_cursor"] == "tok-page-2"
    assert body["has_more"] is True
    post = body["posts"][0]
    assert post["post_url"] == "https://www.skland.com/article?id=6540000"
    assert post["post_type"] == 0
    assert post["video"] is None
    assert post["images"][0]["width"] == 8144
    assert post["images"][0]["height"] == 5424
    # 上游收到的 gameId/cateId 是终末地的映射
    params = api.upstream.skland_requests[-1].url.params
    assert params["gameId"] == "3"
    assert params["cateId"] == "33"
    assert params["sortType"] == "2"
    assert params["pageSize"] == "10"


async def test_feed_kuro_contract(api):
    response = await api.client.get(
        "/api/feed", params={"provider": "kuro", "game": "鸣潮", "source": "latest"}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["provider"] == "kuro"
    assert body["next_cursor"] == "2"
    post = body["posts"][0]
    assert post["post_url"].startswith("https://www.kurobbs.com/mc/post/")
    assert post["created_at"] == 1796000000


async def test_feed_kuro_video_post_contract(api):
    api.upstream.kuro_list = kuro_video_list_payload()
    response = await api.client.get(
        "/api/feed", params={"provider": "kuro", "game": "鸣潮", "source": "latest"}
    )
    assert response.status_code == 200
    body = response.json()

    video_post = body["posts"][0]
    assert set(video_post) == REQUIRED_POST_KEYS
    assert video_post["post_type"] == 2
    assert video_post["video"] == {
        "id": KURO_VIDEO_ID,
        "cover": KURO_VIDEO_COVER,
        "width": 720,
        "height": 1280,
    }
    # 视频帖 imgContent 为空 → 封面补齐成唯一一张图，画廊里不会消失
    assert [image["url"] for image in video_post["images"]] == [KURO_VIDEO_COVER]

    normal_post = body["posts"][1]
    assert normal_post["post_type"] == 0
    assert normal_post["video"] is None

    first = body["images"][0]
    assert set(first) == REQUIRED_FLAT_IMAGE_KEYS
    assert first["url"] == KURO_VIDEO_COVER
    assert first["video_id"] == KURO_VIDEO_ID
    assert first["post_type"] == 2
    second = body["images"][1]
    assert second["video_id"] is None
    assert second["post_type"] == 0



@pytest.mark.parametrize(
    ("provider", "game", "source", "tags", "text"),
    [
        ("miyoushe", "原神", "hot", ["Cosplay", "cos正片"], "米游社正文 0"),
        ("skland", "终末地", "latest", ["创作者应援", "赫拉格"], "森空岛正文 0 尾巴"),
        ("kuro", "鸣潮", "hot", ["Cosplay"], "库街区正文 0"),
        ("hoyolab", "原神", "cos", ["Cosplay"], f"HoYoLAB 正文 {HOYOLAB_POST_ID}"),
        (
            "bilibili",
            "原神",
            "hot",
            ["原神", "cos正片"],
            "原神 cosplay 正文 0\n第二段正文 0",
        ),
        (
            "x",
            "原神",
            "hot",
            [],
            "Genshin cosplay 原神コス 0 &amp; more\n第二行不参与标题",
        ),
        (
            "weibo",
            "原神",
            "hot",
            ["原神"],
            "#原神[超话]# 原神 cosplay 原神コス 0\n第二行不参与标题",
        ),
    ],
)
async def test_feed_posts_tags_and_text(api, provider, game, source, tags, text):
    """二步筛选字段：所有 provider 的 posts[] 都带 tags[] 与 text。"""

    response = await api.client.get(
        "/api/feed", params={"provider": provider, "game": game, "source": source}
    )
    assert response.status_code == 200
    post = response.json()["posts"][0]
    assert post["tags"] == tags
    assert post["text"] == text


@pytest.mark.parametrize(
    ("provider", "post_id", "tags"),
    [
        ("miyoushe", "80000000", ["Cosplay", "cos正片"]),
        ("skland", "6540000", ["创作者应援", "赫拉格"]),
        ("kuro", "1570000000000000000", ["Cosplay", "清宵"]),
        ("hoyolab", HOYOLAB_POST_ID, ["Cosplay"]),
        ("bilibili", BILIBILI_PHOTO_IDS[0], ["原神", "cos正片"]),
        ("x", X_PHOTO_TWEET_ID, []),
        ("weibo", WEIBO_PHOTO_IDS[0], ["原神"]),
    ],
)
async def test_post_detail_tags(api, provider, post_id, tags):
    response = await api.client.get(f"/api/posts/{post_id}", params={"provider": provider})
    assert response.status_code == 200
    assert response.json()["tags"] == tags


async def test_feed_miyoushe_video_post_contract(api):
    api.upstream.miyoushe_list = miyoushe_video_list_payload()
    api.upstream.miyoushe_detail = miyoushe_video_detail_payload()

    feed = await api.client.get("/api/feed", params={"provider": "miyoushe", "source": "hot"})
    assert feed.status_code == 200
    body = feed.json()
    post = body["posts"][0]
    assert post["post_type"] == 2
    assert post["video"] == {
        "id": MIYOUSHE_VIDEO_POST_ID,
        "cover": MIYOUSHE_VIDEO_COVER,
        "width": 1080,
        "height": 1920,
    }
    # 视频帖 feed 的 images 只放封面
    assert [image["url"] for image in post["images"]] == [MIYOUSHE_VIDEO_COVER]
    assert post["image_count"] == 1
    flat = body["images"][0]
    assert flat["video_id"] == MIYOUSHE_VIDEO_POST_ID
    assert flat["post_type"] == 2
    assert flat["url"] == MIYOUSHE_VIDEO_COVER

    detail = await api.client.get(
        f"/api/posts/{MIYOUSHE_VIDEO_POST_ID}", params={"provider": "miyoushe"}
    )
    assert detail.status_code == 200
    detail_body = detail.json()
    assert detail_body["video"] == {
        "id": MIYOUSHE_VIDEO_POST_ID,
        "cover": MIYOUSHE_VIDEO_COVER,
        "width": 1080,
        "height": 1920,
        "duration": 20,
        "url": MIYOUSHE_VOD_URLS["1080P"],
    }
    assert detail_body["images"] == []  # 封面不进 images，交给播放器渲染
    assert detail_body["content"][-1] == {
        "type": "video",
        "url": MIYOUSHE_VOD_URLS["1080P"],
        "cover": MIYOUSHE_VIDEO_COVER,
        "width": 1080,
        "height": 1920,
        "duration": 20,
    }
    assert detail_body["tags"] == ["cos正片", "令人心动的COS"]


@pytest.mark.parametrize("provider", ["skland", "kuro", "weibo", "x"])
async def test_feed_search_keyword_required_all_sources(api, provider):
    missing = await api.client.get(
        "/api/feed", params={"provider": provider, "source": "search"}
    )
    assert missing.status_code == 400
    assert missing.json()["code"] == "bad_request"


async def test_feed_search_skland_and_kuro(api):
    skland = await api.client.get(
        "/api/feed",
        params={"provider": "skland", "game": "终末地", "source": "search", "keyword": "cos"},
    )
    assert skland.status_code == 200
    skland_body = skland.json()
    assert skland_body["keyword"] == "cos"
    assert skland_body["next_cursor"] == "2"
    assert skland_body["has_more"] is True
    assert [post["post_id"] for post in skland_body["posts"]] == ["6570000", "6570001"]

    kuro = await api.client.get(
        "/api/feed",
        params={"provider": "kuro", "game": "鸣潮", "source": "search", "keyword": "心月狐"},
    )
    assert kuro.status_code == 200
    kuro_body = kuro.json()
    assert kuro_body["next_cursor"] == "2"
    # <em> 高亮必须清掉；无图纯文字帖被跳过
    assert all("<em>" not in post["title"] for post in kuro_body["posts"])
    assert [post["post_id"] for post in kuro_body["posts"]] == [
        "1574960234655563710",
        "1574960234655563810",
    ]


async def test_feed_search_keyword(api):
    missing = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "source": "search"}
    )
    assert missing.status_code == 400
    assert missing.json()["code"] == "bad_request"

    ok = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "source": "search", "keyword": "心海"}
    )
    assert ok.status_code == 200
    assert ok.json()["keyword"] == "心海"
    assert api.upstream.miyoushe_requests[-1].url.params["keyword"] == "心海"


@pytest.mark.parametrize(
    "params",
    [
        {"provider": "nope"},
        {"provider": "kuro", "game": "原神"},
        {"provider": "miyoushe", "source": "nope"},
        {"provider": "miyoushe", "count": 501},
        {"provider": "miyoushe", "cursor": "x" * 3000},  # 超过 MAX_CURSOR_LENGTH=2048
    ],
)
async def test_feed_bad_request(api, params):
    response = await api.client.get("/api/feed", params=params)
    assert response.status_code == 400
    body = response.json()
    assert body["code"] == "bad_request"
    assert body["request_id"]


async def test_feed_refresh_bypasses_cache(api):
    params = {"provider": "miyoushe", "source": "hot"}
    first = await api.client.get("/api/feed", params=params)
    assert first.json()["cache"] == "MISS"
    calls = len(api.upstream.miyoushe_requests)

    refreshed = await api.client.get("/api/feed", params={**params, "refresh": 1})
    assert refreshed.json()["cache"] == "BYPASS"
    assert len(api.upstream.miyoushe_requests) == calls + 1

    # refresh 之后缓存已更新，下一次是 HIT
    cached = await api.client.get("/api/feed", params=params)
    assert cached.json()["cache"] == "HIT"


async def test_feed_upstream_failure_is_502(api):
    api.upstream.miyoushe_status = 500
    response = await api.client.get("/api/feed", params={"provider": "miyoushe"})
    assert response.status_code == 502
    body = response.json()
    assert body["code"] == "upstream_error"


async def test_post_detail_miyoushe(api):
    response = await api.client.get(
        "/api/posts/80000000", params={"provider": "miyoushe"}
    )
    assert response.status_code == 200
    body = response.json()
    assert {
        "post_id",
        "provider",
        "post_url",
        "title",
        "author",
        "created_at",
        "content",
        "images",
        "stats",
        "cached",
        "cache",
    } <= set(body)
    assert body["post_id"] == "80000000"
    assert body["provider"] == "miyoushe"
    assert body["post_url"] == "https://www.miyoushe.com/ys/article/80000000"
    assert body["content"][0] == {"type": "text", "text": "正文描述"}
    assert body["images"][0]["width"] == 2160
    assert body["stats"] == {"likes": 20, "comments": 5, "views": 100}
    assert body["cache"] == "MISS"
    assert body["cached"] is False

    again = await api.client.get("/api/posts/80000000", params={"provider": "miyoushe"})
    assert again.json()["cache"] == "HIT"


async def test_post_detail_skland(api):
    response = await api.client.get("/api/posts/6540000", params={"provider": "skland"})
    body = response.json()
    assert body["post_url"] == "https://www.skland.com/article?id=6540000"
    assert body["stats"] == {"likes": 949, "comments": 8, "views": 0}
    assert body["images"][0]["width"] == 8144


async def test_post_detail_kuro(api):
    response = await api.client.get(
        "/api/posts/1570000000000000000", params={"provider": "kuro"}
    )
    body = response.json()
    assert body["post_url"] == "https://www.kurobbs.com/mc/post/1570000000000000000"
    assert body["stats"] == {"likes": 19054, "comments": 325, "views": 38388}
    assert body["content"][0]["type"] == "image"
    assert body["content"][1] == {"type": "text", "text": "库街区详情正文"}


async def test_post_detail_kuro_video(api):
    api.upstream.kuro_detail = kuro_video_detail_payload()
    response = await api.client.get(
        f"/api/posts/{KURO_VIDEO_POST_ID}", params={"provider": "kuro"}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["video"] == {
        "id": KURO_VIDEO_ID,
        "cover": KURO_VIDEO_COVER,
        "width": 1080,
        "height": 1920,
        "duration": 12,
        "url": VOD_PLAY_URL,
    }
    assert body["content"][-1]["type"] == "video"
    assert body["content"][-1]["url"] == VOD_PLAY_URL


async def test_post_detail_kuro_video_degrades_to_empty_url(api):
    """取播放地址失败时详情仍 200，video.url 为空串（前端回退封面 + 原帖链接）。"""

    api.upstream.kuro_detail = kuro_video_detail_payload()
    api.upstream.vod_mode = "error"
    response = await api.client.get(
        f"/api/posts/{KURO_VIDEO_POST_ID}", params={"provider": "kuro"}
    )
    assert response.status_code == 200  # 绝不能 500 / 502
    body = response.json()
    assert body["video"]["id"] == KURO_VIDEO_ID
    assert body["video"]["url"] == ""
    assert body["content"][-1] == {
        "type": "video",
        "url": "",
        "cover": KURO_VIDEO_COVER,
        "width": 720,
        "height": 1280,
        "duration": None,
    }


async def test_post_missing_is_404(api, fake_upstream):
    fake_upstream.miyoushe_detail = None
    response = await api.client.get("/api/posts/80000001", params={"provider": "miyoushe"})
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"

    skland = await api.client.get("/api/posts/6540000", params={"provider": "skland"})
    assert skland.status_code == 200  # 存在
    fake_upstream.skland_item = None
    missing = await api.client.get(
        "/api/posts/6540001", params={"provider": "skland", "refresh": 1}
    )
    assert missing.status_code == 404
    assert missing.json()["code"] == "not_found"


@pytest.mark.parametrize("post_id", ["abc", "abc!!", "x" * 65, "12_34"])
async def test_post_invalid_id_is_400(api, post_id):
    response = await api.client.get(f"/api/posts/{post_id}", params={"provider": "miyoushe"})
    assert response.status_code == 400
    assert response.json()["code"] == "bad_request"


async def test_post_id_rules_per_provider(api):
    # 米游社 / 库街区：纯数字
    for provider in ("miyoushe", "kuro"):
        response = await api.client.get(
            "/api/posts/6546680abc", params={"provider": provider}
        )
        assert response.status_code == 400
        assert response.json()["detail"] == "帖子 ID 应为数字"

    # 森空岛：允许字母数字
    response = await api.client.get("/api/posts/6546680abc", params={"provider": "skland"})
    assert response.status_code == 200
    assert response.json()["post_id"] == "6546680abc"


async def test_post_unknown_provider_is_400(api):
    response = await api.client.get("/api/posts/123", params={"provider": "nope"})
    assert response.status_code == 400
    assert response.json()["code"] == "bad_request"
