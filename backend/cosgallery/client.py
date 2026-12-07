"""米游社上游客户端：帖子列表获取 + 图片流式下载。"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import uuid
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

import httpx

from .constants import (
    API_BASE,
    FORUM_TO_GAME,
    GAME_ID_TO_GAME,
    POST_MISSING_RETCODES,
    RANK_TYPES,
    UPSTREAM_HEADERS,
    UPSTREAM_PAGE_SIZE,
    UPSTREAM_SEARCH_SIZE,
    GameInfo,
    post_url,
)
from .utils import iso_now

logger = logging.getLogger(__name__)

#: 流式透传分块大小
CHUNK_SIZE: Final[int] = 64 * 1024

#: 支持游标翻页的来源（通过上游 last_id 透传；榜单/精品为一次性榜单，忽略 cursor）
PAGINATED_KINDS: Final[frozenset[str]] = frozenset({"热门", "最新", "搜索"})

GENERIC_ERROR: Final[str] = "米游社请求失败，请稍后重试"
GOOD_UNAVAILABLE: Final[str] = "精品接口暂不可用"
IMAGE_ERROR: Final[str] = "图片下载失败，请稍后重试"
IMAGE_STREAM_ERROR: Final[str] = "图片拉取失败，请稍后重试"


@dataclass(slots=True)
class PostPage:
    """上游一页帖子 + 翻页游标（next_cursor 为 None 表示没有更多）。"""

    posts: list[dict[str, Any]]
    next_cursor: str | None = None
    has_more: bool = False


def _stringify_cursor(value: Any) -> str | None:
    """把上游 data.last_id 转成字符串游标（热门的 2 / 最新时间戳 / 搜索的序号）。"""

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


class UpstreamError(RuntimeError):
    """上游请求失败（映射为 502）。"""

    def __init__(self, detail: str = GENERIC_ERROR, *, status: int = 502) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status = status


class GoodUnavailableError(UpstreamError):
    """精品接口固定 404，单独区分文案。"""

    def __init__(self) -> None:
        super().__init__(GOOD_UNAVAILABLE)


class ImageStream:
    """一条已打开的上游图片流：纯字节透传，绝不落盘。

    使用方必须调用 aclose()，否则上游连接与并发信号量不会被释放。
    """

    __slots__ = ("_response", "_releases", "_closed")

    def __init__(
        self, response: httpx.Response, release: Callable[[], None] | None = None
    ) -> None:
        self._response = response
        self._releases: list[Callable[[], None]] = [release] if release is not None else []
        self._closed = False

    @property
    def response(self) -> httpx.Response:
        return self._response

    @property
    def content_type(self) -> str:
        """上游 Content-Type（缺失时回退 image/jpeg）。"""

        raw = (self._response.headers.get("content-type") or "").split(";")[0].strip()
        return raw or "image/jpeg"

    @property
    def content_length(self) -> int | None:
        # 上游压缩时不能转发原始 Content-Length（aiter_bytes 返回的是解码后字节）
        encoding = (self._response.headers.get("content-encoding") or "").strip().lower()
        if encoding and encoding != "identity":
            return None
        raw = self._response.headers.get("content-length")
        if not raw:
            return None
        try:
            value = int(raw)
        except ValueError:
            return None
        return value if value >= 0 else None

    def add_release(self, release: Callable[[], None]) -> None:
        """追加关闭回调（按后进先出顺序执行）。"""

        self._releases.append(release)

    def iter_bytes(self, chunk_size: int = CHUNK_SIZE) -> AsyncIterator[bytes]:
        return self._response.aiter_bytes(chunk_size)

    async def aclose(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            await self._response.aclose()
        except Exception:  # pragma: no cover - 关闭失败不影响调用方
            logger.debug("关闭上游图片流失败", exc_info=True)
        finally:
            for release in reversed(self._releases):
                try:
                    release()
                except Exception:  # pragma: no cover
                    logger.debug("图片流释放回调失败", exc_info=True)


class HoyoClient:
    """带连接池、代理与并发信号量的米游社客户端。"""

    def __init__(
        self,
        settings: Any,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._settings = settings
        self._transport = transport
        self._client = self._build_client()
        self._semaphore = asyncio.Semaphore(int(settings.concurrency))

    # ---- 生命周期 -------------------------------------------------------
    def _build_client(self) -> httpx.AsyncClient:
        settings = self._settings
        proxy = (settings.proxy or "").strip() or None
        return httpx.AsyncClient(
            proxy=proxy,
            timeout=httpx.Timeout(float(settings.timeout)),
            headers=UPSTREAM_HEADERS,
            follow_redirects=True,
            transport=self._transport,
        )

    async def reconfigure(
        self, settings: Any, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        """热更新代理/超时/并发：重建 httpx 客户端（旧客户端异步关闭）。"""

        old_client = self._client
        self._settings = settings
        if transport is not None:
            self._transport = transport
        self._client = self._build_client()
        self._semaphore = asyncio.Semaphore(int(settings.concurrency))
        try:
            await old_client.aclose()
        except Exception:  # pragma: no cover - 关闭失败不影响新客户端
            logger.debug("关闭旧 httpx 客户端失败", exc_info=True)
        logger.info(
            "上游客户端已更新：proxy=%s timeout=%s concurrency=%s",
            settings.proxy,
            settings.timeout,
            settings.concurrency,
        )

    async def aclose(self) -> None:
        try:
            await self._client.aclose()
        except Exception:  # pragma: no cover
            logger.debug("关闭 httpx 客户端失败", exc_info=True)

    @property
    def client(self) -> httpx.AsyncClient:
        """内部 httpx 客户端（测试可替换为 MockTransport）。"""

        return self._client

    # ---- 帖子列表 -------------------------------------------------------
    async def fetch_posts(
        self,
        game: GameInfo,
        kind: str,
        keyword: str = "",
        *,
        cursor: str | None = None,
    ) -> PostPage:
        """抓取指定游戏/来源的一页原始帖子（已归一化为 SPEC 字段）。

        cursor 仅对 热门/最新/搜索 生效：作为上游 last_id 原样透传；
        榜单（日/周/月）与精品为一次性榜单，上游 is_last=true，忽略 cursor。
        返回 PostPage（posts + next_cursor + has_more）。
        """

        paginated = kind in PAGINATED_KINDS
        last_id = str(cursor).strip() if cursor is not None else ""
        if kind == "搜索":
            path = "searchPosts"
            params: dict[str, Any] = {
                "forum_id": game.forum_id,
                "size": UPSTREAM_SEARCH_SIZE,
                "gids": game.gids,
                "keyword": keyword,
            }
        elif kind == "热门":
            path = "getForumPostList"
            params = {"forum_id": game.forum_id, "page_size": UPSTREAM_PAGE_SIZE, "is_hot": "true"}
        elif kind == "最新":
            path = "getForumPostList"
            params = {
                "forum_id": game.forum_id,
                "page_size": UPSTREAM_PAGE_SIZE,
                "sort_type": 1,
            }
        elif kind in RANK_TYPES:
            path = "getImagePostList"
            params = {
                "forum_id": game.forum_id,
                "page_size": UPSTREAM_PAGE_SIZE,
                "gids": game.gids,
                "type": RANK_TYPES[kind],
            }
        elif kind == "精品":
            path = "forumGoodPostFullList"
            params = {
                "forum_id": game.forum_id,
                "page_size": UPSTREAM_PAGE_SIZE,
                "gids": game.gids,
            }
        else:  # pragma: no cover - 路由层已校验
            raise ValueError(f"未知来源：{kind}")

        if paginated and last_id:
            params["last_id"] = last_id

        data = await self._get_data(path, params, kind=kind)
        raw_items = data.get("posts") if kind == "搜索" else data.get("list")
        if not isinstance(raw_items, list):
            logger.debug("上游返回 %s 无列表字段：keys=%s", path, list(data.keys()))
            raw_items = []
        posts = [
            post
            for post in (self._normalize_post(item, game.name) for item in raw_items)
            if post is not None
        ]

        if not paginated:
            # 榜单/精品：一次性榜单，固定一页，不能翻页
            logger.info(
                "上游 %s/%s/%s 返回 %d 条帖子（一次性榜单，忽略 cursor=%s）",
                game.name,
                kind,
                keyword or "-",
                len(posts),
                last_id or "-",
            )
            return PostPage(posts=posts)

        next_cursor = _stringify_cursor(data.get("last_id"))
        if next_cursor is not None and next_cursor == last_id:
            # 上游游标没有推进：判定为到底，避免前端/下载任务死循环
            logger.warning("上游 %s/%s 游标未推进（last_id=%s），按已到底处理", path, kind, last_id)
            next_cursor = None
        has_more = next_cursor is not None and data.get("is_last") is not True
        if not has_more:
            next_cursor = None
        logger.info(
            "上游 %s/%s/%s（cursor=%s）返回 %d 条帖子，next_cursor=%s has_more=%s",
            game.name,
            kind,
            keyword or "-",
            last_id or "-",
            len(posts),
            next_cursor,
            has_more,
        )
        return PostPage(posts=posts, next_cursor=next_cursor, has_more=has_more)

    async def fetch(
        self,
        game: GameInfo,
        kind: str,
        keyword: str = "",
        *,
        cursor: str | None = None,
        last_id: str | None = None,
    ) -> PostPage:
        """fetch_posts 的别名：cursor 与 last_id 等价（兼容上游参数命名）。"""

        return await self.fetch_posts(
            game, kind, keyword, cursor=cursor if cursor is not None else last_id
        )

    async def _get_data(
        self, path: str, params: dict[str, Any], *, kind: str = ""
    ) -> dict[str, Any]:
        url = API_BASE + path
        try:
            async with self._semaphore:
                response = await self._client.get(url, params=params)
        except httpx.HTTPError as exc:
            logger.warning("上游请求异常 %s params=%s: %s", path, params, exc)
            raise UpstreamError() from exc

        if response.status_code == 404 and kind == "精品":
            logger.warning("精品接口 404（上游已下线）：%s", url)
            raise GoodUnavailableError()
        if response.status_code != 200:
            logger.warning("上游返回 HTTP %s：%s params=%s", response.status_code, url, params)
            raise UpstreamError()

        try:
            payload = response.json()
        except ValueError as exc:
            logger.warning("上游返回非 JSON：%s", response.text[:200])
            raise UpstreamError() from exc
        if not isinstance(payload, dict):
            logger.warning("上游返回结构异常：%s", type(payload).__name__)
            raise UpstreamError()
        if payload.get("retcode") != 0:
            logger.warning("上游 retcode=%s message=%s", payload.get("retcode"), payload.get("message"))
            raise UpstreamError()
        data = payload.get("data")
        return data if isinstance(data, dict) else {}

    @staticmethod
    def _normalize_post(item: Any, game_name: str = "") -> dict[str, Any] | None:
        if not isinstance(item, dict):
            return None
        post = item.get("post")
        if not isinstance(post, dict):
            return None
        images = [
            url
            for url in (post.get("images") or [])
            if isinstance(url, str) and url.startswith(("http://", "https://"))
        ]
        cover = post.get("cover")
        created = post.get("created_at")
        user = item.get("user")
        author = ""
        if isinstance(user, dict):
            nickname = user.get("nickname")
            if isinstance(nickname, str):
                author = nickname
        post_id = str(post.get("post_id") or "")
        return {
            "post_id": post_id,
            "post_url": post_url(game_name, post_id),
            "title": str(post.get("subject") or ""),
            "author": author,
            "created_at": int(created) if isinstance(created, (int, float)) else 0,
            "cover": cover if isinstance(cover, str) else "",
            "images": images,
        }

    # ---- 图片流式透传（显示用，不落盘） -------------------------------
    async def open_image(self, url: str) -> ImageStream:
        """打开上游图片流用于流式透传（64 KiB 分块，绝不写磁盘）。

        失败统一抛 UpstreamError（路由层映射为 502 中文 detail）。
        返回的 ImageStream 必须 aclose()，否则上游连接与信号量会泄漏。
        """

        await self._semaphore.acquire()
        try:
            request = self._client.build_request("GET", url)
            response = await self._client.send(request, stream=True)
            if response.status_code != 200:
                logger.warning("图片上游返回 HTTP %s：%s", response.status_code, url)
                await response.aclose()
                raise UpstreamError(IMAGE_STREAM_ERROR)
        except httpx.HTTPError as exc:
            self._semaphore.release()
            logger.warning("图片上游请求失败 %s：%s", url, exc)
            raise UpstreamError(IMAGE_STREAM_ERROR) from exc
        except BaseException:
            self._semaphore.release()
            raise
        return ImageStream(response, release=self._semaphore.release)

    # ---- 图片下载 -------------------------------------------------------
    async def download_image(self, url: str, dest: Path) -> tuple[Path, str | None]:
        """流式下载图片到 dest（.part + 原子 rename）；已存在且非空则跳过。

        返回 (目标路径, 上游 Content-Type 或 None)；失败抛 UpstreamError。
        """

        if dest.exists() and dest.stat().st_size > 0:
            return dest, None
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(f"{dest.name}.{uuid.uuid4().hex[:8]}.part")
        try:
            async with self._semaphore:
                async with self._client.stream("GET", url) as response:
                    if response.status_code != 200:
                        logger.warning("图片下载失败 HTTP %s：%s", response.status_code, url)
                        raise UpstreamError(f"{IMAGE_ERROR}（HTTP {response.status_code}）")
                    content_type = response.headers.get("content-type")
                    size = 0
                    with tmp.open("wb") as handle:
                        async for chunk in response.aiter_bytes(CHUNK_SIZE):
                            if not chunk:
                                continue
                            handle.write(chunk)
                            size += len(chunk)
            if size <= 0:
                raise UpstreamError("图片内容为空")
            os.replace(tmp, dest)
            logger.debug("图片已落盘 %s（%d 字节）", dest, size)
            return dest, content_type
        except BaseException:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:  # pragma: no cover
                logger.debug("清理临时文件失败：%s", tmp)
            raise

    # ---- 单帖详情 -------------------------------------------------------
    async def fetch_post_detail(self, post_id: str) -> dict[str, Any] | None:
        """拉取单帖完整详情；帖子不存在/已删除时返回 None。

        上游 `getPostFull` 对不存在帖子返回 retcode 1101/1102，此处映射为 `None`，
        由路由层转成 404（其它失败仍抛 UpstreamError -> 502）。
        """

        pid = str(post_id or "").strip()
        if not pid.isdigit():
            raise UpstreamError("帖子 ID 应为数字")
        url = API_BASE + "getPostFull"
        try:
            async with self._semaphore:
                response = await self._client.get(url, params={"post_id": pid, "read": 1})
        except httpx.HTTPError as exc:
            logger.warning("单帖详情请求异常 %s：%s", pid, exc)
            raise UpstreamError() from exc
        if response.status_code == 404:
            return None
        if response.status_code != 200:
            logger.warning("单帖详情上游返回 HTTP %s：%s", response.status_code, pid)
            raise UpstreamError()
        try:
            payload = response.json()
        except ValueError as exc:
            logger.warning("单帖详情返回非 JSON：%s", pid)
            raise UpstreamError() from exc
        if not isinstance(payload, dict):
            raise UpstreamError()
        retcode = payload.get("retcode")
        if retcode in POST_MISSING_RETCODES:
            logger.info("单帖详情不存在：%s（retcode=%s）", pid, retcode)
            return None
        if retcode != 0:
            logger.warning("单帖详情上游 retcode=%s：%s", retcode, pid)
            raise UpstreamError()
        outer = (payload.get("data") or {}).get("post")
        if not isinstance(outer, dict):
            return None
        return self._normalize_detail(outer, pid)

    @staticmethod
    def _normalize_detail(outer: dict[str, Any], post_id: str) -> dict[str, Any]:
        """把上游 getPostFull 的 data.post 归一化为稳定的对外结构。"""

        post = outer.get("post") if isinstance(outer.get("post"), dict) else {}
        forum = outer.get("forum") if isinstance(outer.get("forum"), dict) else {}
        user = outer.get("user") if isinstance(outer.get("user"), dict) else {}
        stat = outer.get("stat") if isinstance(outer.get("stat"), dict) else {}
        raw_topics = outer.get("topics")
        raw_images = outer.get("image_list")

        forum_id = post.get("f_forum_id") or forum.get("id") or 0
        try:
            forum_id = int(forum_id)
        except (TypeError, ValueError):
            forum_id = 0
        game = FORUM_TO_GAME.get(forum_id) or GAME_ID_TO_GAME.get(post.get("game_id")) or ""

        images = [
            url
            for url in (post.get("images") or [])
            if isinstance(url, str) and url.startswith(("http://", "https://"))
        ]

        content = ""
        raw_content = post.get("content")
        if isinstance(raw_content, str) and raw_content.strip():
            text = raw_content.strip()
            if text.startswith("{"):
                try:
                    parsed = json.loads(text)
                    if isinstance(parsed, dict):
                        content = str(parsed.get("describe") or "").strip()
                except json.JSONDecodeError:
                    content = ""
            else:
                content = text

        image_details: list[dict[str, Any]] = []
        for item in raw_images if isinstance(raw_images, list) else []:
            if not isinstance(item, dict) or not isinstance(item.get("url"), str):
                continue
            try:
                size = int(item.get("size"))
            except (TypeError, ValueError):
                size = None
            image_details.append(
                {
                    "url": item["url"],
                    "width": item.get("width"),
                    "height": item.get("height"),
                    "size": size,
                    "format": item.get("format"),
                }
            )

        topics: list[dict[str, Any]] = []
        for topic in raw_topics if isinstance(raw_topics, list) else []:
            if not isinstance(topic, dict):
                continue
            topics.append({"id": topic.get("id"), "name": topic.get("name")})

        created = post.get("created_at")
        return {
            "post_id": post_id,
            "post_url": post_url(game, post_id),
            "game": game,
            "forum_id": forum_id,
            "forum_name": forum.get("name") or "",
            "title": str(post.get("subject") or ""),
            "author": str(user.get("nickname") or ""),
            "author_uid": str(user.get("uid") or ""),
            "created_at": int(created) if isinstance(created, (int, float)) else 0,
            "content": content,
            "cover": post.get("cover") if isinstance(post.get("cover"), str) else "",
            "images": images,
            "image_details": image_details,
            "topics": topics,
            "stats": {
                "views": stat.get("view_num"),
                "likes": stat.get("like_num"),
                "replies": stat.get("reply_num"),
                "bookmarks": stat.get("bookmark_num"),
                "shares": stat.get("share_num"),
            },
            "deleted": bool(post.get("is_deleted")),
        }

    @staticmethod
    def now() -> str:
        return iso_now()
