"""HTTP 路由：只读 /api/*（契约 §4，v1.3 参数与游标归一化）。"""

from __future__ import annotations

import logging
import re
from pathlib import Path
from typing import Annotated, Any, Final

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse

from . import __version__
from .constants import API_VERSION, MAX_COUNT, MAX_SEARCH_KEYWORD_LENGTH, NUMERIC_POST_ID_PROVIDERS
from .errors import (
    ERROR_RESPONSES,
    ApiError,
    ErrorCode,
    InvalidCursorError,
    UpstreamError,
    UpstreamUnavailable,
)
from .providers.base import flatten_images
from .security import (
    provider_for_url,
    validate_image_url,
    validate_range_header,
    validate_video_url,
)
from .services import AppContext
from .utils import (
    filename_for,
    iso_now,
    normalize_cursor,
    normalize_keywords,
    optional_count,
    validate_post_id,
)

logger = logging.getLogger(__name__)

api_router = APIRouter(prefix="/api", responses=ERROR_RESPONSES)

_POST_NOT_FOUND: Final[str] = "帖子不存在或已删除"
_UPSTREAM_GENERIC: Final[str] = "上游请求失败，请稍后重试"

#: 微博游标：search 是纯页码，hot/latest 是 "{queryIndex}|{page}"
_WEIBO_PAGE_CURSOR: Final[re.Pattern[str]] = re.compile(r"[1-9][0-9]*")
_WEIBO_QUERY_CURSOR: Final[re.Pattern[str]] = re.compile(r"[0-9]+\|[1-9][0-9]*")

#: Bilibili 游标：search 是 "{page}|{offset}"，hot/latest 是 "{queryIndex}|{page}|{offset}"
_BILIBILI_SEARCH_CURSOR: Final[re.Pattern[str]] = re.compile(r"[1-9][0-9]*\|[0-9]+")
_BILIBILI_QUERY_CURSOR: Final[re.Pattern[str]] = re.compile(r"[0-9]+\|[1-9][0-9]*\|[0-9]+")


async def get_ctx(request: Request) -> AppContext:
    """取应用上下文；未跑 lifespan（如 ASGITransport 测试）时按需初始化。"""

    ctx: AppContext | None = getattr(request.app.state, "ctx", None)
    if ctx is None:  # pragma: no cover - 装配错误
        raise ApiError(500, "服务尚未初始化", code=ErrorCode.INTERNAL_ERROR)
    await ctx.ensure_ready()
    return ctx


CtxDep = Annotated[AppContext, Depends(get_ctx)]


def _set_cache(request: Request, cache: str) -> None:
    request.state.cache = cache


def _resolve_provider(ctx: AppContext, value: str | None) -> Any:
    provider = ctx.provider(value)
    if provider is None:
        raise ApiError(400, f"暂不支持该数据源：{value}", code=ErrorCode.BAD_REQUEST)
    return provider


def _resolve_game(provider: Any, value: str | None) -> Any:
    game = provider.list_meta().game(value)
    if game is None:
        raise ApiError(400, f"暂不支持该游戏：{value}", code=ErrorCode.BAD_REQUEST)
    return game


def _resolve_source(game: Any, raw: str | None) -> str:
    """source 省略/空串 → game.sources[0].id；显式非法 source → 400。"""

    text = (raw or "").strip()
    if not text:
        sources = getattr(game, "sources", ()) or ()
        if not sources:
            raise ApiError(400, "该游戏暂无可用来源", code=ErrorCode.BAD_REQUEST)
        return str(sources[0].id)
    if game.source(text) is None:
        raise ApiError(400, f"暂不支持该来源：{text}", code=ErrorCode.BAD_REQUEST)
    return text


def _resolve_keyword(source: str, raw: str | None) -> str:
    text = (raw or "").strip()
    if len(text) > MAX_SEARCH_KEYWORD_LENGTH:
        raise ApiError(400, f"搜索关键词最长 {MAX_SEARCH_KEYWORD_LENGTH} 字符", code=ErrorCode.BAD_REQUEST)
    if source != "search":
        return ""
    if not text:
        raise ApiError(400, "请指定搜索内容", code=ErrorCode.BAD_REQUEST)
    return text


