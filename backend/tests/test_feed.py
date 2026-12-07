"""SPEC 8.2（v2）：/api/feed 参数校验、count 省略/0 = 全部（不 clamp）、缓存命中与 refresh。"""

from __future__ import annotations

import re

from conftest import make_posts

ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$")

#: conftest 默认假上游：6 帖 x 2 图 = 12 张
TOTAL_IMAGES = 12


async def test_feed_default_returns_all_images(api):
    """count 省略 = 该来源全部图片（响应 count 为 null，不 clamp）。"""

    response = await api.client.get("/api/feed")
    assert response.status_code == 200
    body = response.json()

    assert body["game"] == "原神"
    assert body["kind"] == "热门"
    assert body["keyword"] == ""
    assert body["count"] is None  # 省略 count -> null（全部）
    assert body["cached"] is False
    assert ISO_RE.match(body["fetched_at"])
    assert len(body["posts"]) == 6
    assert len(body["images"]) == TOTAL_IMAGES
    assert body["posts"][0]["post_id"] == "1000"
    assert body["posts"][0]["title"] == "Cos 作品 hot-0"
    assert body["posts"][0]["author"] == "作者hot0"
    assert body["posts"][0]["created_at"] == 1796000000
    assert body["posts"][0]["cover"].startswith("https://upload-bbs.miyoushe.com/")
    # images 展开字段与帖子一致
    first = body["images"][0]
    assert first == {
        "url": "https://upload-bbs.miyoushe.com/upload/hot/000-00.jpg",
        "post_id": "1000",
        "post_url": "https://www.miyoushe.com/ys/article/1000",
        "title": "Cos 作品 hot-0",
        "author": "作者hot0",
        "created_at": 1796000000,
    }
    # 上游参数：热门 -> getForumPostList + is_hot=true，page_size=50（拉满一页）
    assert api.upstream.feed_paths == ["getForumPostList"]
    query = api.upstream.last_feed_query()
    assert query["forum_id"] == "49"
    assert query["page_size"] == "50"
    assert query["is_hot"] == "true"


async def test_feed_posts_carry_post_url(api):
    """每帖都带米游社原帖地址（game + post_id -> /<slug>/article/<post_id>）。"""

    body = (await api.client.get("/api/feed")).json()
    assert body["posts"][0]["post_url"] == "https://www.miyoushe.com/ys/article/1000"
    assert body["images"][0]["post_url"] == body["posts"][0]["post_url"]


def test_post_url_mapping():
    """slug 表覆盖五个游戏；未知游戏/非法帖子号返回空串（前端据此隐藏入口）。"""

    from cosgallery.constants import post_url

    assert post_url("原神", "79870131") == "https://www.miyoushe.com/ys/article/79870131"
    assert post_url("崩坏3", "1") == "https://www.miyoushe.com/bh3/article/1"
    assert post_url("星穹铁道", "2") == "https://www.miyoushe.com/sr/article/2"
    assert post_url("大别野", "3") == "https://www.miyoushe.com/dby/article/3"
    assert post_url("绝区零", "4") == "https://www.miyoushe.com/zzz/article/4"
    assert post_url("未知游戏", "1") == ""
    assert post_url("原神", "") == ""
    assert post_url("原神", "abc") == ""
    assert post_url(None, None) == ""


async def test_feed_count_zero_means_all(api):
    """count=0 与省略等价：返回全部图片，响应 count=null。"""

    response = await api.client.get("/api/feed", params={"count": 0})
    assert response.status_code == 200
    body = response.json()
    assert body["count"] is None
    assert len(body["images"]) == TOTAL_IMAGES


async def test_feed_count_truncates(api):
    body = (await api.client.get("/api/feed", params={"count": 5})).json()
    assert body["count"] == 5
    assert len(body["images"]) == 5
    assert body["images"][-1]["url"].endswith("002-00.jpg")
    # 截取只影响 images，posts 保留原始列表
    assert len(body["posts"]) == 6

    one = (await api.client.get("/api/feed", params={"count": 1})).json()
    assert one["count"] == 1
    assert len(one["images"]) == 1


