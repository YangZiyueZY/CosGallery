"""米游社（miyoushe）数据源：榜单 / 最新 / 搜索 + 单帖详情。

复用 v2 已实测的上游接口（bbs-api.mihoyo.com/post/wapi/*）：
- getForumPostList  热门（is_hot=true）/ 最新（sort_type=1）
- getImagePostList  日/周/月榜（type=1/2/3）
- forumGoodPostFullList 精品（原神 / 星穹铁道不支持）
- searchPosts       搜索（需 keyword）
- getPostFull       单帖详情
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Final

import httpx

from ..config import Settings
from ..constants import DEFAULT_USER_AGENT, IMAGE_WHITELIST
from ..errors import UpstreamError
from .base import (
    FeedPage,
    GameSpec,
    ProviderMeta,
    SourceSpec,
    clean_images,
    make_content,
    make_detail,
    make_image,
    make_post,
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

#: 上游「帖子不存在/已删除」的 retcode（映射为 404 而不是 502）
POST_MISSING_RETCODES: Final[frozenset[int]] = frozenset({1101, 1102})

#: 来源 -> 上游接口与固定参数
SOURCE_ENDPOINTS: Final[dict[str, tuple[str, dict[str, Any]]]] = {
    "hot": ("getForumPostList", {"page_size": PAGE_SIZE, "is_hot": "true"}),
    "latest": ("getForumPostList", {"page_size": PAGE_SIZE, "sort_type": 1}),
    "daily": ("getImagePostList", {"page_size": PAGE_SIZE, "type": 1}),
    "weekly": ("getImagePostList", {"page_size": PAGE_SIZE, "type": 2}),
    "monthly": ("getImagePostList", {"page_size": PAGE_SIZE, "type": 3}),
    "curated": ("forumGoodPostFullList", {"page_size": PAGE_SIZE}),
    "search": ("searchPosts", {"size": SEARCH_SIZE}),
}

#: 支持游标翻页的来源（last_id 透传）；榜单/精品是一次性榜单
PAGINATED_SOURCES: Final[frozenset[str]] = frozenset({"hot", "latest", "search"})

#: 精品接口不支持的游戏（原神 / 星穹铁道）
CURATED_UNSUPPORTED: Final[frozenset[str]] = frozenset({"原神", "星穹铁道"})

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

_HOT = SourceSpec("hot", "热门")
_LATEST = SourceSpec("latest", "最新")
_DAILY = SourceSpec("daily", "日榜")
_WEEKLY = SourceSpec("weekly", "周榜")
_MONTHLY = SourceSpec("monthly", "月榜")
_CURATED = SourceSpec("curated", "精品")
_SEARCH = SourceSpec("search", "搜索")

_GAMES: Final[tuple[GameSpec, ...]] = (
    GameSpec(
        id="原神",
        name="原神",
        aliases=("OP", "欧泡", "原", "圆"),
        sources=(_HOT, _LATEST, _DAILY, _WEEKLY, _MONTHLY, _SEARCH),
    ),
    GameSpec(
        id="崩坏3",
        name="崩坏3",
        aliases=("崩崩崩", "崩坏三", "崩三", "崩坏3rd"),
        sources=(_HOT, _LATEST, _DAILY, _WEEKLY, _MONTHLY, _CURATED, _SEARCH),
    ),
    GameSpec(
        id="星穹铁道",
        name="星穹铁道",
        aliases=("星穹", "崩铁", "铁道", "星铁"),
        sources=(_HOT, _LATEST, _DAILY, _WEEKLY, _MONTHLY, _SEARCH),
    ),
    GameSpec(
        id="大别野",
        name="大别野",
        aliases=("DBY",),
        sources=(_HOT, _LATEST, _DAILY, _WEEKLY, _MONTHLY, _CURATED, _SEARCH),
    ),
    GameSpec(
        id="绝区零",
        name="绝区零",
        aliases=("绝零", "绝区", "0"),
        sources=(_HOT, _LATEST, _DAILY, _WEEKLY, _MONTHLY, _CURATED, _SEARCH),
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
    ) -> FeedPage:
        endpoint, fixed = SOURCE_ENDPOINTS[source]
        gids, forum_id = _GAME_ARGS[game.name]
        params: dict[str, Any] = {"forum_id": forum_id, **fixed}
        if source == "search":
            params["keyword"] = keyword
            params["gids"] = gids
        elif endpoint == "getImagePostList":
            params["gids"] = gids
        paginated = source in PAGINATED_SOURCES
        last_id = (cursor or "").strip()
        if paginated and last_id:
            params["last_id"] = last_id

        data = await self._get_data(endpoint, params, source=source)
        raw_items = data.get("posts") if source == "search" else data.get("list")
        if not isinstance(raw_items, list):
            raw_items = []
        posts = [
            post
            for post in (self._normalize_post(item, game.name) for item in raw_items)
            if post is not None
        ]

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

        if response.status_code == 404 and source == "curated":
            raise UpstreamError("精品接口暂不可用")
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
        images = clean_images(
            [make_image(url) for url in (post.get("images") or []) if isinstance(url, str)]
        )
        user = item.get("user")
        author = ""
        if isinstance(user, dict) and isinstance(user.get("nickname"), str):
            author = user["nickname"]
        return make_post(
            provider="miyoushe",
            post_id=post_id,
            post_url=post_url(game_name, post_id),
            title=post.get("subject"),
            author=author,
            created_at=post.get("created_at"),
            cover=post.get("cover"),
            images=images,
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
            content=make_content(text=_post_text(post.get("content")), images=details),
            images=details,
            stats={
                "likes": stat.get("like_num"),
                "comments": stat.get("reply_num"),
                "views": stat.get("view_num"),
            },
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
