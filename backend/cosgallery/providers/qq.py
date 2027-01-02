"""QQ 频道（pd.qq.com）数据源：公开游客态读取固定游戏分区，无需登录。

上游接口（均已实测）：
- 列表 POST GetChannelTimelineFeeds?bkn&_v=1.0.1，JSON body 带 guild_number /
  channelSign / feedAttchInfo / sortOption（0=热门，1=最新）；游标形如
  "pageNum=2&top=&feedIndexAttach=..."（含 & 和 =，由路由层专门放行）；
- 详情 POST GetFeedDetail?bkn&_v=1.0.1（x-oidb 换成 0x10f4/14），极简 body 即可拿到
  最新 videos[0].playUrl 与毫秒级 duration；retcode != 0 视为帖子不存在（返回 None）；
- 不支持频道内搜索（需登录，会返回 retcode=4000），sources 只提供 hot / latest。
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Final
from urllib.parse import urlsplit

import httpx

from ..config import Settings
from ..constants import DEFAULT_USER_AGENT, IMAGE_WHITELIST
from ..errors import InvalidCursorError, UpstreamError
from .base import (
    FeedPage,
    GameSpec,
    ProviderMeta,
    SourceSpec,
    clean_images,
    filter_page,
    make_author_info,
    make_content,
    make_detail,
    make_image,
    make_post,
    make_video,
    make_video_detail,
)

logger = logging.getLogger(__name__)

BASE_URL: Final[str] = "https://pd.qq.com"
TIMELINE_URL: Final[str] = (
    f"{BASE_URL}/qunng/guild/gotrpc/noauth/"
    "trpc.qchannel.commreader.ComReader/GetChannelTimelineFeeds?bkn&_v=1.0.1"
)
DETAIL_URL: Final[str] = (
    f"{BASE_URL}/qunng/guild/gotrpc/noauth/"
    "trpc.qchannel.commreader.ComReader/GetFeedDetail?bkn&_v=1.0.1"
)

OIDB_TIMELINE: Final[str] = '{"uint32_command":"0x10f2","uint32_service_type":11}'
OIDB_DETAIL: Final[str] = '{"uint32_command":"0x10f4","uint32_service_type":14}'
APP_ID: Final[str] = "537246381"
#: 固定公开游客标识（无密码、无敏感凭据）
GUEST_COOKIE: Final[str] = "p_uin=o09000002; uin=o09000002; uuid=o09000002"

PAGE_SIZE: Final[int] = 10
VIDEO_POST_TYPE: Final[int] = 2
MAX_ATTEMPTS: Final[int] = 2

#: 来源 -> 上游 sortOption（0=热门，1=最新）
SORT_OPTIONS: Final[dict[str, int]] = {"hot": 0, "latest": 1}

_HOT = SourceSpec("hot", "热门")
_LATEST = SourceSpec("latest", "最新")
_SOURCES: Final[tuple[SourceSpec, ...]] = (_HOT, _LATEST)

_GAMES: Final[tuple[GameSpec, ...]] = (
    GameSpec(id="原神", name="原神", aliases=("ys",), sources=_SOURCES),
    GameSpec(
        id="绝区零", name="绝区零", aliases=("zzz", "ZZZ"), sources=_SOURCES
    ),
    GameSpec(
        id="蔚蓝档案",
        name="蔚蓝档案",
        aliases=("碧蓝档案", "ba", "BA"),
        sources=_SOURCES,
    ),
    GameSpec(
        id="鸣潮",
        name="鸣潮",
        aliases=("ww", "Wuthering Waves"),
        sources=_SOURCES,
    ),
)

#: 分区名（game.id / game.name）-> (slug, guild_id, channel_id)
_GAME_CHANNELS: Final[dict[str, tuple[str, str, str]]] = {
    "原神": ("yuanshen", "89342641637123638", "639769143"),
    "绝区零": ("juequling", "648976054002844239", "659682811"),
    "蔚蓝档案": ("bluearchive", "588795364019942392", "652757409"),
    "鸣潮": ("175g18elhs", "23067561667544296", "41475461"),
}
_KNOWN_SLUGS: Final[frozenset[str]] = frozenset(
    slug for slug, _, _ in _GAME_CHANNELS.values()
)


def _channel_args(game: GameSpec) -> tuple[str, str, str]:
    for key in (game.id, game.name):
        if key in _GAME_CHANNELS:
            return _GAME_CHANNELS[key]
    raise UpstreamError(f"QQ 频道不支持的分区：{game.id}")


def _headers(
    *,
    oidb: str,
    referer: str,
) -> dict[str, str]:
    return {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": DEFAULT_USER_AGENT,
        "Origin": BASE_URL,
        "Referer": referer,
        "x-qq-client-appid": APP_ID,
        "x-oidb": oidb,
        "Cookie": GUEST_COOKIE,
    }


def _valid_cursor(cursor: str | None) -> str:
    """校验 QQ 上游游标：非空、纯 ASCII、无空白与控制字符（允许 & 和 =）。"""

    if cursor is None:
        return ""
    if (
        not cursor
        or not cursor.isascii()
        or any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cursor)
    ):
        raise InvalidCursorError("翻页游标无效")
    return cursor


def _origin_url(url: Any) -> str:
    """把 QQ 图片 !/b= 规格替换为 !/o= 原图规格（其余参数保留）。"""

    return url.replace("!/b=", "!/o=") if isinstance(url, str) else ""


def _qpic_url(url: Any) -> str:
    """仅保留 https:// 且主机为 qpic.cn 或 *.qpic.cn 的图片地址。"""

    if not isinstance(url, str):
        return ""
    text = url.strip()
    if not text.startswith("https://"):
        return ""
    try:
        host = (urlsplit(text).hostname or "").lower()
    except ValueError:
        return ""
    if host != "qpic.cn" and not host.endswith(".qpic.cn"):
        return ""
    return text


