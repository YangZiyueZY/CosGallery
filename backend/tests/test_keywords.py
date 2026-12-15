"""服务端二步筛选（/api/feed 的 keywords）：归一化/400、上游 query 拼接、返回前校验、游标与缓存键隔离。

全部走 FakeUpstream（httpx.MockTransport），不联网。
"""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import parse_qs

import pytest

from conftest import (
    HOYOLAB_POST_ID,
    hoyolab_image_url,
    kuro_search_payload,
    miyoushe_search_payload,
    skland_search_payload,
    x_photo_media,
    x_search_payload,
    x_tweet,
)
from cosgallery.providers.x import QUERY_POOLS
from cosgallery.utils import join_query, matches_keywords, normalize_keywords


# ---------------------------------------------------------------------------
# 共享工具：归一化 / 拼接 / 返回前校验（纯函数）
# ---------------------------------------------------------------------------
def test_normalize_keywords_rules():
    assert normalize_keywords(None) == []
    assert normalize_keywords("") == []
    assert normalize_keywords(" ,，  ") == []
    # trim -> 去前导 #/＃ -> 压缩空白 -> 去空 -> 大小写不敏感去重（保留首次出现）
    assert normalize_keywords("  #胡桃 ,，＃Kigurumi, 胡桃 , ,kigurumi ") == ["胡桃", "Kigurumi"]
    assert normalize_keywords(["#胡桃", "kigurumi", "＃胡桃", "  "]) == ["胡桃", "kigurumi"]
    assert normalize_keywords("  Genshin   Impact , #胡 桃") == ["Genshin Impact", "胡 桃"]
    assert normalize_keywords("##cos,,#cos") == ["cos"]


def test_normalize_keywords_limits():
    # 按归一化去重后的列表判断：20 个 / 每个 64 字符通过
    assert len(normalize_keywords(",".join(f"k{i}" for i in range(20)))) == 20
    assert normalize_keywords("  " + "a" * 64 + "  ") == ["a" * 64]
    # 去重后不超限（原始 token 多，但归一化后只有 2 个）
    assert normalize_keywords("胡桃,#胡桃,KIGURUMI,kigurumi") == ["胡桃", "KIGURUMI"]
    with pytest.raises(ValueError, match="20"):
        normalize_keywords(",".join(f"k{i}" for i in range(21)))
    with pytest.raises(ValueError, match="64"):
        normalize_keywords("a" * 65)


def test_join_query_rules():
    assert join_query("cosplay", ["胡桃", "kigurumi"]) == "cosplay 胡桃 kigurumi"
    assert join_query("胡桃", ["kigurumi"]) == "胡桃 kigurumi"
    assert join_query("#cosplay #原神", ["胡桃"]) == "#cosplay #原神 胡桃"
    assert join_query("cosplay", []) == "cosplay"
    assert join_query("", ["胡桃"]) == "胡桃"
    assert join_query(None, None) == ""
    # 关键词同样经过归一化（去 #、压缩空白、去重）
    assert join_query("cosplay", ["#胡桃", "  kigurumi  ", "胡桃"]) == "cosplay 胡桃 kigurumi"


def test_matches_keywords_fields_and_and():
    post = {
        "title": "原神 胡桃 写真",
        "text": "这是正文 Kigurumi 内容",
        "tags": ["#Cosplay", "正片"],
        "author": "旅行者",
    }
    assert matches_keywords(post, []) is True
    assert matches_keywords(post, ["胡桃"]) is True  # title
    assert matches_keywords(post, ["kigurumi"]) is True  # text + 大小写不敏感
    assert matches_keywords(post, ["cosplay"]) is True  # 标签去 # 后匹配
    assert matches_keywords(post, ["旅行者"]) is True  # author
    assert matches_keywords(post, ["胡桃", "kigurumi"]) is True  # AND
    assert matches_keywords(post, ["胡桃", "不存在"]) is False
    assert matches_keywords(post, ["##正片"]) is True  # 关键词/标签两侧都去前导 #
    # 不跨字段拼接：title="a" + text="b" 不能命中 "ab"
    assert matches_keywords({"title": "a", "text": "b"}, ["ab"]) is False


