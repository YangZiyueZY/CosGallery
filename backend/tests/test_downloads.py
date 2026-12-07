"""SPEC 8.4（v2）：下载任务生命周期、count 省略 = 全部、downloads 列表、/media 与删除。"""

from __future__ import annotations

import re
from urllib.parse import quote

ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$")
HASH_RE = re.compile(r"^[0-9a-f]{40}\.jpg$")

GAME_DIR = quote("原神", safe="")
KIND_DIR = quote("热门", safe="")

#: conftest 默认假上游：6 帖 x 2 图 = 12 张
TOTAL_IMAGES = 12


async def _download_two(api):
    response = await api.client.post(
        "/api/download", json={"game": "原神", "kind": "热门", "count": 2}
    )
    assert response.status_code == 202, response.text
    queued = response.json()
    assert queued["status"] == "queued"
    assert queued["total"] == 2
    assert queued["count"] == 2
    assert re.fullmatch(r"[0-9a-f]{32}", queued["task_id"])
    task = await api.wait_task(queued["task_id"])
    return queued, task


async def test_download_list_mode_lifecycle(api):
    queued, task = await _download_two(api)

    assert task["id"] == queued["task_id"]
    assert task["status"] == "done"
    assert task["game"] == "原神"
    assert task["kind"] == "热门"
    assert task["total"] == 2
    assert task["done"] == 2
    assert task["failed"] == 0
    assert task["error"] is None
    assert ISO_RE.match(task["created_at"])
    assert ISO_RE.match(task["finished_at"])

    # 磁盘落盘：<download_dir>/原神/热门/<sha256(url)[:40]>.jpg
    folder = api.settings.download_root / "原神" / "热门"
    files = sorted(folder.iterdir())
    assert len(files) == 2
    for path in files:
        assert HASH_RE.match(path.name), path.name
        assert path.stat().st_size == len(api.upstream.image_bytes)
        assert not path.with_name(path.name + ".part").exists()

    # 只有「下载」会落盘：除下载目录外没有图片文件，也没有旧版图片缓存目录
    outside = [p for p in api.image_files() if "downloads" not in p.parts]
    assert outside == []
    assert not (api.tmp_path / "data" / "cache").exists()


async def test_download_count_omitted_downloads_all(api):
    """count 省略 = 该来源全部图片（v2：无上限）。"""

    response = await api.client.post("/api/download", json={"game": "原神", "kind": "热门"})
    assert response.status_code == 202, response.text
    queued = response.json()
    assert queued["total"] == TOTAL_IMAGES
    assert queued["count"] == TOTAL_IMAGES

    task = await api.wait_task(queued["task_id"])
    assert task["status"] == "done"
    assert task["done"] == TOTAL_IMAGES
    assert task["failed"] == 0
    assert (await api.client.get("/api/downloads")).json()["total"] == TOTAL_IMAGES


async def test_download_count_zero_downloads_all(api):
    response = await api.client.post(
        "/api/download", json={"game": "原神", "kind": "热门", "count": 0}
    )
    assert response.status_code == 202
    queued = response.json()
    assert queued["total"] == TOTAL_IMAGES
    task = await api.wait_task(queued["task_id"])
    assert task["status"] == "done"
    assert task["done"] == TOTAL_IMAGES


async def test_download_rejects_negative_count(api):
    response = await api.client.post(
        "/api/download", json={"game": "原神", "kind": "热门", "count": -1}
    )
    assert response.status_code == 400
    assert "图片数量" in response.json()["detail"]


async def test_downloads_listing_fields(api):
    await _download_two(api)
    body = (await api.client.get("/api/downloads")).json()

    assert body["total"] == 2
    assert body["limit"] == 100
    assert body["offset"] == 0
    assert len(body["items"]) == 2

    item = body["items"][0]  # id DESC，最后下载的在前
    assert isinstance(item["id"], int)
    assert item["game"] == "原神"
    assert item["kind"] == "热门"
    assert item["image_url"].endswith("000-01.jpg")
    assert item["title"] == "Cos 作品 hot-0"
    assert item["author"] == "作者hot0"
    assert HASH_RE.match(item["name"])
    assert item["size"] == len(api.upstream.image_bytes)
    assert item["url"] == f"/media/{GAME_DIR}/{KIND_DIR}/{item['name']}"
    assert ISO_RE.match(item["created_at"])


async def test_downloads_filters(api):
    await _download_two(api)
    assert (await api.client.get("/api/downloads", params={"game": "原神"})).json()["total"] == 2
    assert (await api.client.get("/api/downloads", params={"game": "op"})).json()["total"] == 2
    assert (await api.client.get("/api/downloads", params={"game": "崩坏3"})).json()["total"] == 0

    limited = (await api.client.get("/api/downloads", params={"limit": 1})).json()
    assert limited["limit"] == 1
    assert len(limited["items"]) == 1

    offset = (await api.client.get("/api/downloads", params={"offset": 1})).json()
    assert offset["offset"] == 1
    assert len(offset["items"]) == 1
    assert offset["items"][0]["id"] != limited["items"][0]["id"]


async def test_media_serves_downloaded_file(api):
    await _download_two(api)
    item = (await api.client.get("/api/downloads")).json()["items"][0]

    response = await api.client.get(item["url"])
    assert response.status_code == 200
    assert response.content == api.upstream.image_bytes
    assert response.headers["content-type"] == "image/jpeg"
    disposition = response.headers["content-disposition"]
    assert disposition.startswith("inline")
    assert item["name"] in disposition or quote(item["name"], safe="") in disposition


