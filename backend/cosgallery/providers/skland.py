"""森空岛（skland）数据源：游客 token + HMAC-SHA256/MD5 签名。

配方（附录 C，已实测）：
1. GET https://zonai.skland.com/web/v1/auth/refresh → data.token（游客 token）
2. 每次请求签名：
   sign = md5(hex(hmac_sha256(token, path + query + ts + body)))
   body = {"platform":"3","timestamp":"<ts>","dId":"","vName":"1.0.0"}（紧凑 JSON）
   headers: sign / platform / timestamp / dId / vName / cred
   **query 不含问号**，且必须与真实发送的查询串逐字节一致。
3. 列表 GET /web/v2/home/index（pageSize<=10，pageToken 游标）
4. 详情 GET /web/v2/item?id=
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

HOST: Final[str] = "https://zonai.skland.com"
TOKEN_PATH: Final[str] = "/web/v1/auth/refresh"
FEED_PATH: Final[str] = "/web/v2/home/index"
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

#: 游戏 -> (gameId, cateId=COS 分类)
_GAME_ARGS: Final[dict[str, tuple[int, int]]] = {
    "明日方舟": (1, 32),
    "终末地": (3, 33),
}

_HOT = SourceSpec("hot", "热门")
_LATEST = SourceSpec("latest", "最新")

_GAMES: Final[tuple[GameSpec, ...]] = (
    GameSpec(
        id="明日方舟",
        name="明日方舟",
        aliases=("方舟", "Arknights", "明日方舟：罗德岛"),
        sources=(_HOT, _LATEST),
    ),
    GameSpec(
        id="终末地",
        name="终末地",
        aliases=("明日方舟：终末地", "明日方舟终末地", "Endfield", "终末地工业"),
        sources=(_HOT, _LATEST),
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
    ) -> FeedPage:
        game_id, cate_id = _GAME_ARGS[game.name]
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
            content=make_content(images=images),
            images=images,
            stats={
                "likes": rts.get("liked"),
                "comments": rts.get("commented"),
                "views": 0,
            },
        )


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
