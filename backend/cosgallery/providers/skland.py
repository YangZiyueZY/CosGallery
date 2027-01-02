"""森空岛（skland）数据源：游客 token + HMAC-SHA256/MD5 签名。

配方（附录 C，已实测）：
1. GET https://zonai.skland.com/web/v1/auth/refresh → data.token（游客 token）
2. 每次请求签名：
   sign = md5(hex(hmac_sha256(token, path + query + ts + body)))
   body = {"platform":"3","timestamp":"<ts>","dId":"","vName":"1.0.0"}（紧凑 JSON）
   headers: sign / platform / timestamp / dId / vName / cred
   **query 不含问号**，且必须与真实发送的查询串逐字节一致。
3. 列表 GET /web/v2/home/index（pageSize<=10，pageToken 游标）
4. 搜索 GET /web/v2/search/item（keyword + gameId + sortType=2 + pageSize<=10，pageToken 游标）
5. 详情 GET /web/v2/item?id=

标签（tags）与正文：条目自带 entry.tags[]（对象，取 name）与 item.caption（富文本块数组），
统一归一化为契约的 tags[] / text；详情取 data.tags[] 与 item.caption。
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import random
import string
import time
from typing import Any, Final
from urllib.parse import urlencode

import httpx

from ..config import Settings
from ..constants import DEFAULT_USER_AGENT, IMAGE_WHITELIST
from ..errors import InvalidCursorError, UpstreamError
from ..utils import SEARCH_KEYWORD_BASE, join_query, normalize_keywords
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
)

logger = logging.getLogger(__name__)

HOST: Final[str] = "https://zonai.skland.com"
TOKEN_PATH: Final[str] = "/web/v1/auth/refresh"
FEED_PATH: Final[str] = "/web/v2/home/index"
SEARCH_PATH: Final[str] = "/web/v2/search/item"
ITEM_PATH: Final[str] = "/web/v2/item"

#: 上游 pageSize 硬上限（>=11 一律 400）
PAGE_SIZE: Final[int] = 10

#: 游客 token 本地缓存时长（秒）；401 时立即刷新重试
TOKEN_TTL: Final[float] = 1500.0

#: 上游「内容不存在」错误码
NOT_FOUND_CODE: Final[int] = 1019

#: 签名失败 / token 失效时上游返回的错误码
SIGN_ERROR_CODES: Final[frozenset[int]] = frozenset({10000})

#: 来源 -> 上游 sortType（实测：1=热门推荐，2=最新倒序）
SORT_TYPES: Final[dict[str, int]] = {"hot": 1, "latest": 2}

#: 搜索固定按「最新倒序」（sortType=2）
SEARCH_SORT_TYPE: Final[int] = 2

#: 游戏 -> (gameId, cateId=COS 分类)
_GAME_ARGS: Final[dict[str, tuple[int, int]]] = {
    "明日方舟": (1, 32),
    "终末地": (3, 33),
}

_HOT = SourceSpec("hot", "热门")
_LATEST = SourceSpec("latest", "最新")
_SEARCH = SourceSpec("search", "搜索")

_GAMES: Final[tuple[GameSpec, ...]] = (
    GameSpec(
        id="明日方舟",
        name="明日方舟",
        aliases=("方舟", "Arknights", "明日方舟：罗德岛"),
        sources=(_HOT, _LATEST, _SEARCH),
    ),
    GameSpec(
        id="终末地",
        name="终末地",
        aliases=("明日方舟：终末地", "明日方舟终末地", "Endfield", "终末地工业"),
        sources=(_HOT, _LATEST, _SEARCH),
    ),
)


def post_url(post_id: str) -> str:
    """森空岛帖子页面地址。"""

    pid = str(post_id or "").strip()
    return f"https://www.skland.com/article?id={pid}" if pid else ""


def _random_list_id() -> str:
    alphabet = string.ascii_letters + string.digits
    return "".join(random.choices(alphabet, k=16))


def sign(token: str, path: str, query: str, timestamp: int) -> str:
    """计算森空岛请求签名（附录 C2）。"""

    body = json.dumps(
        {"platform": "3", "timestamp": str(timestamp), "dId": "", "vName": "1.0.0"},
        separators=(",", ":"),
    )
    message = f"{path}{query}{timestamp}{body}"
    digest = hmac.new(token.encode("utf-8"), message.encode("utf-8"), hashlib.sha256)
    return hashlib.md5(digest.hexdigest().encode("utf-8")).hexdigest()


class SklandProvider:
    """森空岛数据源（游客态，无需登录）。"""

    id: str = "skland"
    name: str = "森空岛"
    image_hosts, image_suffixes = IMAGE_WHITELIST["skland"]

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(float(settings.timeout)),
            headers={"User-Agent": DEFAULT_USER_AGENT, "Referer": "https://www.skland.com/"},
            proxy=(settings.proxy or "").strip() or None,
            follow_redirects=True,
            transport=transport,
        )
        self._semaphore = asyncio.Semaphore(int(settings.concurrency))
        self._token: str | None = None
        self._token_deadline: float = 0.0
        self._token_lock = asyncio.Lock()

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
        _validate_page_token(cursor)
        game_id, cate_id = _GAME_ARGS[game.name]
        # search：用户搜索词 + 关键词；其它来源带关键词时改走搜索接口（cosplay + 关键词），
        # 分页/游标沿用搜索接口（pageSize=10、sortType=2、pageToken），保留 gameId。
        if source == "search":
            page = await self._search_page(game_id, join_query(keyword, terms), cursor)
            return filter_page(page, terms)
        if terms:
            page = await self._search_page(
                game_id, join_query(SEARCH_KEYWORD_BASE, terms), cursor
            )
            return filter_page(page, terms)
        params: dict[str, Any] = {
            "gameId": game_id,
            "cateId": cate_id,
            "sortType": SORT_TYPES[source],
            "pageSize": PAGE_SIZE,
            "listId": _random_list_id(),
        }
        if cursor:
            params["pageToken"] = cursor

        data = await self._get(FEED_PATH, params)
        if data is None:
            raise UpstreamError("森空岛列表接口返回异常")
        return self._page_from(data, cursor)

    async def _search_page(
        self, game_id: int, keyword: str, cursor: str | None
    ) -> FeedPage:
        """搜索：/web/v2/search/item（keyword 必填，pageToken 翻页，hasMore=false 即到底）。"""

        text = (keyword or "").strip()
        if not text:
            raise UpstreamError("请指定搜索内容")
        params: dict[str, Any] = {
            "keyword": text,
            "gameId": game_id,
            "pageSize": PAGE_SIZE,
            "sortType": SEARCH_SORT_TYPE,
        }
        token = (cursor or "").strip()
        if token:
            params["pageToken"] = token
        data = await self._get(SEARCH_PATH, params)
        if data is None:
            raise UpstreamError("森空岛搜索接口返回异常")
        return self._page_from(data, cursor)

    def _page_from(self, data: dict[str, Any], cursor: str | None) -> FeedPage:
        items = data.get("list") if isinstance(data.get("list"), list) else []
        posts = [
            post
            for post in (self._normalize_post(item) for item in items)
            if post is not None
        ]
        has_more = bool(data.get("hasMore"))
        next_cursor = data.get("pageToken") if has_more else None
        if not isinstance(next_cursor, str) or not next_cursor.strip():
            next_cursor = None
            has_more = False
        else:
            next_cursor = next_cursor.strip()
            if cursor is not None and next_cursor == str(cursor).strip():
                # 上游游标没有推进：停止翻页，避免前端死循环
                next_cursor = None
                has_more = False
        return FeedPage(posts=posts, next_cursor=next_cursor, has_more=has_more)

    async def post_detail(self, post_id: str) -> dict[str, Any] | None:
        data = await self._get(ITEM_PATH, {"id": post_id})
        if data is None:
            return None
        item = data.get("item")
        if not isinstance(item, dict):
            return None
        return self._normalize_detail(data, post_id)

    async def aclose(self) -> None:
        await self._client.aclose()

    # ---- 内部：token / 签名 / 请求 -------------------------------------
    async def _get_token(self, *, force: bool = False) -> str:
        now = time.monotonic()
        async with self._token_lock:
            if not force and self._token and now < self._token_deadline:
                return self._token
            try:
                async with self._semaphore:
                    response = await self._client.get(HOST + TOKEN_PATH)
            except httpx.HTTPError as exc:
                raise UpstreamError("森空岛 token 获取失败，请稍后重试") from exc
            if response.status_code != 200:
                raise UpstreamError("森空岛 token 获取失败，请稍后重试")
            try:
                payload = response.json()
            except ValueError as exc:
                raise UpstreamError("森空岛 token 获取失败，请稍后重试") from exc
            token = ((payload or {}).get("data") or {}).get("token")
            if not isinstance(token, str) or not token:
                raise UpstreamError("森空岛 token 获取失败，请稍后重试")
            self._token = token
            self._token_deadline = now + TOKEN_TTL
            logger.debug("森空岛游客 token 已刷新")
            return token

    async def _get(self, path: str, params: dict[str, Any]) -> dict[str, Any] | None:
        token = await self._get_token()
        payload = await self._signed_get(path, params, token)
        if payload is None:
            return None
        status = payload.get("status_code")
        body = payload.get("body") or {}
        code = body.get("code")
        if status == 401 or code in SIGN_ERROR_CODES:
            logger.info("森空岛签名/token 失效，刷新后重试一次：%s", path)
            token = await self._get_token(force=True)
            payload = await self._signed_get(path, params, token)
            if payload is None:
                return None
            status = payload.get("status_code")
            body = payload.get("body") or {}
            code = body.get("code")
        if code == NOT_FOUND_CODE:
            return None
        if status != 200 or code != 0:
            logger.warning("森空岛接口失败 %s：HTTP %s code=%s", path, status, code)
            raise UpstreamError()
        data = body.get("data")
        return data if isinstance(data, dict) else None

    async def _signed_get(
        self, path: str, params: dict[str, Any], token: str
    ) -> dict[str, Any] | None:
        query = urlencode(list(params.items())) if params else ""
        url = f"{HOST}{path}" + (f"?{query}" if query else "")
        timestamp = int(time.time())
        headers = {
            "sign": sign(token, path, query, timestamp),
            "platform": "3",
            "timestamp": str(timestamp),
            "dId": "",
            "vName": "1.0.0",
            "cred": token,
        }
        try:
            async with self._semaphore:
                response = await self._client.get(url, headers=headers)
        except httpx.HTTPError as exc:
            logger.warning("森空岛请求异常 %s：%s", path, exc)
            raise UpstreamError() from exc
        try:
            body = response.json()
        except ValueError:
            body = {}
        return {"status_code": response.status_code, "body": body if isinstance(body, dict) else {}}

    # ---- 内部：归一化 ---------------------------------------------------
    @staticmethod
    def _normalize_post(entry: Any) -> dict[str, Any] | None:
        if not isinstance(entry, dict):
            return None
        item = entry.get("item")
        if not isinstance(item, dict):
            return None
        post_id = str(item.get("id") or "").strip()
        if not post_id:
            return None
        images = _images(item.get("imageList"))
        user = entry.get("user") if isinstance(entry.get("user"), dict) else {}
        return make_post(
            provider="skland",
            post_id=post_id,
            post_url=post_url(post_id),
            title=item.get("title"),
            author=user.get("nickname"),
            created_at=item.get("publishedAtTs") or item.get("createdAtTs"),
            cover=(item.get("cover") or {}).get("url") if isinstance(item.get("cover"), dict) else "",
            images=images,
            tags=_tag_names(entry.get("tags")),
            text=_caption_text(item.get("caption")),
            author_info=_author_info(user),
        )

    @staticmethod
    def _normalize_detail(data: dict[str, Any], post_id: str) -> dict[str, Any]:
        item = data.get("item") if isinstance(data.get("item"), dict) else {}
        user = data.get("user") if isinstance(data.get("user"), dict) else {}
        rts = data.get("itemRts") if isinstance(data.get("itemRts"), dict) else {}
        images = _images(item.get("imageList"))
        return make_detail(
            provider="skland",
            post_id=post_id,
            post_url=post_url(post_id),
            title=item.get("title"),
            author=user.get("nickname"),
            created_at=item.get("publishedAtTs") or item.get("createdAtTs"),
            content=make_content(text=_caption_text(item.get("caption")), images=images),
            images=images,
            stats={
                "likes": rts.get("liked"),
                "comments": rts.get("commented"),
                "views": 0,
            },
            tags=_tag_names(data.get("tags")),
            author_info=_author_info(user),
        )


def _author_info(user: dict[str, Any]) -> dict[str, Any] | None:
    """作者档案：user.{id,nickname,avatar,profile}（森空岛没有认证标签与等级字段）。"""

    return make_author_info(
        uid=user.get("id"),
        nickname=user.get("nickname"),
        avatar=user.get("avatar"),
        introduce=user.get("profile"),
    )


def _validate_page_token(cursor: str | None) -> None:
    """森空岛 pageToken：非空且不含空白/控制字符的文本（空/None 视为首页）。"""

    if cursor is None:
        return
    token = str(cursor).strip()
    if not token:
        return
    if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in token):
        raise InvalidCursorError("翻页游标无效")


def _tag_names(raw: Any) -> list[str]:
    """条目 / 详情顶层的 tags[]（对象，取 name）→ 契约的 tags[]。"""

    if not isinstance(raw, list):
        return []
    return [
        entry["name"]
        for entry in raw
        if isinstance(entry, dict) and isinstance(entry.get("name"), str)
    ]


def _caption_text(raw: Any) -> str:
    """item.caption 是富文本块数组（[{"kind":"text","text":{"text":"..."}}…]），拼成纯文本。"""

    if isinstance(raw, str):
        return raw.strip()
    if not isinstance(raw, list):
        return ""
    parts: list[str] = []
    for block in raw:
        if isinstance(block, str):
            parts.append(block)
            continue
        if not isinstance(block, dict):
            continue
        node = block.get("text")
        if isinstance(node, str):
            parts.append(node)
        elif isinstance(node, dict) and isinstance(node.get("text"), str):
            parts.append(node["text"])
    return "".join(parts).strip()


def _images(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    return clean_images(
        [
            make_image(
                entry.get("url") if isinstance(entry, dict) else None,
                entry.get("width") if isinstance(entry, dict) else None,
                entry.get("height") if isinstance(entry, dict) else None,
            )
            for entry in raw
        ]
    )
