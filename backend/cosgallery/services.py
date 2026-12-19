"""应用上下文：provider 注册、缓存门面、feed / post / 图片服务。"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import AsyncIterator
from typing import Any, Final

import httpx

from . import __version__
from .config import Settings
from .constants import API_VERSION, APP_NAME, DEFAULT_USER_AGENT, MAX_COUNT
from .errors import UpstreamError
from .providers import PROVIDER_ORDER, build_providers
from .providers.base import GameSpec, Provider
from .store import CacheEntry, CacheResult, CacheStore, JsonCache
from .utils import iso_now, normalize_keywords, sha256_key

logger = logging.getLogger(__name__)

#: 图片流式透传分块大小
CHUNK_SIZE: Final[int] = 64 * 1024

IMAGE_HEADERS: Final[dict[str, str]] = {
    "User-Agent": DEFAULT_USER_AGENT,
    "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
}


class ImageTooLarge(RuntimeError):
    """图片体积超过 /api/download 上限。"""


class ImageStream:
    """一条已打开的上游图片流（纯字节透传，绝不落盘）。"""

    __slots__ = ("_response", "_release", "_closed")

    def __init__(self, response: httpx.Response, release: Any) -> None:
        self._response = response
        self._release = release
        self._closed = False

    @property
    def content_type(self) -> str:
        raw = (self._response.headers.get("content-type") or "").split(";")[0].strip()
        return raw or "image/jpeg"

    @property
    def content_length(self) -> int | None:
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
            self._release()

    async def __aenter__(self) -> ImageStream:
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.aclose()


class ImageService:
    """图片代理 / 下载：独立 httpx 客户端，禁止跟随重定向（SSRF）。"""

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(float(settings.timeout)),
            proxy=(settings.proxy or "").strip() or None,
            follow_redirects=False,
            transport=transport,
        )
        self._semaphore = asyncio.Semaphore(int(settings.concurrency))

    async def open(self, url: str) -> ImageStream:
        """打开上游图片流；失败抛 UpstreamError。调用方必须 aclose()。"""

        await self._semaphore.acquire()
        try:
            request = self._client.build_request("GET", url, headers=IMAGE_HEADERS)
            response = await self._client.send(request, stream=True)
        except httpx.HTTPError as exc:
            self._semaphore.release()
            logger.warning("图片上游请求失败 %s：%s", url, exc)
            raise UpstreamError("图片拉取失败，请稍后重试") from exc
        except BaseException:
            self._semaphore.release()
            raise

        if response.status_code != 200:
            await response.aclose()
            self._semaphore.release()
            if 300 <= response.status_code < 400:
                logger.warning("图片地址返回重定向，已拒绝：%s", url)
                raise UpstreamError("图片地址返回重定向，已拒绝")
            logger.warning("图片上游返回 HTTP %s：%s", response.status_code, url)
            raise UpstreamError(f"图片拉取失败（HTTP {response.status_code}）")

        content_type = (response.headers.get("content-type") or "").split(";")[0].strip()
        if content_type and not content_type.lower().startswith("image/"):
            await response.aclose()
            self._semaphore.release()
            raise UpstreamError("上游返回的不是图片")
        return ImageStream(response, self._semaphore.release)

    async def read(self, url: str, *, max_bytes: int) -> tuple[bytes, str]:
        """把图片读入内存（受 max_bytes 限制），用于 /api/download。"""

        stream = await self.open(url)
        try:
            declared = stream.content_length
            if declared is not None and declared > max_bytes:
                raise ImageTooLarge("图片超过下载大小上限")
            chunks: list[bytes] = []
            total = 0
            async for chunk in stream.iter_bytes():
                if not chunk:
                    continue
                total += len(chunk)
                if total > max_bytes:
                    raise ImageTooLarge("图片超过下载大小上限")
                chunks.append(chunk)
            return b"".join(chunks), stream.content_type
        finally:
            await stream.aclose()

    async def aclose(self) -> None:
        await self._client.aclose()


class AppContext:
    """应用级依赖容器：配置 + 缓存 + providers + 图片服务。"""

    def __init__(
        self,
        settings: Settings,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.settings = settings
        self.started_at = time.monotonic()
        self.store = CacheStore(settings.db_path)
        self.cache = JsonCache(self.store, stale_grace=settings.cache_stale_grace)
        self.providers: dict[str, Provider] = build_providers(settings, transport=transport)
        self.images = ImageService(settings, transport=transport)
        self._ready = False
        self._ready_lock = asyncio.Lock()

    # ---- 生命周期 -------------------------------------------------------
    async def startup(self) -> None:
        if self._ready:
            return
        async with self._ready_lock:
            if self._ready:
                return
            self.settings.ensure_dirs()
            await self.store.open()
            await self.store.purge()
            self._ready = True
            logger.info(
                "服务就绪：cache=%s providers=%s 限流=%s/%.1fs",
                self.store.path,
                ",".join(PROVIDER_ORDER),
                self.settings.rate_limit_capacity,
                self.settings.rate_limit_refill_per_sec,
            )

    async def start(self) -> None:
        """lifespan 入口别名（与 old AppContext.stop 对称）。"""

        await self.startup()

    async def ensure_ready(self) -> None:
        if not self._ready:
            await self.startup()

    async def stop(self) -> None:
        if not self._ready:
            await self.images.aclose()
            return
        await self.cache.close()
        for provider in self.providers.values():
            try:
                await provider.aclose()
            except Exception:  # pragma: no cover
                logger.debug("关闭 provider 失败", exc_info=True)
        await self.images.aclose()
        try:
            await self.store.close()
        except Exception:  # pragma: no cover
            logger.debug("关闭缓存库失败", exc_info=True)
        self._ready = False
        logger.info("服务已停止")

    # ---- 元信息 ---------------------------------------------------------
    @property
    def provider_ids(self) -> tuple[str, ...]:
        return tuple(self.providers)

    def provider(self, provider_id: str | None) -> Provider | None:
        key = (provider_id or "").strip().lower() or PROVIDER_ORDER[0]
        return self.providers.get(key)

    def meta_payload(self) -> dict[str, Any]:
        """按契约 §4.2 生成 /api/meta 响应。"""

        providers: list[dict[str, Any]] = []
        for provider in self.providers.values():
            meta = provider.list_meta()
            games = [
                {
                    "id": game.id,
                    "name": game.name,
                    "aliases": list(game.aliases),
                    "sources": [
                        {"id": source.id, "label": source.label} for source in game.sources
                    ],
                }
                for game in meta.games
            ]
            providers.append({"id": meta.id, "name": meta.name, "games": games})
        return {
            "app": APP_NAME,
            "version": __version__,
            "api_version": API_VERSION,
            "providers": providers,
            "limits": {"max_count": MAX_COUNT, "default_count": None},
        }

    async def meta(self, *, refresh: bool = False) -> CacheResult:
        # 缓存键带上 API 版本、provider 列表与游戏目录指纹：新增/下线数据源或
        # 游戏/别名/来源变化时自动失效，不会被旧的 meta 缓存挡住。
        payload = self.meta_payload()
        catalog_fingerprint = sha256_key(
            json.dumps(
                payload["providers"],
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
            )
        )
        key = sha256_key(
            "meta", API_VERSION, ",".join(self.provider_ids), catalog_fingerprint
        )
        return await self.cache.get_or_load(
            key,
            lambda: _as_awaitable(payload),
            ttl=self.settings.meta_ttl,
            refresh=refresh,
        )

    # ---- feed / post ----------------------------------------------------
    async def feed(
        self,
        provider: Provider,
        game: GameSpec,
        source: str,
        *,
        keyword: str = "",
        cursor: str | None = None,
        keywords: list[str] | None = None,
        refresh: bool = False,
    ) -> CacheResult:
        # 二步筛选关键词：归一化后按逗号 join 进缓存键（空列表也占末段，与 Worker 一致）
        keyword_terms = normalize_keywords(keywords)
        key = sha256_key(
            provider.id,
            "feed",
            source,
            game.name,
            keyword or "",
            cursor or "",
            ",".join(keyword_terms),
        )

        async def loader() -> dict[str, Any]:
            page = await provider.feed(
                game, source, keyword=keyword, cursor=cursor, keywords=keyword_terms
            )
            return {
                "posts": page.posts,
                "next_cursor": page.next_cursor,
                "has_more": bool(page.has_more),
                "fetched_at": iso_now(),
            }

        return await self.cache.get_or_load(
            key, loader, ttl=self.settings.feed_ttl, refresh=refresh
        )

    async def post(
        self, provider: Provider, post_id: str, *, refresh: bool = False
    ) -> CacheResult:
        key = sha256_key(provider.id, "post", post_id)

        async def loader() -> dict[str, Any]:
            detail = await provider.post_detail(post_id)
            return {"detail": detail}

        return await self.cache.get_or_load(
            key, loader, ttl=self.settings.post_ttl, refresh=refresh
        )

    async def cache_entry(self, key: str) -> CacheEntry | None:
        return await self.store.get(key)


async def _as_awaitable(value: dict[str, Any]) -> dict[str, Any]:
    return value
