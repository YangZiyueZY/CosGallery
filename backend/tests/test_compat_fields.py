"""B 档兼容加字段（v1.7）：author_info / copyright / is_ai / stats / forum / meta.channels。

覆盖：
- 新字段存在性：米游社把上游已有字段透出（feed 与详情）。
- 缺字段降级：上游没有这些字段时，响应里不出现对应键、接口不报错；其它源保持旧形状。
- 旧语义不变：既有 author / stats 三项 / 扁平 images 13 键 / 9 个 path 契约断言。
"""

from __future__ import annotations

from typing import Any

import pytest

from conftest import miyoushe_detail_payload, miyoushe_list_payload

#: 扁平图片（images[]）在 B 档加字段后仍保持的 13 键形状
FLAT_IMAGE_KEYS = {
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

#: feed 帖子的 B 档可选键（只在拿到数据时出现）
FEED_COMPAT_KEYS = {"author_info", "copyright", "is_ai", "stats", "forum"}

RICH_USER: dict[str, Any] = {
    "uid": "274632377",
    "nickname": "白昼泠泠",
    "avatar": "",
    "avatar_url": "https://upload-bbs.miyoushe.com/avatar.jpg",
    "introduce": "自费为爱发电，禁转载",
    "certification": {"type": 2, "label": "Coser"},
    "level_exp": {"level": 16, "exp": 77565},
}

RICH_AUTHOR_INFO = {
    "uid": "274632377",
    "nickname": "白昼泠泠",
    "avatar": "https://upload-bbs.miyoushe.com/avatar.jpg",
    "introduce": "自费为爱发电，禁转载",
    "certification": "Coser",
    "level": 16,
}

RICH_STAT = {
    "view_num": 1304,
    "reply_num": 68,
    "like_num": 331,
    "bookmark_num": 36,
    "forward_num": 2,
    "share_num": 4,
}


def rich_list_payload(*, ai_type: str | None = "AI_CONTENT_TYPE_NONE") -> dict[str, Any]:
    """带 B 档新字段的米游社列表样本（基于 conftest 基础样本追加）。"""

    payload = miyoushe_list_payload(count=1)
    item = payload["data"]["list"][0]
    item["post"].update(
        {
            "f_forum_id": 49,
            "is_original": 1,
            "republish_authorization": 2,
        }
    )
    if ai_type is not None:
        item["post"]["ai_content_type"] = ai_type
    item["forum"] = {"id": 49, "name": "COS"}
    item["user"] = dict(RICH_USER)
    item["stat"] = dict(RICH_STAT)
    return payload


def rich_detail_payload(post_id: str = "80000000") -> dict[str, Any]:
    """带 B 档新字段的米游社详情样本。"""

    payload = miyoushe_detail_payload(post_id)
    outer = payload["data"]["post"]
    outer["post"].update(
        {
            "f_forum_id": 49,
            "is_original": 1,
            "republish_authorization": 2,
            "ai_content_type": "AI_CONTENT_TYPE_NONE",
        }
    )
    outer["forum"] = {"id": 49, "name": "COS"}
    outer["user"] = dict(RICH_USER)
    outer["stat"] = {
        "view_num": 100,
        "like_num": 20,
        "reply_num": 5,
        "bookmark_num": 36,
    }
    return payload


async def test_feed_miyoushe_exposes_compat_fields(api):
    api.upstream.miyoushe_list = rich_list_payload()
    response = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "game": "原神", "source": "hot"}
    )
    assert response.status_code == 200
    body = response.json()
    post = body["posts"][0]

    # 既有语义不变：昵称字符串仍在 author 里
    assert post["author"] == "白昼泠泠"
    assert post["author_info"] == RICH_AUTHOR_INFO
    assert post["copyright"] == {"is_original": True, "republish_authorization": 2}
    assert post["is_ai"] is False
    assert post["stats"] == {
        "likes": 331,
        "bookmarks": 36,
        "comments": 68,
        "views": 1304,
    }
    assert post["forum"] == {"id": 49, "name": "COS"}

    # 扁平图片保持 13 键形状（新字段只加在 posts[] 上，画廊通过 post_id 关联）
    image = body["images"][0]
    assert set(image) == FLAT_IMAGE_KEYS
    assert image["author"] == "白昼泠泠"


