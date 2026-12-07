"""SQLite 持久化：favorites / downloads / schedules（标准库 sqlite3，走线程池）。"""

from __future__ import annotations

import asyncio
import logging
import sqlite3
from pathlib import Path
from typing import Any, Final, Iterable, Mapping

logger = logging.getLogger(__name__)

SCHEMA: Final[str] = """
CREATE TABLE IF NOT EXISTS favorites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    image_url TEXT NOT NULL UNIQUE,
    post_id TEXT,
    title TEXT,
    author TEXT,
    game TEXT,
    kind TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS downloads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    image_url TEXT NOT NULL,
    post_id TEXT,
    game TEXT,
    kind TEXT,
    filename TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    title TEXT,
    author TEXT,
    UNIQUE(image_url, game, kind)
);

CREATE TABLE IF NOT EXISTS schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game TEXT NOT NULL,
    kind TEXT NOT NULL,
    time TEXT NOT NULL,
    count INTEGER NOT NULL,
    download INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run TEXT,
    last_status TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_downloads_game ON downloads (game);
"""


class Database:
    """轻量 SQLite 封装：同步实现 + asyncio.to_thread 异步包装。"""

    def __init__(self, path: Path) -> None:
        self._path = path

    @property
    def path(self) -> Path:
        return self._path

    # ---- 基础设施 -------------------------------------------------------
    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self._path, timeout=15.0)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA busy_timeout=15000")
        return connection

    def _init_sync(self) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        connection = self._connect()
        try:
            connection.executescript(SCHEMA)
            connection.commit()
        finally:
            connection.close()

    async def init(self) -> None:
        """建目录 + 建表。"""

        await asyncio.to_thread(self._init_sync)

    def _fetch_all(self, sql: str, params: Iterable[Any] = ()) -> list[dict[str, Any]]:
        connection = self._connect()
        try:
            rows = connection.execute(sql, tuple(params)).fetchall()
            return [dict(row) for row in rows]
        finally:
            connection.close()

    def _fetch_one(self, sql: str, params: Iterable[Any] = ()) -> dict[str, Any] | None:
        rows = self._fetch_all(sql, params)
        return rows[0] if rows else None

    def _execute(self, sql: str, params: Iterable[Any] = ()) -> int:
        connection = self._connect()
        try:
            cursor = connection.execute(sql, tuple(params))
            connection.commit()
            return cursor.lastrowid or 0
        finally:
            connection.close()

    def _execute_count(self, sql: str, params: Iterable[Any] = ()) -> int:
        connection = self._connect()
        try:
            cursor = connection.execute(sql, tuple(params))
            connection.commit()
            return cursor.rowcount
        finally:
            connection.close()

    # ---- 收藏 -----------------------------------------------------------
    async def list_favorites(self) -> list[dict[str, Any]]:
        return await asyncio.to_thread(
            self._fetch_all,
            "SELECT id, image_url, post_id, title, author, game, kind, created_at "
            "FROM favorites ORDER BY id DESC",
        )

    async def get_favorite(self, favorite_id: int) -> dict[str, Any] | None:
        return await asyncio.to_thread(
            self._fetch_one,
            "SELECT id, image_url, post_id, title, author, game, kind, created_at "
            "FROM favorites WHERE id = ?",
            (favorite_id,),
        )

    async def get_favorite_by_url(self, image_url: str) -> dict[str, Any] | None:
        return await asyncio.to_thread(
            self._fetch_one,
            "SELECT id, image_url, post_id, title, author, game, kind, created_at "
            "FROM favorites WHERE image_url = ?",
            (image_url,),
        )

    async def add_favorite(self, record: Mapping[str, Any]) -> dict[str, Any]:
        """插入收藏；image_url 冲突时返回既有条目（幂等）。"""

        def _run() -> dict[str, Any]:
            existing = self._fetch_one(
                "SELECT id, image_url, post_id, title, author, game, kind, created_at "
                "FROM favorites WHERE image_url = ?",
                (record["image_url"],),
            )
            if existing is not None:
                return existing
            new_id = self._execute(
                "INSERT INTO favorites (image_url, post_id, title, author, game, kind, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    record["image_url"],
                    record.get("post_id"),
                    record.get("title"),
                    record.get("author"),
                    record.get("game"),
                    record.get("kind"),
                    record["created_at"],
                ),
            )
            row = self._fetch_one(
                "SELECT id, image_url, post_id, title, author, game, kind, created_at "
                "FROM favorites WHERE id = ?",
                (new_id,),
            )
            if row is None:  # pragma: no cover - 理论上不会发生
                raise RuntimeError("收藏写入后读取失败")
            return row

        return await asyncio.to_thread(_run)

    async def delete_favorite(self, favorite_id: int) -> bool:
        return await asyncio.to_thread(
            lambda: self._execute_count("DELETE FROM favorites WHERE id = ?", (favorite_id,)) > 0
        )

    # ---- 下载记录 -------------------------------------------------------
    async def add_download(self, record: Mapping[str, Any]) -> dict[str, Any]:
        """写入下载记录（唯一键冲突时更新大小/路径/标题）。"""

        def _run() -> dict[str, Any]:
            connection = self._connect()
            try:
                connection.execute(
                    "INSERT INTO downloads "
                    "(image_url, post_id, game, kind, filename, rel_path, size, created_at, title, author) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT(image_url, game, kind) DO UPDATE SET "
                    "size = excluded.size, rel_path = excluded.rel_path, filename = excluded.filename, "
                    "title = excluded.title, author = excluded.author",
                    (
                        record["image_url"],
                        record.get("post_id"),
                        record.get("game"),
                        record.get("kind"),
                        record["filename"],
                        record["rel_path"],
                        int(record["size"]),
                        record["created_at"],
                        record.get("title"),
                        record.get("author"),
                    ),
                )
                connection.commit()
                row = connection.execute(
                    "SELECT * FROM downloads WHERE image_url = ? AND game IS ? AND kind IS ?",
                    (record["image_url"], record.get("game"), record.get("kind")),
                ).fetchone()
            finally:
                connection.close()
            return dict(row) if row is not None else dict(record)

        return await asyncio.to_thread(_run)

    async def list_downloads(
        self, game: str | None = None, limit: int = 100, offset: int = 0
    ) -> tuple[list[dict[str, Any]], int]:
        def _run() -> tuple[list[dict[str, Any]], int]:
            if game:
                rows = self._fetch_all(
                    "SELECT * FROM downloads WHERE game = ? ORDER BY id DESC LIMIT ? OFFSET ?",
                    (game, limit, offset),
                )
                total_row = self._fetch_one(
                    "SELECT COUNT(*) AS total FROM downloads WHERE game = ?", (game,)
                )
            else:
                rows = self._fetch_all(
                    "SELECT * FROM downloads ORDER BY id DESC LIMIT ? OFFSET ?", (limit, offset)
                )
                total_row = self._fetch_one("SELECT COUNT(*) AS total FROM downloads")
            return rows, int((total_row or {}).get("total", 0))

        return await asyncio.to_thread(_run)

    async def get_download(self, download_id: int) -> dict[str, Any] | None:
        return await asyncio.to_thread(
            self._fetch_one, "SELECT * FROM downloads WHERE id = ?", (download_id,)
        )

    async def delete_download(self, download_id: int) -> bool:
        return await asyncio.to_thread(
            lambda: self._execute_count("DELETE FROM downloads WHERE id = ?", (download_id,)) > 0
        )

    # ---- 定时任务 -------------------------------------------------------
    async def list_schedules(self, enabled_only: bool = False) -> list[dict[str, Any]]:
        sql = "SELECT * FROM schedules"
        if enabled_only:
            sql += " WHERE enabled = 1"
        sql += " ORDER BY time ASC, id ASC"
        return await asyncio.to_thread(self._fetch_all, sql)

    async def get_schedule(self, schedule_id: int) -> dict[str, Any] | None:
        return await asyncio.to_thread(
            self._fetch_one, "SELECT * FROM schedules WHERE id = ?", (schedule_id,)
        )

    async def create_schedule(self, record: Mapping[str, Any]) -> dict[str, Any]:
        def _run() -> dict[str, Any]:
            new_id = self._execute(
                "INSERT INTO schedules (game, kind, time, count, download, enabled, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    record["game"],
                    record["kind"],
                    record["time"],
                    int(record["count"]),
                    1 if record.get("download", True) else 0,
                    1 if record.get("enabled", True) else 0,
                    record["created_at"],
                ),
            )
            row = self._fetch_one("SELECT * FROM schedules WHERE id = ?", (new_id,))
            if row is None:  # pragma: no cover
                raise RuntimeError("定时任务写入后读取失败")
            return row

        return await asyncio.to_thread(_run)

    async def update_schedule(
        self, schedule_id: int, patch: Mapping[str, Any]
    ) -> dict[str, Any] | None:
        allowed = {"enabled", "time", "count", "download"}
        updates: list[str] = []
        params: list[Any] = []
        for key, value in patch.items():
            if key not in allowed:
                continue
            if key in {"enabled", "download"}:
                params.append(1 if value else 0)
            elif key == "count":
                params.append(int(value))
            else:
                params.append(value)
            updates.append(f"{key} = ?")
        if not updates:
            return await self.get_schedule(schedule_id)

        def _run() -> dict[str, Any] | None:
            connection = self._connect()
            try:
                connection.execute(
                    f"UPDATE schedules SET {', '.join(updates)} WHERE id = ?",
                    (*params, schedule_id),
                )
                connection.commit()
                row = connection.execute(
                    "SELECT * FROM schedules WHERE id = ?", (schedule_id,)
                ).fetchone()
            finally:
                connection.close()
            return dict(row) if row is not None else None

        return await asyncio.to_thread(_run)

    async def set_schedule_result(self, schedule_id: int, last_run: str, status: str) -> None:
        await asyncio.to_thread(
            self._execute_count,
            "UPDATE schedules SET last_run = ?, last_status = ? WHERE id = ?",
            (last_run, status, schedule_id),
        )

    async def delete_schedule(self, schedule_id: int) -> bool:
        return await asyncio.to_thread(
            lambda: self._execute_count("DELETE FROM schedules WHERE id = ?", (schedule_id,)) > 0
        )

    # ---- 统计 -----------------------------------------------------------
    async def count(self, table: str) -> int:
        if table not in {"favorites", "downloads", "schedules"}:
            raise ValueError(f"未知表名：{table}")
        row = await asyncio.to_thread(self._fetch_one, f"SELECT COUNT(*) AS total FROM {table}")
        return int((row or {}).get("total", 0))
