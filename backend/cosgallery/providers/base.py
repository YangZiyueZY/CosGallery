"""数据源协议（Provider Protocol）与统一输出结构（契约 §3 §4）。

三个实现：miyoushe / skland / kuro。所有实现必须返回本文件定义的结构，
路由层不再感知各源的上游字段差异。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol, runtime_checkable


@dataclass(frozen=True, slots=True)
class SourceSpec:
    """一个可用的来源（榜单/排序）。"""

    id: str
    label: str


@dataclass(frozen=True, slots=True)
class GameSpec:
    """一个数据源下的游戏分区。"""

    id: str
    name: str
    aliases: tuple[str, ...]
    sources: tuple[SourceSpec, ...]

    def source(self, source_id: str) -> SourceSpec | None:
        for item in self.sources:
            if item.id == source_id:
                return item
        return None

    def matches(self, value: str) -> bool:
        """按规范名或别名匹配（大小写不敏感）。"""

        key = str(value or "").strip().lower()
        if not key:
            return False
        if key == self.id.lower() or key == self.name.lower():
            return True
        return any(key == alias.lower() for alias in self.aliases)


@dataclass(frozen=True, slots=True)
class ProviderMeta:
    """provider 的静态元信息（/api/meta 用）。"""

    id: str
    name: str
    games: tuple[GameSpec, ...]

    def game(self, value: str | None) -> GameSpec | None:
        if not value:
            return self.games[0] if self.games else None
        for game in self.games:
            if game.matches(value):
                return game
        return None


@dataclass(slots=True)
class FeedPage:
    """上游一页帖子 + 翻页游标（next_cursor 为 None 表示没有更多）。"""

    posts: list[dict[str, Any]]
    next_cursor: str | None = None
    has_more: bool = False


@runtime_checkable
class Provider(Protocol):
    """所有数据源实现的统一接口。"""

    id: str
    name: str
    image_hosts: frozenset[str]
    image_suffixes: tuple[str, ...]

    def list_meta(self) -> ProviderMeta: ...

    async def feed(
        self,
        game: GameSpec,
        source: str,
        *,
        keyword: str = "",
        cursor: str | None = None,
    ) -> FeedPage: ...

    async def post_detail(self, post_id: str) -> dict[str, Any] | None: ...

    async def aclose(self) -> None: ...


# ---------------------------------------------------------------------------
# 统一输出构造器（保证三个 provider 的字段形状完全一致）
# ---------------------------------------------------------------------------
def _int_or_none(value: Any) -> int | None:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


def make_image(url: Any, width: Any = None, height: Any = None) -> dict[str, Any] | None:
    """构造一个图片对象；非 http(s) 地址返回 None。"""

    if not isinstance(url, str):
        return None
    text = url.strip()
    if not text.startswith(("http://", "https://")):
        return None
    return {"url": text, "width": _int_or_none(width), "height": _int_or_none(height)}


def clean_images(items: list[dict[str, Any] | None]) -> list[dict[str, Any]]:
    return [item for item in items if item is not None]


def make_post(
    *,
    provider: str,
    post_id: Any,
    post_url: str,
    title: Any,
    author: Any,
    created_at: Any,
    cover: Any,
    images: list[dict[str, Any]],
) -> dict[str, Any]:
    """构造 feed 里的一条帖子（契约 §4.3 的 posts[] 元素）。"""

    pid = str(post_id or "").strip()
    cover_url = cover.strip() if isinstance(cover, str) else ""
    if not cover_url and images:
        cover_url = images[0]["url"]
    return {
        "post_id": pid,
        "provider": provider,
        "post_url": post_url,
        "title": str(title or ""),
        "author": str(author or ""),
        "created_at": _int_or_none(created_at) or 0,
        "cover": cover_url,
        "images": images,
        "image_count": len(images),
    }


def make_content(
    *, text: Any = "", images: list[dict[str, Any]] | None = None
) -> list[dict[str, Any]]:
    """构造帖子详情正文（契约 §4.4 的 content[]）。"""

    content: list[dict[str, Any]] = []
    body = str(text or "").strip()
    if body:
        content.append({"type": "text", "text": body})
    for image in images or []:
        content.append(
            {
                "type": "image",
                "url": image["url"],
                "width": image.get("width"),
                "height": image.get("height"),
            }
        )
    return content


def make_detail(
    *,
    provider: str,
    post_id: Any,
    post_url: str,
    title: Any,
    author: Any,
    created_at: Any,
    content: list[dict[str, Any]],
    images: list[dict[str, Any]],
    stats: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """构造单帖详情（契约 §4.4）。"""

    raw_stats = stats or {}
    return {
        "post_id": str(post_id or "").strip(),
        "provider": provider,
        "post_url": post_url,
        "title": str(title or ""),
        "author": str(author or ""),
        "created_at": _int_or_none(created_at) or 0,
        "content": content,
        "images": images,
        "stats": {
            "likes": _int_or_none(raw_stats.get("likes")) or 0,
            "comments": _int_or_none(raw_stats.get("comments")) or 0,
            "views": _int_or_none(raw_stats.get("views")) or 0,
        },
    }


def flatten_images(
    posts: list[dict[str, Any]], limit: int | None = None
) -> list[dict[str, Any]]:
    """把帖子列表按顺序展开为扁平图片列表（按 URL 全局去重，可截断）。"""

    seen: set[str] = set()
    images: list[dict[str, Any]] = []
    for post in posts:
        items = post.get("images") or []
        total = len(items)
        for index, image in enumerate(items, start=1):
            url = image.get("url")
            if not isinstance(url, str) or not url or url in seen:
                continue
            seen.add(url)
            images.append(
                {
                    "url": url,
                    "post_id": post.get("post_id", ""),
                    "post_url": post.get("post_url", ""),
                    "title": post.get("title", ""),
                    "author": post.get("author", ""),
                    "provider": post.get("provider", ""),
                    "index": index,
                    "total": total,
                    "width": image.get("width"),
                    "height": image.get("height"),
                }
            )
            if limit is not None and len(images) >= limit:
                return images
    return images
