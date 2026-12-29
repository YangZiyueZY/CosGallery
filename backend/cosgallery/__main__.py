"""python -m cosgallery 入口（启动 ASGI 服务）。"""

from __future__ import annotations

import argparse
import logging
import os
from collections.abc import Sequence

import uvicorn

from . import __version__
from .config import Settings
from .constants import APP_NAME


def build_parser(defaults: Settings) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="cosgallery",
        description=f"{APP_NAME}（v{__version__}）公开只读 API 服务",
    )
    parser.add_argument("--host", default=defaults.host, help=f"监听地址（默认 {defaults.host}）")
    parser.add_argument(
        "--port", type=int, default=defaults.port, help=f"监听端口（默认 {defaults.port}）"
    )
    parser.add_argument(
        "--log-level",
        default=os.environ.get("COS_LOG_LEVEL", "info"),
        help="日志级别（默认 info）",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    logging.basicConfig(
        level=os.environ.get("COS_LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    settings = Settings.load()
    args = build_parser(settings).parse_args(argv)
    settings.host = args.host
    settings.port = int(args.port)
    settings.ensure_dirs()
    logger = logging.getLogger("cosgallery")
    logger.info("启动 %s v%s：http://%s:%s", APP_NAME, __version__, settings.host, settings.port)
    os.environ["COS_HOST"] = settings.host
    os.environ["COS_PORT"] = str(settings.port)
    uvicorn.run(
        "cosgallery.app:create_app",
        factory=True,
        host=settings.host,
        port=settings.port,
        log_level=str(args.log_level).lower(),
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