async def test_detail_miyoushe_exposes_compat_fields(api):
    api.upstream.miyoushe_detail = rich_detail_payload("80000000")
    response = await api.client.get(
        "/api/posts/80000000", params={"provider": "miyoushe"}
    )
    assert response.status_code == 200
    body = response.json()

    # 既有 stats 三项不变，仅追加 bookmarks
    assert body["stats"] == {"likes": 20, "comments": 5, "views": 100, "bookmarks": 36}
    assert body["author"] == "白昼泠泠"
    assert body["author_info"] == RICH_AUTHOR_INFO
    assert body["copyright"] == {"is_original": True, "republish_authorization": 2}
    assert body["is_ai"] is False
    assert body["forum"] == {"id": 49, "name": "COS"}


@pytest.mark.parametrize(
    ("ai_type", "expected"),
    [
        ("AI_CONTENT_TYPE_NONE", False),
        ("AI_CONTENT_TYPE_AI", True),
        ("AI_CONTENT_TYPE_OTHER", True),
        (None, "missing"),
        ("", "missing"),
    ],
)
async def test_is_ai_mapping(api, ai_type, expected):
    api.upstream.miyoushe_list = rich_list_payload(ai_type=ai_type)
    response = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "game": "原神", "source": "hot"}
    )
    assert response.status_code == 200
    post = response.json()["posts"][0]
    if expected == "missing":
        assert "is_ai" not in post
    else:
        assert post["is_ai"] is expected


async def test_missing_compat_fields_degrade_without_error(api):
    """上游没有新字段（默认样本）：接口 200，新键不出现，旧键照旧。"""

    feed = await api.client.get(
        "/api/feed", params={"provider": "miyoushe", "game": "原神", "source": "hot"}
    )
    assert feed.status_code == 200
    post = feed.json()["posts"][0]
    assert FEED_COMPAT_KEYS.isdisjoint(set(post))
    assert set(feed.json()["images"][0]) == FLAT_IMAGE_KEYS

    # 详情：user / forum / stat 都没有新字段时应整体缺省，stats 仍是三项
    detail_payload = miyoushe_detail_payload("80000011")
    outer = detail_payload["data"]["post"]
    outer["user"] = {"nickname": "只有昵称"}
    outer["forum"] = {}
    outer["post"].pop("f_forum_id", None)
    outer["stat"] = {"view_num": 10, "like_num": 3, "reply_num": 1}
    api.upstream.miyoushe_detail = detail_payload
    detail = await api.client.get(
        "/api/posts/80000011", params={"provider": "miyoushe"}
    )
    assert detail.status_code == 200
    body = detail.json()
    for key in ("author_info", "copyright", "is_ai", "forum"):
        assert key not in body
    assert body["stats"] == {"likes": 3, "comments": 1, "views": 10}


async def test_other_sources_only_add_author_info(api):
    """v1.8：其余 7 源只新增 author_info（作者头像）；copyright / is_ai / forum 仍未接入。"""

    feed = await api.client.get(
        "/api/feed", params={"provider": "kuro", "game": "鸣潮", "source": "latest"}
    )
    assert feed.status_code == 200
    post = feed.json()["posts"][0]
    assert {"copyright", "is_ai", "forum", "stats"}.isdisjoint(set(post))
    assert post["author_info"] == KURO_AUTHOR_INFO

    detail = await api.client.get("/api/posts/5001", params={"provider": "kuro"})
    assert detail.status_code == 200
    body = detail.json()
    for key in ("copyright", "is_ai", "forum"):
        assert key not in body
    assert "bookmarks" not in body["stats"]
    assert body["author_info"] == KURO_DETAIL_AUTHOR_INFO


