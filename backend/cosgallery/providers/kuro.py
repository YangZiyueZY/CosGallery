"""库街区（kuro / 鸣潮）数据源：随机 devCode 游客态，无需登录。

配方（附录 D，已实测）：
- header 名必须驼峰 devCode，且与 distinct_id 同为客户端自生成 32 位随机串；
- token 可为空串，source=h5，version=4.0.0；
- 列表 POST /forum/list 表单 gameId/forumId/searchType/pageIndex/pageSize；
  searchType=3 最新，=1 推荐（热门）；
- 详情 POST /forum/getPostDetail 表单 postId/isOnlyPublisher/showOrderType；
- 图片：列表 imgContent[]，详情 postContent[] 里 contentType==2 的条目。
"""

from __future__ import annotations

import asyncio
import logging
import random
import string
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
    make_detail,
    make_image,
    make_post,
)

logger = logging.getLogger(__name__)

HOST: Final[str] = "https://api.kurobbs.com"
LIST_PATH: Final[str] = "/forum/list"
DETAIL_PATH: Final[str] = "/forum/getPostDetail"

#: 上游单页条数（最新流实测 10~20 均可）
PAGE_SIZE: Final[int] = 20

#: 来源 -> 上游 searchType（实测 3=最新、1=推荐）
SEARCH_TYPES: Final[dict[str, int]] = {"hot": 1, "latest": 3}

#: 需要换 devCode 重试的上游错误码（token 失效 / 服务器外部错误）
RETRY_CODES: Final[frozenset[int]] = frozenset({102, 220})

#: 详情接口「帖子不存在」的错误码（上游统一返回参数错误）
NOT_FOUND_CODES: Final[frozenset[int]] = frozenset({10000})

#: 游戏 -> (gameId, forumId)
_GAME_ARGS: Final[dict[str, tuple[int, int]]] = {"鸣潮": (3, 17)}

_HOT = SourceSpec("hot", "热门")
_LATEST = SourceSpec("latest", "最新")

_GAMES: Final[tuple[GameSpec, ...]] = (
    GameSpec(
        id="鸣潮",
        name="鸣潮",
        aliases=("Wuthering Waves", "鸣", "mc"),
        sources=(_HOT, _LATEST),
    ),
)


def post_url(post_id: str) -> str:
    pid = str(post_id or "").strip()
    return f"https://www.kurobbs.com/mc/post/{pid}" if pid else ""


def _random_dev_code() -> str:
    alphabet = string.ascii_letters + string.digits
    return "".join(random.choices(alphabet, k=32))


