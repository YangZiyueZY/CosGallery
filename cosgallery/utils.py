"""通用工具：哈希、扩展名、原子写、路径安全与图片地址校验。"""

from __future__ import annotations

import hashlib
import json
import mimetypes
import os
from datetime import datetime
from pathlib import Path
from typing import Any, Final
from urllib.parse import quote, urlsplit

from .constants import IMAGE_EXTENSIONS, IMAGE_HOST_ALLOWLIST, IMAGE_HOST_SUFFIXES

_BACKSLASH: Final[str] = chr(92)
_NUL: Final[str] = chr(0)
_NEWLINE: Final[str] = chr(10)


def url_key(url: str) -> str:
    """URL 的稳定短哈希（sha256 前 40 位），用于缓存/下载文件名。"""

    return hashlib.sha256(url.encode("utf-8")).hexdigest()[:40]


def image_extension(url: str) -> str:
    """从 URL 路径推断扩展名，白名单外一律 .jpg。"""

    suffix = Path(urlsplit(url).path).suffix.lower()
    return suffix if suffix in IMAGE_EXTENSIONS else ".jpg"


def iso_now() -> str:
    """当前本地时间，ISO8601 秒级带时区偏移。"""

    return datetime.now().astimezone().isoformat(timespec="seconds")


def atomic_write_text(path: Path, text: str) -> None:
    """临时文件 .part + 原子 rename 写文本。"""

    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.part")
    try:
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def atomic_write_json(path: Path, payload: Any) -> None:
    """原子写入 JSON（UTF-8 不转义，末尾换行）。"""

    atomic_write_text(path, json.dumps(payload, ensure_ascii=False, indent=2) + _NEWLINE)


def is_within(child: Path, parent: Path) -> bool:
    """child 解析后是否位于 parent 内（防 .. 穿越）。"""

    try:
        return child.resolve().is_relative_to(parent.resolve())
    except (OSError, RuntimeError):
        return False


def content_type_for(path: Path) -> str:
    """按扩展名推断图片 Content-Type。"""

    guessed, _encoding = mimetypes.guess_type(path.name)
    if guessed and guessed.startswith("image/"):
        return guessed
    return "image/jpeg"


def quote_path(rel_posix: str) -> str:
    """把 POSIX 相对路径编码成可直接放进 URL 的字符串（保留 /）。"""

    return quote(rel_posix, safe="/")


def safe_component(value: str | None, fallback: str) -> str:
    """把游戏/来源名转为安全的单层目录名。"""

    text = (value or "").strip()
    if not text:
        return fallback
    for bad in ("/", _BACKSLASH, _NUL):
        text = text.replace(bad, "_")
    text = text.replace("..", "_")
    if text in {"", ".", ".."}:
        return fallback
    return text


def validate_image_url(url: str | None) -> str:
    """校验图片地址：https 且主机在白名单内，否则抛 ValueError。"""

    text = (url or "").strip()
    if not text:
        raise ValueError("不支持的图片地址")
    parts = urlsplit(text)
    if parts.scheme != "https":
        raise ValueError("不支持的图片地址")
    host = (parts.hostname or "").lower()
    if not host:
        raise ValueError("不支持的图片地址")
    if host in IMAGE_HOST_ALLOWLIST:
        return text
    if any(host.endswith(suffix) for suffix in IMAGE_HOST_SUFFIXES):
        return text
    raise ValueError("不支持的图片地址")


def dir_stats(path: Path) -> tuple[int, int]:
    """统计目录内文件数与字节数（目录不存在返回 (0, 0)）。

    仅用于统计下载归档体积；图片不再落盘缓存。
    """

    if not path.exists():
        return 0, 0
    count = 0
    total = 0
    for entry in path.rglob("*"):
        try:
            if entry.is_file():
                count += 1
                total += entry.stat().st_size
        except OSError:
            continue
    return count, total


#: 翻页游标最大长度（防御异常超长参数）
MAX_CURSOR_LENGTH: Final[int] = 128


def normalize_cursor(value: Any) -> str | None:
    """归一化翻页游标：None/空串/"null" 等视为第一页；超长抛 ValueError。"""

    if value is None:
        return None
    text = str(value).strip()
    if not text or text.lower() in {"null", "none", "undefined"}:
        return None
    if len(text) > MAX_CURSOR_LENGTH:
        raise ValueError("翻页游标无效")
    return text


def optional_count(value: Any, *, field: str = "数量") -> int | None:
    """统一 count 语义：None 或 0 表示「全部」（返回 None）；正数原样返回；负数抛 ValueError。"""

    if value is None:
        return None
    try:
        count = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{field}必须为正整数") from exc
    if count == 0:
        return None
    if count < 0:
        raise ValueError(f"{field}必须为正整数")
    return count