def _pic_url_of(raw: Any) -> str:
    if isinstance(raw, dict):
        return _qpic_url(_origin_url(raw.get("picUrl")))
    if isinstance(raw, str):
        return _qpic_url(_origin_url(raw))
    return ""


def _extract_text(container: Any) -> str:
    if not isinstance(container, dict):
        return ""
    entries = container.get("contents")
    if not isinstance(entries, list):
        return ""
    parts: list[str] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        text_content = entry.get("text_content")
        if isinstance(text_content, dict) and isinstance(
            text_content.get("text"), str
        ):
            parts.append(text_content["text"])
    return " ".join(" ".join(parts).split())


def _title_of(feed: dict[str, Any], text: str) -> str:
    title = _extract_text(feed.get("title"))
    if not title or title == "分享图片":
        title = text[:40]
    return title or "QQ 频道帖子"


def _tags_of(feed: dict[str, Any]) -> list[str]:
    raw = feed.get("topic_contents")
    if not isinstance(raw, list):
        return []
    tags: list[str] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("topic_name") or "").strip().lstrip("#").strip()
        if name:
            tags.append(name)
    return tags


def _images_of(feed: dict[str, Any]) -> list[dict[str, Any]]:
    raw = feed.get("images")
    if not isinstance(raw, list):
        return []
    images: list[dict[str, Any] | None] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        url = _pic_url_of(item.get("picUrl"))
        if url:
            images.append(make_image(url, item.get("width"), item.get("height")))
    return clean_images(images)


def _videos_of(feed: dict[str, Any]) -> list[dict[str, Any]]:
    raw = feed.get("videos")
    if isinstance(raw, list):
        return [item for item in raw if isinstance(item, dict)]
    if isinstance(raw, dict):
        if any(key in raw for key in ("fileId", "playUrl", "cover", "width")):
            return [raw]
        return [item for item in raw.values() if isinstance(item, dict)]
    return []


def _cover_url_of(feed: dict[str, Any], video: dict[str, Any] | None) -> str:
    candidates: list[Any] = []
    if video is not None:
        candidates.append(video.get("cover"))
    candidates.append(feed.get("cover"))
    for candidate in candidates:
        url = _pic_url_of(candidate)
        if url:
            return url
    return ""


def _int_of(value: Any) -> int | None:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


def _duration_seconds(value: Any) -> int | None:
    try:
        ms = float(value)
    except (TypeError, ValueError):
        return None
    if ms < 0 or ms != ms:
        return None
    return int(round(ms / 1000))


