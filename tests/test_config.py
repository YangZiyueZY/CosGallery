"""SPEC 8.5（v2）：配置 GET/PUT、image_mode 枚举、旧 max_images/cache_dir 兼容、stats 无 cache。"""

from __future__ import annotations

import json

import pytest

from cosgallery.config import LEGACY_FIELDS, PERSIST_FIELDS, Settings

PERSIST_KEYS = set(PERSIST_FIELDS)
CONFIG_KEYS = {
    "proxy",
    "timeout",
    "cache_ttl",
    "concurrency",
    "image_mode",
    "download_dir",
}


def _persisted(tmp_path) -> dict:
    raw = (tmp_path / "data" / "config.json").read_text(encoding="utf-8")
    assert raw.endswith("\n")
    return json.loads(raw)


async def test_get_config_matches_settings(api):
    response = await api.client.get("/api/config")
    assert response.status_code == 200
    assert response.json() == api.settings.to_config_dict()
    assert set(response.json()) == CONFIG_KEYS
    assert response.json()["image_mode"] == "direct"
    # v2 已移除的字段不得出现
    assert "max_images" not in response.json()
    assert "cache_dir" not in response.json()


async def test_put_config_updates_memory_and_file(api):
    payload = {
        "proxy": "http://127.0.0.1:7898",
        "timeout": 9.5,
        "cache_ttl": 120,
        "concurrency": 6,
        "image_mode": "proxy",
    }
    response = await api.client.put("/api/config", json=payload)
    assert response.status_code == 200, response.text
    body = response.json()
    for key, value in payload.items():
        assert body[key] == value, key
    assert body["download_dir"] == str(api.tmp_path / "data" / "downloads")  # 只读字段不变

    # 落盘：data/config.json（tmp_path 下），只含持久化字段
    persisted = _persisted(api.tmp_path)
    assert set(persisted) == PERSIST_KEYS
    assert persisted["proxy"] == payload["proxy"]
    assert persisted["timeout"] == 9.5
    assert persisted["cache_ttl"] == 120
    assert persisted["concurrency"] == 6
    assert persisted["image_mode"] == "proxy"
    assert persisted["port"] == 8973
    assert persisted["host"] == "0.0.0.0"
    assert "max_images" not in persisted and "cache_dir" not in persisted

    # proxy / image_mode 立即应用到内存与上游客户端
    assert api.ctx.settings.proxy == payload["proxy"]
    assert api.ctx.client._settings.proxy == payload["proxy"]
    assert api.ctx.settings.image_mode == "proxy"

    # meta 同步（前端据此切换直连/代理）
    meta = (await api.client.get("/api/meta")).json()
    assert meta["config"]["image_mode"] == "proxy"
    assert meta["config"]["proxy"] == payload["proxy"]
    assert meta["limits"] == {"max_images": None, "unlimited": True}

    # 恢复直连后假 transport 才能继续生效（不影响断言，只是保持环境干净）
    restored = await api.client.put(
        "/api/config", json={"proxy": "", "image_mode": "direct"}
    )
    assert restored.status_code == 200
    assert restored.json()["image_mode"] == "direct"
    assert (await api.client.get("/api/config")).json() == restored.json()


async def test_image_mode_enum_is_validated(api):
    for bad in ("thumbnail", "", "proxy-image", "cache", "raw"):
        response = await api.client.put("/api/config", json={"image_mode": bad})
        assert response.status_code == 400, (bad, response.status_code, response.text)
        assert response.json()["detail"] == "图片来源仅支持 direct 或 proxy"

    # 大小写不敏感：PROXY -> proxy
    ok = await api.client.put("/api/config", json={"image_mode": "PROXY"})
    assert ok.status_code == 200
    assert ok.json()["image_mode"] == "proxy"
    assert _persisted(api.tmp_path)["image_mode"] == "proxy"

    # 失败请求不改变已有配置
    await api.client.put("/api/config", json={"image_mode": "nope"})
    assert (await api.client.get("/api/config")).json()["image_mode"] == "proxy"


async def test_put_config_invalid_values_are_rejected(api):
    before = (await api.client.get("/api/config")).json()
    file_before = _persisted(api.tmp_path)

    cases = [
        {"timeout": 0},
        {"timeout": -5},
        {"cache_ttl": -1},
        {"cache_ttl": 86401},
        {"concurrency": 0},
        {"concurrency": 17},
        {"proxy": 123},
        {"image_mode": 5},
    ]
    for payload in cases:
        response = await api.client.put("/api/config", json=payload)
        assert response.status_code in (400, 422), (payload, response.status_code, response.text)
        assert "detail" in response.json()

    # 全部失败后配置与文件都没有变化
    assert (await api.client.get("/api/config")).json() == before
    assert _persisted(api.tmp_path) == file_before


async def test_put_config_empty_patch_is_noop(api):
    before = (await api.client.get("/api/config")).json()
    response = await api.client.put("/api/config", json={})
    assert response.status_code == 200
    assert response.json() == before


async def test_put_config_ignores_legacy_keys(api):
    """旧客户端可能仍提交 max_images / cache_dir：忽略即可，不报错也不落盘。"""

    before = (await api.client.get("/api/config")).json()
    response = await api.client.put(
        "/api/config", json={"max_images": 50, "cache_dir": "data/cache"}
    )
    assert response.status_code == 200
    assert response.json() == before

    persisted = _persisted(api.tmp_path)
    assert "max_images" not in persisted
    assert "cache_dir" not in persisted


