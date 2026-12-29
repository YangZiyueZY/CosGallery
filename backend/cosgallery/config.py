"""运行配置：环境变量 + 合理默认值。

公开只读站点的运维参数（代理、超时、缓存 TTL、限流配额、CORS 白名单）
一律由部署方通过环境变量设置，**没有 /api/config 写接口**（v3 已删除）。
"""

from __future__ import annotations

import logging
import os
from contextlib import suppress
from pathlib import Path
from typing import Any, Final

from pydantic import BaseModel, ConfigDict, Field, ValidationError

logger = logging.getLogger(__name__)

DATA_DIRNAME: Final[str] = "data"
DB_FILENAME: Final[str] = "app.db"

#: 环境变量 -> 字段（全部可选，缺省用默认值）
ENV_FIELDS: Final[dict[str, tuple[str, str]]] = {
    "COS_HOST": ("host", "str"),
    "COS_PORT": ("port", "int"),
    "COS_PROXY": ("proxy", "str"),
    "COS_HOYOLAB_PROXY": ("hoyolab_proxy", "str"),
    "COS_X_PROXY_BASE": ("x_proxy_base", "str"),
    "COS_X_MEDIA_BASE": ("x_media_base", "str"),
    "COS_TIMEOUT": ("timeout", "float"),
    "COS_CONCURRENCY": ("concurrency", "int"),
    "COS_FEED_TTL": ("feed_ttl", "int"),
    "COS_POST_TTL": ("post_ttl", "int"),
    "COS_META_TTL": ("meta_ttl", "int"),
    "COS_CACHE_STALE_GRACE": ("cache_stale_grace", "int"),
    "COS_RATE_LIMIT_CAPACITY": ("rate_limit_capacity", "int"),
    "COS_RATE_LIMIT_REFILL": ("rate_limit_refill_per_sec", "float"),
    "COS_CORS_ORIGINS": ("cors_origins", "str"),
    "COS_TRUST_PROXY": ("trust_proxy_headers", "bool"),
    "COS_DOWNLOAD_MAX_BYTES": ("download_max_bytes", "int"),
    "COS_DATA_DIR": ("data_dir_name", "str"),
}


class Settings(BaseModel):
    """应用设置（全部可通过环境变量覆盖）。"""

    model_config = ConfigDict(extra="ignore")

    base_dir: Path = Field(default_factory=Path.cwd)
    host: str = "0.0.0.0"
    port: int = Field(default=8973, ge=1, le=65535)
    #: 上游代理；空串 = 直连
    proxy: str = ""
    #: HoYoLAB 专用代理（COS_HOYOLAB_PROXY）：该源 API 在国内被封，留空时回退 proxy
    hoyolab_proxy: str = ""
    #: X (Twitter) 的 X-Proxy 基地址（COS_X_PROXY_BASE）；空串 = 该数据源不可用，
    #: 请求时抛 UpstreamError（绝不直连 x.com，也不保存任何 X Cookie）
    x_proxy_base: str = ""
    #: X 媒体（图片/视频）的公开基址；空 = 跟随 x_proxy_base。本地开发常设为
    #: https://x.ailian.kdns.fr，让浏览器从线上 X-Proxy 取图，而 API 仍可走本地 8787。
    x_media_base: str = ""
    timeout: float = Field(default=20.0, gt=0)
    #: 上游并发上限（每个 provider 一个信号量）
    concurrency: int = Field(default=4, ge=1, le=64)

    # ---- 缓存 TTL（秒，契约 §5）----------------------------------------
    feed_ttl: int = Field(default=600, ge=0)
    post_ttl: int = Field(default=1800, ge=0)
    meta_ttl: int = Field(default=600, ge=0)
    #: SWR 宽限（秒）：过期不超过该值时先返回旧值并后台刷新
    cache_stale_grace: int = Field(default=3600, ge=0)

    # ---- 限流（per-IP 令牌桶）------------------------------------------
    rate_limit_capacity: int = Field(default=60, ge=1)
    rate_limit_refill_per_sec: float = Field(default=1.0, gt=0)

    # ---- 安全 -----------------------------------------------------------
    #: 是否信任 X-Forwarded-For / X-Real-IP（部署在可信反代 / CDN 后面时打开）
    trust_proxy_headers: bool = False
    #: /api/download 单文件上限（字节）
    download_max_bytes: int = Field(default=20 * 1024 * 1024, ge=1024, le=100 * 1024 * 1024)
    #: CORS 白名单（逗号分隔；"*" 表示任意来源，仅本地调试建议）
    cors_origins: str = (
        "http://localhost:5173,http://127.0.0.1:5173,"
        "http://localhost:4173,http://127.0.0.1:4173"
    )

    #: 数据目录名（相对 base_dir；绝对路径原样使用）
    data_dir_name: str = DATA_DIRNAME

    # ---- 派生路径 -------------------------------------------------------
    @property
    def data_dir(self) -> Path:
        path = Path(self.data_dir_name).expanduser()
        if not path.is_absolute():
            path = self.base_dir / path
        return path.resolve()

    @property
    def db_path(self) -> Path:
        return self.data_dir / DB_FILENAME

    @property
    def cors_origin_list(self) -> list[str]:
        """把 cors_origins 拆成列表（去空、去重，保持顺序）。"""

        seen: list[str] = []
        for item in str(self.cors_origins or "").split(","):
            origin = item.strip()
            if origin and origin not in seen:
                seen.append(origin)
        return seen or ["*"]

    def ensure_dirs(self) -> None:
        """创建数据目录（SQLite 缓存所在）。"""

        self.data_dir.mkdir(parents=True, exist_ok=True)

    @classmethod
    def load(cls, base_dir: Path | str | None = None) -> Settings:
        """从环境变量装配 Settings；非法值回退默认值并告警。"""

        base = Path(base_dir) if base_dir is not None else Path.cwd()
        with suppress(OSError):  # pragma: no cover - 极端路径
            base = base.expanduser().resolve()
        defaults = cls(base_dir=base)
        values: dict[str, Any] = {}
        for env_name, (field, kind) in ENV_FIELDS.items():
            if env_name not in os.environ:
                continue
            raw = os.environ[env_name]
            if raw == "" and kind != "str":
                continue
            try:
                if kind == "int":
                    values[field] = int(raw)
                elif kind == "float":
                    values[field] = float(raw)
                elif kind == "bool":
                    values[field] = raw.strip().lower() in {"1", "true", "yes", "on"}
                else:
                    values[field] = raw.strip()
            except ValueError:
                logger.warning("环境变量 %s=%r 无法解析，已忽略", env_name, raw)
        try:
            return cls(base_dir=base, **values)
        except ValidationError as exc:
            logger.warning("配置项不合法，使用默认值：%s", exc.errors()[0].get("msg"))
            return defaults
