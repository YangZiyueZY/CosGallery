"""应用上下文：provider 注册、缓存门面、feed / post / 图片服务。"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import AsyncIterator
from typing import Any, Final
from urllib.parse import urljoin, urlsplit

import httpx

from . import __version__
from .config import Settings
from .constants import API_VERSION, APP_NAME, DEFAULT_USER_AGENT, MAX_COUNT
from .errors import UpstreamError, UpstreamUnavailable
from .providers import PROVIDER_ORDER, build_providers
from .providers.base import GameSpec, Provider
from .security import validate_image_url, validate_video_url
from .store import CacheEntry, CacheResult, CacheStore, JsonCache
from .utils import iso_now, normalize_keywords, sha256_key

logger = logging.getLogger(__name__)

#: 图片流式透传分块大小
CHUNK_SIZE: Final[int] = 64 * 1024

#: 手动跟随重定向最大跳数（契约 §4.5 §4.6）
MAX_IMAGE_REDIRECTS: Final[int] = 3

IMAGE_HEADERS: Final[dict[str, str]] = {
    "User-Agent": DEFAULT_USER_AGENT,
    "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
}

#: 微博图片 / 视频 CDN 的防盗链：必须带这个 Referer（无 Referer 或第三方 Referer 一律 403）
WEIBO_REFERER: Final[str] = "https://weibo.com/"
_SINAIMG_SUFFIX: Final[str] = ".sinaimg.cn"
_WEIBO_VIDEO_HOST: Final[str] = "f.video.weibocdn.com"


def _url_host(url: str) -> str:
    try:
        return (urlsplit(url).hostname or "").lower().rstrip(".")
    except ValueError:
        return ""


def _is_sinaimg_host(host: str) -> bool:
    return host.endswith(_SINAIMG_SUFFIX) or host == _SINAIMG_SUFFIX.lstrip(".")


def _needs_weibo_referer(provider: str | None, url: str) -> bool:
    """weibo 分组的图片（或 host 命中 sinaimg）必须带 Referer 才能拉取。"""

    return provider == "weibo" or _is_sinaimg_host(_url_host(url))


class ImageTooLarge(RuntimeError):
    """图片体积超过 /api/download 上限。"""


class ProviderHealth:
    """轻量源级健康降级：窗口内连续失败达到阈值后暂时判为降级（503 upstream_unavailable）。"""

    def __init__(self, threshold: int = 5, window_sec: float = 60.0) -> None:
        self.threshold = threshold
        self.window_sec = window_sec
        self._state: dict[str, tuple[int, float]] = {}

    def record_success(self, provider_id: str) -> None:
        self._state.pop(provider_id, None)

    def record_failure(self, provider_id: str) -> None:
        now = time.monotonic()
        count, last_at = self._state.get(provider_id, (0, now))
        if now - last_at > self.window_sec:
            count = 0
        self._state[provider_id] = (count + 1, now)

    def is_degraded(self, provider_id: str) -> bool:
        state = self._state.get(provider_id)
        if not state:
            return False
        count, last_at = state
        if time.monotonic() - last_at > self.window_sec:
            self._state.pop(provider_id, None)
            return False
        return count >= self.threshold

    def check(self, provider_id: str) -> None:
        if self.is_degraded(provider_id):
            raise UpstreamUnavailable()


def sanitize_content_type(response: httpx.Response) -> str:
    """校验上游 Content-Type 为非空 image/* 且非 SVG，返回净化后的基础类型。"""

    raw = response.headers.get("content-type") or ""
    base_type = raw.split(";", 1)[0].strip().lower()
    if not base_type or not base_type.startswith("image/") or base_type == "image/svg+xml":
        raise UpstreamError("上游返回的不是图片（或不允许的 SVG）")
    return base_type


class ImageStream:
    """一条已打开的上游图片流（纯字节透传，绝不落盘）。"""

    __slots__ = ("_response", "_release", "_closed", "_content_type", "final_url", "status_code", "content_range")

    def __init__(
        self, response: httpx.Response, release: Any, content_type: str, final_url: str = ""
    ) -> None:
        self._response = response
        self._release = release
        self._content_type = content_type
        self.final_url = final_url
        self._closed = False
        self.status_code = int(response.status_code)
        self.content_range = response.headers.get("content-range")

    @property
    def content_type(self) -> str:
        return self._content_type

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
    """图片代理 / 下载：独立 httpx 客户端，手动逐跳校验重定向（最多 3 跳）。"""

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

    async def open(self, url: str, provider: str | None = None) -> ImageStream:
        """打开上游图片流；失败抛 UpstreamError。调用方必须 aclose()。

        重定向逐跳执行完整 URL 白名单校验，最多跟随 3 跳（第 4 跳重定向拒绝）。
        重定向目标不在白名单时返回 UpstreamError（对外统一 502），初始 URL 的 400 在路由层先验。
        """

        provider_key = (provider or "").strip().lower() or None
        current_url = url
        # 初始地址已由路由校验（也可能被内部直接调用），这里再兜底一次抛 400 ValueError
        current_url = validate_image_url(current_url, provider_key)

        for hop in range(MAX_IMAGE_REDIRECTS + 1):
            await self._semaphore.acquire()
            try:
                request = self._client.build_request(
                    "GET",
                    current_url,
                    headers=self._image_headers(current_url, provider_key),
                )
                response = await self._client.send(request, stream=True)
            except httpx.HTTPError as exc:
                self._semaphore.release()
                logger.warning("图片上游请求失败 %s：%s", current_url, exc)
                raise UpstreamError("图片拉取失败，请稍后重试") from exc
            except BaseException:
                self._semaphore.release()
                raise

            if 300 <= response.status_code < 400:
                location = response.headers.get("location")
                await response.aclose()
                self._semaphore.release()
                if not location or hop >= MAX_IMAGE_REDIRECTS:
                    logger.warning("图片重定向超过上限或缺少 Location：%s", current_url)
                    raise UpstreamError("图片重定向次数过多或目标无效")
                next_url = urljoin(current_url, location)
                try:
                    current_url = validate_image_url(next_url, provider_key)
                except ValueError as exc:
                    logger.warning("图片重定向目标未通过白名单：%s", next_url)
                    raise UpstreamError("图片重定向目标不合法") from exc
                continue

            if response.status_code != 200:
                await response.aclose()
                self._semaphore.release()
                logger.warning("图片上游返回 HTTP %s：%s", response.status_code, current_url)
                raise UpstreamError(f"图片拉取失败（HTTP {response.status_code}）")

            try:
                content_type = sanitize_content_type(response)
            except UpstreamError:
                await response.aclose()
                self._semaphore.release()
                logger.warning("图片上游 Content-Type 非图片或为 SVG：%s", response.headers.get("content-type"))
                raise

            return ImageStream(
                response,
                self._semaphore.release,
                content_type,
                str(response.url) if response.url else current_url,
            )

        raise UpstreamError("图片重定向次数过多")

    @staticmethod
    def _image_headers(url: str, provider: str | None = None) -> dict[str, str]:
        """图片上游请求头：微博图片每一跳都要带 Referer: https://weibo.com/。"""

        headers = dict(IMAGE_HEADERS)
        if _needs_weibo_referer(provider, url):
            headers["Referer"] = WEIBO_REFERER
        return headers

    async def open_video(self, url: str, range_header: str | None = None) -> ImageStream:
        """打开白名单视频流（透传单一 Range），支持 200/206 流式响应。

        QQ 频道视频 CDN 对第三方 Referer 返回 404，所以默认不带 Referer；
        微博视频 CDN 反过来必须带 Referer: https://weibo.com/（无 Referer 403）。
        """

        current_url = validate_video_url(url)
        headers = {
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept": "*/*",
            "Accept-Encoding": "identity",
        }
        if range_header:
            headers["Range"] = range_header

        for hop in range(MAX_IMAGE_REDIRECTS + 1):
            await self._semaphore.acquire()
            try:
                hop_headers = dict(headers)
                if _url_host(current_url) == _WEIBO_VIDEO_HOST:
                    hop_headers["Referer"] = WEIBO_REFERER
                request = self._client.build_request("GET", current_url, headers=hop_headers)
                response = await self._client.send(request, stream=True)
            except httpx.HTTPError as exc:
                self._semaphore.release()
                logger.warning("视频上游请求失败 %s：%s", current_url, exc)
                raise UpstreamError("视频拉取失败，请稍后重试") from exc
            except BaseException:
                self._semaphore.release()
                raise

            if 300 <= response.status_code < 400:
                location = response.headers.get("location")
                await response.aclose()
                self._semaphore.release()
                if not location or hop >= MAX_IMAGE_REDIRECTS:
                    raise UpstreamError("视频重定向次数过多或目标无效")
                try:
                    current_url = validate_video_url(urljoin(current_url, location))
                except ValueError as exc:
                    raise UpstreamError("视频重定向目标不合法") from exc
                continue

            if response.status_code not in {200, 206}:
                await response.aclose()
                self._semaphore.release()
                raise UpstreamError(f"视频拉取失败（HTTP {response.status_code}）")

            base_type = (response.headers.get("content-type") or "").split(";")[0].strip().lower()
            if not (base_type.startswith("video/") or base_type == "application/octet-stream"):
                await response.aclose()
                self._semaphore.release()
                raise UpstreamError("视频上游返回非视频内容")

            return ImageStream(
                response,
                self._semaphore.release,
                base_type,
                str(response.url) if response.url else current_url,
            )

        raise UpstreamError("视频重定向次数过多")

    async def read(
        self, url: str, *, max_bytes: int, provider: str | None = None
    ) -> tuple[bytes, str]:
        """读取整张图片到内存（保留兼容接口；/api/download 路由使用流式）。"""

        stream = await self.open(url, provider)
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
        self.health = ProviderHealth(threshold=5, window_sec=60.0)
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
        """lifespan 入口别名（与 AppContext.stop 对称）。"""

        await self.startup()

    async def ensure_ready(self) -> None:
        if not self._ready:
            await self.startup()

    async def stop(self) -> None:
        if self._ready:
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
        """按契约 §4.2 生成 /api/meta 响应（含 B 档兼容加字段 channels）。

        channels 是静态表（来自各 provider 的 GameSpec.channels，不发额外上游请求）：
        根级给全量平铺（附带 provider / game 便于归属），games[].channels 给该游戏自己的。
        没有分区枚举的游戏不输出 channels 键（前端按缺失降级）。
        """

        providers: list[dict[str, Any]] = []
        root_channels: list[dict[str, Any]] = []
        for provider in self.providers.values():
            meta = provider.list_meta()
            games: list[dict[str, Any]] = []
            for game in meta.games:
                entry: dict[str, Any] = {
                    "id": game.id,
                    "name": game.name,
                    "aliases": list(game.aliases),
                    "sources": [
                        {"id": source.id, "label": source.label} for source in game.sources
                    ],
                }
                channels = [channel.as_dict() for channel in game.channels]
                if channels:
                    entry["channels"] = channels
                    root_channels.extend(
                        {**channel, "provider": meta.id, "game": game.id}
                        for channel in channels
                    )
                games.append(entry)
            providers.append({"id": meta.id, "name": meta.name, "games": games})
        return {
            "app": APP_NAME,
            "version": __version__,
            "api_version": API_VERSION,
            "providers": providers,
            "limits": {"max_count": MAX_COUNT, "default_count": None},
            "channels": root_channels,
        }

    async def meta(self, *, refresh: bool = False) -> CacheResult:
        payload = self.meta_payload()
        catalog_fingerprint = sha256_key(
            json.dumps(
                payload["providers"],
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
            )
        )
        # meta 键加 meta:v2 前缀（契约 §5），再做 v2 字节长度前缀编码
        key = sha256_key(
            "meta:v2", API_VERSION, ",".join(self.provider_ids), catalog_fingerprint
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
        keyword_terms = normalize_keywords(keywords)
        keywords_key = json.dumps(keyword_terms, ensure_ascii=False, separators=(",", ":"))
        search_keyword = (keyword or "").strip() if source == "search" else ""
        key = sha256_key(
            "v2",
            "feed",
            provider.id,
            source,
            game.id,
            search_keyword,
            cursor or "",
            keywords_key,
        )

        async def loader() -> dict[str, Any]:
            self.health.check(provider.id)
            try:
                page = await provider.feed(
                    game, source, keyword=search_keyword, cursor=cursor, keywords=keyword_terms
                )
            except Exception as exc:
                from .errors import InvalidCursorError

                if not isinstance(exc, InvalidCursorError):
                    self.health.record_failure(provider.id)
                raise
            self.health.record_success(provider.id)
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
        key = sha256_key("v2", "post", provider.id, post_id)
        async def loader() -> dict[str, Any]:
            self.health.check(provider.id)
            try:
                detail = await provider.post_detail(post_id)
            except Exception:
                self.health.record_failure(provider.id)
                raise
            self.health.record_success(provider.id)
            return {"detail": detail}

        return await self.cache.get_or_load(
            key,
            loader,
            ttl=self.settings.post_ttl,
            refresh=refresh,
            is_not_found=lambda p: p.get("detail") is None,
        )

    async def cache_entry(self, key: str) -> CacheEntry | None:
        return await self.store.get(key)


async def _as_awaitable(value: dict[str, Any]) -> dict[str, Any]:
    return value
