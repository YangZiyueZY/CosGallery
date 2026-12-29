"""服务端 JSON 缓存：SQLite 持久层 + TTL / SWR / 单飞 / 降级（契约 §5）。

- 表 api_cache(cache_key, payload, status, expires_at, created_at) + expires_at 索引；
- 只缓存 JSON（帖子元数据 + 图片直链），**绝不缓存图片字节**；
- 404 空结果只缓存 90s（PostNotFoundResult 内部标记）；TTL<=0 完全不读也不写缓存；
- 过期后 stale_grace 内返回 STALE 并后台刷新，后台失败记录短期失败标记（120s），
  后续命中过期条目返回 STALE-ERROR；refresh=True 回源失败有旧值降级 STALE-ERROR；
- 同一键并发 miss 只回源一次（asyncio 单飞）。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import sqlite3
import threading
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

logger = logging.getLogger(__name__)

SCHEMA: Final[str] = """
CREATE TABLE IF NOT EXISTS api_cache (
  cache_key   TEXT PRIMARY KEY,
  payload     TEXT NOT NULL,
  status      INTEGER NOT NULL DEFAULT 200,
  expires_at  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_cache_expires ON api_cache (expires_at);
"""

LEGACY_TABLES: Final[tuple[str, ...]] = ("favorites", "downloads", "schedules")

#: 过期行保留时长（秒）：7 天后清理
PURGE_AFTER: Final[int] = 7 * 24 * 3600

#: SWR 默认宽限（秒）
DEFAULT_STALE_GRACE: Final[int] = 3600

#: 后台刷新失败标记有效期（秒）：期间命中过期条目返回 STALE-ERROR，避免每请求刷上游
REFRESH_FAILURE_MARK_TTL: Final[int] = 120

#: 404 空帖子结果缓存上限（秒）
NOT_FOUND_TTL: Final[int] = 90

#: X-Cache 取值（契约 §1）
CACHE_HIT: Final[str] = "HIT"
CACHE_MISS: Final[str] = "MISS"
CACHE_STALE: Final[str] = "STALE"
CACHE_STALE_ERROR: Final[str] = "STALE-ERROR"
CACHE_BYPASS: Final[str] = "BYPASS"


@dataclass(slots=True)
class CacheEntry:
    """一条缓存记录。"""

    payload: dict[str, Any]
    status: int
    expires_at: int
    created_at: int


@dataclass(slots=True)
class CacheResult:
    """一次缓存查询结果。"""

    payload: dict[str, Any]
    cache: str

    @property
    def cached(self) -> bool:
        return self.cache in {CACHE_HIT, CACHE_STALE, CACHE_STALE_ERROR}


class CacheStore:
    """SQLite 持久层（WAL + busy_timeout，单连接加锁，close 安全停止写入）。"""

    def __init__(self, path: Path) -> None:
        self._path = Path(path)
        self._conn: sqlite3.Connection | None = None
        self._lock = threading.RLock()
        self._closed = False
        self._pending: set[asyncio.Task[Any]] = set()

    @property
    def path(self) -> Path:
        return self._path

    async def open(self) -> None:
        with self._lock:
            if self._conn is not None:
                return
            self._closed = False
        self._path.parent.mkdir(parents=True, exist_ok=True)

        def _open() -> sqlite3.Connection:
            conn = sqlite3.connect(str(self._path), check_same_thread=False, timeout=10)
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA busy_timeout=5000")
            conn.executescript(SCHEMA)
            conn.commit()
            self._drop_legacy_tables(conn)
            return conn

        conn = await asyncio.to_thread(_open)
        with self._lock:
            if self._closed or self._conn is not None:
                conn.close()
                return
            self._conn = conn

    async def close(self) -> None:
        """先标记关闭阻止新写入，等待已派发的线程任务完成后安全关闭连接。"""

        with self._lock:
            self._closed = True
            pending = list(self._pending)
        if pending:
            with contextlib.suppress(Exception):
                await asyncio.wait_for(
                    asyncio.gather(*pending, return_exceptions=True), timeout=5.0
                )
        with self._lock:
            conn = self._conn
            self._conn = None
        if conn is not None:
            await asyncio.to_thread(self._close_conn, conn)

    @staticmethod
    def _close_conn(conn: sqlite3.Connection) -> None:
        with contextlib.suppress(sqlite3.Error):
            conn.close()

    # ---- 同步实现（必须在 _lock 内检查 _closed 并获取 conn，避免竞态）-----
    def _require_locked(self) -> sqlite3.Connection:
        if self._closed or self._conn is None:
            raise RuntimeError("缓存库已关闭")
        return self._conn

    def _get_sync(self, key: str) -> CacheEntry | None:
        with self._lock:
            conn = self._require_locked()
            row = conn.execute(
                "SELECT payload, status, expires_at, created_at FROM api_cache WHERE cache_key = ?",
                (key,),
            ).fetchone()
            if row is None:
                return None
            try:
                payload = json.loads(row[0])
            except (TypeError, json.JSONDecodeError):
                conn.execute("DELETE FROM api_cache WHERE cache_key = ?", (key,))
                conn.commit()
                logger.warning("缓存记录损坏，已删除：%s", key)
                return None
            if not isinstance(payload, dict):
                return None
            return CacheEntry(
                payload=payload,
                status=int(row[1]),
                expires_at=int(row[2]),
                created_at=int(row[3]),
            )

    def _put_sync(self, key: str, payload: dict[str, Any], status: int, ttl: int) -> None:
        now = int(time.time())
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        with self._lock:
            conn = self._require_locked()
            conn.execute(
                "INSERT OR REPLACE INTO api_cache"
                " (cache_key, payload, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
                (key, text, int(status), now + int(ttl), now),
            )
            conn.commit()

    def _purge_sync(self, before: int) -> int:
        with self._lock:
            conn = self._require_locked()
            cursor = conn.execute("DELETE FROM api_cache WHERE expires_at < ?", (before,))
            conn.commit()
            return int(cursor.rowcount or 0)

    def _count_sync(self) -> int:
        with self._lock:
            conn = self._require_locked()
            row = conn.execute("SELECT COUNT(*) FROM api_cache").fetchone()
        return int(row[0]) if row else 0

    @staticmethod
    def _drop_legacy_tables(conn: sqlite3.Connection) -> None:
        dropped: list[str] = []
        for table in LEGACY_TABLES:
            row = conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", (table,)
            ).fetchone()
            if row is not None:
                conn.execute(f"DROP TABLE IF EXISTS {table}")
                dropped.append(table)
        if dropped:
            conn.commit()
            logger.info("已删除旧版功能的数据表：%s", dropped)

    def _require(self) -> sqlite3.Connection:
        with self._lock:
            return self._require_locked()

    async def _run(self, fn: Callable[..., Any], /, *args: Any) -> Any:
        loop = asyncio.get_running_loop()
        task = loop.create_task(asyncio.to_thread(self._guarded, fn, *args))
        self._pending.add(task)
        task.add_done_callback(self._pending.discard)
        return await task

    @staticmethod
    def _guarded(fn: Callable[..., Any], *args: Any) -> Any:
        return fn(*args)

    # ---- 异步接口 -------------------------------------------------------
    async def get(self, key: str) -> CacheEntry | None:
        try:
            return await self._run(self._get_sync, key)
        except RuntimeError:
            return None

    async def put(
        self, key: str, payload: dict[str, Any], *, ttl: int, status: int = 200
    ) -> None:
        try:
            await self._run(self._put_sync, key, payload, status, ttl)
        except RuntimeError:
            logger.debug("缓存已关闭，跳过写入：%s", key)

    async def purge(self, *, keep_seconds: int = PURGE_AFTER) -> int:
        before = int(time.time()) - int(keep_seconds)
        try:
            removed = await self._run(self._purge_sync, before)
        except RuntimeError:
            return 0
        if removed:
            logger.info("已清理 %d 条过期缓存记录", removed)
        return removed

    async def count(self) -> int:
        try:
            return await self._run(self._count_sync)
        except RuntimeError:
            return 0


Loader = Callable[[], Awaitable[dict[str, Any]]]


class JsonCache:
    """TTL + SWR + 单飞 + 降级 的 JSON 缓存门面。"""

    def __init__(
        self, store: CacheStore, *, stale_grace: int = DEFAULT_STALE_GRACE
    ) -> None:
        self._store = store
        self._stale_grace = max(0, int(stale_grace))
        self._inflight: dict[str, asyncio.Task[dict[str, Any]]] = {}
        self._refreshing: set[str] = set()
        self._background: set[asyncio.Task[None]] = set()
        self._bg_refresh_keys: set[str] = set()
        self._failures: dict[str, float] = {}
        self._closing = False

    @property
    def store(self) -> CacheStore:
        return self._store

    @property
    def inflight(self) -> int:
        return len(self._inflight)

    async def get_or_load(
        self,
        key: str,
        loader: Loader,
        *,
        ttl: int,
        refresh: bool = False,
        is_not_found: Callable[[dict[str, Any]], bool] | None = None,
    ) -> CacheResult:
        """取缓存或回源（契约 §5）。

        - ttl<=0：完全不读也不写缓存，直接回源返回 BYPASS（refresh=True 同理）；
        - refresh=True：跳过读取回源；失败若有旧值降级 STALE-ERROR，无旧值抛出异常；
        - is_not_found(payload) 为 True 时缓存 TTL 限 90s。
        """

        if ttl <= 0:
            payload = await self._load(key, loader, ttl=0, store=False)
            return CacheResult(payload, CACHE_BYPASS)

        effective_ttl = max(1, int(ttl))

        if refresh:
            try:
                payload = await self._load_direct(
                    key, loader, ttl=effective_ttl, store=True, is_not_found=is_not_found
                )
                self._failures.pop(key, None)
            except Exception:
                entry = await self._store.get(key)
                if entry is not None:
                    logger.warning("refresh 回源失败，回落旧缓存：%s", key)
                    self._failures[key] = time.monotonic() + REFRESH_FAILURE_MARK_TTL
                    return CacheResult(entry.payload, CACHE_STALE_ERROR)
                raise
            return CacheResult(payload, CACHE_BYPASS)

        entry = await self._store.get(key)
        now = int(time.time())
        if entry is not None and entry.expires_at > now:
            self._failures.pop(key, None)
            return CacheResult(entry.payload, CACHE_HIT)

        # 过期条目：检查后台失败标记
        failed_until = self._failures.get(key, 0.0)
        if entry is not None and failed_until > time.monotonic():
            return CacheResult(entry.payload, CACHE_STALE_ERROR)

        if entry is not None and now - entry.expires_at <= self._stale_grace:
            self._schedule_refresh(key, loader, ttl, is_not_found)
            if failed_until:
                return CacheResult(entry.payload, CACHE_STALE_ERROR)
            return CacheResult(entry.payload, CACHE_STALE)

        # 无缓存，或超出 stale_grace：同步回源（与后台刷新共用同键单飞，但 fallback 由各自处理）
        try:
            payload = await self._load(key, loader, ttl=effective_ttl, store=True, is_not_found=is_not_found)
            self._failures.pop(key, None)
        except Exception:
            if entry is not None:
                logger.warning("上游失败，回落到旧缓存：%s", key)
                self._failures[key] = time.monotonic() + REFRESH_FAILURE_MARK_TTL
                return CacheResult(entry.payload, CACHE_STALE_ERROR)
            raise
        return CacheResult(payload, CACHE_MISS)

    async def wait_background(self) -> None:
        """等待全部后台刷新任务结束（测试与优雅停机用）。"""

        pending = list(self._background)
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    async def close(self, timeout: float = 5.0) -> None:
        """取消在途回源并限时回收后台任务，绝不无限挂起。"""

        self._closing = True
        tasks: list[asyncio.Task[Any]] = list(self._inflight.values())
        tasks.extend(self._background)
        for task in tasks:
            task.cancel()
        if tasks:
            with contextlib.suppress(Exception):
                await asyncio.wait_for(
                    asyncio.gather(*tasks, return_exceptions=True), timeout=timeout
                )
        self._inflight.clear()
        self._background.clear()
        self._refreshing.clear()
        self._bg_refresh_keys.clear()

    # ---- 内部 -----------------------------------------------------------
    async def _load(
        self,
        key: str,
        loader: Loader,
        *,
        ttl: int,
        store: bool,
        is_not_found: Callable[[dict[str, Any]], bool] | None = None,
    ) -> dict[str, Any]:
        """单飞加载（前台 miss / 同步回源用）。"""

        task = self._inflight.get(key)
        if task is None:
            task = asyncio.create_task(
                self._load_and_store(key, loader, ttl, store, is_not_found)
            )
            self._inflight[key] = task
            task.add_done_callback(lambda finished, k=key: self._settle(k, finished))
        return await asyncio.shield(task)

    async def _load_direct(
        self,
        key: str,
        loader: Loader,
        *,
        ttl: int,
        store: bool,
        is_not_found: Callable[[dict[str, Any]], bool] | None = None,
    ) -> dict[str, Any]:
        """refresh=True / 后台刷新独立回源：不进入前台 _inflight。"""

        payload = await loader()
        if not isinstance(payload, dict):
            raise TypeError("缓存加载器必须返回 dict")
        if store and ttl > 0:
            write_ttl = (
                min(ttl, NOT_FOUND_TTL)
                if (is_not_found and is_not_found(payload))
                else ttl
            )
            await self._store.put(key, payload, ttl=write_ttl)
        return payload

    async def _load_and_store(
        self,
        key: str,
        loader: Loader,
        ttl: int,
        store: bool,
        is_not_found: Callable[[dict[str, Any]], bool] | None,
    ) -> dict[str, Any]:
        payload = await loader()
        if not isinstance(payload, dict):
            raise TypeError("缓存加载器必须返回 dict")
        if store and ttl > 0:
            write_ttl = (
                min(ttl, NOT_FOUND_TTL)
                if (is_not_found and is_not_found(payload))
                else ttl
            )
            await self._store.put(key, payload, ttl=write_ttl)
        return payload

    def _settle(self, key: str, task: asyncio.Task[dict[str, Any]]) -> None:
        if self._inflight.get(key) is task:
            self._inflight.pop(key, None)
        if not task.cancelled():
            task.exception()

    def _schedule_refresh(
        self,
        key: str,
        loader: Loader,
        ttl: int,
        is_not_found: Callable[[dict[str, Any]], bool] | None = None,
    ) -> None:
        if key in self._refreshing or self._closing:
            return
        self._refreshing.add(key)
        task = asyncio.create_task(self._refresh(key, loader, ttl, is_not_found))
        self._background.add(task)

        def _done(t: asyncio.Task[None]) -> None:
            self._background.discard(t)
            if not t.cancelled():
                t.exception()

        task.add_done_callback(_done)

    async def _refresh(
        self,
        key: str,
        loader: Loader,
        ttl: int,
        is_not_found: Callable[[dict[str, Any]], bool] | None,
    ) -> None:
        try:
            # 后台刷新独立执行（不进入前台 _inflight，避免把后台 refresh 的异常 resolve 给 miss）
            await self._load_direct(
                key,
                loader,
                ttl=max(1, int(ttl)),
                store=True,
                is_not_found=is_not_found,
            )
            self._failures.pop(key, None)
            logger.debug("后台刷新完成：%s", key)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # 刷新失败保持旧值，并记录 120s 失败标记
            self._failures[key] = time.monotonic() + REFRESH_FAILURE_MARK_TTL
            logger.warning("后台刷新失败，保留旧缓存 %s：%s", key, exc)
        finally:
            self._refreshing.discard(key)
