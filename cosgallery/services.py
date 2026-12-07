"""业务服务：feed 缓存、图片缓存代理、下载任务、定时调度、应用上下文。"""

from __future__ import annotations

import asyncio
import logging
import random
import time
import uuid
from collections import OrderedDict
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Final, Mapping

from .client import (
    CHUNK_SIZE,
    IMAGE_STREAM_ERROR,
    HoyoClient,
    ImageStream,
    PostPage,
    UpstreamError,
)
from .config import Settings
from .constants import GameInfo, resolve_game
from .db import Database
from .utils import (
    image_extension,
    iso_now,
    normalize_cursor,
    optional_count,
    quote_path,
    safe_component,
    url_key,
)

logger = logging.getLogger(__name__)

FEED_CACHE_LIMIT: Final[int] = 200
#: 单帖详情缓存条目上限
POST_CACHE_LIMIT: Final[int] = 256
TASK_HISTORY_LIMIT: Final[int] = 20
SCHEDULER_INTERVAL: Final[float] = 25.0
#: 下载列表模式跨页抓取的安全上限（页 / 图片张数）
MAX_DOWNLOAD_PAGES: Final[int] = 10
MAX_DOWNLOAD_IMAGES: Final[int] = 1000
DEFAULT_GAME_LABEL: Final[str] = "其他"
DEFAULT_KIND_LABEL: Final[str] = "单图"


@dataclass(slots=True)
class FeedSnapshot:
    """一次 feed 查询结果（单页）。"""

    posts: list[dict[str, Any]]
    fetched_at: str
    cached: bool
    cursor: str | None = None
    next_cursor: str | None = None
    has_more: bool = False


@dataclass(slots=True)
class _CacheEntry:
    expires_at: float
    fetched_at: str
    posts: list[dict[str, Any]]
    next_cursor: str | None = None
    has_more: bool = False


def flatten_images(posts: list[dict[str, Any]], limit: int | None = None) -> list[dict[str, Any]]:
    """把帖子列表按顺序展开为图片列表（按 URL 去重，可选截断）。"""

    seen: set[str] = set()
    images: list[dict[str, Any]] = []
    for post in posts:
        urls = post.get("images") or []
        for url in urls:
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
                    "created_at": post.get("created_at", 0),
                }
            )
            if limit is not None and len(images) >= limit:
                return images
    return images


