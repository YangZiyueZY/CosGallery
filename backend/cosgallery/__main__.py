"""python -m cosgallery 入口。"""

from __future__ import annotations

import argparse
import logging
import os
from typing import Sequence

import uvicorn

from . import __version__
from .app import create_app
from .config import Settings
from .constants import APP_NAME


def build_parser(defaults: Settings) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="cosgallery",
        description=f"{APP_NAME}（v{__version__}）独立 Web 服务",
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
    if not settings.config_path.exists():
        settings.save()
    logger = logging.getLogger("cosgallery")
    logger.info("启动 %s v%s：http://%s:%s", APP_NAME, __version__, settings.host, settings.port)
    uvicorn.run(
        create_app(settings),
        host=settings.host,
        port=settings.port,
        log_level=str(args.log_level).lower(),
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