async def test_meta_channels_static_table(api):
    response = await api.client.get("/api/meta")
    assert response.status_code == 200
    body = response.json()

    # 根级 channels：全量平铺，附带 provider / game 归属
    assert isinstance(body["channels"], list) and body["channels"]
    root = {(item["provider"], item["game"], item["id"]): item for item in body["channels"]}
    assert root[("miyoushe", "原神", 49)] == {
        "id": 49,
        "label": "COS",
        "name": "COS",
        "provider": "miyoushe",
        "game": "原神",
    }
    assert root[("miyoushe", "崩坏3", 4)]["name"] == "同人图"

    # games[].channels：该游戏自己的分区；其它源/无分区游戏不输出该键
    providers = {item["id"]: item for item in body["providers"]}
    genshin = providers["miyoushe"]["games"][0]
    assert genshin["channels"] == [{"id": 49, "label": "COS", "name": "COS"}]
    assert [game["id"] for game in providers["miyoushe"]["games"]] == [
        "原神",
        "崩坏3",
        "星穹铁道",
        "大别野",
        "绝区零",
    ]
    assert all("channels" in game for game in providers["miyoushe"]["games"])
    for provider in body["providers"]:
        if provider["id"] == "miyoushe":
            continue
        assert all("channels" not in game for game in provider["games"])


async def test_openapi_paths_and_parameters_unchanged(api):
    """B 档只加响应字段：path 仍是 9 个，/api/feed 参数不增不减。"""

    spec = (await api.client.get("/api/openapi.json")).json()
    assert len(spec["paths"]) == 9
    feed_params = {param["name"] for param in spec["paths"]["/api/feed"]["get"]["parameters"]}
    assert feed_params == {
        "provider",
        "game",
        "source",
        "keyword",
        "keywords",
        "count",
        "cursor",
        "refresh",
    }
    post_params = {
        param["name"] for param in spec["paths"]["/api/posts/{post_id}"]["get"]["parameters"]
    }
    assert post_params == {"post_id", "provider", "refresh"}


# ---------------------------------------------------------------------------
# v1.8：其余 7 源补作者档案（author_info）—— 头像能拿到的就透出，拿不到的不编造
# ---------------------------------------------------------------------------

#: 各源 feed 默认样本的作者头像地址前缀（上游真实字段，见 docs/API.md「各源字段可用性」）
AUTHOR_AVATAR_PREFIXES: dict[str, str] = {
    "weibo": "https://tvax4.sinaimg.cn/avatar/",
    "skland": "https://bbs.hycdn.cn/asset/avatar/",
    "kuro": "https://prod-alicdn-community.kurobbs.com/newHead/",
    "hoyolab": "https://upload-os-bbs.hoyolab.com/avatar/",
    "bilibili": "https://i0.hdslb.com/bfs/face/",
    "x": "https://x-proxy.test/media/pbs.twimg.com/profile_images/",
}

#: feed 默认样本：(provider, game, source)
AUTHOR_SOURCES: list[tuple[str, str, str]] = [
    ("weibo", "原神", "hot"),
    ("skland", "明日方舟", "latest"),
    ("kuro", "鸣潮", "latest"),
    ("hoyolab", "原神", "topic"),
    ("bilibili", "原神", "hot"),
    ("x", "原神", "hot"),
]

#: 详情默认样本：(provider, post_id)
AUTHOR_DETAIL_SOURCES: list[tuple[str, str]] = [
    ("weibo", "5382489066703600"),
    ("skland", "6540000"),
    ("kuro", "5001"),
    ("hoyolab", "47065045"),
    ("bilibili", "9000000000"),
    ("x", "212445527935824700"),
]

KURO_AUTHOR_INFO = {
    "uid": "27100000",
    "nickname": "库街区作者0",
    "avatar": "https://prod-alicdn-community.kurobbs.com/newHead/k0.png",
    "level": 6,
}

