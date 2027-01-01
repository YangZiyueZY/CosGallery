"""项目契约：工厂模式、裁剪结果与依赖声明。"""

from __future__ import annotations

import importlib

import pytest
from conftest import make_settings


def test_no_module_level_app():
    """B1：app.py 不得在 import 时构造应用（无导入副作用）。"""

    import cosgallery.app as app_module

    assert not hasattr(app_module, "app")
    assert callable(app_module.create_app)


def test_factory_builds_standalone_app(tmp_path):
    from cosgallery.app import create_app

    app = create_app(make_settings(tmp_path))
    assert app.title.startswith("Cos 画廊")
    assert app.state.ctx is not None
    assert hasattr(app.state.ctx, "providers")
    assert set(app.state.ctx.providers) == {
        "miyoushe",
        "skland",
        "kuro",
        "qq",
        "weibo",
        "bilibili",
        "hoyolab",
        "x",
    }


@pytest.mark.parametrize("module", ["cosgallery.client", "cosgallery.db"])
def test_removed_modules_are_gone(module):
    """下载任务 / 定时任务 / 服务端收藏所在的旧模块已删除。"""

    with pytest.raises(ModuleNotFoundError):
        importlib.import_module(module)


def test_pyproject_declares_runtime_and_dev_dependencies():
    from pathlib import Path

    text = (Path(__file__).resolve().parents[1] / "pyproject.toml").read_text(encoding="utf-8")
    assert "fastapi" in text and "httpx" in text and "uvicorn" in text
    assert "[project.optional-dependencies]" in text
    assert "pytest" in text and "pytest-asyncio" in text


def test_no_legacy_files_left():
    from pathlib import Path

    backend = Path(__file__).resolve().parents[1]
    for legacy in (
        "cosgallery/client.py",
        "cosgallery/db.py",
        "tests/test_downloads.py",
        "tests/test_schedules.py",
        "tests/test_favorites.py",
        "tests/test_config.py",
        "tests/test_frontend.py",
    ):
        assert not (backend / legacy).exists(), f"应已删除：{legacy}"