async def test_feed_count_is_not_clamped(api):
    """v2 契约：不再有 30 张上限；count=999 原样返回 count 且给出全部可见图片。"""

    body = (await api.client.get("/api/feed", params={"count": 999})).json()
    assert body["count"] == 999  # 不做 clamp
    assert len(body["images"]) == TOTAL_IMAGES  # 上游只有 12 张

    # 大来源（30 帖 x 3 图 = 90 张）也不设上限
    api.upstream.items = make_posts(30, images_per_post=3)
    big = (await api.client.get("/api/feed", params={"refresh": 1})).json()
    assert big["count"] is None
    assert len(big["images"]) == 90
    assert len(big["posts"]) == 30


async def test_feed_rejects_bad_count(api):
    for bad in ("-1", "-30"):
        response = await api.client.get("/api/feed", params={"count": bad})
        assert response.status_code == 400, bad
        assert "图片数量" in response.json()["detail"]
    # 非整数 -> 422（FastAPI 参数校验，中文 detail）
    response = await api.client.get("/api/feed", params={"count": "abc"})
    assert response.status_code == 422
    payload = response.json()
    assert payload["detail"] == "请求参数校验失败"
    assert payload["code"] == "validation_error"
    assert api.upstream.feed_count == 0


async def test_feed_game_aliases(api):
    cases = {
        "op": "原神",
        "欧泡": "原神",
        "崩坏三": "崩坏3",
        "崩铁": "星穹铁道",
        "dby": "大别野",
        "绝零": "绝区零",
    }
    for alias, expected in cases.items():
        response = await api.client.get("/api/feed", params={"game": alias})
        assert response.status_code == 200, (alias, response.text)
        assert response.json()["game"] == expected, alias


async def test_feed_rejects_unknown_game(api):
    response = await api.client.get("/api/feed", params={"game": "塞尔达"})
    assert response.status_code == 400
    assert "暂不支持该游戏" in response.json()["detail"]
    assert api.upstream.feed_count == 0


async def test_feed_rejects_unknown_kind(api):
    response = await api.client.get("/api/feed", params={"kind": "火星榜"})
    assert response.status_code == 400
    assert response.json()["detail"] == "不支持的榜单类型"


async def test_feed_good_unsupported_games(api):
    """精品不支持原神 / 星穹铁道 -> 400。"""

    for game in ("原神", "星穹铁道", "op", "星铁"):
        response = await api.client.get("/api/feed", params={"game": game, "kind": "精品"})
        assert response.status_code == 400, (game, response.text)
        assert "精品" in response.json()["detail"]


async def test_feed_good_upstream_404_maps_to_502(api):
    """崩坏3 精品：上游固定 404 -> 502 且文案含「精品接口暂不可用」。"""

    response = await api.client.get("/api/feed", params={"game": "崩坏3", "kind": "精品"})
    assert response.status_code == 502
    assert "精品接口暂不可用" in response.json()["detail"]
    assert api.upstream.feed_paths == ["forumGoodPostFullList"]
    query = api.upstream.last_feed_query()
    assert query["gids"] == "1"
    assert query["forum_id"] == "4"


async def test_feed_search_requires_keyword(api):
    response = await api.client.get("/api/feed", params={"kind": "搜索"})
    assert response.status_code == 400
    assert response.json()["detail"] == "请指定搜索内容"

    response = await api.client.get("/api/feed", params={"kind": "搜索", "keyword": "   "})
    assert response.status_code == 400
    assert response.json()["detail"] == "请指定搜索内容"
    assert api.upstream.feed_count == 0