def _resolve_provider_param(value: str | None) -> str | None:
    """图片 / 下载可选 provider：省略或空串不限组；非空 trim+lower 后须为已知分组（x 已知但无白名单组）。"""

    from .constants import IMAGE_WHITELIST

    text = (value or "").strip().lower()
    if not text:
        return None
    known = set(IMAGE_WHITELIST) | {"x"}
    if text not in known:
        raise ApiError(400, f"暂不支持该数据源：{value}", code=ErrorCode.BAD_REQUEST)
    if text == "x":
        # x 的媒体不走 /api/image 白名单；传入 provider=x 时白名单为空，只能 400
        raise ApiError(400, "X 源图片不走白名单代理，不支持限定 provider=x", code=ErrorCode.BAD_REQUEST)
    return text


def _upstream_error(exc: Exception) -> ApiError:
    """把上游异常映射为契约 §2 的错误。"""

    if isinstance(exc, InvalidCursorError):
        return ApiError(400, str(exc) or "翻页游标无效", code=ErrorCode.BAD_REQUEST)
    if isinstance(exc, UpstreamUnavailable):
        return ApiError(503, exc.detail, code=ErrorCode.UPSTREAM_UNAVAILABLE)
    if isinstance(exc, UpstreamError):
        status = exc.status if exc.status in {502, 503} else 502
        code = ErrorCode.UPSTREAM_UNAVAILABLE if status == 503 else ErrorCode.UPSTREAM_ERROR
        return ApiError(status, exc.detail, code=code)
    logger.warning("上游调用出现未知异常：%s", exc, exc_info=True)
    return ApiError(502, _UPSTREAM_GENERIC, code=ErrorCode.UPSTREAM_ERROR)


def _validate_cursor_for_provider(provider_id: str, source: str, cursor: str | None) -> None:
    """游标语法预校验（请求上游之前）：不合法抛 InvalidCursorError（路由映射 400）。"""

    if cursor is None:
        return
    if not cursor.isascii():
        raise InvalidCursorError("翻页游标无效")

    if provider_id == "kuro":
        if not cursor.isdigit() or int(cursor) < 1:
            raise InvalidCursorError("翻页游标无效")
    elif provider_id == "miyoushe":
        if not cursor.isdigit():
            raise InvalidCursorError("翻页游标无效")
    elif provider_id == "hoyolab":
        if source == "topic" and ":" in cursor:
            left, _, right = cursor.partition(":")
            valid_right = bool(right) and all(
                ch.isdigit() or ch.isalpha() or ch in "_-" for ch in right
            )
            if not left.isdigit() or not valid_right:
                raise InvalidCursorError("翻页游标无效")
        elif not cursor.isdigit() or int(cursor) < 1:
            raise InvalidCursorError("翻页游标无效")
    elif provider_id == "skland":
        if not cursor or any(ch.isspace() for ch in cursor):
            raise InvalidCursorError("翻页游标无效")
    elif provider_id == "qq":
        if (
            not cursor
            or any(
                ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cursor
            )
        ):
            raise InvalidCursorError("翻页游标无效")
    elif provider_id == "x":
        if "|" in cursor:
            left, _, right = cursor.partition("|")
            if not left.isdigit() or int(left) < 0 or any(ch.isspace() for ch in right):
                raise InvalidCursorError("翻页游标无效")
        elif not cursor or any(ch.isspace() for ch in cursor):
            raise InvalidCursorError("翻页游标无效")
    elif provider_id == "weibo":
        # 与 Worker 一致：search 只接受页码，hot/latest 只接受 "{queryIndex}|{page}"
        if source == "search":
            if _WEIBO_PAGE_CURSOR.fullmatch(cursor) is None:
                raise InvalidCursorError("翻页游标无效")
        elif _WEIBO_QUERY_CURSOR.fullmatch(cursor) is None:
            raise InvalidCursorError("翻页游标无效")
    elif provider_id == "bilibili":
        # 与 Worker 一致：search 只接受 "{page}|{offset}"，hot/latest 只接受 "{queryIndex}|{page}|{offset}"
        if source == "search":
            if _BILIBILI_SEARCH_CURSOR.fullmatch(cursor) is None:
                raise InvalidCursorError("翻页游标无效")
        elif _BILIBILI_QUERY_CURSOR.fullmatch(cursor) is None:
            raise InvalidCursorError("翻页游标无效")


