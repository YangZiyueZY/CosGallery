"""配置管理：data/config.json 读写 + 环境变量覆盖。

相对目录一律以 Settings.base_dir（默认进程工作目录）为基准，绝对路径原样使用。
测试可通过 Settings(base_dir=tmp_path) 或 create_app(settings=...) 注入独立目录。

v2 起不再有图片数量上限与图片磁盘缓存：max_images / cache_dir 已从配置中移除。
旧 config.json 里的这两个键在读取时忽略（不报错），下次写盘时自然丢弃。
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Any, Final, Literal, Mapping

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .utils import atomic_write_json

logger = logging.getLogger(__name__)

DATA_DIRNAME: Final[str] = "data"
CONFIG_FILENAME: Final[str] = "config.json"
DB_FILENAME: Final[str] = "app.db"
WEB_DIRNAME: Final[str] = "web"

#: 已废弃的旧版配置键（读取时忽略，仅用于日志提示 / 兼容断言）
LEGACY_FIELDS: Final[tuple[str, ...]] = ("max_images", "cache_dir")

#: 持久化到 config.json 的字段（base_dir 不落盘）
PERSIST_FIELDS: Final[tuple[str, ...]] = (
    "host",
    "port",
    "proxy",
    "timeout",
    "cache_ttl",
    "concurrency",
    "image_mode",
    "download_dir",
)

#: 环境变量 -> 字段
ENV_FIELDS: Final[dict[str, str]] = {
    "COS_HOST": "host",
    "COS_PORT": "port",
    "COS_PROXY": "proxy",
    "COS_TIMEOUT": "timeout",
    "COS_CACHE_TTL": "cache_ttl",
    "COS_CONCURRENCY": "concurrency",
    "COS_IMAGE_MODE": "image_mode",
    "COS_DOWNLOAD_DIR": "download_dir",
}

#: 仅从环境变量读取、**不落盘也不对外暴露**的字段（安全相关）
ENV_ONLY_FIELDS: Final[dict[str, str]] = {
    "COS_API_TOKEN": "api_token",
    "COS_CORS_ORIGINS": "cors_origins",
}

_STR_FIELDS: Final[frozenset[str]] = frozenset({"host", "proxy", "image_mode", "download_dir"})
_INT_FIELDS: Final[frozenset[str]] = frozenset({"port", "cache_ttl", "concurrency"})


class Settings(BaseModel):
    """应用设置。"""

    model_config = ConfigDict(extra="ignore")

    base_dir: Path = Field(default_factory=Path.cwd)
    host: str = "0.0.0.0"
    port: int = Field(default=8973, ge=1, le=65535)
    proxy: str = "http://127.0.0.1:7897"
    timeout: float = Field(default=20.0, gt=0)
    cache_ttl: int = Field(default=600, ge=0, le=86400)
    concurrency: int = Field(default=4, ge=1, le=16)
    #: direct = 前端直连米游社 CDN 源站；proxy = 经后端 /api/image 流式透传
    image_mode: Literal["direct", "proxy"] = "direct"
    download_dir: str = Field(default="data/downloads", min_length=1)
    #: 外部接入令牌；为空表示不鉴权（默认，保持原有可用性）
    api_token: str = ""
    #: CORS 允许的来源，逗号分隔；"*" 表示任意来源（默认）
    cors_origins: str = "*"

    # ---- 派生路径 -------------------------------------------------------
    @property
    def data_dir(self) -> Path:
        return self.base_dir / DATA_DIRNAME

    @property
    def config_path(self) -> Path:
        return self.data_dir / CONFIG_FILENAME

    @property
    def config_file(self) -> Path:
        """config_path 的别名，方便调用方使用。"""

        return self.config_path

    @property
    def db_path(self) -> Path:
        return self.data_dir / DB_FILENAME

    @property
    def web_dir(self) -> Path:
        return self.resolve_path(WEB_DIRNAME)

    @property
    def download_root(self) -> Path:
        return self.resolve_path(self.download_dir)

    @property
    def cors_origin_list(self) -> list[str]:
        """把 cors_origins 拆成列表（去空、去重，保持顺序）。"""

        seen: list[str] = []
        for item in str(self.cors_origins or "").split(","):
            origin = item.strip()
            if origin and origin not in seen:
                seen.append(origin)
        return seen or ["*"]

    @property
    def auth_enabled(self) -> bool:
        return bool(str(self.api_token or "").strip())

    def resolve_path(self, value: str) -> Path:
        """相对路径以 base_dir 为基准解析为绝对路径。"""

        path = Path(value).expanduser()
        if not path.is_absolute():
            path = self.base_dir / path
        return path.resolve()

    # ---- 读写 -----------------------------------------------------------
    def ensure_dirs(self) -> None:
        """创建数据/下载目录（不再有图片缓存目录）。"""

        for path in (self.data_dir, self.download_root):
            path.mkdir(parents=True, exist_ok=True)

    def to_config_dict(self) -> dict[str, Any]:
        """对外暴露的配置（目录为绝对路径），供 /api/meta 与 /api/config 使用。"""

        return {
            "proxy": self.proxy,
            "timeout": self.timeout,
            "cache_ttl": self.cache_ttl,
            "concurrency": self.concurrency,
            "image_mode": self.image_mode,
            "download_dir": str(self.download_root),
        }

    def to_persist_dict(self) -> dict[str, Any]:
        """写入 config.json 的字段快照。"""

        data = self.model_dump(include=set(PERSIST_FIELDS), mode="json")
        return {key: data[key] for key in PERSIST_FIELDS}

    def save(self) -> None:
        """原子写回 data/config.json（旧版 max_images/cache_dir 等键在此被丢弃）。"""

        atomic_write_json(self.config_path, self.to_persist_dict())
        logger.debug("配置已写入 %s", self.config_path)

    def patched(self, patch: Mapping[str, Any]) -> Settings:
        """返回应用了 patch 的新 Settings（校验失败抛 pydantic ValidationError）。"""

        values = self.model_dump()
        for key, value in patch.items():
            if key in PERSIST_FIELDS:
                values[key] = value
        values["base_dir"] = self.base_dir
        return Settings.model_validate(values)

    @classmethod
    def load(cls, base_dir: Path | str | None = None) -> Settings:
        """从 base_dir/data/config.json + 环境变量装配 Settings。"""

        base = Path(base_dir) if base_dir is not None else Path.cwd()
        base = base.expanduser()
        try:
            base = base.resolve()
        except OSError:  # pragma: no cover - 极端路径
            logger.debug("base_dir 解析失败，保留原值：%s", base)

        defaults = cls(base_dir=base)
        values: dict[str, Any] = defaults.model_dump(include=set(PERSIST_FIELDS))

        raw = _read_config_file(base / DATA_DIRNAME / CONFIG_FILENAME)
        if raw:
            legacy = [key for key in LEGACY_FIELDS if key in raw]
            if legacy:
                logger.info("忽略旧版配置项 %s（图片上限/缓存已移除）", legacy)
            values.update({key: raw[key] for key in PERSIST_FIELDS if key in raw})
        values.update(_env_overrides())

        for _attempt in range(len(PERSIST_FIELDS) + 1):
            try:
                return cls(base_dir=base, **values)
            except ValidationError as exc:
                bad = sorted({str(err["loc"][0]) for err in exc.errors() if err.get("loc")})
                logger.warning("配置项不合法，回退默认值 %s：%s", bad, exc.errors()[0].get("msg"))
                restored = False
                for key in bad:
                    if key in values:
                        values[key] = getattr(defaults, key)
                        restored = True
                if not restored:
                    raise
        logger.warning("配置无法修正，使用全部默认值")
        return defaults


def legacy_config_keys(path: Path | str) -> list[str]:
    """返回配置文件中存在的旧版键（供兼容性检查/日志使用）。"""

    payload = _read_config_file(Path(path))
    return [key for key in LEGACY_FIELDS if key in payload]


def _read_config_file(path: Path) -> dict[str, Any]:
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    except OSError as exc:
        logger.warning("读取配置文件失败 %s: %s", path, exc)
        return {}
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as exc:
        logger.warning("配置文件不是合法 JSON（%s）：%s", path, exc)
        return {}
    if not isinstance(payload, dict):
        logger.warning("配置文件顶层不是对象，已忽略：%s", path)
        return {}
    return payload


def _env_overrides() -> dict[str, Any]:
    values: dict[str, Any] = {}
    for env_name, field in {**ENV_FIELDS, **ENV_ONLY_FIELDS}.items():
        if env_name not in os.environ:
            continue
        raw = os.environ[env_name].strip()
        if field in _STR_FIELDS or field in ENV_ONLY_FIELDS.values():
            values[field] = raw
            continue
        if raw == "":
            continue
        try:
            if field in _INT_FIELDS:
                values[field] = int(raw)
            else:
                values[field] = float(raw)
        except ValueError:
            logger.warning("环境变量 %s=%r 无法解析，已忽略", env_name, raw)
    return values