async def test_put_config_hot_rebuilds_upstream_client(api):
    client_before = api.ctx.client.client

    response = await api.client.put("/api/config", json={"timeout": 12.5, "concurrency": 8})
    assert response.status_code == 200

    # 配置对象换新、httpx 客户端重建（SPEC 6.7：proxy 变更需即时应用）
    assert api.ctx.settings.timeout == 12.5
    assert api.ctx.settings.concurrency == 8
    assert api.ctx.client._settings is api.ctx.settings
    assert api.ctx.client.client is not client_before
    # 各服务共享同一份新 settings
    assert api.ctx.feed._settings is api.ctx.settings
    assert api.ctx.images._settings is api.ctx.settings
    assert api.ctx.downloads._settings is api.ctx.settings

    # 热更新后 feed 仍可用（新客户端继续走假 transport）
    feed = await api.client.get("/api/feed", params={"refresh": 1})
    assert feed.status_code == 200
    assert len(feed.json()["images"]) == 12


async def test_stats_has_no_cache_fields(api):
    response = await api.client.get("/api/stats")
    assert response.status_code == 200
    body = response.json()
    assert set(body) == {
        "favorites",
        "downloads",
        "schedules",
        "download_bytes",
        "uptime",
    }
    assert "cache" not in json.dumps(body)
    assert body["favorites"] == 0
    assert body["downloads"] == 0
    assert body["schedules"] == 0
    assert body["download_bytes"] == 0
    assert isinstance(body["uptime"], float) and body["uptime"] >= 0


async def test_cache_endpoint_is_gone(api):
    """v2 移除 DELETE /api/cache（图片不落盘）：应为 404 或 405，不能是 200。"""

    deleted = await api.client.delete("/api/cache")
    assert deleted.status_code in (404, 405), deleted.status_code
    assert "detail" in deleted.json()

    # 旧脚本可能用 POST / GET 兜底，同样不应成功
    for method in ("get", "post"):
        response = await getattr(api.client, method)("/api/cache")
        assert response.status_code in (404, 405), (method, response.status_code)


async def test_settings_model_defaults():
    """默认 Settings 与服务端契约一致（v2：无 max_images / cache_dir）。"""

    defaults = Settings()
    assert defaults.host == "0.0.0.0"
    assert defaults.port == 8973
    assert defaults.proxy == "http://127.0.0.1:7897"
    assert defaults.timeout == 20.0
    assert defaults.cache_ttl == 600
    assert defaults.concurrency == 4
    assert defaults.image_mode == "direct"
    assert defaults.download_dir == "data/downloads"

    assert not hasattr(defaults, "max_images")
    assert not hasattr(defaults, "cache_dir")
    assert not hasattr(defaults, "image_cache_dir")
    # 旧键即使被传入也不报错（extra=ignore）
    tolerant = Settings(max_images=30, cache_dir="data/cache")
    assert not hasattr(tolerant, "max_images")
    assert tolerant.image_mode == "direct"

    with pytest.raises(Exception):
        Settings(concurrency=99)
    with pytest.raises(Exception):
        Settings(cache_ttl=86401)
    with pytest.raises(Exception):
        Settings(timeout=0)
    with pytest.raises(Exception):
        Settings(image_mode="thumbnail")


async def test_legacy_config_file_is_migrated(tmp_path):
    """旧 config.json 含 max_images/cache_dir：读取时忽略，下次写盘丢弃。"""

    data = tmp_path / "data"
    data.mkdir()
    legacy = {
        "host": "0.0.0.0",
        "port": 8974,
        "proxy": "",
        "max_images": 50,
        "cache_dir": "data/cache",
        "timeout": 7.5,
        "cache_ttl": 42,
        "concurrency": 3,
        "download_dir": "data/downloads",
    }
    (data / "config.json").write_text(json.dumps(legacy), encoding="utf-8")

    settings = Settings.load(tmp_path)
    assert settings.port == 8974
    assert settings.timeout == 7.5
    assert settings.cache_ttl == 42
    assert settings.concurrency == 3
    assert settings.image_mode == "direct"  # 旧文件没有该键 -> 默认值
    assert not hasattr(settings, "max_images")
    assert not hasattr(settings, "cache_dir")

    # 写入一次后旧键彻底消失
    settings.save()
    persisted = json.loads((data / "config.json").read_text(encoding="utf-8"))
    assert set(persisted) == PERSIST_KEYS
    for key in LEGACY_FIELDS:
        assert key not in persisted


async def test_env_overrides(tmp_path, monkeypatch):
    """环境变量覆盖（SPEC 3），含 COS_IMAGE_MODE。"""

    monkeypatch.setenv("COS_IMAGE_MODE", "proxy")
    monkeypatch.setenv("COS_CACHE_TTL", "30")
    monkeypatch.setenv("COS_PROXY", "")
    monkeypatch.setenv("COS_TIMEOUT", "8.5")

    settings = Settings.load(tmp_path)
    assert settings.image_mode == "proxy"
    assert settings.cache_ttl == 30
    assert settings.proxy == ""
    assert settings.timeout == 8.5