# ---------------------------------------------------------------------------
# 归一化回显 / 400 上限 / 空 keywords 行为不变
# ---------------------------------------------------------------------------
async def test_feed_keywords_normalized_and_echoed(api):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "skland",
            "game": "终末地",
            "source": "latest",
            "keywords": "  #应援 ,，＃赫拉格, 应援 , , ",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["keywords"] == ["应援", "赫拉格"]
    assert body["keyword"] == ""
    # 两个关键词都在 tags（"创作者应援" / "赫拉格"）里，全部命中
    assert [post["post_id"] for post in body["posts"]] == ["6570000", "6570001"]
    request = api.upstream.skland_requests[-1]
    assert request.url.path == "/web/v2/search/item"
    assert request.url.params["keyword"] == "cosplay 应援 赫拉格"


async def test_feed_without_keywords_behavior_unchanged(api):
    params = {"provider": "miyoushe", "game": "原神", "source": "hot"}
    first = await api.client.get("/api/feed", params=params)
    assert first.status_code == 200
    assert first.json()["keywords"] == []
    request = api.upstream.miyoushe_requests[-1]
    assert request.url.path.endswith("getForumPostList")
    assert request.url.params["is_hot"] == "true"
    assert "keyword" not in request.url.params
    calls = len(api.upstream.miyoushe_requests)

    # 只有分隔符/空白 = 空 keywords：与不传共用同一缓存键，走上游原逻辑
    blank = await api.client.get("/api/feed", params={**params, "keywords": " , ， "})
    assert blank.status_code == 200
    assert blank.json()["keywords"] == []
    assert blank.json()["cache"] == "HIT"
    assert len(api.upstream.miyoushe_requests) == calls


async def test_feed_keywords_over_limit_is_400_before_upstream(api):
    too_many = ",".join(f"k{i}" for i in range(21))
    response = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "keywords": too_many}
    )
    assert response.status_code == 400
    assert response.json()["code"] == "bad_request"
    assert "20" in response.json()["detail"]

    too_long = "a" * 65
    response = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "keywords": too_long}
    )
    assert response.status_code == 400
    assert response.json()["code"] == "bad_request"
    assert "64" in response.json()["detail"]

    assert api.upstream.miyoushe_requests == []  # 超限在打上游前就拒绝


async def test_feed_keywords_at_limit_is_accepted(api):
    at_limit = ",".join(f"k{i}" for i in range(20))
    response = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "keywords": at_limit}
    )
    assert response.status_code == 200
    body = response.json()
    assert len(body["keywords"]) == 20
    assert body["posts"] == []  # 没命中任何帖子，但仍 200

    single = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "keywords": "a" * 64}
    )
    assert single.status_code == 200
    assert single.json()["keywords"] == ["a" * 64]


# ---------------------------------------------------------------------------
# 米游社
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("game", "source", "gids", "forum_id"),
    [
        ("原神", "hot", "2", "49"),
        ("原神", "latest", "2", "49"),
        ("原神", "daily", "2", "49"),
        ("原神", "weekly", "2", "49"),
        ("原神", "monthly", "2", "49"),
        ("崩坏3", "curated", "1", "4"),
    ],
)
async def test_miyoushe_list_source_with_keywords_uses_search(
    api, game, source, gids, forum_id
):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "miyoushe",
            "game": game,
            "source": source,
            "keywords": "搜索作者",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["keywords"] == ["搜索作者"]
    # 只靠 author 命中（默认搜索假数据标题/正文都没有「搜索作者」）
    assert [post["post_id"] for post in body["posts"]] == ["81000000", "81000001"]
    assert body["has_more"] is False
    assert body["next_cursor"] is None
    request = api.upstream.miyoushe_requests[-1]
    assert request.url.path.endswith("searchPosts")
    params = request.url.params
    assert params["keyword"] == "cosplay 搜索作者"
    assert params["gids"] == gids
    assert params["forum_id"] == forum_id
    assert params["size"] == "50"
    assert "is_hot" not in params
    assert "sort_type" not in params
    assert "type" not in params


async def test_miyoushe_keywords_count_only_truncates_images(api):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "miyoushe",
            "source": "hot",
            "keywords": "搜索作者",
            "count": 1,
        },
    )
    body = response.json()
    assert len(body["posts"]) == 2  # 校验后的整页帖子不因 count 被截断
    assert len(body["images"]) == 1  # count 仍只截断扁平图片