class FeedService:
    """按 (game, kind, keyword, cursor) 缓存整页 posts + 游标，响应时再截取图片数。"""

    def __init__(self, settings: Settings, client: HoyoClient) -> None:
        self._settings = settings
        self._client = client
        self._cache: "OrderedDict[tuple[str, str, str, str | None], _CacheEntry]" = OrderedDict()
        self._lock = asyncio.Lock()

    def set_settings(self, settings: Settings) -> None:
        self._settings = settings

    @property
    def size(self) -> int:
        return len(self._cache)

    async def get(
        self,
        game: GameInfo,
        kind: str,
        keyword: str = "",
        *,
        cursor: str | None = None,
        refresh: bool = False,
    ) -> FeedSnapshot:
        """取一页 feed：cursor 省略 = 第一页；命中缓存则复用整页 posts 与游标。"""

        normalized = normalize_cursor(cursor)
        key = (game.name, kind, keyword, normalized)
        ttl = float(self._settings.cache_ttl)
        if not refresh and ttl > 0:
            async with self._lock:
                entry = self._cache.get(key)
                if entry is not None and entry.expires_at > time.monotonic():
                    self._cache.move_to_end(key)
                    return FeedSnapshot(
                        posts=list(entry.posts),
                        fetched_at=entry.fetched_at,
                        cached=True,
                        cursor=normalized,
                        next_cursor=entry.next_cursor,
                        has_more=entry.has_more,
                    )
                if entry is not None:
                    self._cache.pop(key, None)

        page = await self._client.fetch_posts(game, kind, keyword, cursor=normalized)
        if isinstance(page, list):  # 兼容返回列表的旧实现/测试替身
            page = PostPage(posts=page)
        posts = page.posts
        fetched_at = iso_now()
        if ttl > 0:
            async with self._lock:
                self._cache[key] = _CacheEntry(
                    expires_at=time.monotonic() + ttl,
                    fetched_at=fetched_at,
                    posts=posts,
                    next_cursor=page.next_cursor,
                    has_more=page.has_more,
                )
                self._cache.move_to_end(key)
                while len(self._cache) > FEED_CACHE_LIMIT:
                    self._cache.popitem(last=False)
        return FeedSnapshot(
            posts=list(posts),
            fetched_at=fetched_at,
            cached=False,
            cursor=normalized,
            next_cursor=page.next_cursor,
            has_more=page.has_more,
        )

    async def collect_images(
        self,
        game: GameInfo,
        kind: str,
        keyword: str = "",
        *,
        limit: int | None = None,
    ) -> tuple[list[dict[str, Any]], int, bool]:
        """下载列表模式：跨页收集图片（按 URL 全局去重）。

        - limit 省略/None：一直翻到上游 is_last=true（或安全上限）；
        - limit=N：跨页累计到 N 张（N 不超过 MAX_DOWNLOAD_IMAGES）。
        返回 (images, pages, capped)：capped=True 表示因安全上限提前停止。
        """

        target = None if limit is None else max(1, min(int(limit), MAX_DOWNLOAD_IMAGES))
        images: list[dict[str, Any]] = []
        seen: set[str] = set()
        cursor: str | None = None
        pages = 0
        capped = False
        while True:
            snapshot = await self.get(game, kind, keyword, cursor=cursor)
            pages += 1
            for image in flatten_images(snapshot.posts):
                url = str(image.get("url") or "")
                if not url or url in seen:
                    continue
                seen.add(url)
                images.append(image)
                if target is not None and len(images) >= target:
                    break
            if target is not None and len(images) >= target:
                break
            if not snapshot.has_more or not snapshot.next_cursor:
                break
            if pages >= MAX_DOWNLOAD_PAGES or len(images) >= MAX_DOWNLOAD_IMAGES:
                capped = True
                logger.warning(
                    "下载跨页到达安全上限：%d 页 / %d 张（来源 %s/%s）",
                    pages,
                    len(images),
                    game.name,
                    kind,
                )
                break
            cursor = snapshot.next_cursor
        logger.info(
            "下载跨页收集完成：%s/%s 共 %d 页 %d 张%s",
            game.name,
            kind,
            pages,
            len(images),
            "（已到上限）" if capped else "",
        )
        return images, pages, capped

    async def clear(self) -> None:
        async with self._lock:
            self._cache.clear()


#: 单个订阅者允许积压的字节上限（超过即断开该连接，避免内存放大）
MAX_SUBSCRIBER_BUFFER: Final[int] = 32 * 1024 * 1024


class PostDetailService:
    """单帖详情：按 post_id 的 TTL 缓存（与 feed 缓存相互独立）。"""

    def __init__(self, settings: Settings, client: HoyoClient) -> None:
        self._settings = settings
        self._client = client
        self._cache: "OrderedDict[str, tuple[float, dict[str, Any]]]" = OrderedDict()
        self._lock = asyncio.Lock()

    def set_settings(self, settings: Settings) -> None:
        self._settings = settings

    @property
    def size(self) -> int:
        return len(self._cache)

    async def get(
        self, post_id: str, *, refresh: bool = False
    ) -> tuple[dict[str, Any] | None, bool]:
        """返回 (详情, 是否命中缓存)；帖子不存在时详情为 None。"""

        key = str(post_id or "").strip()
        ttl = float(self._settings.cache_ttl)
        if not refresh and ttl > 0:
            async with self._lock:
                entry = self._cache.get(key)
                if entry is not None and entry[0] > time.monotonic():
                    self._cache.move_to_end(key)
                    return dict(entry[1]), True
                if entry is not None:
                    self._cache.pop(key, None)

        detail = await self._client.fetch_post_detail(key)
        if detail is None:
            return None, False
        if ttl > 0:
            async with self._lock:
                self._cache[key] = (time.monotonic() + ttl, detail)
                self._cache.move_to_end(key)
                while len(self._cache) > POST_CACHE_LIMIT:
                    self._cache.popitem(last=False)
        return dict(detail), False

    async def clear(self) -> None:
        async with self._lock:
            self._cache.clear()


class _Subscriber:
    """代理流的一个订阅者：从共享会话接收字节块。"""

    __slots__ = ("_queue", "_buffered", "_error", "_closed")

    def __init__(self) -> None:
        self._queue: "asyncio.Queue[bytes | None]" = asyncio.Queue()
        self._buffered = 0
        self._error: Exception | None = None
        self._closed = False

    @property
    def buffered(self) -> int:
        return self._buffered

    @property
    def closed(self) -> bool:
        return self._closed

    def push(self, chunk: bytes) -> None:
        if self._closed:
            return
        self._queue.put_nowait(chunk)
        self._buffered += len(chunk)

    def finish(self, error: Exception | None = None) -> None:
        if self._closed:
            return
        self._closed = True
        if error is not None:
            self._error = error
        self._queue.put_nowait(None)

    async def __aiter__(self) -> AsyncIterator[bytes]:
        while True:
            item = await self._queue.get()
            if item is None:
                if self._error is not None:
                    raise self._error
                return
            self._buffered -= len(item)
            yield item


