"""米游社（miyoushe）数据源：榜单 / 最新 / 搜索 + 单帖详情。

复用 v2 已实测的上游接口（bbs-api.mihoyo.com/post/wapi/*）：
- getForumPostList  热门（is_hot=true）/ 最新（sort_type=2，按发布时间倒序）
- getImagePostList  日/周/月榜（type=1/2/3，仅原神/崩坏3/大别野有数据）
- searchPosts       搜索（需 keyword）
- getPostFull       单帖详情

标签（topics）与视频帖：
- 帖子标签：列表项 / 详情 outer 的 topics[]（对象，取 name）→ 契约的 tags[]；
- 视频帖：view_type=5 且带 vod_list，resolutions 里有 480P/720P/1080P/2K 的 mp4 直链
  （prod-vod-sign.miyoushe.com，带 auth_key、ACAO:* 且支持 Range，约 3 天有效）。
  列表用封面兜底一张图 + post_type=2 + video 元信息；详情给 video 块，
  取 1080P（没有则最高可用，2K 永不选），封面不进 images。
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Final

import httpx

from ..config import Settings
from ..constants import DEFAULT_USER_AGENT, IMAGE_WHITELIST
from ..errors import InvalidCursorError, UpstreamError
from ..utils import SEARCH_KEYWORD_BASE, join_query, matches_keywords, normalize_keywords
from .base import (
    ChannelSpec,
    FeedPage,
    GameSpec,
    ProviderMeta,
    SourceSpec,
    ai_flag,
    clean_images,
    make_author_info,
    make_content,
    make_copyright,
    make_detail,
    make_feed_stats,
    make_forum,
    make_image,
    make_post,
    make_video,
    make_video_detail,
)

logger = logging.getLogger(__name__)

API_BASE: Final[str] = "https://bbs-api.mihoyo.com/post/wapi/"

UPSTREAM_HEADERS: Final[dict[str, str]] = {
    "User-Agent": DEFAULT_USER_AGENT,
    "Referer": "https://bbs.mihoyo.com/",
    "Accept": "application/json, text/plain, */*",
}

#: 列表接口单页请求量（上游实际按 ~20 条返回）
PAGE_SIZE: Final[int] = 50
SEARCH_SIZE: Final[int] = 50

#: 视频帖的上游 view_type（5 = 视频帖；2 = 普通图文帖）
VIDEO_VIEW_TYPE: Final[int] = 5

#: 契约 §4.3 的 post_type：2 = 视频帖
VIDEO_POST_TYPE: Final[int] = 2

#: 视频播放档位：优先 1080P，没有则最高可用；2K/4K 文件太大（移动端画质过剩）永不选
PREFERRED_DEFINITION: Final[str] = "1080P"
EXCLUDED_DEFINITIONS: Final[frozenset[str]] = frozenset({"2K", "4K", "1440P", "2160P"})

#: 上游「帖子不存在/已删除」的 retcode（映射为 404 而不是 502）
POST_MISSING_RETCODES: Final[frozenset[int]] = frozenset({1101, 1102})

#: 来源 -> 上游接口与固定参数
SOURCE_ENDPOINTS: Final[dict[str, tuple[str, dict[str, Any]]]] = {
    "hot": ("getForumPostList", {"page_size": PAGE_SIZE, "is_hot": "true"}),
    "latest": ("getForumPostList", {"page_size": PAGE_SIZE, "sort_type": 2}),
    "daily": ("getImagePostList", {"page_size": PAGE_SIZE, "type": 1}),
    "weekly": ("getImagePostList", {"page_size": PAGE_SIZE, "type": 2}),
    "monthly": ("getImagePostList", {"page_size": PAGE_SIZE, "type": 3}),
    "search": ("searchPosts", {"size": SEARCH_SIZE}),
}

#: 支持游标翻页的来源（last_id 透传）；榜单/精品是一次性榜单
PAGINATED_SOURCES: Final[frozenset[str]] = frozenset({"hot", "latest", "search"})

#: 精品接口不支持的游戏（原神 / 星穹铁道）

_POST_SLUGS: Final[dict[str, str]] = {
    "原神": "ys",
    "崩坏3": "bh3",
    "星穹铁道": "sr",
    "大别野": "dby",
    "绝区零": "zzz",
}

#: 游戏 -> (gids, forum_id)
_GAME_ARGS: Final[dict[str, tuple[int, int]]] = {
    "原神": (2, 49),
    "崩坏3": (1, 4),
    "星穹铁道": (6, 62),
    "大别野": (5, 47),
    "绝区零": (8, 65),
}

#: 各游戏分区（forum）的静态展示名（2027-01-02 实测上游 forum.name；不额外发请求）。
#: 与 _GAME_ARGS 的 forum_id 一一对应，/api/meta 的 games[].channels 就来自这张表。
_FORUM_NAMES: Final[dict[int, str]] = {
    49: "COS",
    4: "同人图",
    62: "COS",
    47: "COS",
    65: "COS",
}


def _channels(forum_id: int) -> tuple[ChannelSpec, ...]:
    return (ChannelSpec(id=forum_id, name=_FORUM_NAMES.get(forum_id, "COS")),)


_HOT = SourceSpec("hot", "热门")
_LATEST = SourceSpec("latest", "最新")
_DAILY = SourceSpec("daily", "日榜")
_WEEKLY = SourceSpec("weekly", "周榜")
_MONTHLY = SourceSpec("monthly", "月榜")
_SEARCH = SourceSpec("search", "搜索")

# 2026-12-30 实测：curated（forumGoodPostFullList）上游已下线 404，全部移除；
# 星穹铁道 / 绝区零的 getImagePostList 恒返回空列表，不再暴露日/周/月榜。
_GAMES: Final[tuple[GameSpec, ...]] = (
    GameSpec(
        id="原神",
        name="原神",
        aliases=("OP", "欧泡", "原", "圆"),
        sources=(_HOT, _LATEST, _DAILY, _WEEKLY, _MONTHLY, _SEARCH),
        channels=_channels(49),
    ),
    GameSpec(
        id="崩坏3",
        name="崩坏3",
        aliases=("崩崩崩", "崩坏三", "崩三", "崩坏3rd"),
        sources=(_HOT, _LATEST, _DAILY, _WEEKLY, _MONTHLY, _SEARCH),
        channels=_channels(4),
    ),
    GameSpec(
        id="星穹铁道",
        name="星穹铁道",
        aliases=("星穹", "崩铁", "铁道", "星铁"),
        sources=(_HOT, _LATEST, _SEARCH),
        channels=_channels(62),
    ),
    GameSpec(
        id="大别野",
        name="大别野",
        aliases=("DBY",),
        sources=(_HOT, _LATEST, _DAILY, _WEEKLY, _MONTHLY, _SEARCH),
        channels=_channels(47),
    ),
    GameSpec(
        id="绝区零",
        name="绝区零",
        aliases=("绝零", "绝区", "0"),
        sources=(_HOT, _LATEST, _SEARCH),
        channels=_channels(65),
    ),
)


def post_url(game_name: str | None, post_id: str | None) -> str:
    """米游社原帖页面地址；游戏未知或帖子号非法时返回空串。"""

    pid = str(post_id or "").strip()
    if not pid:
        return ""
    slug = _POST_SLUGS.get(str(game_name or "").strip())
    if slug is None:
        return ""
    return f"https://www.miyoushe.com/{slug}/article/{pid}"


class MiyousheProvider:
    """米游社数据源。"""

    id: str = "miyoushe"
    name: str = "米游社"
    image_hosts, image_suffixes = IMAGE_WHITELIST["miyoushe"]

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(float(settings.timeout)),
            headers=UPSTREAM_HEADERS,
            proxy=(settings.proxy or "").strip() or None,
            follow_redirects=True,
            transport=transport,
        )
        self._semaphore = asyncio.Semaphore(int(settings.concurrency))

    # ---- 协议实现 -------------------------------------------------------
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
        terms = normalize_keywords(keywords)
        endpoint, fixed = SOURCE_ENDPOINTS[source]
        gids, forum_id = _GAME_ARGS[game.name]
        # 带 keywords 时：search 用「用户搜索词 + 关键词」；其它列表来源改走搜索接口
        # （cosplay + 关键词，保留游戏 gids / 版块 forum_id），分页与 search 一致。
        use_search = source == "search" or bool(terms)
        if use_search:
            endpoint = "searchPosts"
            base = keyword if source == "search" else SEARCH_KEYWORD_BASE
            params: dict[str, Any] = {
                "forum_id": forum_id,
                "size": SEARCH_SIZE,
                "gids": gids,
                "keyword": join_query(base, terms),
            }
            paginated = True
        else:
            params = {"forum_id": forum_id, **fixed}
            if endpoint == "getImagePostList":
                params["gids"] = gids
            paginated = source in PAGINATED_SOURCES

        last_id = (cursor or "").strip()
        if last_id and (not last_id.isascii() or not last_id.isdigit()):
            raise InvalidCursorError("翻页游标无效")
        if paginated and last_id:
            params["last_id"] = last_id

        data = await self._get_data(endpoint, params, source=source)
        raw_items = data.get("posts") if use_search else data.get("list")
        if not isinstance(raw_items, list):
            raw_items = []
        posts = [
            post
            for post in (self._normalize_post(item, game.name) for item in raw_items)
            if post is not None
        ]
        # 返回前校验：只保留命中全部用户关键词的帖子（不额外翻页）
        posts = [post for post in posts if matches_keywords(post, terms)]

        if not paginated:
            return FeedPage(posts=posts)

        next_cursor = _stringify(data.get("last_id"))
        if next_cursor is not None and next_cursor == last_id:
            next_cursor = None
        has_more = next_cursor is not None and data.get("is_last") is not True
        if not has_more:
            next_cursor = None
        return FeedPage(posts=posts, next_cursor=next_cursor, has_more=has_more)

    async def post_detail(self, post_id: str) -> dict[str, Any] | None:
        data = await self._get_data(
            "getPostFull", {"post_id": post_id, "read": 1}, source="post"
        )
        outer = data.get("post")
        if not isinstance(outer, dict):
            return None
        return self._normalize_detail(outer, post_id)

    async def aclose(self) -> None:
        await self._client.aclose()

    # ---- 内部 -----------------------------------------------------------
    async def _get_data(
        self, path: str, params: dict[str, Any], *, source: str = ""
    ) -> dict[str, Any]:
        url = API_BASE + path
        try:
            async with self._semaphore:
                response = await self._client.get(url, params=params)
        except httpx.HTTPError as exc:
            logger.warning("米游社请求异常 %s params=%s：%s", path, params, exc)
            raise UpstreamError() from exc

        if response.status_code != 200:
            logger.warning("米游社返回 HTTP %s：%s", response.status_code, url)
            raise UpstreamError()
        try:
            payload = response.json()
        except ValueError as exc:
            raise UpstreamError() from exc
        if not isinstance(payload, dict):
            raise UpstreamError()
        retcode = payload.get("retcode")
        if retcode in POST_MISSING_RETCODES:
            return {}
        if retcode != 0:
            logger.warning("米游社 retcode=%s message=%s", retcode, payload.get("message"))
            raise UpstreamError()
        data = payload.get("data")
        return data if isinstance(data, dict) else {}

    @staticmethod
    def _normalize_post(item: Any, game_name: str) -> dict[str, Any] | None:
        if not isinstance(item, dict):
            return None
        post = item.get("post")
        if not isinstance(post, dict):
            return None
        post_id = str(post.get("post_id") or "").strip()
        if not post_id:
            return None
        user = item.get("user")
        author = ""
        if isinstance(user, dict) and isinstance(user.get("nickname"), str):
            author = user["nickname"]
        extras = _compat_fields(item, post)
        tags = _topic_names(item)
        text = _post_text(post.get("content"))
        # vod_list 一般在列表项顶层；个别响应挂在 post 里，兜底也看一眼
        vod = _first_vod(item) or _first_vod(post)
        if _is_video(post, vod):
            # 视频帖：上游 post.images 为空，只有 image_list[0] / cover 是封面；
            # 画廊用封面兜底一张图，卡片按 post_type=2 + video 元信息渲染。
            cover = _video_cover(item, post, vod)
            return make_post(
                provider="miyoushe",
                post_id=post_id,
                post_url=post_url(game_name, post_id),
                title=post.get("subject"),
                author=author,
                created_at=post.get("created_at"),
                cover=cover["url"] if cover is not None else "",
                images=clean_images([cover]),
                post_type=VIDEO_POST_TYPE,
                video=_feed_video(post_id, cover, vod),
                tags=tags,
                text=text,
                **extras,
            )
        images = clean_images(
            [make_image(url) for url in (post.get("images") or []) if isinstance(url, str)]
        )
        return make_post(
            provider="miyoushe",
            post_id=post_id,
            post_url=post_url(game_name, post_id),
            title=post.get("subject"),
            author=author,
            created_at=post.get("created_at"),
            cover=post.get("cover"),
            images=images,
            tags=tags,
            text=text,
            **extras,
        )

    @staticmethod
    def _normalize_detail(outer: dict[str, Any], post_id: str) -> dict[str, Any]:
        post = outer.get("post") if isinstance(outer.get("post"), dict) else {}
        forum = outer.get("forum") if isinstance(outer.get("forum"), dict) else {}
        user = outer.get("user") if isinstance(outer.get("user"), dict) else {}
        stat = outer.get("stat") if isinstance(outer.get("stat"), dict) else {}

        forum_id = post.get("f_forum_id") or forum.get("id") or 0
        game = ""
        for name, (_gids, fid) in _GAME_ARGS.items():
            if fid == forum_id:
                game = name
                break

        tags = _topic_names(outer)
        text = _post_text(post.get("content"))
        vod = _first_vod(outer) or _first_vod(post)
        extras = _compat_fields(outer, post)
        stats = {
            "likes": stat.get("like_num"),
            "comments": stat.get("reply_num"),
            "views": stat.get("view_num"),
            "bookmarks": stat.get("bookmark_num"),
        }

        if _is_video(post, vod):
            # 视频帖详情：封面不进 images（前端由播放器渲染 video 块）
            cover = _video_cover(outer, post, vod)
            return make_detail(
                provider="miyoushe",
                post_id=post_id,
                post_url=post_url(game, post_id),
                title=post.get("subject"),
                author=user.get("nickname"),
                created_at=post.get("created_at"),
                content=make_content(text=text),
                images=[],
                stats=stats,
                video=_detail_video(post_id, cover, vod),
                tags=tags,
                author_info=extras["author_info"],
                copyright_info=extras["copyright_info"],
                is_ai=extras["is_ai"],
                forum=extras["forum"],
            )

        details: list[dict[str, Any]] = []
        for item in outer.get("image_list") or []:
            if not isinstance(item, dict):
                continue
            image = make_image(item.get("url"), item.get("width"), item.get("height"))
            if image is not None:
                details.append(image)
        if not details:
            details = clean_images(
                [make_image(url) for url in (post.get("images") or []) if isinstance(url, str)]
            )

        return make_detail(
            provider="miyoushe",
            post_id=post_id,
            post_url=post_url(game, post_id),
            title=post.get("subject"),
            author=user.get("nickname"),
            created_at=post.get("created_at"),
            content=make_content(text=text, images=details),
            images=details,
            stats=stats,
            tags=tags,
            author_info=extras["author_info"],
            copyright_info=extras["copyright_info"],
            is_ai=extras["is_ai"],
            forum=extras["forum"],
        )


# ---------------------------------------------------------------------------
# B 档兼容加字段（G-01 / G-05 / G-06 / G-08 / G-09）：只透出上游已有的字段
# ---------------------------------------------------------------------------
def _compat_fields(container: dict[str, Any], post: dict[str, Any]) -> dict[str, Any]:
    """从列表项 / 详情外层提取作者档案、版权、AI 标记、分区与 feed 统计。

    拿不到的字段为 None（base 构造器不会写入该键）：旧响应形状保持不变。
    """

    return {
        "author_info": _author_info(container.get("user")),
        "copyright_info": make_copyright(
            is_original=post.get("is_original"),
            republish_authorization=post.get("republish_authorization"),
        ),
        "is_ai": ai_flag(post.get("ai_content_type")),
        "forum": _forum(container.get("forum"), post.get("f_forum_id")),
        "stats": _feed_stats(container.get("stat")),
    }


def _author_info(user: Any) -> dict[str, Any] | None:
    """作者档案：uid / 昵称 / 头像 / 简介 / 认证标签 / 等级（level_exp.level）。"""

    if not isinstance(user, dict):
        return None
    certification: Any = ""
    raw_cert = user.get("certification")
    if isinstance(raw_cert, dict):
        certification = raw_cert.get("label") or ""
    if not certification and isinstance(user.get("certifications"), list):
        for entry in user["certifications"]:
            if not isinstance(entry, dict):
                continue
            label = entry.get("label") or entry.get("name")
            if isinstance(label, str) and label.strip():
                certification = label
                break
    level_exp = user.get("level_exp")
    level = level_exp.get("level") if isinstance(level_exp, dict) else None
    if level is None:
        level = user.get("level")
    avatar = user.get("avatar_url") or user.get("avatar")
    return make_author_info(
        uid=user.get("uid"),
        nickname=user.get("nickname"),
        avatar=avatar,
        introduce=user.get("introduce"),
        certification=certification,
        level=level,
    )


def _forum(forum: Any, fallback_id: Any) -> dict[str, Any] | None:
    """分区：优先上游 forum 对象；只有 f_forum_id 时至少给出 id。"""

    if isinstance(forum, dict):
        data = make_forum(forum_id=forum.get("id") or fallback_id, name=forum.get("name"))
        if data is not None:
            return data
    return make_forum(forum_id=fallback_id)


def _feed_stats(stat: Any) -> dict[str, Any] | None:
    """feed 列表项的 stat 对象 → stats{likes, bookmarks, comments, views}（缺项不补 0）。"""

    if not isinstance(stat, dict):
        return None
    return make_feed_stats(
        likes=stat.get("like_num"),
        bookmarks=stat.get("bookmark_num"),
        comments=stat.get("reply_num"),
        views=stat.get("view_num"),
    )


def _post_text(raw: Any) -> str:
    """把米游社的 content 字段（可能是 JSON 字符串或纯文本）归一化为正文。"""

    if not isinstance(raw, str) or not raw.strip():
        return ""
    text = raw.strip()
    if text.startswith("{"):
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError:
            return ""
        if isinstance(parsed, dict):
            describe = parsed.get("describe")
            return describe.strip() if isinstance(describe, str) else ""
        return ""
    return text


# ---------------------------------------------------------------------------
# 标签 / 视频帖
# ---------------------------------------------------------------------------
def _topic_names(container: dict[str, Any]) -> list[str]:
    """帖子标签：列表项 / 详情 outer 的 topics[]（对象，取 name）。"""

    raw = container.get("topics")
    if not isinstance(raw, list):
        return []
    return [
        entry["name"]
        for entry in raw
        if isinstance(entry, dict) and isinstance(entry.get("name"), str)
    ]


def _first_vod(container: dict[str, Any]) -> dict[str, Any] | None:
    """取第一条 vod（上游 vod_list 为空表示图文帖）。"""

    raw = container.get("vod_list")
    if not isinstance(raw, list):
        return None
    for entry in raw:
        if isinstance(entry, dict) and entry:
            return entry
    return None


def _is_video(post: dict[str, Any], vod: dict[str, Any] | None) -> bool:
    """视频帖：view_type==5；个别响应缺 view_type 但带 vod_list 也算。"""

    return _int_of(post.get("view_type")) == VIDEO_VIEW_TYPE or vod is not None


def _definition(item: dict[str, Any]) -> str:
    return str(item.get("definition") or "").strip().upper()


def pick_resolution(vod: dict[str, Any] | None) -> dict[str, Any] | None:
    """选播放档位：优先 1080P，没有则最高可用；2K/4K 永不选（文件太大）。"""

    if not isinstance(vod, dict):
        return None
    raw = vod.get("resolutions")
    if not isinstance(raw, list):
        return None
    available = [
        item
        for item in raw
        if isinstance(item, dict)
        and isinstance(item.get("url"), str)
        and item["url"].strip()
    ]
    if not available:
        return None
    mp4 = [item for item in available if str(item.get("format") or "").strip().upper() == "MP4"]
    allowed = [item for item in (mp4 or available) if _definition(item) not in EXCLUDED_DEFINITIONS]
    if not allowed:
        logger.info("米游社视频只有 2K/4K 档位，按策略降级为无播放地址")
        return None
    for item in allowed:
        if _definition(item) == PREFERRED_DEFINITION:
            return item
    return max(
        allowed,
        key=lambda item: (_int_of(item.get("height")) or 0, _int_of(item.get("width")) or 0),
    )


def _video_cover(
    outer: dict[str, Any], post: dict[str, Any], vod: dict[str, Any] | None
) -> dict[str, Any] | None:
    """视频封面：image_list[0] → outer.cover → post.cover → vod_list[0].cover。"""

    image_list = outer.get("image_list")
    if isinstance(image_list, list):
        for entry in image_list:
            if not isinstance(entry, dict):
                continue
            image = make_image(entry.get("url"), entry.get("width"), entry.get("height"))
            if image is not None:
                return image
    for raw in (outer.get("cover"), post.get("cover"), (vod or {}).get("cover")):
        image = make_image(raw)
        if image is not None:
            return image
    return None


def _video_size(
    resolution: dict[str, Any] | None, cover: dict[str, Any] | None
) -> tuple[int | None, int | None]:
    """视频宽高：优先所选播放档位，没有则回退封面尺寸。"""

    width = _int_of(resolution.get("width")) if resolution is not None else None
    height = _int_of(resolution.get("height")) if resolution is not None else None
    if width is None or height is None:
        width = cover.get("width") if cover is not None else None
        height = cover.get("height") if cover is not None else None
    return width, height


def _feed_video(
    post_id: str, cover: dict[str, Any] | None, vod: dict[str, Any] | None
) -> dict[str, Any] | None:
    """feed 的视频元信息：id 用 post_id（上游没有独立可用的 videoId），宽高取所选档位。"""

    width, height = _video_size(pick_resolution(vod), cover)
    return make_video(
        video_id=post_id,
        cover=cover["url"] if cover is not None else "",
        width=width,
        height=height,
    )


def _detail_video(
    post_id: str, cover: dict[str, Any] | None, vod: dict[str, Any] | None
) -> dict[str, Any] | None:
    """详情视频块：url 取所选档位的 mp4 直链；取不到时为空串（前端回退封面 + 原帖）。"""

    resolution = pick_resolution(vod)
    width, height = _video_size(resolution, cover)
    url = resolution.get("url") if resolution is not None else ""
    return make_video_detail(
        video_id=post_id,
        cover=cover["url"] if cover is not None else "",
        width=width,
        height=height,
        duration=_ms_to_seconds((vod or {}).get("duration")),
        url=url if isinstance(url, str) else "",
    )


def _ms_to_seconds(value: Any) -> int | None:
    """时长（上游 vod_list[].duration 是毫秒）→ 四舍五入的整数秒。"""

    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number < 0 or number != number:  # NaN
        return None
    return int(round(number / 1000))


def _int_of(value: Any) -> int | None:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


def _stringify(value: Any) -> str | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        return str(int(value)) if value.is_integer() else repr(value)
    if isinstance(value, str):
        text = value.strip()
        return text or None
    return None