async def test_miyoushe_search_keyword_plus_keywords(api):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "miyoushe",
            "game": "原神",
            "source": "search",
            "keyword": "心海",
            "keywords": "搜索作者,搜索正文",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["keyword"] == "心海"
    assert body["keywords"] == ["搜索作者", "搜索正文"]
    # 搜索词「心海」不参与返回前校验（只校验用户 keywords）
    assert [post["post_id"] for post in body["posts"]] == ["81000000", "81000001"]
    params = api.upstream.miyoushe_requests[-1].url.params
    assert params["keyword"] == "心海 搜索作者 搜索正文"  # 不额外补 cosplay
    assert params["gids"] == "2"


async def test_miyoushe_keywords_cursor_follows_search_last_id(api):
    api.upstream.miyoushe_search = miyoushe_search_payload(
        count=1, last_id="9001", is_last=False
    )
    params = {
        "provider": "miyoushe",
        "game": "原神",
        "source": "hot",
        "keywords": "搜索",
    }
    first = await api.client.get("/api/feed", params=params)
    assert first.status_code == 200
    body = first.json()
    assert body["next_cursor"] == "9001"
    assert body["has_more"] is True
    first_request = api.upstream.miyoushe_requests[-1]
    assert first_request.url.path.endswith("searchPosts")
    assert "last_id" not in first_request.url.params

    api.upstream.miyoushe_search_pages["9001"] = miyoushe_search_payload(
        count=1, last_id="9002", is_last=False
    )
    second = await api.client.get("/api/feed", params={**params, "cursor": "9001"})
    assert second.status_code == 200
    second_body = second.json()
    assert second_body["next_cursor"] == "9002"
    assert second_body["has_more"] is True
    assert api.upstream.miyoushe_requests[-1].url.params["last_id"] == "9001"


async def test_miyoushe_keywords_zero_hits_keep_cursor_without_extra_page(api):
    api.upstream.miyoushe_search = miyoushe_search_payload(
        count=2, last_id="9001", is_last=False
    )
    params = {
        "provider": "miyoushe",
        "game": "原神",
        "source": "hot",
        "keywords": "绝对不存在的词",
    }
    response = await api.client.get("/api/feed", params=params)
    assert response.status_code == 200
    body = response.json()
    assert body["posts"] == []
    assert body["next_cursor"] == "9001"
    assert body["has_more"] is True
    assert len(api.upstream.miyoushe_requests) == 1  # 校验 0 命中不额外翻页

    cached = await api.client.get("/api/feed", params=params)
    assert cached.json()["cache"] == "HIT"
    assert len(api.upstream.miyoushe_requests) == 1


@pytest.mark.parametrize(
    ("keywords", "expected_ids"),
    [
        ("COSPLAY", ["81000000", "81000001"]),  # tags 大小写不敏感（Cosplay）
        ("搜索作者", ["81000000", "81000001"]),  # author
        ("搜索结果,搜索正文", ["81000000", "81000001"]),  # title AND text
        ("米游社搜索正文 1", ["81000001"]),  # text 子串
        ("搜索结果,不存在的词", []),  # AND：任一不命中即丢弃
    ],
)
async def test_miyoushe_keywords_validation_fields(api, keywords, expected_ids):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "miyoushe",
            "game": "原神",
            "source": "hot",
            "keywords": keywords,
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert [post["post_id"] for post in body["posts"]] == expected_ids
    assert body["has_more"] is False  # 丢弃不改变上游分页


# ---------------------------------------------------------------------------
# 森空岛
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("source", ["hot", "latest"])
async def test_skland_list_source_with_keywords_uses_search(api, source):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "skland",
            "game": "终末地",
            "source": source,
            "keywords": "应援,赫拉格",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert [post["post_id"] for post in body["posts"]] == ["6570000", "6570001"]
    request = api.upstream.skland_requests[-1]
    assert request.url.path == "/web/v2/search/item"
    params = request.url.params
    assert params["keyword"] == "cosplay 应援 赫拉格"
    assert params["gameId"] == "3"
    assert params["pageSize"] == "10"
    assert params["sortType"] == "2"  # 搜索固定最新倒序，不是 hot 的 1
    assert "cateId" not in params
    assert "listId" not in params
    assert body["next_cursor"] == "2"
    assert body["has_more"] is True


