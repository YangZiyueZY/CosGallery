"""通用工具：时间格式、缓存键、参数归一化与文件名安全处理。"""

from __future__ import annotations

import hashlib
from datetime import datetime
from typing import Any, Final
from urllib.parse import quote, urlsplit

from .constants import MAX_CURSOR_LENGTH

_NULL_TOKENS: Final[frozenset[str]] = frozenset({"null", "none", "undefined"})


def iso_now() -> str:
    """当前本地时间，ISO 8601 秒级带时区偏移（如 2026-12-08T00:30:00+08:00）。"""

    return datetime.now().astimezone().isoformat(timespec="seconds")


def sha256_key(*parts: Any) -> str:
    """把若干片段拼成稳定短键（sha256 十六进制，契约 §5 的缓存键算法）。"""

    raw = "|".join("" if part is None else str(part) for part in parts)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def normalize_cursor(value: Any) -> str | None:
    """归一化翻页游标：None/空串/"null" 等视为第一页；超长抛 ValueError。"""

    if value is None:
        return None
    text = str(value).strip()
    if not text or text.lower() in _NULL_TOKENS:
        return None
    if len(text) > MAX_CURSOR_LENGTH:
        raise ValueError("翻页游标无效")
    return text


def optional_count(value: Any, *, maximum: int, field: str = "数量") -> int | None:
    """统一 count 语义：None 或 0 表示「全部」（返回 None）；正数原样返回；非法抛 ValueError。"""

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
    if count > maximum:
        raise ValueError(f"{field}不能超过 {maximum}")
    return count


def validate_post_id(value: str) -> str:
    """帖子 ID 只允许字母/数字/下划线/中划线，长度受限。"""

    text = str(value or "").strip()
    if not text:
        raise ValueError("帖子 ID 不能为空")
    if len(text) > 64:
        raise ValueError("帖子 ID 无效")
    if not all(ch.isalnum() or ch in "_-" for ch in text):
        raise ValueError("帖子 ID 无效")
    return text


def filename_for(url: str, fallback: str = "image") -> str:
    """从图片 URL 推导下载文件名（去掉查询串，非法字符替换）。"""

    path = urlsplit(url).path
    name = path.rsplit("/", 1)[-1].strip()
    if not name:
        return fallback
    name = quote(name, safe="")
    return name or fallback