async def test_media_traversal_is_404(api):
    # 编码后的 .. 片段：解析后不在 download_dir 内
    for path in (
        "/media/%2E%2E%2F%2E%2E%2Fdata%2Fconfig.json",
        "/media/..%2F..%2Fdata%2Fconfig.json",
        "/media//etc/passwd",
    ):
        response = await api.client.get(path)
        assert response.status_code == 404, (path, response.status_code)
        assert response.json()["detail"] == "文件不存在"

    # 直书 ../ 会被 httpx 归一化成别的路径，但同样不能读到文件
    response = await api.client.get("/media/../../data/config.json")
    assert response.status_code == 404


async def test_media_missing_file_is_404(api):
    response = await api.client.get("/media/原神/热门/nope.jpg")
    assert response.status_code == 404
    assert response.json()["detail"] == "文件不存在"


async def test_download_single_image_mode(api):
    url = "https://upload-bbs.miyoushe.com/upload/single/one.jpg"
    response = await api.client.post(
        "/api/download",
        json={
            "image_url": url,
            "game": "原神",
            "kind": "热门",
            "post_id": "9999",
            "title": "单图标题",
            "author": "单图作者",
        },
    )
    assert response.status_code == 202
    queued = response.json()
    assert queued["total"] == 1
    task = await api.wait_task(queued["task_id"])
    assert task["status"] == "done"
    assert task["done"] == 1

    body = (await api.client.get("/api/downloads")).json()
    assert body["total"] == 1
    item = body["items"][0]
    assert item["image_url"] == url
    assert item["title"] == "单图标题"
    assert item["author"] == "单图作者"
    assert item["game"] == "原神"
    # 归档记录也带回原帖地址（game + post_id 现算）
    assert item["post_id"] == "9999"
    assert item["post_url"] == "https://www.miyoushe.com/ys/article/9999"


async def test_download_single_image_rejects_foreign_host(api):
    response = await api.client.post(
        "/api/download", json={"image_url": "https://example.com/a.jpg"}
    )
    assert response.status_code == 400
    assert response.json()["detail"] == "不支持的图片地址"
    response = await api.client.post(
        "/api/download", json={"image_url": "http://upload-bbs.miyoushe.com/a.jpg"}
    )
    assert response.status_code == 400
    assert api.upstream.image_count == 0


async def test_download_requires_game(api):
    response = await api.client.post("/api/download", json={"count": 2})
    assert response.status_code == 400
    assert response.json()["detail"] == "请指定游戏"


async def test_download_empty_feed_is_400(api):
    api.upstream.items = []
    response = await api.client.post(
        "/api/download", json={"game": "原神", "kind": "热门", "count": 2}
    )
    assert response.status_code == 400
    assert response.json()["detail"] == "没有找到相关图片"


async def test_download_random_subset(api):
    response = await api.client.post(
        "/api/download", json={"game": "原神", "kind": "热门", "count": 3, "random": True}
    )
    assert response.status_code == 202
    queued = response.json()
    assert queued["total"] == 3
    task = await api.wait_task(queued["task_id"])
    assert task["status"] == "done"
    assert task["done"] == 3


async def test_download_random_without_count_takes_all(api):
    response = await api.client.post(
        "/api/download", json={"game": "原神", "kind": "热门", "random": True}
    )
    assert response.status_code == 202
    queued = response.json()
    assert queued["total"] == TOTAL_IMAGES
    task = await api.wait_task(queued["task_id"])
    assert task["status"] == "done"
    assert task["done"] == TOTAL_IMAGES


async def test_download_is_idempotent_on_same_urls(api):
    await _download_two(api)
    first_total = (await api.client.get("/api/downloads")).json()["total"]

    queued, task = await _download_two(api)
    assert task["status"] == "done"
    assert task["done"] == 2  # 已存在 -> 跳过并计成功
    # downloads 表唯一键 (image_url, game, kind) -> 不重复入库
    assert (await api.client.get("/api/downloads")).json()["total"] == first_total == 2


async def test_tasks_list_and_unknown_task(api):
    queued, _task = await _download_two(api)
    listing = (await api.client.get("/api/tasks")).json()
    assert isinstance(listing["items"], list)
    assert len(listing["items"]) == 1
    assert listing["items"][0]["id"] == queued["task_id"]

    missing = await api.client.get("/api/tasks/deadbeef")
    assert missing.status_code == 404
    assert missing.json()["detail"] == "任务不存在"


async def test_delete_download_removes_row_and_file(api):
    await _download_two(api)
    body = (await api.client.get("/api/downloads")).json()
    item = body["items"][0]
    file_path = api.settings.download_root / "原神" / "热门" / item["name"]
    assert file_path.is_file()

    response = await api.client.delete(f"/api/downloads/{item['id']}")
    assert response.status_code == 204
    assert response.content == b""
    assert not file_path.exists()

    remaining = (await api.client.get("/api/downloads")).json()
    assert remaining["total"] == 1
    assert item["id"] not in [row["id"] for row in remaining["items"]]

    # 文件已删除 -> /media 404；记录已删 -> 再删 404
    assert (await api.client.get(item["url"])).status_code == 404
    again = await api.client.delete(f"/api/downloads/{item['id']}")
    assert again.status_code == 404
    assert again.json()["detail"] == "下载记录不存在"


async def test_delete_download_tolerates_missing_file(api):
    await _download_two(api)
    item = (await api.client.get("/api/downloads")).json()["items"][0]
    (api.settings.download_root / "原神" / "热门" / item["name"]).unlink()
    response = await api.client.delete(f"/api/downloads/{item['id']}")
    assert response.status_code == 204