async def test_feed_search_happy_path(api):
    response = await api.client.get(
        "/api/feed", params={"kind": "搜索", "keyword": "  刻晴cos  "}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["kind"] == "搜索"
    assert body["keyword"] == "刻晴cos"  # 首尾空白被裁掉
    assert body["count"] is None
    assert len(body["posts"]) == 3
    assert len(body["images"]) == 6
    assert api.upstream.feed_paths == ["searchPosts"]
    query = api.upstream.last_feed_query()
    assert query["keyword"] == "刻晴cos"
    assert query["size"] == "50"


async def test_feed_rank_kinds_use_image_post_list(api):
    for kind, type_value in (("日榜", "1"), ("周榜", "2"), ("月榜", "3")):
        response = await api.client.get("/api/feed", params={"kind": kind})
        assert response.status_code == 200
        assert api.upstream.feed_paths[-1] == "getImagePostList"
        query = api.upstream.last_feed_query()
        assert query["type"] == type_value
        assert query["gids"] == "2"
        assert query["page_size"] == "50"


async def test_feed_uses_cache_then_refresh(api):
    first = (await api.client.get("/api/feed")).json()
    assert first["cached"] is False
    assert api.upstream.feed_count == 1

    second = (await api.client.get("/api/feed")).json()
    assert second["cached"] is True
    assert second["fetched_at"] == first["fetched_at"]
    assert api.upstream.feed_count == 1

    # 不同 count 命中同一份原始 posts（截取发生在响应层）
    third = (await api.client.get("/api/feed", params={"count": 3})).json()
    assert third["cached"] is True
    assert len(third["images"]) == 3
    assert api.upstream.feed_count == 1

    # count=0（全部）同样复用缓存
    all_again = (await api.client.get("/api/feed", params={"count": 0})).json()
    assert all_again["cached"] is True
    assert len(all_again["images"]) == TOTAL_IMAGES

    refreshed = (await api.client.get("/api/feed", params={"refresh": 1})).json()
    assert refreshed["cached"] is False
    assert api.upstream.feed_count == 2


async def test_feed_cache_is_per_key(api):
    """缓存按 (game, kind, keyword) 分键，不同来源各自一份。"""

    await api.client.get("/api/feed", params={"game": "原神", "kind": "热门"})
    await api.client.get("/api/feed", params={"game": "原神", "kind": "日榜"})
    await api.client.get("/api/feed", params={"game": "崩坏3", "kind": "热门"})
    assert api.upstream.feed_count == 3

    again = (await api.client.get("/api/feed", params={"game": "原神", "kind": "日榜"})).json()
    assert again["cached"] is True
    assert api.upstream.feed_count == 3


async def test_feed_cache_disabled_when_ttl_zero(api_no_cache):
    first = (await api_no_cache.client.get("/api/feed")).json()
    assert first["cached"] is False
    second = (await api_no_cache.client.get("/api/feed")).json()
    assert second["cached"] is False
    assert api_no_cache.upstream.feed_count == 2


async def test_feed_dedupes_image_urls(api):
    """同一 URL 出现在多个帖子时 images 只保留一次。"""

    posts = make_posts(2, tag="dup")
    shared = posts[0]["post"]["images"][0]
    posts[1]["post"]["images"].append(shared)
    api.upstream.items = posts

    body = (await api.client.get("/api/feed", params={"refresh": 1})).json()
    urls = [image["url"] for image in body["images"]]
    assert len(urls) == len(set(urls)) == 4


async def test_feed_empty_result_is_200(api):
    api.upstream.items = []
    response = await api.client.get("/api/feed")
    assert response.status_code == 200
    body = response.json()
    assert body["images"] == []
    assert body["posts"] == []
    assert body["count"] is None


async def test_feed_upstream_http_error_maps_to_502(api):
    api.upstream.feed_status = 500
    response = await api.client.get("/api/feed")
    assert response.status_code == 502
    assert response.json()["detail"] == "米游社请求失败，请稍后重试"


async def test_feed_upstream_retcode_error_maps_to_502(api):
    api.upstream.feed_retcode = -100
    response = await api.client.get("/api/feed")
    assert response.status_code == 502
    assert response.json()["detail"] == "米游社请求失败，请稍后重试"


async def test_feed_does_not_write_images_to_disk(api):
    """feed 只返回 URL（direct 模式），全程不产生任何图片文件。"""

    before = api.snapshot()
    await api.client.get("/api/feed")
    assert api.snapshot() == before
    assert api.image_files() == []
    assert not (api.tmp_path / "data" / "cache").exists()