async def test_skland_keywords_cursor_follows_search_page_token(api):
    params = {
        "provider": "skland",
        "game": "终末地",
        "source": "latest",
        "keywords": "应援",
    }
    first = await api.client.get("/api/feed", params=params)
    assert first.json()["next_cursor"] == "2"
    assert "pageToken" not in api.upstream.skland_requests[-1].url.params

    api.upstream.skland_search_pages["2"] = skland_search_payload(
        has_more=False, page_token=""
    )
    second = await api.client.get("/api/feed", params={**params, "cursor": "2"})
    second_body = second.json()
    assert second_body["next_cursor"] is None
    assert second_body["has_more"] is False
    assert api.upstream.skland_requests[-1].url.params["pageToken"] == "2"


async def test_skland_search_with_keywords_appends_and_only_validates_user_terms(api):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "skland",
            "game": "终末地",
            "source": "search",
            "keyword": "从未出现的搜索词",
            "keywords": "创作者,赫拉格",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["keyword"] == "从未出现的搜索词"
    assert body["keywords"] == ["创作者", "赫拉格"]
    # 搜索词「从未出现」不参与本地校验；只按用户 keywords（tags：创作者应援 / 赫拉格）过滤
    assert [post["post_id"] for post in body["posts"]] == ["6570000", "6570001"]
    params = api.upstream.skland_requests[-1].url.params
    assert params["keyword"] == "从未出现的搜索词 创作者 赫拉格"
    assert params["gameId"] == "3"


async def test_skland_keywords_zero_hits_keep_cursor_without_extra_page(api):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "skland",
            "game": "终末地",
            "source": "latest",
            "keywords": "不存在",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["posts"] == []
    assert body["next_cursor"] == "2"
    assert body["has_more"] is True
    search_requests = [
        request
        for request in api.upstream.skland_requests
        if request.url.path == "/web/v2/search/item"
    ]
    assert len(search_requests) == 1  # 校验 0 命中不额外翻页


# ---------------------------------------------------------------------------
# 库街区
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("source", ["hot", "latest"])
async def test_kuro_list_source_with_keywords_uses_search(api, source):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "kuro",
            "game": "鸣潮",
            "source": source,
            "keywords": "心月狐",
        },
    )
    assert response.status_code == 200
    body = response.json()
    # 搜索假数据 3 条：视频帖与纯文字帖不命中「心月狐」，只留第 1 条
    assert [post["post_id"] for post in body["posts"]] == ["1574960234655563710"]
    assert body["next_cursor"] == "2"  # 校验前的上游 hasNext 仍为真
    assert body["has_more"] is True
    request = api.upstream.kuro_requests[-1]
    assert request.url.path == "/forum/search/v2/post"
    form = parse_qs(request.content.decode())
    assert form["keyword"] == ["cosplay 心月狐"]
    assert form["gameId"] == ["3"]
    assert form["forumId"] == ["17"]
    assert form["pageSize"] == ["20"]
    assert form["pageIndex"] == ["1"]
    assert "searchType" not in form


async def test_kuro_keywords_cursor_follows_search_page_index(api):
    params = {
        "provider": "kuro",
        "game": "鸣潮",
        "source": "latest",
        "keywords": "心月狐",
    }
    first = await api.client.get("/api/feed", params=params)
    assert first.json()["next_cursor"] == "2"

    api.upstream.kuro_search_pages["2"] = kuro_search_payload(has_next=False, page=2)
    second = await api.client.get("/api/feed", params={**params, "cursor": "2"})
    body = second.json()
    assert body["next_cursor"] is None
    assert body["has_more"] is False
    assert [post["post_id"] for post in body["posts"]] == ["1574960234655563720"]
    form = parse_qs(api.upstream.kuro_requests[-1].content.decode())
    assert form["pageIndex"] == ["2"]
    assert form["keyword"] == ["cosplay 心月狐"]


