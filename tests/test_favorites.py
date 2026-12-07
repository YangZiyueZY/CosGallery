"""SPEC 8.3（v2）：收藏 CRUD、幂等、404 与 stats 计数（无 cache 字段）。"""

from __future__ import annotations

import re

ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$")

PAYLOAD = {
    "image_url": "https://upload-bbs.miyoushe.com/upload/hot/000-00.jpg",
    "post_id": "1000",
    "title": "Cos 作品 hot-0",
    "author": "作者hot0",
    "game": "原神",
    "kind": "热门",
}


async def test_create_favorite(api):
    response = await api.client.post("/api/favorites", json=PAYLOAD)
    assert response.status_code == 201
    item = response.json()
    assert isinstance(item["id"], int) and item["id"] >= 1
    assert item["image_url"] == PAYLOAD["image_url"]
    assert item["post_id"] == "1000"
    assert item["title"] == PAYLOAD["title"]
    assert item["author"] == PAYLOAD["author"]
    assert item["game"] == "原神"
    assert item["kind"] == "热门"
    assert ISO_RE.match(item["created_at"]), item["created_at"]
    # 收藏记录带回米游社原帖地址
    assert item["post_url"] == "https://www.miyoushe.com/ys/article/1000"


async def test_favorite_is_idempotent(api):
    first = await api.client.post("/api/favorites", json=PAYLOAD)
    assert first.status_code == 201
    first_id = first.json()["id"]

    repeat = await api.client.post("/api/favorites", json=PAYLOAD)
    assert repeat.status_code == 200
    assert repeat.json()["id"] == first_id

    listing = (await api.client.get("/api/favorites")).json()
    assert listing["total"] == 1
    assert len(listing["items"]) == 1


async def test_favorite_requires_image_url(api):
    response = await api.client.post("/api/favorites", json={"image_url": "   "})
    assert response.status_code == 400
    assert response.json()["detail"] == "图片地址不能为空"

    response = await api.client.post("/api/favorites", json={})
    assert response.status_code == 422
    payload = response.json()
    assert payload["detail"] == "请求参数校验失败"
    assert payload["code"] == "validation_error"


async def test_favorite_list_order_and_delete(api):
    first = (await api.client.post("/api/favorites", json=PAYLOAD)).json()
    second = (
        await api.client.post(
            "/api/favorites",
            json={**PAYLOAD, "image_url": PAYLOAD["image_url"].replace("000-00", "001-00")},
        )
    ).json()
    assert second["id"] > first["id"]

    listing = (await api.client.get("/api/favorites")).json()
    assert listing["total"] == 2
    assert listing["items"][0]["id"] == second["id"]  # 新的在前（id DESC）

    delete = await api.client.delete(f"/api/favorites/{first['id']}")
    assert delete.status_code == 204
    assert delete.content == b""

    listing = (await api.client.get("/api/favorites")).json()
    assert listing["total"] == 1
    assert listing["items"][0]["id"] == second["id"]

    again = await api.client.delete(f"/api/favorites/{first['id']}")
    assert again.status_code == 404
    assert again.json()["detail"] == "收藏不存在"


async def test_favorite_persists_in_tmp_db_only(api):
    """收藏落库到 tmp_path/data/app.db，不触及仓库 data/。"""

    await api.client.post("/api/favorites", json=PAYLOAD)
    db_file = api.tmp_path / "data" / "app.db"
    assert db_file.is_file()
    assert (api.tmp_path / "data" / "config.json").is_file()


async def test_favorites_count_in_stats(api):
    await api.client.post("/api/favorites", json=PAYLOAD)
    stats = (await api.client.get("/api/stats")).json()
    assert stats["favorites"] == 1
    assert stats["downloads"] == 0
    assert stats["schedules"] == 0
    # v2：stats 不再有 cache 统计
    assert not any("cache" in key for key in stats)
    assert isinstance(stats["download_bytes"], int)
    assert isinstance(stats["uptime"], float)
