"""SPEC 8.1（v2）：/api/health 与 /api/meta 字段契约（无图片上限、含 image_mode）。"""

from __future__ import annotations

import re
from datetime import datetime

ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$")

EXPECTED_GAMES = ["原神", "崩坏3", "星穹铁道", "大别野", "绝区零"]
EXPECTED_SOURCES = ["热门", "最新", "日榜", "周榜", "月榜", "精品"]

CONFIG_KEYS = {"proxy", "timeout", "cache_ttl", "concurrency", "image_mode", "download_dir"}


async def test_health_fields(api):
    response = await api.client.get("/api/health")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/json")
    body = response.json()
    assert body["status"] == "ok"
    assert body["version"] == "1.0.0"
    assert ISO_RE.match(body["now"]), body["now"]
    assert datetime.fromisoformat(body["now"]).tzinfo is not None
    # /api/health 不应触发任何上游请求
    assert api.upstream.feed_count == 0


async def test_meta_fields(api):
    response = await api.client.get("/api/meta")
    assert response.status_code == 200
    body = response.json()

    assert body["app"] == "米游社 Cos 画廊"
    assert body["version"] == "1.0.0"
    assert body["games"] == EXPECTED_GAMES
    assert body["sources"] == EXPECTED_SOURCES
    assert body["search_source"] == "搜索"

    # v2：不再有图片数量上限（max_images 恒为 null，unlimited=true）
    assert body["limits"] == {"max_images": None, "unlimited": True}

    config = body["config"]
    assert set(config) == CONFIG_KEYS
    # 旧版 max_images / cache_dir 必须已从 meta 配置中消失
    assert "max_images" not in config
    assert "cache_dir" not in config
    assert config["proxy"] == ""  # 测试显式直连
    assert config["timeout"] == 5.0
    assert config["cache_ttl"] == 600
    assert config["concurrency"] == 4
    assert config["image_mode"] == "direct"
    # 目录必须解析成 tmp_path 下的绝对路径（隔离证明）
    assert config["download_dir"] == str(api.tmp_path / "data" / "downloads")
    assert api.upstream.feed_count == 0


async def test_meta_reflects_settings_override(api_factory):
    """Settings 覆盖后 meta/config 同步（不读真实 data/），image_mode 透出。"""

    env = await api_factory(image_mode="proxy", cache_ttl=120)
    meta = (await env.client.get("/api/meta")).json()
    assert meta["limits"] == {"max_images": None, "unlimited": True}
    assert meta["config"]["image_mode"] == "proxy"
    assert meta["config"]["cache_ttl"] == 120
    assert meta["config"]["download_dir"] == str(env.tmp_path / "data" / "downloads")
    assert "cache_dir" not in meta["config"]


async def test_unknown_api_path_returns_chinese_detail(api):
    response = await api.client.get("/api/does-not-exist")
    assert response.status_code == 404
    body = response.json()
    assert body["detail"] == "接口不存在"
    assert body["code"] == "not_found"
    assert body["request_id"]


async def test_validation_error_is_chinese(api):
    """请求体类型错误统一返回中文 detail（JSON 而非 HTML）。"""

    response = await api.client.post("/api/favorites", json={"image_url": 123})
    assert response.status_code == 422
    body = response.json()
    assert body["detail"] == "请求参数校验失败"
    assert body["code"] == "validation_error"