# ---------------------------------------------------------------------------
# 基础
# ---------------------------------------------------------------------------
@api_router.get(
    "/health",
    tags=["基础"],
    summary="健康检查",
    description="轻量探针：不访问上游、不计限流、不写库。响应 Cache-Control: no-store。",
)
async def health(ctx: CtxDep) -> dict[str, Any]:
    return {
        "status": "ok",
        "version": __version__,
        "api_version": API_VERSION,
        "now": iso_now(),
        "uptime": round(_uptime(ctx), 1),
    }


@api_router.get(
    "/meta",
    tags=["基础"],
    summary="能力元信息",
    description=(
        "返回 app / version / providers / limits。"
        "providers[].games[].sources 是前端筛选行的唯一来源（不得硬编码）。"
        "v1.7 兼容加字段：根级 channels 与 games[].channels 为静态分区/频道枚举"
        "（[{id,label,name}]，根级附带 provider/game；当前仅米游社透出，缺失=未知）。"
        "按 meta TTL（默认 600 秒）缓存。"
    ),
)
async def meta(request: Request, ctx: CtxDep) -> dict[str, Any]:
    result = await ctx.meta()
    _set_cache(request, result.cache)
    return result.payload


@api_router.get(
    "/openapi.json",
    tags=["基础"],
    summary="OpenAPI 3 规范（JSON）",
    description="返回 OpenAPI 3 JSON 规范。",
    include_in_schema=True,
)
async def openapi_json(request: Request) -> JSONResponse:
    _set_cache(request, "BYPASS")
    return JSONResponse(request.app.openapi())


@api_router.get(
    "/docs.md",
    tags=["基础"],
    summary="Markdown 版接口文档",
    description="返回接口说明文档 API.md 原文（text/markdown）。",
    include_in_schema=True,
)
async def docs_markdown(request: Request) -> FileResponse:
    _set_cache(request, "BYPASS")
    path = _docs_markdown_path()
    if path is None:
        raise ApiError(404, "文档未找到", code=ErrorCode.NOT_FOUND)
    return FileResponse(path, media_type="text/markdown; charset=utf-8")


def _docs_markdown_path() -> Path | None:
    """优先包内 cosgallery/data/API.md（打包安装可用），其次回退仓库 docs/API.md。"""

    packaged = Path(__file__).resolve().parent / "data" / "API.md"
    if packaged.is_file():
        return packaged
    repo_doc = Path(__file__).resolve().parents[2] / "docs" / "API.md"
    if repo_doc.is_file():
        return repo_doc
    return None


