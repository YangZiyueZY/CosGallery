"""HoYoLAB 数据源（原神 / 星穹铁道 / 绝区零）。

配方（已实测，见任务说明）：
- Base：https://bbs-api-os.hoyolab.com；当前接口不需要 DS 签名；
- 通用头：浏览器 UA、Accept: application/json、Referer/Origin 指向 www.hoyolab.com、
  x-rpc-language: zh-cn；
- 帖子详情 GET /community/post/wapi/getPostFull?post_id=...，data.post 下有
  post / user / stat / image_list；post.content 是 JSON 字符串（describe + imgs）；
- 搜索 GET /community/search/wapi/search/post（page_num 1 起、order_type=2 最新、
  scene=SCENE_GENERAL），响应 data.{list, is_last, next_offset}；
- 话题帖子 GET /community/painter/wapi/topic/post/new（topic_id + last_id 游标），
  响应 data.{list, is_last, last_id}；
- 视频帖（post.view_type=5）是 YouTube 内嵌，无法内嵌播放 → 列表与详情统一跳过/降级；
- 图片 host upload-os-bbs.hoyolab.com 国内无 ACAO，由 /api/image 服务端中转。

翻页游标（对外不透明）：
- search / cos：page_num 整数（1 起）；
- topic：`"话题序号:last_id"`，某个话题到底后自动切到下一个话题。
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from html import unescape
from typing import Any, Final

import httpx

from ..config import Settings
from ..constants import DEFAULT_USER_AGENT, IMAGE_WHITELIST
from ..errors import InvalidCursorError, UpstreamError
from ..utils import join_query, normalize_keywords
from .base import (
    FeedPage,
    GameSpec,
    ProviderMeta,
    SourceSpec,
    filter_page,
    make_author_info,
    make_content,
    make_detail,
    make_image,
    make_post,
)

logger = logging.getLogger(__name__)

HOST: Final[str] = "https://bbs-api-os.hoyolab.com"
DETAIL_PATH: Final[str] = "/community/post/wapi/getPostFull"
SEARCH_PATH: Final[str] = "/community/search/wapi/search/post"
TOPIC_POST_PATH: Final[str] = "/community/painter/wapi/topic/post/new"

#: 帖子页面（前端「原帖」链接）
ARTICLE_URL: Final[str] = "https://www.hoyolab.com/article/{post_id}"
SITE_URL: Final[str] = "https://www.hoyolab.com"

#: 上游单页条数
PAGE_SIZE: Final[int] = 20

#: Cos 来源的固定关键词与排序（order_type=2 最新）
COS_KEYWORD: Final[str] = "cosplay"
ORDER_TYPE_LATEST: Final[int] = 2
SCENE_GENERAL: Final[str] = "SCENE_GENERAL"

#: view_type=5 是 YouTube 视频帖（无法内嵌播放）
VIDEO_VIEW_TYPE: Final[int] = 5

#: 整页都是视频帖时最多继续往后翻的页数（避免前端空页死循环）
MAX_EMPTY_PAGES: Final[int] = 3

#: 搜索标题高亮标签，如 "xxx <hoyolab>cosplay</hoyolab> yyy"
_HIGHLIGHT_TAG: Final[re.Pattern[str]] = re.compile(r"</?hoyolab>", re.IGNORECASE)
#: 解析 content 失败时兜底去 HTML 标签
_HTML_TAG: Final[re.Pattern[str]] = re.compile(r"<[^>]*>")

#: topic 游标里的 last_id 允许的字符（防御注入；上游是数字串）
_LAST_ID: Final[re.Pattern[str]] = re.compile(r"[0-9A-Za-z_-]+")
_ASCII_DIGITS: Final[re.Pattern[str]] = re.compile(r"[0-9]+")

#: 详情接口「帖子不存在/已删除」提示关键词（不猜测不确定的 retcode，避免误伤限流码）
_MISSING_POST_KEYWORDS: Final[tuple[str, ...]] = (
    "帖子不存在",
    "已删除",
    "不存在",
    "not found",
    "not exist",
    "deleted",
)

#: 游戏 -> 上游 game_id
GAME_IDS: Final[dict[str, int]] = {"原神": 2, "绝区零": 8, "星穹铁道": 6}

#: 游戏 -> Cos 话题 id（顺序即聚合顺序；绝区零没有专属 cos 话题）
TOPIC_IDS: Final[dict[str, tuple[int, ...]]] = {
    "原神": (358, 942),
    "星穹铁道": (418333,),
    "绝区零": (),
}

_TOPIC = SourceSpec("topic", "Cos 话题")
_COS = SourceSpec("cos", "Cos 搜索")
_SEARCH = SourceSpec("search", "搜索")

#: 每个游戏的 sources 顺序即前端默认来源（第一个是默认）
_GAMES: Final[tuple[GameSpec, ...]] = (
    GameSpec(
        id="原神",
        name="原神",
        aliases=("Genshin Impact", "Genshin", "GI", "原"),
        sources=(_TOPIC, _COS, _SEARCH),
    ),
    GameSpec(
        id="绝区零",
        name="绝区零",
        aliases=("Zenless Zone Zero", "ZZZ", "绝"),
        sources=(_COS, _SEARCH),
    ),
    GameSpec(
        id="星穹铁道",
        name="星穹铁道",
        aliases=("Honkai: Star Rail", "Star Rail", "HSR", "星铁"),
        sources=(_TOPIC, _COS, _SEARCH),
    ),
)


def post_url(post_id: str) -> str:
    pid = str(post_id or "").strip()
    return ARTICLE_URL.format(post_id=pid) if pid else ""


def proxy_url(settings: Settings) -> str | None:
    """本 provider 的代理：COS_HOYOLAB_PROXY 优先，为空时回退 COS_PROXY。"""

    explicit = str(getattr(settings, "hoyolab_proxy", "") or "").strip()
    fallback = str(settings.proxy or "").strip()
    return explicit or fallback or None


class HoyolabProvider:
    """HoYoLAB 数据源（原神 / 星穹铁道 / 绝区零）。"""

    id: str = "hoyolab"
    name: str = "HoYoLAB"
    image_hosts, image_suffixes = IMAGE_WHITELIST["hoyolab"]

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(float(settings.timeout)),
            headers=self._headers(),
            proxy=proxy_url(settings),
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
        game_id = GAME_IDS.get(game.name)
        if game_id is None:
            raise UpstreamError("暂不支持该游戏")
        search_keyword = COS_KEYWORD if source == "cos" else (keyword or "").strip()
        if source != "topic":
            search_keyword = search_keyword or COS_KEYWORD

        cursor_value = cursor
        attempts = 0
        while True:
            if source == "topic":
                if terms:
                    # 话题源带 keywords 时改走搜索接口（cosplay + 关键词），
                    # 保留 game_id 过滤；游标改用搜索的 page_num。
                    posts, next_cursor = await self._search_page(
                        game_id, join_query(COS_KEYWORD, terms), cursor_value
                    )
                else:
                    posts, next_cursor = await self._topic_page(game, game_id, cursor_value)
            elif source in {"cos", "search"}:
                posts, next_cursor = await self._search_page(
                    game_id, join_query(search_keyword, terms), cursor_value
                )
            else:
                raise UpstreamError(f"暂不支持该来源：{source}")
            # 整页都是视频帖（或全被过滤）：最多再翻 MAX_EMPTY_PAGES 页
            if posts or not next_cursor or attempts >= MAX_EMPTY_PAGES:
                page = FeedPage(
                    posts=posts, next_cursor=next_cursor, has_more=bool(next_cursor)
                )
                # 返回前校验：只保留命中全部用户关键词的帖子（不额外翻页）
                return filter_page(page, terms)
            attempts += 1
            cursor_value = next_cursor

    async def post_detail(self, post_id: str) -> dict[str, Any] | None:
        pid = str(post_id or "").strip()
        if not pid:
            return None
        data = await self._get(DETAIL_PATH, {"post_id": pid}, allow_not_found=True)
        wrapper = data.get("post")
        if not isinstance(wrapper, dict):
            return None
        post = wrapper.get("post")
        if not isinstance(post, dict):
            return None
        return self._normalize_detail(wrapper, post, pid)

    async def aclose(self) -> None:
        await self._client.aclose()

    # ---- 内部：请求 -----------------------------------------------------
    def _headers(self) -> dict[str, str]:
        return {
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept": "application/json",
            "Referer": SITE_URL + "/",
            "Origin": SITE_URL,
            "x-rpc-language": "zh-cn",
        }

    async def _get(
        self, path: str, params: dict[str, Any], *, allow_not_found: bool = False
    ) -> dict[str, Any]:
        try:
            async with self._semaphore:
                response = await self._client.get(HOST + path, params=params)
        except httpx.HTTPError as exc:
            logger.warning("HoYoLAB 请求异常 %s：%s", path, exc)
            raise UpstreamError() from exc
        try:
            body = response.json()
        except ValueError:
            body = {}
        if not isinstance(body, dict):
            body = {}
        code = body.get("retcode")
        if allow_not_found and (
            response.status_code == 404
            or _is_missing_post_response(body)
        ):
            return {}
        if response.status_code != 200 or (code is not None and code != 0):
            logger.warning(
                "HoYoLAB 接口失败 %s：HTTP %s retcode=%s", path, response.status_code, code
            )
            raise UpstreamError()
        data = body.get("data")
        return data if isinstance(data, dict) else {}

    # ---- 内部：列表 -----------------------------------------------------
    async def _search_page(
        self, game_id: int, keyword: str, cursor: str | None
    ) -> tuple[list[dict[str, Any]], str | None]:
        page_num = _page_number(cursor)
        params = {
            "keyword": keyword,
            "game_id": game_id,
            "page_size": PAGE_SIZE,
            "page_num": page_num,
            "scene": SCENE_GENERAL,
            "order_type": ORDER_TYPE_LATEST,
        }
        data = await self._get(SEARCH_PATH, params)
        posts = self._normalize_items(data.get("list"))
        if _truthy(data.get("is_last")):
            return posts, None
        next_page = _int_or_none(data.get("next_offset"))
        if next_page is None or next_page <= page_num:
            next_page = page_num + 1
        return posts, str(next_page)

    async def _topic_page(
        self, game: GameSpec, game_id: int, cursor: str | None
    ) -> tuple[list[dict[str, Any]], str | None]:
        topics = TOPIC_IDS.get(game.name, ())
        if not topics:
            raise UpstreamError("该游戏暂无 Cos 话题")
        index, last_id = _topic_cursor(cursor, len(topics))
        params = {
            "topic_id": topics[index],
            "page_size": PAGE_SIZE,
            "last_id": last_id,
        }
        data = await self._get(TOPIC_POST_PATH, params)
        posts = self._normalize_items(data.get("list"), game_id=game_id)
        if _truthy(data.get("is_last")):
            next_index = index + 1
            if next_index >= len(topics):
                return posts, None
            return posts, f"{next_index}:0"
        next_last = str(data.get("last_id") or "").strip()
        if not next_last or next_last == last_id:
            # 上游没有推进游标：停止翻页，避免前端死循环
            return posts, None
        return posts, f"{index}:{next_last}"

    @staticmethod
    def _normalize_items(
        raw: Any, *, game_id: int | None = None
    ) -> list[dict[str, Any]]:
        if not isinstance(raw, list):
            return []
        posts: list[dict[str, Any]] = []
        for item in raw:
            post = _normalize_post(item, game_id=game_id)
            if post is not None:
                posts.append(post)
        return posts

    # ---- 内部：详情 -----------------------------------------------------
    @staticmethod
    def _normalize_detail(
        wrapper: dict[str, Any], post: dict[str, Any], fallback_id: str
    ) -> dict[str, Any]:
        """wrapper 是 getPostFull 的 data.post（含 post / user / stat / image_list）。"""

        post_id = str(post.get("post_id") or fallback_id).strip()
        images = _image_list(wrapper.get("image_list"))
        if not images:
            raw_images = post.get("images")
            if isinstance(raw_images, list):
                images = _image_urls(raw_images)
        user = wrapper.get("user") if isinstance(wrapper.get("user"), dict) else {}
        stat = wrapper.get("stat") if isinstance(wrapper.get("stat"), dict) else {}
        text = _content_text(post.get("content"))
        return make_detail(
            provider="hoyolab",
            post_id=post_id,
            post_url=post_url(post_id),
            title=_clean_title(post.get("subject")),
            author=user.get("nickname"),
            created_at=post.get("created_at"),
            content=make_content(text=text, images=images),
            images=images,
            stats={
                "likes": stat.get("like_num"),
                "comments": stat.get("reply_num"),
                "views": stat.get("view_num"),
            },
            tags=_topic_names(wrapper.get("topics")),
            author_info=_author_info(user),
        )


# ---------------------------------------------------------------------------
# 归一化工具
# ---------------------------------------------------------------------------
def _normalize_post(item: Any, *, game_id: int | None = None) -> dict[str, Any] | None:
    """把一条列表项转成契约里的 posts[] 元素；视频帖 / 无图帖返回 None。"""

    if not isinstance(item, dict):
        return None
    post = item.get("post") if isinstance(item.get("post"), dict) else {}
    post_id = str(post.get("post_id") or "").strip()
    if not post_id:
        return None
    # view_type=5 是 YouTube 视频帖：无法内嵌播放，直接跳过
    if _int_or_none(post.get("view_type")) == VIDEO_VIEW_TYPE:
        return None
    # 话题源按目标游戏兜底过滤（话题里可能混入其他游戏/综合帖）
    item_game = _int_or_none(post.get("game_id"))
    if game_id is not None and item_game is not None and item_game != game_id:
        return None
    images = _post_images(item)
    if not images:
        return None
    user = item.get("user") if isinstance(item.get("user"), dict) else {}
    return make_post(
        provider="hoyolab",
        post_id=post_id,
        post_url=post_url(post_id),
        title=_clean_title(post.get("subject")),
        author=user.get("nickname"),
        created_at=post.get("created_at"),
        cover=images[0]["url"],
        images=images,
        post_type=0,
        video=None,
        tags=_topic_names(item.get("topics")),
        text=_content_text(post.get("content")),
        author_info=_author_info(user),
    )


def _author_info(user: dict[str, Any]) -> dict[str, Any] | None:
    """作者档案：user.{uid,nickname,avatar_url,introduce,certification.desc,level_exp.level}。

    头像只认 avatar_url（avatar 字段线上是 "-1" 这种哨兵值，不是地址）；等级 0 视为未评级不输出。
    """

    level: int | None = None
    level_exp = user.get("level_exp")
    if isinstance(level_exp, dict):
        raw_level = level_exp.get("level")
        if isinstance(raw_level, bool):
            level = None
        elif isinstance(raw_level, (int, float)):
            level = int(raw_level)
        elif isinstance(raw_level, str) and raw_level.strip().isdigit():
            level = int(raw_level.strip())
    if level is not None and level <= 0:
        level = None
    certification = user.get("certification")
    certification_desc = ""
    if isinstance(certification, dict):
        raw_desc = certification.get("desc")
        if isinstance(raw_desc, str):
            certification_desc = raw_desc.strip()
    return make_author_info(
        uid=user.get("uid"),
        nickname=user.get("nickname"),
        avatar=user.get("avatar_url"),
        introduce=user.get("introduce"),
        certification=certification_desc,
        level=level,
    )


def _post_images(item: dict[str, Any]) -> list[dict[str, Any]]:
    """列表项的图片：优先 image_list（带宽高），回退 post.images（纯 URL）。"""

    images = _image_list(item.get("image_list"))
    if images:
        return images
    post = item.get("post") if isinstance(item.get("post"), dict) else {}
    raw = post.get("images")
    if isinstance(raw, list):
        return _image_urls(raw)
    return []


def _image_list(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    images: list[dict[str, Any]] = []
    for entry in raw:
        if isinstance(entry, dict):
            image = make_image(entry.get("url"), entry.get("width"), entry.get("height"))
        elif isinstance(entry, str):
            image = make_image(entry)
        else:
            image = None
        if image is not None:
            images.append(image)
    return _dedupe(images)


def _image_urls(raw: list[Any]) -> list[dict[str, Any]]:
    images = [img for img in (make_image(entry) for entry in raw) if img is not None]
    return _dedupe(images)


def _dedupe(images: list[dict[str, Any]]) -> list[dict[str, Any]]:
    seen: set[str] = set()
    unique: list[dict[str, Any]] = []
    for image in images:
        url = image["url"]
        if url in seen:
            continue
        seen.add(url)
        unique.append(image)
    return unique


def _topic_names(raw: Any) -> list[str]:
    """帖子标签：列表项 / 详情 data.post 的 topics[]（对象，取 name）。"""

    if not isinstance(raw, list):
        return []
    return [
        entry["name"]
        for entry in raw
        if isinstance(entry, dict) and isinstance(entry.get("name"), str)
    ]


def _clean_title(value: Any) -> str:
    """去掉搜索高亮标签（<hoyolab>...</hoyolab>）与多余空白。"""

    if not isinstance(value, str):
        return ""
    text = _HIGHLIGHT_TAG.sub("", value)
    return " ".join(text.split())


def _content_text(raw: Any) -> str:
    """post.content 是 JSON 字符串（describe + imgs）；解析失败就原文去 HTML。"""

    if not isinstance(raw, str) or not raw.strip():
        return ""
    text = raw.strip()
    try:
        parsed = json.loads(text)
    except ValueError:
        return _strip_html(text)
    if isinstance(parsed, dict):
        describe = parsed.get("describe")
        return describe.strip() if isinstance(describe, str) else ""
    return _strip_html(text)


def _strip_html(text: str) -> str:
    return unescape(_HTML_TAG.sub("", text)).strip()


def _page_number(cursor: str | None) -> int:
    if cursor is None:
        return 1
    text = str(cursor).strip()
    if not text:
        return 1
    if not _ASCII_DIGITS.fullmatch(text):
        raise InvalidCursorError("翻页游标无效")
    page = int(text)
    if page < 1:
        raise InvalidCursorError("翻页游标无效")
    return page


def _topic_cursor(cursor: str | None, topic_count: int) -> tuple[int, str]:
    """解析 "话题序号:last_id"；首页（None）为 "0:0"。"""

    if cursor is None:
        return 0, "0"
    text = str(cursor).strip()
    if not text:
        return 0, "0"
    index_text, sep, last_id = text.partition(":")
    if not sep or not _ASCII_DIGITS.fullmatch(index_text) or not _LAST_ID.fullmatch(last_id):
        raise InvalidCursorError("翻页游标无效")
    index = int(index_text)
    if index < 0 or index >= topic_count:
        raise InvalidCursorError("翻页游标无效")
    return index, last_id


def _is_missing_post_response(body: dict[str, Any]) -> bool:
    message = str(body.get("message") or body.get("msg") or "").strip().lower()
    if not message:
        return False
    # 限流/风控提示绝不映射 404
    if any(kw in message for kw in ("限流", "频繁", "too many", "rate limit")):
        return False
    return any(kw in message for kw in _MISSING_POST_KEYWORDS)


def _int_or_none(value: Any) -> int | None:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value).strip().lower() in {"1", "true", "yes", "y"}