async def test_kuro_search_with_keywords_appends_and_only_validates_user_terms(api):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "kuro",
            "game": "鸣潮",
            "source": "search",
            "keyword": "从未出现的搜索词",
            "keywords": "心月狐,cos",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["keyword"] == "从未出现的搜索词"
    assert body["keywords"] == ["心月狐", "cos"]
    # 只校验用户 keywords；搜索词「从未出现」不参与
    assert [post["post_id"] for post in body["posts"]] == ["1574960234655563710"]
    form = parse_qs(api.upstream.kuro_requests[-1].content.decode())
    assert form["keyword"] == ["从未出现的搜索词 心月狐 cos"]


async def test_kuro_keywords_zero_hits_keep_cursor_without_extra_page(api):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "kuro",
            "game": "鸣潮",
            "source": "latest",
            "keywords": "不存在",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["posts"] == []
    assert body["next_cursor"] == "2"
    assert body["has_more"] is True
    assert len(api.upstream.kuro_requests) == 1


# ---------------------------------------------------------------------------
# HoYoLAB
# ---------------------------------------------------------------------------
async def test_hoyolab_cos_with_keywords_uses_search_with_appended_terms(api):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "hoyolab",
            "game": "原神",
            "source": "cos",
            "keywords": "精选",
        },
    )
    assert response.status_code == 200
    body = response.json()
    # 默认搜索假数据：第 1 条标题含「精选」；视频帖跳过；第 2 条不命中
    assert [post["post_id"] for post in body["posts"]] == [HOYOLAB_POST_ID]
    assert body["next_cursor"] == "2"
    request = api.upstream.hoyolab_requests[-1]
    assert request.url.path == "/community/search/wapi/search/post"
    params = request.url.params
    assert params["keyword"] == "cosplay 精选"
    assert params["game_id"] == "2"
    assert params["page_size"] == "20"
    assert params["page_num"] == "1"
    assert params["scene"] == "SCENE_GENERAL"
    assert params["order_type"] == "2"


async def test_hoyolab_cos_keywords_validation_ignores_builtin_base_term(api):
    """校验只看用户 keywords（不含内置 cosplay）：帖子任何字段都没有 cosplay 也应返回。"""

    api.upstream.hoyolab_search = {
        "retcode": 0,
        "message": "OK",
        "data": {
            "list": [
                {
                    "post": {
                        "post_id": "47065070",
                        "subject": "原神 精选",
                        "game_id": 2,
                        "view_type": 0,
                        "created_at": 1791860000,
                        "content": json.dumps(
                            {"describe": "正文没有基础词", "imgs": []}
                        ),
                    },
                    "user": {"nickname": "无基础词作者"},
                    "stat": {"like_num": 1, "reply_num": 0, "view_num": 2},
                    "image_list": [
                        {
                            "url": hoyolab_image_url("kw", 0),
                            "width": 1000,
                            "height": 1500,
                        }
                    ],
                    "topics": [],
                }
            ],
            "is_last": True,
            "next_offset": None,
        },
    }
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "hoyolab",
            "game": "原神",
            "source": "cos",
            "keywords": "精选",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert [post["post_id"] for post in body["posts"]] == ["47065070"]
    assert api.upstream.hoyolab_requests[-1].url.params["keyword"] == "cosplay 精选"


async def test_hoyolab_search_with_keywords_combines_terms(api):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "hoyolab",
            "game": "原神",
            "source": "search",
            "keyword": "刻晴",
            "keywords": "精选",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["keyword"] == "刻晴"
    assert body["keywords"] == ["精选"]
    # 搜索词「刻晴」不参与本地校验；只按用户 keywords「精选」过滤
    assert [post["post_id"] for post in body["posts"]] == [HOYOLAB_POST_ID]
    assert api.upstream.hoyolab_requests[-1].url.params["keyword"] == "刻晴 精选"