# ---------------------------------------------------------------------------
# 画廊 feed
# ---------------------------------------------------------------------------
@api_router.get(
    "/feed",
    tags=["画廊"],
    summary="帖子/图片列表（游标分页）",
    description=(
        "按「数据源 + 游戏 + 来源」取一页帖子，并把每帖配图展开成扁平 images[]。"
        "count 省略/0 = 本页全部；cursor 传上页 next_cursor；has_more=false 表示到底。"
        "keywords 为二步筛选关键词（逗号或中文逗号分隔，最多 20 个、每个 ≤64 字符）。"
        "服务端按 cg2 字节长度前缀键缓存 feed_ttl 秒（默认 600s），"
        "过期先返回旧值（STALE）并后台刷新；refresh 仅接受 0 或 1。"
        "v1.7 兼容加字段（可选，缺失=未知）：posts[].author_info / copyright / is_ai / "
        "stats / forum。"
    ),
)
async def feed(
    request: Request,
    ctx: CtxDep,
    provider: str = Query(
        default="miyoushe",
        description="数据源：miyoushe / skland / kuro / qq / weibo / bilibili / hoyolab / x",
    ),
    game: str | None = Query(default=None, description="游戏名或别名；省略=该源首款游戏"),
    source: str | None = Query(
        default=None, description="来源 id（省略/空串 = 该游戏 sources 第一项，见 /api/meta）"
    ),
    keyword: str = Query(default="", description="source=search 时必填，最长 100 字符"),
    keywords: str = Query(
        default="",
        description=(
            "二步筛选关键词，逗号或中文逗号分隔（最多 20 个、每个 ≤64 字符）；"
            "会拼进上游搜索词并做返回前 AND 校验"
        ),
    ),
    count: int | None = Query(
        default=None, ge=0, le=500, description="图片张数；省略或 0 = 全部（上限 500）"
    ),
    cursor: str | None = Query(default=None, description="上页 next_cursor；省略 = 第一页"),
    refresh: str | None = Query(
        default=None, pattern="^[01]?$", description="仅接受 0 或 1（1 = 跳过缓存）"
    ),
) -> dict[str, Any]:
    source_provider = _resolve_provider(ctx, provider)
    game_spec = _resolve_game(source_provider, game)
    source_id = _resolve_source(game_spec, source)
    search_keyword = _resolve_keyword(source_id, keyword)
    refresh_flag = (refresh or "") == "1"
    try:
        limit = optional_count(count, maximum=MAX_COUNT, field="图片数量")
        cursor_value = normalize_cursor(cursor)
        _validate_cursor_for_provider(source_provider.id, source_id, cursor_value)
        keyword_values = normalize_keywords(keywords)
    except ValueError as exc:
        raise ApiError(400, str(exc) or "翻页游标无效", code=ErrorCode.BAD_REQUEST) from exc

    try:
        result = await ctx.feed(
            source_provider,
            game_spec,
            source_id,
            keyword=search_keyword,
            cursor=cursor_value,
            keywords=keyword_values,
            refresh=refresh_flag,
        )
    except Exception as exc:
        raise _upstream_error(exc) from exc

    payload = result.payload
    posts = payload.get("posts") if isinstance(payload.get("posts"), list) else []
    _set_cache(request, result.cache)
    return {
        "provider": source_provider.id,
        "game": game_spec.id,
        "source": source_id,
        "keyword": search_keyword,
        "keywords": keyword_values,
        "count": limit,
        "cursor": cursor_value,
        "next_cursor": payload.get("next_cursor"),
        "has_more": bool(payload.get("has_more")),
        "fetched_at": payload.get("fetched_at") or iso_now(),
        "cached": result.cached,
        "cache": result.cache,
        "posts": posts,
        "images": flatten_images(posts, limit),
    }


