"""图片地址校验（SSRF 加固，契约 §4.5 §6）。

规则：
- 只允许 https；
- 只允许 443（显式端口为 443 或省略）；
- 拒绝 userinfo、反斜杠、控制字符、超长（>2048）URL；
- 主机必须落在 provider 分组的白名单内；
- 用 urllib.parse 与 httpx.URL 双重解析，避免解析器差异造成的绕过。
"""

from __future__ import annotations

from typing import Final
from urllib.parse import urlsplit

import httpx

from .constants import IMAGE_WHITELIST, MAX_URL_LENGTH

_ALLOWED_PORTS: Final[frozenset[int]] = frozenset({443})
VIDEO_HOSTS: Final[frozenset[str]] = frozenset(
    {
        "qchannelvideo.photo.qq.com",
        # 微博视频 CDN：无 Referer 403，带 Referer: https://weibo.com/ 才 206（无 ACAO）
        "f.video.weibocdn.com",
    }
)


def _host_allowed(host: str, hosts: frozenset[str], suffixes: tuple[str, ...]) -> bool:
    if host in hosts:
        return True
    for suffix in suffixes:
        bare = suffix.lstrip(".")
        if host == bare or host.endswith("." + bare):
            return True
    return False


def provider_for_host(host: str) -> str | None:
    """按主机名反查 provider（用于 /api/image、/api/download 的分组白名单）。"""

    name = (host or "").lower().rstrip(".")
    for provider, (hosts, suffixes) in IMAGE_WHITELIST.items():
        if _host_allowed(name, hosts, suffixes):
            return provider
    return None


def provider_for_url(url: str | None) -> str | None:
    """按 URL 反查 provider；解析失败返回 None。"""

    try:
        host = (urlsplit((url or "").strip()).hostname or "").lower().rstrip(".")
    except ValueError:
        return None
    return provider_for_host(host)


def validate_image_url(url: str | None, provider: str | None = None) -> str:
    """校验图片地址；不合法抛 ValueError（路由层映射为 400）。"""

    text = url if isinstance(url, str) else ""
    if not text or text != text.strip():
        raise ValueError("不支持的图片地址")
    if len(text) > MAX_URL_LENGTH:
        raise ValueError("图片地址过长")
    if "\\" in text:
        raise ValueError("不支持的图片地址")
    if any(ch.isspace() or ord(ch) < 0x20 or ch == "\x7f" for ch in text):
        raise ValueError("不支持的图片地址")

    parts = urlsplit(text)
    if parts.scheme.lower() != "https":
        raise ValueError("仅支持 https 图片地址")
    if "@" in parts.netloc:
        raise ValueError("不支持的图片地址")
    try:
        port = parts.port
    except ValueError as exc:
        raise ValueError("不支持的图片地址") from exc
    if port is not None and port not in _ALLOWED_PORTS:
        raise ValueError("仅支持 443 端口的图片地址")
    host = (parts.hostname or "").lower().rstrip(".")
    if not host:
        raise ValueError("不支持的图片地址")

    # 用 httpx 的解析器复核，避免 urllib 与 httpx 解析差异
    try:
        parsed = httpx.URL(text)
    except (httpx.InvalidURL, ValueError) as exc:
        raise ValueError("不支持的图片地址") from exc
    if parsed.scheme != "https":
        raise ValueError("仅支持 https 图片地址")
    if parsed.username or parsed.password:
        raise ValueError("不支持的图片地址")
    if url_host(parsed) != host:
        raise ValueError("不支持的图片地址")
    if parsed.port is not None and parsed.port not in _ALLOWED_PORTS:
        raise ValueError("仅支持 443 端口的图片地址")

    if provider is not None:
        key = str(provider).strip().lower()
        whitelist = IMAGE_WHITELIST.get(key)
        if whitelist is None:
            raise ValueError("不支持的数据源")
        hosts, suffixes = whitelist
        if not _host_allowed(host, hosts, suffixes):
            raise ValueError("不支持的图片地址")
    elif provider_for_host(host) is None:
        raise ValueError("不支持的图片地址")
    return text


def url_host(url: httpx.URL) -> str:
    return (url.host or "").lower().rstrip(".")


def validate_video_url(url: str | None) -> str:
    """校验视频地址（仅白名单视频 CDN、https/443、无 userinfo），失败抛 ValueError。"""

    text = url if isinstance(url, str) else ""
    if not text or text != text.strip() or len(text) > MAX_URL_LENGTH or "\\" in text:
        raise ValueError("不支持的视频地址")
    if any(ch.isspace() or ord(ch) < 0x20 or ch == "\x7f" for ch in text):
        raise ValueError("不支持的视频地址")
    parts = urlsplit(text)
    if parts.scheme.lower() != "https" or "@" in parts.netloc:
        raise ValueError("不支持的视频地址")
    try:
        port = parts.port
    except ValueError as exc:
        raise ValueError("不支持的视频地址") from exc
    if port is not None and port not in _ALLOWED_PORTS:
        raise ValueError("仅支持 443 端口")
    host = (parts.hostname or "").lower().rstrip(".")
    if host not in VIDEO_HOSTS:
        raise ValueError("视频地址不在白名单内")
    try:
        parsed = httpx.URL(text)
    except (httpx.InvalidURL, ValueError) as exc:
        raise ValueError("不支持的视频地址") from exc
    if parsed.scheme != "https" or parsed.username or parsed.password or url_host(parsed) != host:
        raise ValueError("不支持的视频地址")
    return text


def validate_range_header(raw: str | None) -> str | None:
    """仅允许单一合法 Range（如 bytes=0-、bytes=100-999），其余忽略，防止请求头注入与多分片。"""

    import re

    if not raw or len(raw) > 64:
        return None
    text = raw.strip()
    if not re.fullmatch(r"bytes=\d+-\d*", text) and not re.fullmatch(r"bytes=0-\d+", text):
        return None
    m = re.fullmatch(r"bytes=(\d+)-(\d*)", text)
    if not m:
        return None
    start_s, end_s = m.group(1), m.group(2)
    if end_s and int(end_s) < int(start_s):
        return None
    return text