class KuroProvider:
    """库街区（鸣潮）数据源。"""

    id: str = "kuro"
    name: str = "库街区"
    image_hosts, image_suffixes = IMAGE_WHITELIST["kuro"]

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._dev_code = _random_dev_code()
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(float(settings.timeout)),
            headers=self._headers(),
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
        game_id, forum_id = _GAME_ARGS[game.name]
        try:
            page_index = max(1, int(cursor)) if cursor else 1
        except (TypeError, ValueError) as exc:
            raise UpstreamError("翻页游标无效") from exc
        form = {
            "gameId": game_id,
            "forumId": forum_id,
            "searchType": SEARCH_TYPES[source],
            "pageIndex": page_index,
            "pageSize": PAGE_SIZE,
        }
        data = await self._post(LIST_PATH, form)
        if data is None:
            raise UpstreamError("库街区列表接口返回异常")
        items = data.get("postList") if isinstance(data.get("postList"), list) else []
        posts = [
            post for post in (self._normalize_post(item) for item in items) if post is not None
        ]
        has_next = str(data.get("hasNext") or "0") not in {"0", "false", "False", ""}
        next_cursor = str(page_index + 1) if has_next else None
        return FeedPage(posts=posts, next_cursor=next_cursor, has_more=bool(next_cursor))

    async def post_detail(self, post_id: str) -> dict[str, Any] | None:
        form = {"postId": post_id, "isOnlyPublisher": 0, "showOrderType": 2}
        data = await self._post(DETAIL_PATH, form, allow_not_found=True)
        if data is None:
            return None
        detail = data.get("postDetail")
        if not isinstance(detail, dict):
            return None
        return self._normalize_detail(detail, post_id)

    async def aclose(self) -> None:
        await self._client.aclose()

    # ---- 内部 -----------------------------------------------------------
    def _headers(self) -> dict[str, str]:
        return {
            "devCode": self._dev_code,
            "distinct_id": self._dev_code,
            "source": "h5",
            "version": "4.0.0",
            "token": "",
            "channelId": "10",
            "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
            "Origin": "https://www.kurobbs.com",
            "Referer": "https://www.kurobbs.com/",
            "User-Agent": DEFAULT_USER_AGENT,
        }

    async def _post(
        self,
        path: str,
        form: dict[str, Any],
        *,
        allow_not_found: bool = False,
    ) -> dict[str, Any] | None:
        payload = await self._send(path, form)
        if payload is None:
            return None
        status, body = payload
        code = body.get("code")
        if status in {401, 403} or code in RETRY_CODES:
            # 设备串失效：换一个新 devCode 重试一次
            logger.info("库街区请求被拒（HTTP %s code=%s），换 devCode 重试一次", status, code)
            self._dev_code = _random_dev_code()
            self._client.headers = self._headers()
            payload = await self._send(path, form)
            if payload is None:
                return None
            status, body = payload
            code = body.get("code")
        if allow_not_found and code in NOT_FOUND_CODES:
            return None
        if status != 200 or code != 200:
            logger.warning("库街区接口失败 %s：HTTP %s code=%s", path, status, code)
            raise UpstreamError()
        data = body.get("data")
        return data if isinstance(data, dict) else None

    async def _send(
        self, path: str, form: dict[str, Any]
    ) -> tuple[int, dict[str, Any]] | None:
        try:
            async with self._semaphore:
                response = await self._client.post(HOST + path, data=form)
        except httpx.HTTPError as exc:
            logger.warning("库街区请求异常 %s：%s", path, exc)
            raise UpstreamError() from exc
        try:
            body = response.json()
        except ValueError:
            body = {}
        return response.status_code, body if isinstance(body, dict) else {}

    # ---- 归一化 ---------------------------------------------------------
    @staticmethod
    def _normalize_post(item: Any) -> dict[str, Any] | None:
        if not isinstance(item, dict):
            return None
        post_id = str(item.get("postId") or "").strip()
        if not post_id:
            return None
        images = _images(item.get("imgContent"))
        created_ms = item.get("createTimestamp")
        try:
            created_at = int(created_ms) // 1000 if created_ms is not None else 0
        except (TypeError, ValueError):
            created_at = 0
        return make_post(
            provider="kuro",
            post_id=post_id,
            post_url=post_url(post_id),
            title=item.get("postTitle"),
            author=item.get("userName"),
            created_at=created_at,
            cover=images[0]["url"] if images else "",
            images=images,
        )

    @staticmethod
    def _normalize_detail(detail: dict[str, Any], post_id: str) -> dict[str, Any]:
        raw_content = detail.get("postContent")
        content: list[dict[str, Any]] = []
        images: list[dict[str, Any]] = []
        if isinstance(raw_content, list):
            for entry in raw_content:
                if not isinstance(entry, dict):
                    continue
                try:
                    content_type = int(entry.get("contentType") or 0)
                except (TypeError, ValueError):
                    content_type = 0
                if content_type == 2:
                    image = make_image(
                        entry.get("url"), entry.get("imgWidth"), entry.get("imgHeight")
                    )
                    if image is not None:
                        images.append(image)
                        content.append(
                            {
                                "type": "image",
                                "url": image["url"],
                                "width": image["width"],
                                "height": image["height"],
                            }
                        )
                elif content_type == 1:
                    text = _text_of(entry)
                    if text:
                        content.append({"type": "text", "text": text})
        created_ms = detail.get("createTimestamp")
        try:
            created_at = int(created_ms) // 1000 if created_ms is not None else 0
        except (TypeError, ValueError):
            created_at = 0
        return make_detail(
            provider="kuro",
            post_id=post_id,
            post_url=post_url(post_id),
            title=detail.get("postTitle"),
            author=detail.get("userName"),
            created_at=created_at,
            content=content,
            images=images,
            stats={
                "likes": detail.get("likeCount"),
                "comments": detail.get("commentCount"),
                "views": detail.get("browseCount"),
            },
        )


def _text_of(entry: dict[str, Any]) -> str:
    raw = entry.get("content")
    if not isinstance(raw, str) or not raw.strip():
        children = entry.get("children")
        if isinstance(children, list):
            parts = [
                str(child.get("content") or "").strip()
                for child in children
                if isinstance(child, dict) and child.get("content")
            ]
            return "\n".join(part for part in parts if part)
        return ""
    return raw.strip()


def _images(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    return clean_images(
        [
            make_image(
                entry.get("url") if isinstance(entry, dict) else None,
                entry.get("imgWidth") if isinstance(entry, dict) else None,
                entry.get("imgHeight") if isinstance(entry, dict) else None,
            )
            for entry in raw
        ]
    )
