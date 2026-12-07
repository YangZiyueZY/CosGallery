"""SPEC 9 收尾契约（v2）：不依赖 NoneBot 生态、无图片缓存实现、前端由后端托管、测试不写仓库 data/。"""

from __future__ import annotations

import re
from pathlib import Path

import httpx
import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
FORBIDDEN = ("nonebot", "onebot", "alconna", "localstore")
IMPORT_RE = re.compile(
    r"^\s*(?:from|import)\s+(?:nonebot|onebot|alconna|localstore)(?:[\s.]|$)", re.IGNORECASE
)


def test_backend_has_no_forbidden_imports():
    package = PROJECT_ROOT / "cosgallery"
    offenders = []
    for path in sorted(package.glob("*.py")):
        for line in path.read_text(encoding="utf-8").splitlines():
            if IMPORT_RE.match(line):
                offenders.append(f"{path.name}: {line.strip()}")
    assert offenders == [], offenders


def test_backend_has_no_image_cache_implementation():
    """v2：图片不落盘；只有 config.py 允许出现旧键名（用于忽略/丢弃）。"""

    allowed = {"config.py"}
    offenders = []
    for path in sorted((PROJECT_ROOT / "cosgallery").glob("*.py")):
        if path.name in allowed:
            continue
        text = path.read_text(encoding="utf-8")
        for marker in ("cache_dir", "cache_root", "image_cache", "max_images", "cache_bytes"):
            if path.name == "routes.py" and marker == "max_images":
                # meta 契约字段 limits.max_images = null（SPEC 6.1）允许保留
                continue
            if marker in text:
                offenders.append(f"{path.name}: {marker}")
    assert offenders == [], offenders


def test_frontend_has_no_forbidden_deps():
    text = (PROJECT_ROOT / "web" / "app.js").read_text(encoding="utf-8").lower()
    for name in FORBIDDEN:
        assert name not in text, name


def test_pyproject_dependencies_are_nonebot_free():
    text = (PROJECT_ROOT / "pyproject.toml").read_text(encoding="utf-8")
    block = text.split("dependencies = [", 1)[1].split("]", 1)[0]
    deps = [line.strip().strip('",') for line in block.splitlines() if line.strip()]
    assert deps, "未解析到依赖列表"
    for dep in deps:
        for name in FORBIDDEN:
            assert name not in dep.lower(), dep


def test_pyproject_declares_required_runtime_deps():
    text = (PROJECT_ROOT / "pyproject.toml").read_text(encoding="utf-8")
    for dep in ("fastapi", "uvicorn", "httpx", "pydantic"):
        assert dep in text, dep


def test_pytest_options_isolate_testpaths():
    text = (PROJECT_ROOT / "pyproject.toml").read_text(encoding="utf-8")
    assert 'testpaths = ["tests"]' in text
    assert 'asyncio_mode = "auto"' in text


async def test_backend_serves_web_static_files(tmp_path, monkeypatch, fake_upstream):
    """SPEC 2/7：web/ 由后端直接托管，站点根即 /app.js、/style.css。"""

    from cosgallery import services as services_module
    from cosgallery.app import create_app
    from cosgallery.config import Settings

    web_dir = tmp_path / "web"
    web_dir.mkdir()
    (web_dir / "index.html").write_text("<!doctype html><title>stub</title>", encoding="utf-8")
    (web_dir / "app.js").write_text("console.log('stub');", encoding="utf-8")

    transport = httpx.MockTransport(fake_upstream.handler)
    real = services_module.HoyoClient
    monkeypatch.setattr(
        services_module, "HoyoClient", lambda settings: real(settings, transport=transport)
    )
    settings = Settings(base_dir=tmp_path, proxy="")
    app = create_app(settings=settings)
    await app.state.ctx.ensure_ready()
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            index = await client.get("/")
            assert index.status_code == 200
            assert "stub" in index.text
            assert index.headers["content-type"].startswith("text/html")

            script = await client.get("/app.js")
            assert script.status_code == 200
            assert "console.log" in script.text
            assert "javascript" in script.headers["content-type"]

            missing = await client.get("/nope.html")
            assert missing.status_code == 404
    finally:
        await app.state.ctx.stop()
