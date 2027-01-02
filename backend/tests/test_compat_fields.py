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


async def test_other_providers_keep_old_shape(api):
    """未接入新字段的数据源：响应里不出现这些键（缺失 = 未知，不是报错）。"""

    feed = await api.client.get(
        "/api/feed", params={"provider": "kuro", "game": "鸣潮", "source": "latest"}
    )
    assert feed.status_code == 200
    post = feed.json()["posts"][0]
    assert FEED_COMPAT_KEYS.isdisjoint(set(post))

    detail = await api.client.get("/api/posts/5001", params={"provider": "kuro"})
    assert detail.status_code == 200
    body = detail.json()
    for key in ("author_info", "copyright", "is_ai", "forum"):
        assert key not in body
    assert "bookmarks" not in body["stats"]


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