async def test_hoyolab_topic_with_keywords_uses_search_and_page_num_cursor(api):
    params = {
        "provider": "hoyolab",
        "game": "原神",
        "source": "topic",
        "keywords": "精选",
    }
    first = await api.client.get("/api/feed", params=params)
    assert first.status_code == 200
    body = first.json()
    assert [post["post_id"] for post in body["posts"]] == [HOYOLAB_POST_ID]
    assert body["next_cursor"] == "2"
    request = api.upstream.hoyolab_requests[-1]
    assert request.url.path == "/community/search/wapi/search/post"
    assert request.url.params["keyword"] == "cosplay 精选"
    assert request.url.params["game_id"] == "2"
    assert request.url.params["page_num"] == "1"
    assert "topic_id" not in request.url.params

    second = await api.client.get("/api/feed", params={**params, "cursor": "2"})
    assert second.status_code == 200
    second_body = second.json()
    second_request = api.upstream.hoyolab_requests[-1]
    assert second_request.url.path == "/community/search/wapi/search/post"
    assert second_request.url.params["page_num"] == "2"
    assert second_body["posts"] == []  # 第 2 页没有「精选」
    assert second_body["next_cursor"] is None
    assert second_body["has_more"] is False


async def test_hoyolab_topic_without_keywords_keeps_painter_logic(api):
    response = await api.client.get(
        "/api/feed",
        params={"provider": "hoyolab", "game": "原神", "source": "topic"},
    )
    assert response.status_code == 200
    assert response.json()["keywords"] == []
    assert (
        api.upstream.hoyolab_requests[-1].url.path
        == "/community/painter/wapi/topic/post/new"
    )


async def test_hoyolab_topic_keywords_zero_hits_keep_cursor_without_extra_page(api):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "hoyolab",
            "game": "原神",
            "source": "topic",
            "keywords": "不存在",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["posts"] == []
    assert body["next_cursor"] == "2"
    assert body["has_more"] is True
    # 校验 0 命中不能触发原有的「整页被过滤就再翻 3 页」循环
    assert len(api.upstream.hoyolab_requests) == 1


# ---------------------------------------------------------------------------
# X (Twitter)
# ---------------------------------------------------------------------------
def _x_keyword_tweets(
    count: int, *, id_base: int, text_prefix: str = "原神 cosplay 胡桃"
) -> list[dict[str, Any]]:
    return [
        x_tweet(
            tweet_id=f"212445527935{id_base + i:04d}",
            text=f"{text_prefix} {i}",
            media=[x_photo_media(f"kw{id_base + i}", 0)],
        )
        for i in range(count)
    ]


@pytest.mark.parametrize(("source", "product"), [("hot", "top"), ("latest", "latest")])
async def test_x_list_with_keywords_appends_to_pool_query(api, source, product):
    query = "#cosplay #原神 胡桃"
    api.upstream.x_search_by_query[query] = x_search_payload(
        _x_keyword_tweets(9, id_base=9000), cursor=None
    )
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "x",
            "game": "原神",
            "source": source,
            "keywords": "胡桃",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert len(body["posts"]) == 9
    assert body["next_cursor"] == "1|"
    assert body["has_more"] is True
    assert len(api.upstream.x_requests) == 1
    request = api.upstream.x_requests[-1]
    assert request.url.params["q"] == query
    assert request.url.params["f"] == product


async def test_x_multi_query_pool_appends_keywords_to_each_query(api):
    pool = QUERY_POOLS["原神"]
    first_query = f"{pool[0]} 胡桃"
    second_query = f"{pool[1]} 胡桃"
    api.upstream.x_search_by_query[first_query] = x_search_payload(
        _x_keyword_tweets(1, id_base=9100), cursor=None
    )
    api.upstream.x_search_by_query[second_query] = x_search_payload(
        _x_keyword_tweets(9, id_base=9200), cursor=None
    )
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "x",
            "game": "原神",
            "source": "hot",
            "keywords": "胡桃",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert len(body["posts"]) == 10
    assert body["next_cursor"] == "2|"
    assert len(api.upstream.x_requests) == 2
    queries = [request.url.params["q"] for request in api.upstream.x_requests]
    assert queries == [first_query, second_query]
    assert queries[0] == "#cosplay #原神 胡桃"
    assert queries[1] == "cosplay 原神 胡桃"
    assert all(query.endswith(" 胡桃") for query in queries)