class _ImageSession:
    """一次进行中的上游图片流 + 多个并发订阅者（同一 URL 的进行中单飞）。"""

    def __init__(self, owner: "ImageService", client: HoyoClient, url: str) -> None:
        self.url = url
        self._owner = owner
        self._client = client
        self._subscribers: set[_Subscriber] = set()
        self._task: "asyncio.Task[None] | None" = None
        self._content_type = "image/jpeg"
        self._content_length: int | None = None
        self._error: Exception | None = None
        self._headers_ready = asyncio.Event()
        self._finished = False

    # ---- 元信息 ---------------------------------------------------------
    @property
    def content_type(self) -> str:
        return self._content_type

    @property
    def content_length(self) -> int | None:
        return self._content_length

    @property
    def subscriber_count(self) -> int:
        return len(self._subscribers)

    # ---- 生命周期 -------------------------------------------------------
    def start(self) -> None:
        self._task = asyncio.create_task(self._pump(), name="cosgallery-image-stream")

    def subscribe(self) -> _Subscriber:
        subscriber = _Subscriber()
        self._subscribers.add(subscriber)
        return subscriber

    def detach(self, subscriber: _Subscriber) -> None:
        self._subscribers.discard(subscriber)
        if not self._subscribers and not self._finished:
            # 已无人观看：提前结束上游流，避免空转占用连接
            if self._task is not None and not self._task.done():
                self._task.cancel()

    async def wait_headers(self) -> None:
        """等待上游响应头（或失败）；失败时抛 UpstreamError。"""

        await self._headers_ready.wait()
        if self._error is not None:
            raise self._error

    # ---- 内部 -----------------------------------------------------------
    def _broadcast(self, chunk: bytes) -> None:
        for subscriber in list(self._subscribers):
            if subscriber.closed:
                self._subscribers.discard(subscriber)
                continue
            subscriber.push(chunk)
            if subscriber.buffered > MAX_SUBSCRIBER_BUFFER:
                logger.warning("图片订阅者积压过多，断开该连接：%s", self.url)
                self._subscribers.discard(subscriber)
                subscriber.finish(UpstreamError(IMAGE_STREAM_ERROR))

    def _finish(self, error: Exception | None) -> None:
        if self._finished:
            return
        self._finished = True
        for subscriber in list(self._subscribers):
            subscriber.finish(error)
        self._subscribers.clear()
        self._headers_ready.set()
        self._owner._forget(self)

    async def _pump(self) -> None:
        stream: ImageStream | None = None
        error: Exception | None = None
        try:
            stream = await self._client.open_image(self.url)
            self._content_type = stream.content_type
            self._content_length = stream.content_length
            self._headers_ready.set()
            async for chunk in stream.iter_bytes(CHUNK_SIZE):
                if not chunk:
                    continue
                self._broadcast(chunk)
                if not self._subscribers:
                    break
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # 上游中途失败：订阅者收到错误后断开
            self._error = exc
            error = exc
            logger.warning("图片上游流中断 %s：%s", self.url, exc)
        finally:
            self._finish(error)
            if stream is not None:
                asyncio.create_task(_close_stream(stream))


async def _close_stream(stream: ImageStream) -> None:
    try:
        await stream.aclose()
    except Exception:  # pragma: no cover - 关闭失败无需处理
        logger.debug("关闭图片上游流失败", exc_info=True)


