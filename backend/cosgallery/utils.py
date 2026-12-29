"""通用工具：时间格式、缓存键、参数归一化与文件名安全处理。"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Mapping
from datetime import datetime
from typing import Any, Final
from urllib.parse import quote, urlsplit

from .constants import MAX_CURSOR_LENGTH, MAX_KEYWORD_LENGTH, MAX_KEYWORDS

_NULL_TOKENS: Final[frozenset[str]] = frozenset({"null", "none", "undefined"})

#: 二步筛选关键词分隔符：半角逗号 / 中文逗号
_KEYWORD_SEPARATORS: Final[re.Pattern[str]] = re.compile(r"[,，]")

#: 列表/话题来源带 keywords 时回退搜索接口所用的基础查询词（契约：cosplay）
SEARCH_KEYWORD_BASE: Final[str] = "cosplay"


def iso_now() -> str:
    """当前本地时间，ISO 8601 秒级带时区偏移（如 2026-12-08T00:30:00+08:00）。"""

    return datetime.now().astimezone().isoformat(timespec="seconds")


def sha256_key(*parts: Any) -> str:
    """v2 防碰撞缓存键：UTF-8 字节长度前缀编码 + 'cg2:' 前缀后 sha256 hex（契约 §5）。

    编码：对有序 parts 逐项拼 "<utf8_byte_len(part)>:<part>"，整体前置 "cg2:" 后 sha256。
    与 JS 端 parts.map(p => utf8ByteLen(p) + ':' + p).join('') 字节级一致。
    """

    encoded = "".join(
        f"{len(text.encode('utf-8'))}:{text}"
        for text in ("" if part is None else str(part) for part in parts)
    )
    return hashlib.sha256(("cg2:" + encoded).encode("utf-8")).hexdigest()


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


def normalize_keywords(value: Any) -> list[str]:
    """归一化二步筛选关键词（/api/feed 的 keywords 参数）。

    输入可以是查询串（半角/中文逗号分隔）或字符串序列。归一化步骤：
    trim → 去前导 #/＃ → 压缩空白 → 去空 → 大小写不敏感去重（保留首次出现）。
    归一化后数量超过 MAX_KEYWORDS 或单条超过 MAX_KEYWORD_LENGTH 抛 ValueError。
    """

    if value is None:
        return []
    if isinstance(value, str):
        raw: list[Any] = _KEYWORD_SEPARATORS.split(value)
    elif isinstance(value, (list, tuple, set, frozenset)):
        raw = []
        for entry in value:
            if entry is None:
                continue
            # 列表元素里若带逗号也再拆一次（与 Worker normalizeKeywords 行为一致）
            raw.extend(_KEYWORD_SEPARATORS.split(str(entry)))
    else:
        raw = [value]

    keywords: list[str] = []
    seen: set[str] = set()
    for entry in raw:
        if entry is None:
            continue
        text = str(entry).strip().lstrip("#＃").strip()
        text = " ".join(text.split())
        if not text:
            continue
        key = text.lower()
        if key in seen:
            continue
        seen.add(key)
        keywords.append(text)

    if len(keywords) > MAX_KEYWORDS:
        raise ValueError(f"关键词数量不能超过 {MAX_KEYWORDS} 个")
    for keyword in keywords:
        if len(keyword) > MAX_KEYWORD_LENGTH:
            raise ValueError(f"关键词长度不能超过 {MAX_KEYWORD_LENGTH} 个字符")
    return keywords


def join_query(base: Any, keywords: Any = None) -> str:
    """把用户关键词用空格拼到基础查询词后面（base 为空则只拼关键词）。

    base 只做首尾 trim（保持原有搜索词原样，包括内部空白），与 Worker 的实现一致；
    关键词侧做完整归一化。
    """

    parts: list[str] = []
    base_text = str(base or "").strip()
    if base_text:
        parts.append(base_text)
    parts.extend(normalize_keywords(keywords))
    return " ".join(parts)


def _keyword_fields(post: Mapping[str, Any]) -> list[str]:
    """二步筛选匹配范围：title / text / tags（去前导 #）/ author。"""

    fields: list[str] = []
    for key in ("title", "text", "author"):
        value = post.get(key)
        if isinstance(value, str) and value:
            fields.append(value)
    tags = post.get("tags")
    if isinstance(tags, (list, tuple)):
        for tag in tags:
            if not isinstance(tag, str):
                continue
            cleaned = tag.strip().lstrip("#＃").strip()
            if cleaned:
                fields.append(cleaned)
    return fields


def matches_keywords(post: Mapping[str, Any], keywords: Any = None) -> bool:
    """返回前校验：用户关键词全部命中（AND）、大小写不敏感子串。

    匹配 title / text / tags（去 # 前缀后）/ author；keywords 为空时恒为 True。
    """

    terms = normalize_keywords(keywords)
    if not terms:
        return True
    fields = [field.lower() for field in _keyword_fields(post)]
    return all(any(term.lower() in field for field in fields) for term in terms)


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


_ASCII_NUMERIC_ID: Final[re.Pattern[str]] = re.compile(r"^[0-9]+$")
_SKLAND_ID: Final[re.Pattern[str]] = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def validate_post_id(value: str, provider: str | None = None) -> str:
    """帖子 ID 校验（契约 §4.4）：ASCII 数字或森空岛安全字符，拒绝全角/Unicode 数字与首尾空白。"""

    from .constants import NUMERIC_POST_ID_PROVIDERS

    text = str(value or "")
    if not text:
        raise ValueError("帖子 ID 不能为空")
    if provider is not None and provider in NUMERIC_POST_ID_PROVIDERS:
        if not _ASCII_NUMERIC_ID.fullmatch(text):
            raise ValueError("帖子 ID 应为数字")
        return text
    if not _SKLAND_ID.fullmatch(text):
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
