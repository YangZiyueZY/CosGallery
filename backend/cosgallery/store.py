"""服务端 JSON 缓存：SQLite 持久层 + TTL / SWR / 单飞 / 降级（附录 A 契约 §5）。

- 表 api_cache(cache_key, payload, status, expires_at, created_at) + expires_at 索引；
- 只缓存 JSON（帖子元数据 + 图片直链），**绝不缓存图片字节**；
- 过期后先返回旧值（X-Cache: STALE）并后台刷新（stale-while-revalidate）；
- 同一键并发 miss 只回源一次（asyncio 单飞）；
- 上游失败且已有旧值 → 返回旧值（X-Cache: STALE-ERROR），不把上游错误抛给访客。
"""

from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable, Final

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

#: 旧版功能（服务端收藏 / 下载归档 / 定时任务）的表名，启动时清理
LEGACY_TABLES: Final[tuple[str, ...]] = ("favorites", "downloads", "schedules")

#: 过期行保留时长（秒）：7 天后清理
PURGE_AFTER: Final[int] = 7 * 24 * 3600

#: SWR 宽限：过期不超过该秒数时先返回旧值并后台刷新；
#: 超过宽限（旧值已经很旧）则同步回源，失败时回落旧值并标记 STALE-ERROR。
DEFAULT_STALE_GRACE: Final[int] = 3600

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
    """SQLite 持久层（同步 sqlite3 + 线程池，单连接加锁）。"""

    def __init__(self, path: Path) -> None:
        self._path = Path(path)
        self._conn: sqlite3.Connection | None = None
        self._lock = threading.Lock()

    @property
    def path(self) -> Path:
        return self._path

    async def open(self) -> None:
        if self._conn is not None:
            return
        self._path.parent.mkdir(parents=True, exist_ok=True)

        def _open() -> sqlite3.Connection:
            conn = sqlite3.connect(str(self._path), check_same_thread=False, timeout=10)
            conn.executescript(SCHEMA)
            conn.commit()
            self._drop_legacy_tables(conn)
            return conn

        self._conn = await asyncio.to_thread(_open)

    async def close(self) -> None:
        conn = self._conn
        self._conn = None
        if conn is not None:
            await asyncio.to_thread(conn.close)

    # ---- 同步实现 -------------------------------------------------------
    def _get_sync(self, key: str) -> CacheEntry | None:
        conn = self._require()
        with self._lock:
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
        conn = self._require()
        now = int(time.time())
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        with self._lock:
            conn.execute(
                "INSERT OR REPLACE INTO api_cache"
                " (cache_key, payload, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
                (key, text, int(status), now + int(ttl), now),
            )
            conn.commit()

    def _purge_sync(self, before: int) -> int:
        conn = self._require()
        with self._lock:
            cursor = conn.execute("DELETE FROM api_cache WHERE expires_at < ?", (before,))
            conn.commit()
            return int(cursor.rowcount or 0)

    def _count_sync(self) -> int:
        conn = self._require()
        with self._lock:
            row = conn.execute("SELECT COUNT(*) FROM api_cache").fetchone()
        return int(row[0]) if row else 0

    @staticmethod
    def _drop_legacy_tables(conn: sqlite3.Connection) -> None:
        """删除 v3 已下线功能的旧表（收藏 / 下载归档 / 定时任务）。"""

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
        if self._conn is None:
            raise RuntimeError("缓存库尚未初始化（先调用 await store.open()）")
        return self._conn

    # ---- 异步接口 -------------------------------------------------------
    async def get(self, key: str) -> CacheEntry | None:
        return await asyncio.to_thread(self._get_sync, key)

    async def put(
        self, key: str, payload: dict[str, Any], *, ttl: int, status: int = 200
    ) -> None:
        await asyncio.to_thread(self._put_sync, key, payload, status, ttl)

    async def purge(self, *, keep_seconds: int = PURGE_AFTER) -> int:
        before = int(time.time()) - int(keep_seconds)
        removed = await asyncio.to_thread(self._purge_sync, before)
        if removed:
            logger.info("已清理 %d 条过期缓存记录", removed)
        return removed

    async def count(self) -> int:
        return await asyncio.to_thread(self._count_sync)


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
    ) -> CacheResult:
        """取缓存或回源。

        - refresh=True：跳过读取，回源并写回（BYPASS）；
        - 新鲜命中：HIT；过期命中：STALE + 后台刷新；
        - 无缓存：MISS（同键并发只回源一次）；
        - 上游失败但有旧值：STALE-ERROR；无旧值则抛出上游异常。
        """

        if ttl <= 0 and not refresh:
            payload = await self._load(key, loader, ttl=0, store=False)
            return CacheResult(payload, CACHE_BYPASS)

        if refresh:
            payload = await self._load(key, loader, ttl=ttl or 0, store=ttl > 0)
            return CacheResult(payload, CACHE_BYPASS)

        entry = await self._store.get(key)
        now = int(time.time())
        if entry is not None and entry.expires_at > now:
            return CacheResult(entry.payload, CACHE_HIT)
        if entry is not None and now - entry.expires_at <= self._stale_grace:
            # 过期不久：先给旧值，后台刷新（SWR）
            self._schedule_refresh(key, loader, ttl)
            return CacheResult(entry.payload, CACHE_STALE)
        # 没有缓存，或旧值已超出宽限：同步回源
        try:
            payload = await self._load(key, loader, ttl=ttl, store=True)
        except Exception:
            if entry is not None:
                logger.warning("上游失败，回落到旧缓存：%s", key)
                return CacheResult(entry.payload, CACHE_STALE_ERROR)
            raise
        return CacheResult(payload, CACHE_MISS)

    async def wait_background(self) -> None:
        """等待全部后台刷新任务结束（测试与优雅停机用）。"""

        pending = list(self._background)
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    async def close(self) -> None:
        for task in list(self._inflight.values()):
            task.cancel()
        await self.wait_background()

    # ---- 内部 -----------------------------------------------------------
    async def _load(
        self,
        key: str,
        loader: Loader,
        *,
        ttl: int,
        store: bool,
    ) -> dict[str, Any]:
        task = self._inflight.get(key)
        if task is None:
            task = asyncio.create_task(self._load_and_store(key, loader, ttl, store))
            self._inflight[key] = task
            task.add_done_callback(lambda finished, k=key: self._settle(k, finished))
        return await asyncio.shield(task)

    async def _load_and_store(
        self, key: str, loader: Loader, ttl: int, store: bool
    ) -> dict[str, Any]:
        payload = await loader()
        if not isinstance(payload, dict):
            raise TypeError("缓存加载器必须返回 dict")
        if store:
            await self._store.put(key, payload, ttl=ttl)
        return payload

    def _settle(self, key: str, task: asyncio.Task[dict[str, Any]]) -> None:
        if self._inflight.get(key) is task:
            self._inflight.pop(key, None)
        if not task.cancelled():
            # 取出异常，避免 "Task exception was never retrieved"
            task.exception()

    def _schedule_refresh(self, key: str, loader: Loader, ttl: int) -> None:
        if key in self._refreshing:
            return
        self._refreshing.add(key)
        task = asyncio.create_task(self._refresh(key, loader, ttl))
        self._background.add(task)
        task.add_done_callback(self._background.discard)

    async def _refresh(self, key: str, loader: Loader, ttl: int) -> None:
        try:
            await self._load(key, loader, ttl=ttl, store=True)
            logger.debug("后台刷新完成：%s", key)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # 刷新失败保持旧值，不影响访客
            logger.warning("后台刷新失败，保留旧缓存 %s：%s", key, exc)
        finally:
            self._refreshing.discard(key)