class ProxyStream:
    """一条正在进行中的图片流（可能与其他并发请求共享同一上游连接）。"""

    __slots__ = ("_session", "_subscriber", "_closed")

    def __init__(self, session: _ImageSession, subscriber: _Subscriber) -> None:
        self._session = session
        self._subscriber = subscriber
        self._closed = False

    @property
    def content_type(self) -> str:
        return self._session.content_type

    @property
    def content_length(self) -> int | None:
        return self._session.content_length

    def iter_bytes(self) -> AsyncIterator[bytes]:
        return self._subscriber.__aiter__()

    async def aclose(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._session.detach(self._subscriber)


class ImageService:
    """图片流式透传（v2）：绝不写磁盘、不做图片缓存。

    同一 URL 的并发请求共用一条进行中的上游流（单飞广播），
    所有订阅者读完后关闭上游连接；全程不产生任何文件。
    """

    def __init__(self, settings: Settings, client: HoyoClient) -> None:
        self._settings = settings
        self._client = client
        self._sessions: dict[str, _ImageSession] = {}

    def set_settings(self, settings: Settings) -> None:
        self._settings = settings

    @property
    def inflight(self) -> int:
        """当前进行中的 URL 数量（仅供观测/测试）。"""

        return len(self._sessions)

    def _forget(self, session: _ImageSession) -> None:
        current = self._sessions.get(session.url)
        if current is session:
            self._sessions.pop(session.url, None)

    async def open(self, url: str) -> ProxyStream:
        """订阅一条图片流；上游失败抛 UpstreamError。调用方负责 stream.aclose()。"""

        session = self._sessions.get(url)
        if session is None:
            session = _ImageSession(self, self._client, url)
            self._sessions[url] = session
            session.start()
        subscriber = session.subscribe()
        try:
            await session.wait_headers()
        except BaseException:
            session.detach(subscriber)
            raise
        return ProxyStream(session, subscriber)


class DownloadManager:
    """下载任务队列：全局串行执行，任务状态保存在内存（最近 20 条）。"""

    def __init__(self, settings: Settings, client: HoyoClient, db: Database) -> None:
        self._settings = settings
        self._client = client
        self._db = db
        self._tasks: "OrderedDict[str, dict[str, Any]]" = OrderedDict()
        self._pending: dict[str, list[dict[str, Any]]] = {}
        self._queue: "asyncio.Queue[str]" = asyncio.Queue()
        self._worker: "asyncio.Task[None] | None" = None

    def set_settings(self, settings: Settings) -> None:
        self._settings = settings

    # ---- 生命周期 -------------------------------------------------------
    def start(self) -> None:
        if self._worker is None or self._worker.done():
            self._worker = asyncio.create_task(self._worker_loop(), name="cosgallery-downloads")

    async def stop(self) -> None:
        if self._worker is not None:
            self._worker.cancel()
            try:
                await self._worker
            except asyncio.CancelledError:
                pass
            except Exception:  # pragma: no cover
                logger.debug("下载 worker 退出异常", exc_info=True)
            self._worker = None

    # ---- 任务创建 -------------------------------------------------------
    def download_path(self, game: str | None, kind: str | None, url: str) -> Path:
        folder = (
            self._settings.download_root
            / safe_component(game, DEFAULT_GAME_LABEL)
            / safe_component(kind, DEFAULT_KIND_LABEL)
        )
        return folder / f"{url_key(url)}{image_extension(url)}"

    async def enqueue(
        self,
        *,
        game: str,
        kind: str,
        images: list[dict[str, Any]],
        note: str | None = None,
    ) -> dict[str, Any]:
        task_id = uuid.uuid4().hex
        task: dict[str, Any] = {
            "id": task_id,
            "game": game,
            "kind": kind,
            "count": len(images),
            "status": "queued",
            "total": len(images),
            "done": 0,
            "failed": 0,
            "created_at": iso_now(),
            "finished_at": None,
            "error": note,
        }
        if note:
            logger.warning("下载任务 %s 备注：%s", task_id, note)
        self._tasks[task_id] = task
        self._pending[task_id] = images
        self._trim()
        self._queue.put_nowait(task_id)
        logger.info("已排队下载任务 %s：%s/%s %d 张", task_id, game, kind, len(images))
        return dict(task)

    def _trim(self) -> None:
        while len(self._tasks) > TASK_HISTORY_LIMIT:
            removed = False
            for key, task in list(self._tasks.items()):
                if task["status"] in {"done", "error"}:
                    self._tasks.pop(key, None)
                    self._pending.pop(key, None)
                    removed = True
                    break
            if not removed:
                break

    def get(self, task_id: str) -> dict[str, Any] | None:
        task = self._tasks.get(task_id)
        return dict(task) if task is not None else None

    def list(self) -> list[dict[str, Any]]:
        return [dict(task) for task in reversed(self._tasks.values())]

    # ---- 执行 -----------------------------------------------------------
    async def _worker_loop(self) -> None:
        while True:
            task_id = await self._queue.get()
            try:
                await self._execute(task_id)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # pragma: no cover - 兜底
                logger.exception("下载任务 %s 执行异常：%s", task_id, exc)
                task = self._tasks.get(task_id)
                if task is not None:
                    task["status"] = "error"
                    task["error"] = "下载任务执行失败"
                    task["finished_at"] = iso_now()
            finally:
                self._queue.task_done()

    async def _execute(self, task_id: str) -> None:
        task = self._tasks.get(task_id)
        images = self._pending.pop(task_id, None)
        if task is None or images is None:
            logger.debug("下载任务 %s 已过期，跳过", task_id)
            return
        task["status"] = "running"
        game = task["game"] or DEFAULT_GAME_LABEL
        kind = task["kind"] or DEFAULT_KIND_LABEL
        try:
            for image in images:
                url = image["url"]
                try:
                    dest = self.download_path(game, kind, url)
                    existing = dest.is_file() and dest.stat().st_size > 0
                    if existing:
                        path = dest
                    else:
                        path, _content_type = await self._client.download_image(url, dest)
                    size = path.stat().st_size
                    rel_path = path.relative_to(self._settings.download_root).as_posix()
                    await self._db.add_download(
                        {
                            "image_url": url,
                            "post_id": image.get("post_id") or None,
                            "game": game,
                            "kind": kind,
                            "filename": path.name,
                            "rel_path": rel_path,
                            "size": size,
                            "created_at": iso_now(),
                            "title": image.get("title") or None,
                            "author": image.get("author") or None,
                        }
                    )
                    task["done"] += 1
                except (UpstreamError, OSError, ValueError) as exc:
                    task["failed"] += 1
                    logger.warning("下载失败 %s：%s", url, exc)
        finally:
            task["status"] = "done"
            task["finished_at"] = iso_now()
            if task["failed"] and task["done"] == 0:
                task["status"] = "error"
                task["error"] = "全部图片下载失败"
            logger.info(
                "下载任务 %s 结束：成功 %d / 失败 %d", task_id, task["done"], task["failed"]
            )


class SchedulerService:
    """asyncio 后台循环定时抓取（每 25 秒检查一次 HH:MM）。"""

    def __init__(
        self,
        settings: Settings,
        client: HoyoClient,
        db: Database,
        feed: FeedService,
        downloads: DownloadManager,
    ) -> None:
        self._settings = settings
        self._client = client
        self._db = db
        self._feed = feed
        self._downloads = downloads
        self._schedules: dict[int, dict[str, Any]] = {}
        self._fired: set[tuple[int, str]] = set()
        self._loop_task: "asyncio.Task[None] | None" = None

    def set_settings(self, settings: Settings) -> None:
        self._settings = settings

    @property
    def entries(self) -> list[dict[str, Any]]:
        return list(self._schedules.values())

    async def start(self) -> None:
        await self.refresh()
        if self._loop_task is None or self._loop_task.done():
            self._loop_task = asyncio.create_task(self._loop(), name="cosgallery-scheduler")
        logger.info("定时调度已启动，加载 %d 个启用任务", len(self._schedules))

    async def stop(self) -> None:
        if self._loop_task is not None:
            self._loop_task.cancel()
            try:
                await self._loop_task
            except asyncio.CancelledError:
                pass
            except Exception:  # pragma: no cover
                logger.debug("调度循环退出异常", exc_info=True)
            self._loop_task = None

    async def refresh(self) -> None:
        rows = await self._db.list_schedules(enabled_only=True)
        self._schedules = {int(row["id"]): row for row in rows}

    async def _loop(self) -> None:
        while True:
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:  # pragma: no cover - 循环不因单次失败退出
                logger.exception("定时调度检查失败")
            await asyncio.sleep(SCHEDULER_INTERVAL)

    async def tick(self, now: datetime | None = None) -> list[int]:
        """检查到点的任务，返回本次触发的任务 id 列表。"""

        moment = now or datetime.now().astimezone()
        current_time = moment.strftime("%H:%M")
        stamp = moment.strftime("%Y-%m-%d %H:%M")
        fired: list[int] = []
        for schedule in list(self._schedules.values()):
            if not schedule.get("enabled"):
                continue
            if schedule.get("time") != current_time:
                continue
            schedule_id = int(schedule["id"])
            key = (schedule_id, stamp)
            if key in self._fired:
                continue
            if _same_minute(schedule.get("last_run"), moment):
                continue
            self._fired.add(key)
            fired.append(schedule_id)
            asyncio.create_task(self._run(schedule), name=f"cosgallery-schedule-{schedule_id}")
        self._prune_fired(stamp)
        return fired

    async def _run(self, schedule: Mapping[str, Any]) -> None:
        schedule_id = int(schedule["id"])
        status = "ok"
        try:
            game = resolve_game(str(schedule.get("game") or ""))
            if game is None:
                raise UpstreamError(f"未知游戏：{schedule.get('game')}")
            kind = str(schedule.get("kind") or "")
            snapshot = await self._feed.get(game, kind, "", refresh=True)
            # count 省略或 0 = 全部图片（不设上限）
            count = optional_count(schedule.get("count"))
            images = flatten_images(snapshot.posts, count)
            if not images:
                raise UpstreamError("没有找到相关图片")
            if schedule.get("download"):
                await self._downloads.enqueue(game=game.name, kind=kind, images=images)
            logger.info("定时任务 %s 完成：%s/%s %d 张", schedule_id, game.name, kind, len(images))
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            status = "error"
            logger.warning("定时任务 %s 执行失败：%s", schedule_id, exc)
        last_run = iso_now()
        try:
            await self._db.set_schedule_result(schedule_id, last_run, status)
        except Exception:  # pragma: no cover
            logger.exception("写入定时任务状态失败：%s", schedule_id)
        entry = self._schedules.get(schedule_id)
        if entry is not None:
            entry["last_run"] = last_run
            entry["last_status"] = status

    def _prune_fired(self, stamp: str) -> None:
        if len(self._fired) > 500:
            today = stamp[:10]
            self._fired = {item for item in self._fired if item[1].startswith(today)}


def _same_minute(last_run: Any, moment: datetime) -> bool:
    if not isinstance(last_run, str) or not last_run:
        return False
    try:
        parsed = datetime.fromisoformat(last_run)
    except ValueError:
        return False
    return parsed.strftime("%Y-%m-%d %H:%M") == moment.strftime("%Y-%m-%d %H:%M")


class AppContext:
    """应用级依赖容器：配置 + 数据库 + 上游客户端 + 各服务。"""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.started_at = time.monotonic()
        self.db = Database(settings.db_path)
        self.client = HoyoClient(settings)
        self.feed = FeedService(settings, self.client)
        self.posts = PostDetailService(settings, self.client)
        self.images = ImageService(settings, self.client)
        self.downloads = DownloadManager(settings, self.client, self.db)
        self.scheduler = SchedulerService(settings, self.client, self.db, self.feed, self.downloads)
        self._ready = False
        self._ready_lock = asyncio.Lock()

    @property
    def ready(self) -> bool:
        return self._ready

    async def startup(self) -> None:
        """建目录/配置/表并启动后台任务（幂等）。"""

        if self._ready:
            return
        async with self._ready_lock:
            if self._ready:
                return
            self.settings.ensure_dirs()
            if not self.settings.config_path.exists():
                self.settings.save()
                logger.info("已生成默认配置：%s", self.settings.config_path)
            await self.db.init()
            self.downloads.start()
            await self.scheduler.start()
            self._ready = True
            logger.info(
                "服务就绪：data=%s download=%s proxy=%s image_mode=%s",
                self.settings.data_dir,
                self.settings.download_root,
                self.settings.proxy or "(直连)",
                self.settings.image_mode,
            )

    async def ensure_ready(self) -> None:
        """请求级兜底初始化：未跑过 lifespan 时也能正常工作。"""

        if not self._ready:
            await self.startup()

    async def start(self) -> None:
        await self.startup()

    async def stop(self) -> None:
        if not self._ready:
            await self.client.aclose()
            return
        await self.scheduler.stop()
        await self.downloads.stop()
        await self.client.aclose()
        self._ready = False
        logger.info("服务已停止")

    async def apply_config(self, patch: Mapping[str, Any]) -> Settings:
        """应用并持久化部分配置，热更新 httpx 客户端与各服务。"""

        new_settings = self.settings.patched(patch)
        new_settings.ensure_dirs()
        new_settings.save()
        await self.client.reconfigure(new_settings)
        self.settings = new_settings
        self.feed.set_settings(new_settings)
        self.posts.set_settings(new_settings)
        self.images.set_settings(new_settings)
        self.downloads.set_settings(new_settings)
        self.scheduler.set_settings(new_settings)
        logger.info("配置已热更新：%s", {key: new_settings.to_persist_dict()[key] for key in patch})
        return new_settings


def task_url(rel_path: str) -> str:
    """下载记录 -> /media URL（中文路径已编码）。"""

    return "/media/" + quote_path(rel_path)