KURO_DETAIL_AUTHOR_INFO = {
    "uid": "27100099",
    "nickname": "库街区详情作者",
    "avatar": "https://prod-alicdn-community.kurobbs.com/newHead/k-detail.png",
}


@pytest.mark.parametrize(("provider", "game", "source"), AUTHOR_SOURCES)
async def test_feed_author_info_avatar(api, provider, game, source):
    """每个源 feed 的帖子都带 author_info.avatar（前端头像链路不再只剩文字）。"""

    response = await api.client.get(
        "/api/feed", params={"provider": provider, "game": game, "source": source}
    )
    assert response.status_code == 200
    posts = response.json()["posts"]
    assert posts, provider
    for post in posts:
        info = post["author_info"]
        assert info["avatar"].startswith(AUTHOR_AVATAR_PREFIXES[provider]), (provider, info)
        assert info["nickname"] and info["nickname"] == post["author"]
        # 昵称始终在既有 author 字段；另外三个 B 档字段仍未接入
        for key in ("copyright", "is_ai", "forum"):
            assert key not in post


@pytest.mark.parametrize(("provider", "post_id"), AUTHOR_DETAIL_SOURCES)
async def test_detail_author_info_avatar(api, provider, post_id):
    """每个源详情同样带 author_info.avatar（InfoPanel 头像卡取的就是它）。"""

    response = await api.client.get(
        f"/api/posts/{post_id}", params={"provider": provider}
    )
    assert response.status_code == 200
    body = response.json()
    info = body["author_info"]
    assert info["avatar"].startswith(AUTHOR_AVATAR_PREFIXES[provider]), (provider, info)
    assert info["nickname"] == body["author"]


async def test_author_info_uid_per_source(api):
    """uid：微博 idstr / 森空岛 user.id / 库街区 userId / HoYoLAB uid / B 站 mid；X 没有 uid（不编造）。"""

    expected = {
        "weibo": "9000000001",
        "skland": "4390000000000",
        "kuro": "27100000",
        "hoyolab": "346757878",
        "bilibili": "123456",
    }
    for provider, game, source in AUTHOR_SOURCES:
        body = (
            await api.client.get(
                "/api/feed", params={"provider": provider, "game": game, "source": source}
            )
        ).json()
        info = body["posts"][0]["author_info"]
        if provider == "x":
            assert "uid" not in info  # X-Proxy 的 tweet.author 没有数字 uid
            continue
        assert info["uid"] == expected[provider], (provider, info)


async def test_author_info_optional_profile_fields(api):
    """能拿到的档案字段才输出：森空岛简介 / HoYoLAB 认证 / 库街区等级；等级 0 不输出。"""

    skland = (
        await api.client.get(
            "/api/feed", params={"provider": "skland", "game": "明日方舟", "source": "latest"}
        )
    ).json()["posts"][0]["author_info"]
    assert skland == {
        "uid": "4390000000000",
        "nickname": "森空岛作者0",
        "avatar": "https://bbs.hycdn.cn/asset/avatar/sk0.webp",
        "introduce": "森空岛简介 0",
    }
    assert "certification" not in skland and "level" not in skland

    hoyolab = (
        await api.client.get(
            "/api/feed", params={"provider": "hoyolab", "game": "原神", "source": "topic"}
        )
    ).json()["posts"][0]["author_info"]
    assert hoyolab["uid"] == "346757878"
    assert hoyolab["avatar"] == "https://upload-os-bbs.hoyolab.com/avatar/hoyolab-author.jpg"
    assert hoyolab["introduce"] == "HoYoLAB 作者简介"
    assert hoyolab["certification"] == "Coser"
    assert "level" not in hoyolab  # level_exp.level = 0 视为未评级，不输出

    # 库街区 feed：userLevel=6 透出成 level；详情样本 userLevel=0 不输出 level
    kuro = (
        await api.client.get(
            "/api/feed", params={"provider": "kuro", "game": "鸣潮", "source": "latest"}
        )
    ).json()["posts"][0]["author_info"]
    assert kuro == KURO_AUTHOR_INFO
    kuro_detail = (
        await api.client.get("/api/posts/5001", params={"provider": "kuro"})
    ).json()["author_info"]
    assert kuro_detail == KURO_DETAIL_AUTHOR_INFO