# ---------------------------------------------------------------------------
# 单帖详情
# ---------------------------------------------------------------------------
@api_router.get(
    "/posts/{post_id}",
    tags=["帖子"],
    summary="单帖详情",
    description=(
        "按帖子 ID 取详情（多数据源通用）。miyoushe/kuro/hoyolab/weibo/bilibili/x 的 post_id 须为纯 ASCII 数字，"
        "skland/qq 须匹配 ^[A-Za-z0-9_-]{1,64}$。不存在返回 404 not_found（缓存仅 90s）；"
        "按 post_id 缓存 post_ttl（1800s），refresh=1 跳过缓存。"
        "v1.7 兼容加字段（可选，缺失=未知）：author_info / copyright / is_ai / forum / "
        "stats.bookmarks。"
    ),
)
async def post_detail(
    post_id: str,
    request: Request,
    ctx: CtxDep,
    provider: str = Query(
        default="miyoushe",
        description="数据源：miyoushe / skland / kuro / qq / weibo / bilibili / hoyolab / x",
    ),
    refresh: str | None = Query(
        default=None, pattern="^[01]?$", description="仅接受 0 或 1（1 = 跳过缓存）"
    ),
) -> dict[str, Any]:
    source_provider = _resolve_provider(ctx, provider)
    refresh_flag = (refresh or "") == "1"
    try:
        pid = validate_post_id(post_id, source_provider.id)
        if source_provider.id in NUMERIC_POST_ID_PROVIDERS and not pid.isascii():
            raise ValueError("帖子 ID 应为数字")
    except ValueError as exc:
        raise ApiError(400, str(exc), code=ErrorCode.BAD_REQUEST) from exc
    try:
        result = await ctx.post(source_provider, pid, refresh=refresh_flag)
    except Exception as exc:
        raise _upstream_error(exc) from exc
    detail = result.payload.get("detail")
    if not isinstance(detail, dict):
        _set_cache(request, result.cache)
        raise ApiError(404, _POST_NOT_FOUND, code=ErrorCode.NOT_FOUND)
    _set_cache(request, result.cache)
    return {**detail, "cached": result.cached, "cache": result.cache}


# ---------------------------------------------------------------------------
# 图片代理 / 下载中转
# ---------------------------------------------------------------------------
@api_router.get(
    "/image",
    tags=["图片"],
    summary="图片代理（默认 302 到源站，stream=1 流式透传）",
    description=(
        "默认返回 302 重定向到白名单校验通过的源站图片地址（浏览器直连 CDN，节省服务端流量）；"
        "传 stream=1 时改为流式透传（64 KiB 分块、不落盘），手动逐跳校验重定向最多 3 跳。"
        "只接受 https、443 端口、provider 白名单域名、无 userinfo、长度 ≤2048 的地址；"
        "stream=1 时还要求上游 Content-Type 为 image/*（不含 SVG）。"
        "微博图片（*.sinaimg.cn，或 provider=weibo）有防盗链且不回 ACAO，强制走流式透传"
        "（即使没传 stream=1 也不 302），上游请求带 Referer: https://weibo.com/。"
        "响应 Cache-Control: public, max-age=86400；重定向响应带 Referrer-Policy: no-referrer。"
    ),
)
async def image(
    request: Request,
    ctx: CtxDep,
    url: str = Query(default="", description="图片地址（https）"),
    provider: str | None = Query(default=None, description="限定白名单分组（可选）"),
    stream: str | None = Query(
        default=None, pattern="^[01]?$", description="1 = 强制流式透传；默认 302 重定向到源站"
    ),
) -> Response:
    _set_cache(request, "BYPASS")
    provider_key = _resolve_provider_param(provider)
    try:
        safe_url = validate_image_url(url, provider_key)
    except ValueError as exc:
        raise ApiError(400, str(exc), code=ErrorCode.BAD_REQUEST) from exc

    # 微博图片 CDN 有防盗链且不回 ACAO：必须流式透传（不能 302 直连）。
    # 前端只传 url+stream=1、不带 provider，所以按 URL host 命中 *.sinaimg.cn 也要强制流式。
    needs_stream = provider_key == "weibo" or provider_for_url(safe_url) == "weibo"
    if (stream or "") != "1" and not needs_stream:
        return RedirectResponse(
            url=safe_url,
            status_code=302,
            headers={
                "Cache-Control": "public, max-age=86400",
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
            },
        )

    try:
        image_stream = await ctx.images.open(safe_url, provider_key)
    except Exception as exc:
        raise _upstream_error(exc) from exc

    headers = {"Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff"}

    async def _body():
        try:
            async for chunk in image_stream.iter_bytes():
                if chunk:
                    yield chunk
        finally:
            await image_stream.aclose()

    return StreamingResponse(_body(), media_type=image_stream.content_type, headers=headers)


