"""数据源协议（Provider Protocol）与统一输出结构（契约 §3 §4）。

各实现：miyoushe / skland / kuro / qq / hoyolab / x。所有实现必须返回本文件定义的结构，
路由层不再感知各源的上游字段差异。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Protocol, runtime_checkable

from ..utils import matches_keywords, normalize_keywords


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
    #: 该游戏下的分区 / 频道枚举（B 档兼容加字段，/api/meta 的 games[].channels）；无则空
    channels: tuple["ChannelSpec", ...] = ()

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
class ChannelSpec:
    """一个分区 / 频道枚举项（G-01，B 档兼容加字段）。

    例如米游社各游戏下的 COS 版块（forum）：`id` 为上游分区 id（数字型原样保留），
    `name` 为展示名。/api/meta 输出时映射为 {"id","label","name"}（label 与 name 同值）。
    """

    id: int | str
    name: str

    def as_dict(self) -> dict[str, Any]:
        return {"id": self.id, "label": self.name, "name": self.name}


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


def filter_page(page: FeedPage, keywords: Sequence[str] | None = None) -> FeedPage:
    """返回前校验：只保留命中全部用户关键词的帖子。

    校验不通过的帖子直接丢弃，**不额外翻页**：next_cursor / has_more 沿用上游
    原来的分页结果（本页 0 命中时仍可能 has_more=true）。keywords 为空时原样返回。
    """

    terms = normalize_keywords(keywords)
    if not terms:
        return page
    return FeedPage(
        posts=[post for post in page.posts if matches_keywords(post, terms)],
        next_cursor=page.next_cursor,
        has_more=page.has_more,
    )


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
        keywords: list[str] | None = None,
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


def _int_or_zero(value: Any) -> int:
    """转 int，失败回退 0（post_type 这类必须非 None 的字段用）。"""

    number = _int_or_none(value)
    return number if number is not None else 0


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


def clean_tags(raw: Any) -> list[str]:
    """把上游标签列表归一化为「去空白、去重、保留顺序」的字符串数组。

    上游三家形状各异（topics / topicList / hashtag），这里统一只认字符串元素，
    非字符串（对象）由各 provider 先取 name 再传进来。
    """

    if not isinstance(raw, (list, tuple)):
        return []
    tags: list[str] = []
    seen: set[str] = set()
    for entry in raw:
        if not isinstance(entry, str):
            continue
        text = entry.strip()
        if not text or text in seen:
            continue
        seen.add(text)
        tags.append(text)
    return tags


def make_video(
    *,
    video_id: Any,
    cover: Any = None,
    width: Any = None,
    height: Any = None,
) -> dict[str, Any] | None:
    """构造 feed 里的 video 对象（契约 §4.3）；无 videoId 时返回 None。"""

    vid = str(video_id or "").strip()
    if not vid:
        return None
    return {
        "id": vid,
        "cover": cover.strip() if isinstance(cover, str) else "",
        "width": _int_or_none(width),
        "height": _int_or_none(height),
    }


def make_video_detail(
    *,
    video_id: Any,
    cover: Any = None,
    width: Any = None,
    height: Any = None,
    duration: Any = None,
    url: Any = "",
) -> dict[str, Any] | None:
    """构造详情里的 video 对象（契约 §4.4）；url 取不到时为空串。"""

    base = make_video(video_id=video_id, cover=cover, width=width, height=height)
    if base is None:
        return None
    return {
        **base,
        "duration": _int_or_none(duration),
        "url": url.strip() if isinstance(url, str) else "",
    }


# ---------------------------------------------------------------------------
# B 档「兼容加字段」构造器（G-01 / G-05 / G-06 / G-08 / G-09）
# 约定：全部可选；拿不到字段时返回 None，调用方不写入该键（缺失 = 未知，
# 不要当成 0 / false / 可转载）。旧字段与既有键集合在无新数据时完全不变。
# ---------------------------------------------------------------------------
def _bool_or_none(value: Any) -> bool | None:
    """把上游 0/1、"0"/"1"/"true"/"false"、bool 归一化为 bool；无法判定返回 None（未知）。"""

    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        text = value.strip().lower()
        if text in {"1", "true", "yes"}:
            return True
        if text in {"0", "false", "no"}:
            return False
    return None


def ai_flag(ai_content_type: Any) -> bool | None:
    """米游社 ai_content_type → is_ai：缺失/空串 = 未知（None）；NONE = false；其它非空值 = true。"""

    if not isinstance(ai_content_type, str):
        return None
    text = ai_content_type.strip()
    if not text:
        return None
    return text.upper() != "AI_CONTENT_TYPE_NONE"


def make_author_info(
    *,
    uid: Any = None,
    nickname: Any = None,
    avatar: Any = None,
    introduce: Any = None,
    certification: Any = None,
    level: Any = None,
) -> dict[str, Any] | None:
    """构造作者档案摘要（author_info）。

    只有拿到「昵称之外」的档案字段（uid / avatar / introduce / certification / level 任一）
    才返回对象：昵称始终在既有的 `author` 字符串里，单有昵称不重复输出。
    """

    info: dict[str, Any] = {}
    for key, value in (
        ("uid", uid),
        ("avatar", avatar),
        ("introduce", introduce),
        ("certification", certification),
    ):
        if value is None or isinstance(value, bool):
            continue
        text = str(value).strip()
        if text:
            info[key] = text
    level_number = _int_or_none(level)
    if level_number is not None:
        info["level"] = level_number
    if not info:
        return None
    nick = nickname.strip() if isinstance(nickname, str) else ""
    if nick:
        info["nickname"] = nick
    return info


def make_copyright(
    *, is_original: Any = None, republish_authorization: Any = None
) -> dict[str, Any] | None:
    """构造版权 / 转载授权标记（copyright）。

    is_original 归一化为布尔；republish_authorization 保留整数（1 = 禁止转载 / FORBIDDEN）。
    """

    data: dict[str, Any] = {}
    original = _bool_or_none(is_original)
    if original is not None:
        data["is_original"] = original
    authorization = _int_or_none(republish_authorization)
    if authorization is not None:
        data["republish_authorization"] = authorization
    return data or None


def make_forum(*, forum_id: Any = None, name: Any = None) -> dict[str, Any] | None:
    """构造分区对象（forum）：{id, name}，缺哪项就不给哪项。"""

    data: dict[str, Any] = {}
    if forum_id is not None and not isinstance(forum_id, bool):
        number = _int_or_none(forum_id)
        if number is not None:
            data["id"] = number
        else:
            text = str(forum_id).strip()
            if text:
                data["id"] = text
    label = name.strip() if isinstance(name, str) else ""
    if label:
        data["name"] = label
    return data or None


def make_feed_stats(
    *, likes: Any = None, bookmarks: Any = None, comments: Any = None, views: Any = None
) -> dict[str, Any] | None:
    """feed 帖子的互动统计（stats）：只给拿到的项，缺项不补 0。"""

    data: dict[str, Any] = {}
    for key, value in (
        ("likes", likes),
        ("bookmarks", bookmarks),
        ("comments", comments),
        ("views", views),
    ):
        number = _int_or_none(value)
        if number is not None:
            data[key] = number
    return data or None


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
    post_type: Any = 0,
    video: dict[str, Any] | None = None,
    tags: list[str] | None = None,
    text: Any = "",
    author_info: dict[str, Any] | None = None,
    copyright_info: dict[str, Any] | None = None,
    is_ai: bool | None = None,
    stats: dict[str, Any] | None = None,
    forum: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """构造 feed 里的一条帖子（契约 §4.3 的 posts[] 元素）。

    post_type：0=普通图文帖，2=视频帖（库街区 / 米游社 / X 会上报）；
    video：视频帖的 {"id","cover","width","height"}，非视频帖为 None；
    tags：帖子标签/话题/hashtag（前端二步筛选用，无则空数组）；
    text：帖子正文纯文本（前端关键词匹配用，无则空串）；
    author_info / copyright / is_ai / stats / forum：B 档兼容加字段，None 时**不写入该键**
    （缺失 = 未知；见各构造器的说明）。
    """

    pid = str(post_id or "").strip()
    cover_url = cover.strip() if isinstance(cover, str) else ""
    if not cover_url and images:
        cover_url = images[0]["url"]
    post: dict[str, Any] = {
        "post_id": pid,
        "provider": provider,
        "post_url": post_url,
        "title": str(title or ""),
        "author": str(author or ""),
        "created_at": _int_or_none(created_at) or 0,
        "cover": cover_url,
        "images": images,
        "image_count": len(images),
        "post_type": _int_or_zero(post_type),
        "video": video if isinstance(video, dict) else None,
        "tags": clean_tags(tags),
        "text": text.strip() if isinstance(text, str) else "",
    }
    if author_info is not None:
        post["author_info"] = author_info
    if copyright_info is not None:
        post["copyright"] = copyright_info
    if is_ai is not None:
        post["is_ai"] = bool(is_ai)
    if stats is not None:
        post["stats"] = stats
    if forum is not None:
        post["forum"] = forum
    return post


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
    video: dict[str, Any] | None = None,
    tags: list[str] | None = None,
    author_info: dict[str, Any] | None = None,
    copyright_info: dict[str, Any] | None = None,
    is_ai: bool | None = None,
    forum: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """构造单帖详情（契约 §4.4）。

    video 非空时：详情多一个 video 字段，并在 content 末尾追加一个
    {"type":"video", ...} 块（url 取不到时为空串，前端回退到封面 + 原帖链接）。
    tags 与 feed 的 tags 同源（前端二步筛选用，无则空数组）；
    author_info / copyright / is_ai / forum：B 档兼容加字段，None 时不写入该键；
    stats.bookmarks：仅当上游给到收藏数时才多这一项（缺项不补 0）。
    """

    raw_stats = stats or {}
    video_obj = video if isinstance(video, dict) else None
    blocks: list[dict[str, Any]] = list(content)
    if video_obj is not None:
        blocks.append(
            {
                "type": "video",
                "url": video_obj.get("url") or "",
                "cover": video_obj.get("cover") or "",
                "width": video_obj.get("width"),
                "height": video_obj.get("height"),
                "duration": video_obj.get("duration"),
            }
        )
    stats_payload: dict[str, Any] = {
        "likes": _int_or_none(raw_stats.get("likes")) or 0,
        "comments": _int_or_none(raw_stats.get("comments")) or 0,
        "views": _int_or_none(raw_stats.get("views")) or 0,
    }
    bookmarks = _int_or_none(raw_stats.get("bookmarks"))
    if bookmarks is not None:
        stats_payload["bookmarks"] = bookmarks
    detail: dict[str, Any] = {
        "post_id": str(post_id or "").strip(),
        "provider": provider,
        "post_url": post_url,
        "title": str(title or ""),
        "author": str(author or ""),
        "created_at": _int_or_none(created_at) or 0,
        "content": blocks,
        "images": images,
        "video": video_obj,
        "tags": clean_tags(tags),
        "stats": stats_payload,
    }
    if author_info is not None:
        detail["author_info"] = author_info
    if copyright_info is not None:
        detail["copyright"] = copyright_info
    if is_ai is not None:
        detail["is_ai"] = bool(is_ai)
    if forum is not None:
        detail["forum"] = forum
    return detail


def flatten_images(
    posts: list[dict[str, Any]], limit: int | None = None
) -> list[dict[str, Any]]:
    """把帖子列表按顺序展开为扁平图片列表（按 URL 全局去重，可截断）。"""

    seen: set[str] = set()
    images: list[dict[str, Any]] = []
    for post in posts:
        items = post.get("images") or []
        total = len(items)
        video = post.get("video") if isinstance(post.get("video"), dict) else {}
        video_id = video.get("id")
        video_id = video_id if isinstance(video_id, str) and video_id else None
        post_type = _int_or_zero(post.get("post_type"))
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
                    "video_id": video_id,
                    "post_type": post_type,
                }
            )
            if limit is not None and len(images) >= limit:
                return images
    return images
