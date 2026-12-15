"""HTTP 路由：只读 /api/*（契约 §4）。

保留 7 个接口：health / meta / feed / posts/{id} / image / download / openapi.json + docs.md。
已删除（v3）：下载任务、定时任务、服务端收藏、配置写入、stats、/media 静态资源。
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Annotated, Any, Final

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse

from . import __version__
from .constants import API_VERSION, MAX_COUNT
from .errors import ERROR_RESPONSES, ApiError, ErrorCode, UpstreamError, UpstreamUnavailable
from .providers.base import flatten_images
from .security import validate_image_url
from .services import AppContext, ImageTooLarge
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
_IMAGE_FAILED: Final[str] = "图片拉取失败，请稍后重试"


async def get_ctx(request: Request) -> AppContext:
    """取应用上下文；未跑 lifespan（如 ASGITransport 测试）时按需初始化。"""

    ctx: AppContext | None = getattr(request.app.state, "ctx", None)
    if ctx is None:  # pragma: no cover - 装配错误
        raise ApiError(500, "服务尚未初始化", code=ErrorCode.INTERNAL_ERROR)
    await ctx.ensure_ready()
    return ctx


CtxDep = Annotated[AppContext, Depends(get_ctx)]


def _set_cache(request: Request, cache: str) -> None:
    """记录本次响应的缓存状态，由中间件写入 X-Cache 响应头。"""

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


def _upstream_error(exc: Exception) -> ApiError:
    """把上游异常映射为契约 §2 的错误。"""

    if isinstance(exc, UpstreamUnavailable):
        return ApiError(503, exc.detail, code=ErrorCode.UPSTREAM_UNAVAILABLE)
    if isinstance(exc, UpstreamError):
        return ApiError(502, exc.detail, code=ErrorCode.UPSTREAM_ERROR)
    logger.warning("上游调用出现未知异常：%s", exc, exc_info=True)
    return ApiError(502, _UPSTREAM_GENERIC, code=ErrorCode.UPSTREAM_ERROR)


# ---------------------------------------------------------------------------
# 基础
# ---------------------------------------------------------------------------
@api_router.get(
    "/health",
    tags=["基础"],
    summary="健康检查",
    description="轻量探针：不访问上游、不写库。适合监控 / 负载均衡使用。",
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
        "按 meta TTL（默认 1 天）缓存。"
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
    include_in_schema=False,
)
async def openapi_json(request: Request) -> JSONResponse:
    _set_cache(request, "BYPASS")
    return JSONResponse(request.app.openapi())


@api_router.get(
    "/docs.md",
    tags=["基础"],
    summary="Markdown 版接口文档",
    description="返回仓库 docs/API.md 原文（text/markdown）。",
    include_in_schema=False,
)
async def docs_markdown(request: Request) -> FileResponse:
    _set_cache(request, "BYPASS")
    path = Path(__file__).resolve().parents[2] / "docs" / "API.md"
    if not path.is_file():
        raise ApiError(404, "文档未找到", code=ErrorCode.NOT_FOUND)
    return FileResponse(path, media_type="text/markdown; charset=utf-8")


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
        "keywords 为二步筛选关键词（逗号或中文逗号分隔，最多 20 个、每个 ≤64 字符）："
        "拼进上游搜索词并在返回前做 AND 校验（title/text/tags/author），响应回显归一化数组。"
        "服务端按 (provider|feed|source|game|keyword|cursor|keywords) 缓存 feed_ttl 秒，"
        "过期先返回旧值（STALE）并后台刷新；refresh=1 跳过缓存。"
    ),
)
async def feed(
    request: Request,
    ctx: CtxDep,
    provider: str = Query(
        default="miyoushe", description="数据源：miyoushe / skland / kuro / hoyolab / x"
    ),
    game: str | None = Query(default=None, description="游戏名或别名；省略=该源首款游戏"),
    source: str = Query(default="hot", description="来源 id（见 /api/meta）"),
    keyword: str = Query(default="", description="source=search 时必填"),
    keywords: str = Query(
        default="",
        description=(
            "二步筛选关键词，逗号或中文逗号分隔（最多 20 个、每个 ≤64 字符）；"
            "会拼进上游搜索词并做返回前 AND 校验"
        ),
    ),
    count: int | None = Query(default=None, description="图片张数；省略或 0 = 全部"),
    cursor: str | None = Query(default=None, description="上页 next_cursor；省略 = 第一页"),
    refresh: int = Query(default=0, ge=0, le=1, description="1 = 跳过缓存"),
) -> dict[str, Any]:
    source_provider = _resolve_provider(ctx, provider)
    game_spec = _resolve_game(source_provider, game)
    if game_spec.source(source) is None:
        raise ApiError(400, f"暂不支持该来源：{source}", code=ErrorCode.BAD_REQUEST)
    search_keyword = (keyword or "").strip()
    if source == "search" and not search_keyword:
        raise ApiError(400, "请指定搜索内容", code=ErrorCode.BAD_REQUEST)
    try:
        limit = optional_count(count, maximum=MAX_COUNT, field="图片数量")
        cursor_value = normalize_cursor(cursor)
        keyword_values = normalize_keywords(keywords)
    except ValueError as exc:
        raise ApiError(400, str(exc), code=ErrorCode.BAD_REQUEST) from exc

    try:
        result = await ctx.feed(
            source_provider,
            game_spec,
            source,
            keyword=search_keyword,
            cursor=cursor_value,
            keywords=keyword_values,
            refresh=bool(refresh),
        )
    except Exception as exc:
        raise _upstream_error(exc) from exc

    payload = result.payload
    posts = payload.get("posts") if isinstance(payload.get("posts"), list) else []
    _set_cache(request, result.cache)
    return {
        "provider": source_provider.id,
        "game": game_spec.name,
        "source": source,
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
        "按帖子 ID 取详情（三个 source 通用）。不存在返回 404 not_found；上游故障 502。"
        "按 post_id 缓存 post_ttl 秒，refresh=1 跳过缓存。"
    ),
)
async def post_detail(
    post_id: str,
    request: Request,
    ctx: CtxDep,
    provider: str = Query(
        default="miyoushe", description="数据源：miyoushe / skland / kuro / hoyolab / x"
    ),
    refresh: int = Query(default=0, ge=0, le=1, description="1 = 跳过缓存"),
) -> dict[str, Any]:
    source_provider = _resolve_provider(ctx, provider)
    try:
        pid = validate_post_id(post_id)
        # 契约：米游社 / 库街区 / HoYoLAB 帖子 ID 必须纯数字；森空岛允许字母数字
        if source_provider.id in {"miyoushe", "kuro", "hoyolab"} and not pid.isdigit():
            raise ValueError("帖子 ID 应为数字")
    except ValueError as exc:
        raise ApiError(400, str(exc), code=ErrorCode.BAD_REQUEST) from exc
    try:
        result = await ctx.post(source_provider, pid, refresh=bool(refresh))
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
    summary="图片流式代理",
    description=(
        "把白名单内 CDN 图片流式透传（64 KiB 分块、不落盘、不跟随重定向）。"
        "只接受 https、443 端口、provider 白名单域名、无 userinfo、长度 ≤2048 的地址。"
        "响应 Cache-Control: public, max-age=86400。"
    ),
)
async def image(
    request: Request,
    ctx: CtxDep,
    url: str = Query(default="", description="图片地址（https）"),
    provider: str | None = Query(default=None, description="限定白名单分组（可选）"),
) -> StreamingResponse:
    _set_cache(request, "BYPASS")
    try:
        safe_url = validate_image_url(url, provider)
    except ValueError as exc:
        raise ApiError(400, str(exc), code=ErrorCode.BAD_REQUEST) from exc
    try:
        stream = await ctx.images.open(safe_url)
    except Exception as exc:
        raise _upstream_error(exc) from exc

    headers = {"Cache-Control": "public, max-age=86400"}

    async def _body():
        try:
            async for chunk in stream.iter_bytes():
                if chunk:
                    yield chunk
        finally:
            await stream.aclose()

    return StreamingResponse(_body(), media_type=stream.content_type, headers=headers)


@api_router.get(
    "/download",
    tags=["图片"],
    summary="单图下载中转（attachment）",
    description=(
        "白名单校验与 /api/image 相同；以 Content-Disposition: attachment 返回，"
        "供无 CORS 的源（森空岛）下载。单文件上限 20 MB。"
    ),
)
async def download(
    request: Request,
    ctx: CtxDep,
    url: str = Query(default="", description="图片地址（https）"),
    provider: str | None = Query(default=None, description="限定白名单分组（可选）"),
) -> Response:
    _set_cache(request, "BYPASS")
    try:
        safe_url = validate_image_url(url, provider)
    except ValueError as exc:
        raise ApiError(400, str(exc), code=ErrorCode.BAD_REQUEST) from exc

    max_bytes = int(ctx.settings.download_max_bytes)
    try:
        content, content_type = await ctx.images.read(safe_url, max_bytes=max_bytes)
    except ImageTooLarge as exc:
        raise ApiError(502, str(exc), code=ErrorCode.UPSTREAM_ERROR) from exc
    except Exception as exc:
        raise _upstream_error(exc) from exc

    name = filename_for(safe_url)
    headers = {
        "Content-Disposition": f"attachment; filename*=UTF-8''{name}",
        "Content-Length": str(len(content)),
        "Cache-Control": "public, max-age=86400",
    }
    return Response(content=content, media_type=content_type, headers=headers)


def _uptime(ctx: AppContext) -> float:
    import time

    return time.monotonic() - ctx.started_at