@api_router.get(
    "/download",
    tags=["图片"],
    summary="单图下载中转（attachment）",
    description=(
        "白名单校验与 /api/image 相同（支持可选 provider 参数限定分组，手动逐跳校验重定向最多 3 跳）；"
        "以流式 Content-Disposition: attachment 返回，供无 CORS 的森空岛 / HoYoLAB 下载。上限 20 MB。"
    ),
)
async def download(
    request: Request,
    ctx: CtxDep,
    url: str = Query(default="", description="图片地址（https）"),
    provider: str | None = Query(default=None, description="限定白名单分组（可选）"),
) -> StreamingResponse:
    _set_cache(request, "BYPASS")
    provider_key = _resolve_provider_param(provider)
    try:
        safe_url = validate_image_url(url, provider_key)
    except ValueError as exc:
        raise ApiError(400, str(exc), code=ErrorCode.BAD_REQUEST) from exc

    max_bytes = int(ctx.settings.download_max_bytes)
    try:
        stream = await ctx.images.open(safe_url, provider_key)
    except Exception as exc:
        raise _upstream_error(exc) from exc

    declared = stream.content_length
    if declared is not None and declared > max_bytes:
        await stream.aclose()
        raise ApiError(502, "图片超过下载大小上限", code=ErrorCode.UPSTREAM_ERROR)

    name = filename_for(stream.final_url or safe_url)
    headers = {
        "Content-Disposition": f"attachment; filename*=UTF-8''{name}",
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
    }

    async def _limited_body():
        total = 0
        try:
            async for chunk in stream.iter_bytes():
                if not chunk:
                    continue
                total += len(chunk)
                if total > max_bytes:
                    # 流中途超限：截断当前块并终止上游流，保证不超发上限字节
                    overflow = total - max_bytes
                    emit = len(chunk) - overflow
                    if emit > 0:
                        yield chunk[:emit]
                    logger.warning("下载流中途超过上限（%d 字节），已截断并关闭上游", max_bytes)
                    break
                yield chunk
        finally:
            await stream.aclose()

    # 不转发上游 Content-Length，改用流式响应
    return StreamingResponse(_limited_body(), media_type=stream.content_type, headers=headers)



@api_router.get(
    "/video",
    tags=["图片"],
    summary="视频流式中转（去 Referer + Range 透传）",
    description=(
        "供 QQ 频道视频 CDN（对第三方 Referer 返回 404）与微博视频 CDN（必须带 Referer）跨源播放使用；"
        "仅放行白名单视频主机 qchannelvideo.photo.qq.com 与 f.video.weibocdn.com，QQ 上游请求不携带 Referer、"
        "微博上游请求带 Referer: https://weibo.com/，并透传浏览器单一 Range 请求与 206 Content-Range。"
    ),
)
async def video_stream(
    request: Request,
    ctx: CtxDep,
    url: str = Query(default="", description="视频地址（https，白名单域名）"),
) -> StreamingResponse:
    _set_cache(request, "BYPASS")
    try:
        safe_url = validate_video_url(url)
    except ValueError as exc:
        raise ApiError(400, str(exc), code=ErrorCode.BAD_REQUEST) from exc

    range_header = validate_range_header(request.headers.get("range"))
    try:
        stream = await ctx.images.open_video(safe_url, range_header)
    except Exception as exc:
        raise _upstream_error(exc) from exc

    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=60",
    }
    if stream.content_range:
        headers["Content-Range"] = stream.content_range
    if stream.content_length is not None:
        headers["Content-Length"] = str(stream.content_length)

    max_bytes = 512 * 1024 * 1024

    async def _body():
        total = 0
        try:
            async for chunk in stream.iter_bytes():
                if not chunk:
                    continue
                total += len(chunk)
                if total > max_bytes:
                    emit = len(chunk) - (total - max_bytes)
                    if emit > 0:
                        yield chunk[:emit]
                    break
                yield chunk
        finally:
            await stream.aclose()

    return StreamingResponse(
        _body(), status_code=stream.status_code, media_type=stream.content_type, headers=headers
    )

def _uptime(ctx: Any) -> float:
    import time

    return time.monotonic() - ctx.started_at