def _post_url(feed: dict[str, Any], post_id: str, fallback_slug: str) -> str:
    channel_info = feed.get("channelInfo")
    slug = (
        channel_info.get("guild_number")
        if isinstance(channel_info, dict)
        else None
    )
    chosen = slug if slug in _KNOWN_SLUGS else fallback_slug
    return f"{BASE_URL}/g/{chosen}/post/{post_id}"


class QqProvider:
    """QQ 频道数据源（原神 / 绝区零 / 蔚蓝档案 / 鸣潮）。"""

    id: str = "qq"
    name: str = "QQ 频道"
    image_hosts, image_suffixes = IMAGE_WHITELIST["qq"]

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(float(settings.timeout)),
            proxy=(settings.proxy or "").strip() or None,
            follow_redirects=False,
            transport=transport,
        )
        self._semaphore = asyncio.Semaphore(int(settings.concurrency))

    def list_meta(self) -> ProviderMeta:
        return ProviderMeta(id=self.id, name=self.name, games=_GAMES)

    async def feed(
        self,
        game: GameSpec,
        source: str,
        *,
        keyword: str = "",
        cursor: str | None = None,
        keywords: list[str] | None = None,
    ) -> FeedPage:
        slug, guild_id, channel_id = _channel_args(game)
        cursor_text = _valid_cursor(cursor)
        sort_option = SORT_OPTIONS.get(source, 0)
        body = {
            "count": PAGE_SIZE,
            "from": 7,
            "guild_number": slug,
            "channelSign": {"guild_id": guild_id, "channel_id": channel_id},
            "feedAttchInfo": cursor_text,
            "sortOption": sort_option,
            "need_top_info": True,
            "render_sticker": True,
        }
        headers = _headers(
            oidb=OIDB_TIMELINE,
            referer=f"{BASE_URL}/g/{slug}?subc={channel_id}&type=7",
        )
        payload = await self._post_json(TIMELINE_URL, body, headers)
        retcode = payload.get("retcode")
        if retcode != 0:
            logger.warning("QQ 频道列表接口返回 retcode=%s", retcode)
            raise UpstreamError()
        data = payload.get("data")
        data = data if isinstance(data, dict) else {}
        raw_items = data.get("vecFeed")
        items = raw_items if isinstance(raw_items, list) else []
        posts = [
            post
            for item in items
            if (post := self._normalize_post(item, slug)) is not None
        ]
        raw_next = data.get("feedAttchInfo")
        next_cursor = raw_next if isinstance(raw_next, str) and raw_next else None
        try:
            finished = int(data.get("isFinish") or 0) == 1
        except (TypeError, ValueError):
            finished = False
        has_more = bool(posts) and not finished and bool(next_cursor)
        page = FeedPage(posts=posts, next_cursor=next_cursor, has_more=has_more)
        return filter_page(page, keywords)

    def _normalize_post(
        self, item: Any, fallback_slug: str
    ) -> dict[str, Any] | None:
        if not isinstance(item, dict) or item.get("is_deleted"):
            return None
        post_id = str(item.get("id") or "").strip()
        if not post_id:
            return None
        text = _extract_text(item.get("contents"))
        images = _images_of(item)
        videos = _videos_of(item)
        video = None
        post_type = 0
        cover_url = ""
        if videos:
            v0 = videos[0]
            cover_url = _cover_url_of(item, v0)
            video = make_video(
                video_id=v0.get("fileId") or post_id,
                cover=cover_url,
                width=v0.get("width"),
                height=v0.get("height"),
            )
            if video is not None:
                post_type = VIDEO_POST_TYPE
            if not images and cover_url:
                cover_obj = v0.get("cover") if isinstance(v0.get("cover"), dict) else {}
                images = clean_images([
                    make_image(
                        cover_url,
                        cover_obj.get("width") or v0.get("width"),
                        cover_obj.get("height") or v0.get("height"),
                    )
                ])
        poster = item.get("poster")
        author = poster.get("nick") if isinstance(poster, dict) else ""
        return make_post(
            provider=self.id,
            post_id=post_id,
            post_url=_post_url(item, post_id, fallback_slug),
            title=_title_of(item, text),
            author=author,
            created_at=_int_of(item.get("createTime")) or 0,
            cover=cover_url or (images[0]["url"] if images else ""),
            images=images,
            post_type=post_type,
            video=video,
            tags=_tags_of(item),
            text=text,
            author_info=_author_info(poster),
        )

    async def post_detail(self, post_id: str) -> dict[str, Any] | None:
        body = {"feedId": post_id, "from": 2, "detail_type": 1, "content_type": 2}
        headers = _headers(oidb=OIDB_DETAIL, referer=f"{BASE_URL}/")
        payload = await self._post_json(DETAIL_URL, body, headers)
        if payload.get("retcode") != 0:
            return None
        data = payload.get("data")
        feed = data.get("feed") if isinstance(data, dict) else None
        if not isinstance(feed, dict) or feed.get("is_deleted"):
            return None
        pid = str(feed.get("id") or post_id).strip() or post_id
        text = _extract_text(feed.get("contents"))
        images = _images_of(feed)
        videos = _videos_of(feed)
        video = None
        if videos:
            v0 = videos[0]
            cover_url = _cover_url_of(feed, v0)
            if not images and cover_url:
                cover_obj = v0.get("cover") if isinstance(v0.get("cover"), dict) else {}
                images = clean_images([
                    make_image(
                        cover_url,
                        cover_obj.get("width") or v0.get("width"),
                        cover_obj.get("height") or v0.get("height"),
                    )
                ])
            video = make_video_detail(
                video_id=v0.get("fileId") or pid,
                cover=cover_url,
                width=v0.get("width"),
                height=v0.get("height"),
                duration=_duration_seconds(v0.get("duration")),
                url=v0.get("playUrl") or "",
            )
        poster = feed.get("poster")
        author = poster.get("nick") if isinstance(poster, dict) else ""
        total_like = feed.get("total_like")
        visitor_info = feed.get("visitorInfo")
        default_slug = _GAME_CHANNELS["原神"][0]
        return make_detail(
            provider=self.id,
            post_id=pid,
            post_url=_post_url(feed, pid, default_slug),
            title=_title_of(feed, text),
            author=author,
            created_at=_int_of(feed.get("createTime")) or 0,
            content=make_content(text=text, images=images),
            images=images,
            stats={
                "likes": total_like.get("like_count") if isinstance(total_like, dict) else 0,
                "comments": feed.get("commentCount"),
                "views": visitor_info.get("viewCount") if isinstance(visitor_info, dict) else 0,
            },
            video=video,
            tags=_tags_of(feed),
            author_info=_author_info(poster),
        )

    async def _post_json(
        self, url: str, body: dict[str, Any], headers: dict[str, str]
    ) -> dict[str, Any]:
        """发送 JSON POST；HTTP 非 200 / 超时 / 非 JSON 最多重试 1 次，失败抛 UpstreamError。"""

        for attempt in range(MAX_ATTEMPTS):
            try:
                async with self._semaphore:
                    response = await self._client.post(
                        url, json=body, headers=headers
                    )
            except httpx.HTTPError as exc:
                logger.warning("QQ 频道请求异常（第 %s 次）：%s", attempt + 1, exc)
                if attempt + 1 < MAX_ATTEMPTS:
                    continue
                raise UpstreamError() from exc
            if response.status_code != 200:
                logger.warning(
                    "QQ 频道接口返回 HTTP %s（第 %s 次）",
                    response.status_code,
                    attempt + 1,
                )
                if attempt + 1 < MAX_ATTEMPTS:
                    continue
                raise UpstreamError()
            try:
                payload = response.json()
            except ValueError as exc:
                logger.warning("QQ 频道接口返回非 JSON（第 %s 次）", attempt + 1)
                if attempt + 1 < MAX_ATTEMPTS:
                    continue
                raise UpstreamError() from exc
            if not isinstance(payload, dict):
                if attempt + 1 < MAX_ATTEMPTS:
                    continue
                raise UpstreamError()
            return payload
        raise UpstreamError()  # pragma: no cover

    async def aclose(self) -> None:
        await self._client.aclose()


def _author_info(poster: Any) -> dict[str, Any] | None:
    """作者档案：poster.{nick,id,icon.iconUrl}（QQ 频道只有这三项）。"""

    if not isinstance(poster, dict):
        return None
    icon = poster.get("icon") if isinstance(poster.get("icon"), dict) else {}
    avatar = (
        icon.get("iconUrl")
        or icon.get("iconUrl640")
        or icon.get("iconUrl140")
        or ""
    )
    return make_author_info(
        uid=poster.get("id"),
        nickname=poster.get("nick"),
        avatar=avatar,
    )