async def test_x_search_keywords_append_and_validate_all_user_terms(api):
    query = "胡桃 kigurumi cosplay 原神"
    tweets = [
        x_tweet(
            tweet_id="2124455279359301",
            text="原神 cosplay 胡桃 kigurumi 1",
            media=[x_photo_media("kw1", 0)],
        ),
        x_tweet(
            tweet_id="2124455279359302",
            text="原神 cosplay 胡桃 2",
            media=[x_photo_media("kw2", 0)],
        ),
        x_tweet(
            tweet_id="2124455279359303",
            text="原神 cosplay kigurumi 3",
            media=[x_photo_media("kw3", 0)],
        ),
        x_tweet(
            tweet_id="2124455279359304",
            text="原神 cosplay 胡桃 4",
            name="Kigurumi Artist",
            media=[x_photo_media("kw4", 0)],
        ),
        x_tweet(
            tweet_id="2124455279359305",
            text="原神 cosplay 胡桃 #KIGURUMI 5",
            media=[x_photo_media("kw5", 0)],
        ),
        x_tweet(
            tweet_id="2124455279359306",
            text="胡桃 kigurumi 原神 写真",  # 无 cos 词：仍被原有 cos 过滤丢弃
            media=[x_photo_media("kw6", 0)],
        ),
        x_tweet(
            tweet_id="2124455279359307",
            text="鸣潮 cosplay 胡桃 kigurumi 7",  # 分区不符：仍被 game 过滤丢弃
            media=[x_photo_media("kw7", 0)],
        ),
    ]
    api.upstream.x_search_by_query[query] = x_search_payload(tweets, cursor=None)
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "x",
            "game": "原神",
            "source": "search",
            "keyword": "胡桃",
            "keywords": "kigurumi",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["keyword"] == "胡桃"
    assert body["keywords"] == ["kigurumi"]
    # 只校验用户 keywords（kigurumi），不校验搜索词「胡桃」：
    # 9301 全部命中；9302 缺 kigurumi（丢弃）；9303 只有 kigurumi、没有胡桃（保留）；
    # 9304 靠 author 命中；9305 靠 hashtag（大小写不敏感）命中；
    # 9306 无 cos 词、9307 是鸣潮（仍被原有 cos/game 过滤丢弃）
    assert [post["post_id"] for post in body["posts"]] == [
        "2124455279359301",
        "2124455279359303",
        "2124455279359304",
        "2124455279359305",
    ]
    assert body["next_cursor"] is None
    assert len(api.upstream.x_requests) == 1
    request = api.upstream.x_requests[-1]
    assert request.url.params["q"] == query
    assert request.url.params["f"] == "latest"


async def test_x_keywords_zero_hits_do_not_extra_page(api):
    response = await api.client.get(
        "/api/feed",
        params={
            "provider": "x",
            "game": "原神",
            "source": "hot",
            "keywords": "不存在",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["posts"] == []
    assert body["next_cursor"] == "1|"  # 分页/游标与无关键词时一致
    assert body["has_more"] is True
    assert len(api.upstream.x_requests) == 1  # 校验 0 命中不额外翻页
    assert api.upstream.x_requests[-1].url.params["q"] == "#cosplay #原神 不存在"


# ---------------------------------------------------------------------------
# 缓存键隔离：keywords 不同不能命中同一缓存
# ---------------------------------------------------------------------------
async def test_feed_cache_key_isolated_by_keywords(api):
    base = {"provider": "skland", "game": "终末地", "source": "latest"}
    first = await api.client.get("/api/feed", params={**base, "keywords": "应援"})
    assert first.json()["cache"] == "MISS"
    calls = len(api.upstream.skland_requests)

    again = await api.client.get("/api/feed", params={**base, "keywords": "应援"})
    assert again.json()["cache"] == "HIT"
    assert len(api.upstream.skland_requests) == calls

    # 不同关键词 -> 不同缓存键
    other = await api.client.get("/api/feed", params={**base, "keywords": "赫拉格"})
    assert other.json()["cache"] == "MISS"
    assert len(api.upstream.skland_requests) == calls + 1

    # 归一化后相同（去 # / 去重）-> 命中同一缓存
    equivalent = await api.client.get(
        "/api/feed", params={**base, "keywords": " #应援 ,，应援 "}
    )
    assert equivalent.json()["cache"] == "HIT"
    assert equivalent.json()["keywords"] == ["应援"]
    assert len(api.upstream.skland_requests) == calls + 1

    # 无关键词是另一个键
    plain = await api.client.get("/api/feed", params=base)
    assert plain.json()["cache"] == "MISS"
    assert plain.json()["keywords"] == []
    assert len(api.upstream.skland_requests) == calls + 2