async def test_bilibili_detail_avatar_falls_back_to_card_api(api):
    """B 站专栏页只有壳 + viewinfo 无头像时，按 mid 调一次名片接口补头像。"""

    from conftest import bilibili_image_url

    cv_id = "9200000123"
    mid = "7654321"
    api.upstream.bilibili_pages[cv_id] = "<html><body>3318 字节跳转壳</body></html>"
    api.upstream.bilibili_viewinfo[cv_id] = {
        "code": 0,
        "message": "0",
        "data": {
            "id": int(cv_id),
            "title": "原神 cosplay 名片补头像",
            "author_name": "名片作者",
            "mid": int(mid),
            "image_urls": [bilibili_image_url("card", 0)],
            "origin_image_urls": [bilibili_image_url("card", 0)],
            "ctime": 1795200000,
        },
    }
    api.upstream.bilibili_cards[mid] = {
        "code": 0,
        "message": "OK",
        "data": {"card": {"mid": mid, "name": "名片作者", "face": "https://i0.hdslb.com/bfs/face/7654321.jpg"}},
    }

    response = await api.client.get(f"/api/posts/{cv_id}", params={"provider": "bilibili"})
    assert response.status_code == 200
    body = response.json()
    assert body["author_info"] == {
        "uid": mid,
        "nickname": "名片作者",
        "avatar": "https://i0.hdslb.com/bfs/face/7654321.jpg",
    }
    assert api.upstream.bilibili_card_requests[-1].url.params["mid"] == mid


async def test_bilibili_feed_avatar_card_cached_per_author(api):
    """feed 里多个帖子同一作者只补一次名片（同 mid 命中缓存），头像框仍拿到地址。"""

    from conftest import (
        bilibili_image_url,
        bilibili_search_item,
        bilibili_search_payload,
    )

    mid = "7654322"
    items = [
        bilibili_search_item(
            cv_id,
            title=f"原神 cosplay 名片 feed {cv_id}",
            desc="原神 cosplay 摘要",
            author="名片作者",
            image_urls=[bilibili_image_url(f"card{i}", 0)],
        )
        for i, cv_id in enumerate(("9200000131", "9200000132"))
    ]
    api.upstream.bilibili_search = bilibili_search_payload(items)
    for cv_id in ("9200000131", "9200000132"):
        api.upstream.bilibili_pages[cv_id] = "<html><body>跳转壳</body></html>"
        api.upstream.bilibili_viewinfo[cv_id] = {
            "code": 0,
            "message": "0",
            "data": {
                "id": int(cv_id),
                "title": f"原神 cosplay 名片 feed {cv_id}",
                "author_name": "名片作者",
                "mid": int(mid),
                "image_urls": [bilibili_image_url("cardfeed", 0)],
                "ctime": 1795200000,
            },
        }
    api.upstream.bilibili_cards[mid] = {
        "code": 0,
        "message": "OK",
        "data": {"card": {"mid": mid, "name": "名片作者", "face": "https://i0.hdslb.com/bfs/face/7654322.jpg"}},
    }

    response = await api.client.get(
        "/api/feed", params={"provider": "bilibili", "game": "原神", "source": "hot"}
    )
    assert response.status_code == 200
    posts = [post for post in response.json()["posts"] if post["post_id"] in {"9200000131", "9200000132"}]
    assert len(posts) == 2
    for post in posts:
        assert post["author_info"]["avatar"] == "https://i0.hdslb.com/bfs/face/7654322.jpg"
    # 两个帖子同一 mid：名片只请求一次
    assert len(api.upstream.bilibili_card_requests) == 1

