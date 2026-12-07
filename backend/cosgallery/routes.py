"""HTTP 路由：/api/* 与 /media/*。"""

from __future__ import annotations

import asyncio
import logging
import random as random_module
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Annotated, Any, Final

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from . import __version__
from .constants import (
    ALL_SOURCES,
    API_VERSION,
    APP_NAME,
    GAMES,
    GOOD_UNSUPPORTED_GAMES,
    IMAGE_MODES,
    POST_NOT_FOUND,
    POST_SLUGS,
    POST_URL_TEMPLATE,
    SCHEDULE_KINDS,
    SEARCH_SOURCE,
    SOURCES,
    game_names,
    post_url,
    resolve_game,
)
from .errors import ERROR_RESPONSES, ApiError, ErrorCode
from .services import (
    MAX_DOWNLOAD_IMAGES,
    MAX_DOWNLOAD_PAGES,
    AppContext,
    flatten_images,
    task_url,
)
from .utils import (
    content_type_for,
    dir_stats,
    is_within,
    iso_now,
    normalize_cursor,
    optional_count,
    validate_image_url,
)

logger = logging.getLogger(__name__)

api_router = APIRouter(prefix="/api", responses=ERROR_RESPONSES)
media_router = APIRouter(responses=ERROR_RESPONSES)

_TIME_PATTERN: Final[str] = r"^([01][0-9]|2[0-3]):[0-5][0-9]$"
_MAX_LIMIT: Final[int] = 500


async def get_ctx(request: Request) -> AppContext:
    """取应用上下文；未跑 lifespan（如 ASGITransport 测试）时按需初始化。"""

    ctx: AppContext | None = getattr(request.app.state, "ctx", None)
    if ctx is None:  # pragma: no cover - 装配错误
        raise HTTPException(status_code=500, detail="服务尚未初始化")
    await ctx.ensure_ready()
    return ctx


CtxDep = Annotated[AppContext, Depends(get_ctx)]


# ---------------------------------------------------------------------------
# 请求模型
# ---------------------------------------------------------------------------
class FavoriteIn(BaseModel):
    image_url: str
    post_id: str | None = None
    title: str | None = None
    author: str | None = None
    game: str | None = None
    kind: str | None = None


class DownloadIn(BaseModel):
    game: str | None = None
    kind: str | None = None
    keyword: str | None = ""
    count: int | None = None
    random: bool = False
    image_url: str | None = None
    post_id: str | None = None
    title: str | None = None
    author: str | None = None


class ScheduleIn(BaseModel):
    game: str
    kind: str
    time: str
    count: int | None = None  # 省略或 0 = 全部图片
    download: bool = True
    enabled: bool = True


class SchedulePatch(BaseModel):
    enabled: bool | None = None
    time: str | None = None
    count: int | None = None
    download: bool | None = None


class ConfigPatch(BaseModel):
    proxy: str | None = None
    timeout: float | None = Field(default=None, gt=0)
    cache_ttl: int | None = Field(default=None, ge=0, le=86400)
    concurrency: int | None = Field(default=None, ge=1, le=16)
    image_mode: str | None = None  # direct | proxy，路由层做枚举校验


# ---------------------------------------------------------------------------
# 基础
# ---------------------------------------------------------------------------
@api_router.get(
    "/health",
    tags=["基础"],
    summary="健康检查",
    description="轻量探针：不访问上游、不写库。适合 K8s/负载均衡/监控使用。",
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
    "/version",
    tags=["基础"],
    summary="版本信息",
    description="返回应用版本与 API 语义版本，可用于客户端兼容性判断。",
)
async def version() -> dict[str, Any]:
    return {"app": APP_NAME, "version": __version__, "api_version": API_VERSION}


@api_router.get(
    "/openapi.json",
    tags=["基础"],
    summary="OpenAPI 3 规范（JSON）",
    description="与根路径 /openapi.json 内容相同；当服务被反向代理到 /api 前缀下时更方便。",
    include_in_schema=False,
)
async def openapi_alias(request: Request) -> JSONResponse:
    return JSONResponse(request.app.openapi())


@api_router.get(
    "/docs.md",
    tags=["基础"],
    summary="Markdown 版接口文档",
    description="返回仓库 docs/API.md 的原文（text/markdown），便于离线阅读或镜像到别的知识库。",
)
async def docs_markdown() -> FileResponse:
    # 文档在仓库根 docs/（backend/cosgallery/routes.py -> 上溯 3 级）
    path = Path(__file__).resolve().parents[2] / "docs" / "API.md"
    if not path.is_file():
        raise ApiError(404, "文档未找到", code=ErrorCode.NOT_FOUND)
    return FileResponse(path, media_type="text/markdown; charset=utf-8")


@api_router.get(
    "/meta",
    tags=["基础"],
    summary="能力与配置元信息",
    description="游戏/来源枚举、原帖地址模板、当前运行参数与是否开启鉴权。客户端首次接入时调用。",
)
async def meta(ctx: CtxDep) -> dict[str, Any]:
    return {
        "app": APP_NAME,
        "version": __version__,
        "api_version": API_VERSION,
        "games": game_names(),
        "sources": list(SOURCES),
        "search_source": SEARCH_SOURCE,
        "limits": {"max_images": None, "unlimited": True},
        "post_url": {"template": POST_URL_TEMPLATE, "slugs": dict(POST_SLUGS)},
        "auth_required": ctx.settings.auth_enabled,
        "config": ctx.settings.to_config_dict(),
    }


# ---------------------------------------------------------------------------
# 画廊 feed
# ---------------------------------------------------------------------------
@api_router.get(
    "/feed",
    tags=["画廊"],
    summary="帖子/图片列表（游标分页）",
    description="按「游戏 + 来源」取一页帖子，并把每帖的配图展开成扁平图片列表。\n\n- count 省略或 0 = 本页全部图片（不截断）；\n- cursor 传上一页的 next_cursor 取下一页，has_more=false 表示到底；\n- 热门/最新/搜索支持翻页；日/周/月榜与精品是一次性榜单（固定 20 帖，忽略 cursor）；\n- 返回的 posts[] 与 images[] 都带 post_url（米游社原帖地址）。\n\n服务端按 (game, kind, keyword, cursor) 缓存 cache_ttl 秒，refresh=1 跳过缓存。",
)
async def feed(
    ctx: CtxDep,
    game: str = Query(default="原神", description="游戏名或别名"),
    kind: str = Query(default="热门", description="来源"),
    count: int | None = Query(default=None, description="图片张数；省略或 0 = 全部"),
    keyword: str = Query(default=""),
    cursor: str | None = Query(default=None, description="上一页的 next_cursor；省略 = 第一页"),
    refresh: int = Query(default=0, description="1 表示跳过 feed 缓存"),
) -> dict[str, Any]:
    info = resolve_game(game)
    if info is None:
        raise HTTPException(status_code=400, detail=f"暂不支持该游戏：{game}")
    if kind not in ALL_SOURCES:
        raise HTTPException(status_code=400, detail="不支持的榜单类型")
    if kind == "精品" and info.name in GOOD_UNSUPPORTED_GAMES:
        raise HTTPException(status_code=400, detail=f"{info.name}暂不支持精品榜单")
    search_keyword = (keyword or "").strip()
    if kind == SEARCH_SOURCE and not search_keyword:
        raise HTTPException(status_code=400, detail="请指定搜索内容")

    try:
        limit = optional_count(count, field="图片数量")
        cursor_value = normalize_cursor(cursor)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    try:
        snapshot = await ctx.feed.get(
            info, kind, search_keyword, cursor=cursor_value, refresh=bool(refresh)
        )
    except Exception as exc:  # 统一映射为 502（含无效/过期 cursor 的上游异常）
        raise _upstream_http_error(exc) from exc

    # count 省略/0 → limit=None → 返回本页全部图片（不设上限、不 clamp）
    images = flatten_images(snapshot.posts, limit)
    return {
        "game": info.name,
        "kind": kind,
        "keyword": search_keyword,
        "count": limit,
        "cursor": snapshot.cursor,
        "next_cursor": snapshot.next_cursor,
        "has_more": snapshot.has_more,
        "fetched_at": snapshot.fetched_at,
        "cached": snapshot.cached,
        "posts": snapshot.posts,
        "images": images,
    }


def _upstream_http_error(exc: Exception) -> HTTPException:
    from .client import UpstreamError

    if isinstance(exc, UpstreamError):
        return HTTPException(status_code=502, detail=exc.detail)
    logger.warning("上游调用出现未知异常：%s", exc, exc_info=True)
    return HTTPException(status_code=502, detail="米游社请求失败，请稍后重试")


# ---------------------------------------------------------------------------
# 图片流式代理（显示兜底；绝不落盘）
# ---------------------------------------------------------------------------
@api_router.get(
    "/image",
    tags=["图片"],
    summary="图片流式代理",
    description=(
        "把米游社 CDN 图片以流式方式透传（64 KiB 分块、不落盘）。"
        "用于客户端无法直连 upload-bbs.miyoushe.com 时兜底；"
        "只接受 https 且主机在 *.miyoushe.com / *.mihoyo.com 白名单内的地址。"
    ),
)
async def image(ctx: CtxDep, url: str = Query(default="", description="图片地址（https，米游社域名）")) -> StreamingResponse:
    try:
        safe_url = validate_image_url(url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    try:
        stream = await ctx.images.open(safe_url)
    except Exception as exc:
        raise _upstream_http_error(exc) from exc

    headers = {"Cache-Control": "no-store"}
    content_length = stream.content_length
    if content_length is not None:
        headers["Content-Length"] = str(content_length)

    async def _body() -> AsyncIterator[bytes]:
        try:
            async for chunk in stream.iter_bytes():
                yield chunk
        finally:
            await stream.aclose()

    return StreamingResponse(
        _body(), media_type=stream.content_type, headers=headers
    )


# ---------------------------------------------------------------------------
# 单帖详情
# ---------------------------------------------------------------------------
@api_router.get(
    "/posts/{post_id}",
    tags=["帖子"],
    summary="单帖详情",
    description=(
        "按帖子 ID 拉取米游社原帖详情：标题、作者、正文、图片列表（含尺寸）、话题与互动统计。"
        "帖子不存在/已删除返回 404（code=not_found）；上游故障返回 502（code=upstream_error）。"
        "详情按 post_id 缓存 cache_ttl 秒，refresh=1 跳过缓存。"
    ),
)
async def get_post(
    post_id: str,
    ctx: CtxDep,
    refresh: int = Query(default=0, ge=0, le=1, description="1 = 跳过详情缓存"),
) -> dict[str, Any]:
    pid = str(post_id or "").strip()
    if not pid.isdigit():
        raise ApiError(400, "帖子 ID 应为数字", code=ErrorCode.BAD_REQUEST)
    try:
        detail, cached = await ctx.posts.get(pid, refresh=bool(refresh))
    except Exception as exc:
        raise _upstream_http_error(exc) from exc
    if detail is None:
        raise ApiError(404, POST_NOT_FOUND, code=ErrorCode.NOT_FOUND)
    return {**detail, "cached": cached}


# ---------------------------------------------------------------------------
# 收藏
# ---------------------------------------------------------------------------
@api_router.get(
    "/favorites",
    tags=["收藏"],
    summary="收藏列表",
    description=(
        "按收藏时间倒序返回收藏图片。默认返回全部；传 limit/offset 时分页"
        "（响应里带 total / has_more，用于判断是否还有下一页）。"
    ),
)
async def list_favorites(
    ctx: CtxDep,
    limit: int | None = Query(default=None, ge=1, le=_MAX_LIMIT, description="每页条数；省略 = 全部"),
    offset: int = Query(default=0, ge=0, description="跳过条数"),
) -> dict[str, Any]:
    records = await ctx.db.list_favorites()
    total = len(records)
    window = records[offset:] if limit is None else records[offset : offset + limit]
    items = [_with_post_url(item) for item in window]
    return {
        "items": items,
        "total": total,
        "limit": limit,
        "offset": offset,
        "has_more": limit is not None and offset + len(items) < total,
    }


@api_router.get(
    "/favorites/{favorite_id}",
    tags=["收藏"],
    summary="单个收藏",
    description="按收藏 ID 取单条记录；不存在返回 404。",
)
async def get_favorite(favorite_id: int, ctx: CtxDep) -> dict[str, Any]:
    record = await ctx.db.get_favorite(favorite_id)
    if record is None:
        raise ApiError(404, "收藏不存在", code=ErrorCode.NOT_FOUND)
    return _with_post_url(record)


@api_router.post(
    "/favorites",
    status_code=status.HTTP_201_CREATED,
    tags=["收藏"],
    summary="新增收藏（按图片 URL 幂等）",
    description="图片地址已存在时返回 200 与已有记录，不会重复插入；新建返回 201。",
)
async def add_favorite(payload: FavoriteIn, ctx: CtxDep, response: Response) -> dict[str, Any]:
    image_url = (payload.image_url or "").strip()
    if not image_url:
        raise HTTPException(status_code=400, detail="图片地址不能为空")
    existing = await ctx.db.get_favorite_by_url(image_url)
    if existing is not None:
        response.status_code = status.HTTP_200_OK
        return _with_post_url(existing)
    item = await ctx.db.add_favorite(
        {
            "image_url": image_url,
            "post_id": payload.post_id,
            "title": payload.title,
            "author": payload.author,
            "game": payload.game,
            "kind": payload.kind,
            "created_at": iso_now(),
        }
    )
    return _with_post_url(item)


@api_router.delete(
    "/favorites/{favorite_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    tags=["收藏"],
    summary="取消收藏",
    description="成功返回 204；不存在返回 404。",
)
async def delete_favorite(favorite_id: int, ctx: CtxDep) -> Response:
    if not await ctx.db.delete_favorite(favorite_id):
        raise HTTPException(status_code=404, detail="收藏不存在")
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ---------------------------------------------------------------------------
# 下载
# ---------------------------------------------------------------------------
@api_router.post(
    "/download",
    status_code=status.HTTP_202_ACCEPTED,
    tags=["下载"],
    summary="创建下载任务",
    description=(
        "两种模式：带 image_url = 单图模式；不带则按 game + kind（+ keyword）跨页抓取列表。"
        "返回 202 与任务对象，用 task_id 轮询 /api/tasks/{task_id}。"
        "列表模式安全上限 10 页 / 1000 张。"
    ),
)
async def create_download(payload: DownloadIn, ctx: CtxDep) -> JSONResponse:
    if payload.image_url:
        task = await _create_single_download(ctx, payload)
    else:
        task = await _create_list_download(ctx, payload)
    body = dict(task)
    body["task_id"] = task["id"]
    return JSONResponse(body, status_code=status.HTTP_202_ACCEPTED)


async def _create_single_download(ctx: AppContext, payload: DownloadIn) -> dict[str, Any]:
    try:
        url = validate_image_url(payload.image_url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    game_label = "其他"
    if payload.game:
        info = resolve_game(payload.game)
        if info is None:
            raise HTTPException(status_code=400, detail=f"暂不支持该游戏：{payload.game}")
        game_label = info.name
    kind_label = payload.kind if payload.kind in ALL_SOURCES else "单图"
    images = [
        {
            "url": url,
            "post_id": payload.post_id or "",
            "title": payload.title or "",
            "author": payload.author or "",
            "created_at": 0,
        }
    ]
    return await ctx.downloads.enqueue(game=game_label, kind=kind_label, images=images)


async def _create_list_download(ctx: AppContext, payload: DownloadIn) -> dict[str, Any]:
    if not payload.game:
        raise HTTPException(status_code=400, detail="请指定游戏")
    info = resolve_game(payload.game)
    if info is None:
        raise HTTPException(status_code=400, detail=f"暂不支持该游戏：{payload.game}")
    kind = payload.kind or "热门"
    if kind not in ALL_SOURCES:
        raise HTTPException(status_code=400, detail="不支持的榜单类型")
    if kind == "精品" and info.name in GOOD_UNSUPPORTED_GAMES:
        raise HTTPException(status_code=400, detail=f"{info.name}暂不支持精品榜单")
    keyword = (payload.keyword or "").strip()
    if kind == SEARCH_SOURCE and not keyword:
        raise HTTPException(status_code=400, detail="请指定搜索内容")

    try:
        count = optional_count(payload.count, field="图片数量")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    # 列表模式跨页：count 省略/0 = 翻到上游 is_last；count=N = 跨页累计到 N 张。
    # 安全上限 10 页 / 1000 张，到达即停止并在任务里记录。
    try:
        pool, pages, capped = await ctx.feed.collect_images(info, kind, keyword, limit=count)
    except Exception as exc:
        raise _upstream_http_error(exc) from exc
    if not pool:
        raise HTTPException(status_code=400, detail="没有找到相关图片")
    if count is not None and len(pool) > count:
        pool = pool[:count]
    # random：跨页汇总之后统一抽样（顺序随机化）
    images = random_module.sample(pool, k=len(pool)) if payload.random else pool

    note: str | None = None
    if capped:
        note = (
            f"已到达跨页抓取上限（{MAX_DOWNLOAD_PAGES} 页 / {MAX_DOWNLOAD_IMAGES} 张），"
            f"本次抓取 {pages} 页共 {len(images)} 张，仅下载已收集的图片"
        )
    elif count is not None and count > MAX_DOWNLOAD_IMAGES:
        note = f"数量超过上限，仅下载前 {MAX_DOWNLOAD_IMAGES} 张"
    return await ctx.downloads.enqueue(game=info.name, kind=kind, images=images, note=note)


@api_router.get(
    "/tasks",
    tags=["下载"],
    summary="下载任务列表",
    description="内存中最近 20 条任务（服务重启后清空）。",
)
async def list_tasks(ctx: CtxDep) -> dict[str, Any]:
    return {"items": ctx.downloads.list()}


@api_router.get(
    "/tasks/{task_id}",
    tags=["下载"],
    summary="下载任务进度",
    description="status 变为 done 或 error 表示任务结束；不存在返回 404。",
)
async def get_task(task_id: str, ctx: CtxDep) -> dict[str, Any]:
    task = ctx.downloads.get(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="任务不存在")
    return task


def _with_post_url(record: dict[str, Any]) -> dict[str, Any]:
    """给收藏/归档记录补上米游社原帖地址（不写库，按 game + post_id 现算）。"""

    if not record.get("post_url"):
        record["post_url"] = post_url(record.get("game"), record.get("post_id"))
    return record


def _download_item(record: dict[str, Any]) -> dict[str, Any]:
    rel_path = str(record.get("rel_path") or "")
    return {
        "id": record.get("id"),
        "game": record.get("game"),
        "kind": record.get("kind"),
        "post_id": record.get("post_id"),
        "post_url": post_url(record.get("game"), record.get("post_id")),
        "image_url": record.get("image_url"),
        "title": record.get("title"),
        "author": record.get("author"),
        "name": Path(rel_path).name,
        "size": int(record.get("size") or 0),
        "url": task_url(rel_path) if rel_path else "",
        "created_at": record.get("created_at"),
    }


@api_router.get(
    "/downloads",
    tags=["下载"],
    summary="下载归档列表",
    description=(
        "按时间倒序返回已落盘的下载记录（含 /media 访问地址、体积、原帖地址）。"
        "支持按 game 过滤与 limit/offset 分页；响应带 total。"
    ),
)
async def list_downloads(
    ctx: CtxDep,
    game: str | None = Query(default=None),
    limit: int = Query(default=100),
    offset: int = Query(default=0),
) -> dict[str, Any]:
    safe_limit = max(1, min(int(limit), _MAX_LIMIT))
    safe_offset = max(0, int(offset))
    game_filter = (game or "").strip() or None
    if game_filter is not None:
        info = resolve_game(game_filter)
        if info is not None:
            game_filter = info.name
    records, total = await ctx.db.list_downloads(game_filter, safe_limit, safe_offset)
    return {
        "items": [_download_item(record) for record in records],
        "total": total,
        "limit": safe_limit,
        "offset": safe_offset,
    }


@api_router.get(
    "/downloads/{download_id}",
    tags=["下载"],
    summary="单条下载归档",
    description="按归档 ID 取单条记录；不存在返回 404。",
)
async def get_download(download_id: int, ctx: CtxDep) -> dict[str, Any]:
    record = await ctx.db.get_download(download_id)
    if record is None:
        raise ApiError(404, "下载记录不存在", code=ErrorCode.NOT_FOUND)
    return _download_item(record)


@api_router.delete(
    "/downloads/{download_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    tags=["下载"],
    summary="删除归档",
    description="删除记录并同时删除磁盘文件；不存在返回 404。",
)
async def delete_download(download_id: int, ctx: CtxDep) -> Response:
    record = await ctx.db.get_download(download_id)
    if record is None:
        raise HTTPException(status_code=404, detail="下载记录不存在")
    rel_path = str(record.get("rel_path") or "")
    if rel_path:
        target = ctx.settings.download_root / rel_path
        if is_within(target, ctx.settings.download_root) and target.is_file():
            try:
                await asyncio.to_thread(target.unlink)
            except OSError as exc:  # 文件缺失不报错
                logger.warning("删除下载文件失败 %s：%s", target, exc)
    await ctx.db.delete_download(download_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ---------------------------------------------------------------------------
# 定时任务
# ---------------------------------------------------------------------------
def _schedule_item(record: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": int(record["id"]),
        "game": record.get("game"),
        "kind": record.get("kind"),
        "time": record.get("time"),
        "count": int(record.get("count") or 0),
        "download": bool(record.get("download")),
        "enabled": bool(record.get("enabled")),
        "last_run": record.get("last_run"),
        "last_status": record.get("last_status"),
        "created_at": record.get("created_at"),
    }


def _validate_schedule_fields(
    *, game: str | None, kind: str | None, time_value: str | None, count: int | None
) -> tuple[str, str, str | None, int | None]:
    game_name = game
    if game_name is not None:
        info = resolve_game(game_name)
        if info is None:
            raise HTTPException(status_code=400, detail=f"暂不支持该游戏：{game_name}")
        game_name = info.name
    if kind is not None and kind not in SCHEDULE_KINDS:
        raise HTTPException(status_code=400, detail="定时任务仅支持榜单类来源")
    if time_value is not None and not _is_valid_time(time_value):
        raise HTTPException(status_code=400, detail="时间格式应为 HH:MM（00:00–23:59）")
    if count is not None:
        try:
            optional_count(count, field="数量")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    return game_name or "", kind or "", time_value, count


def _is_valid_time(value: str) -> bool:
    import re

    return bool(re.match(_TIME_PATTERN, value or ""))


@api_router.get(
    "/schedules",
    tags=["定时任务"],
    summary="定时任务列表",
    description="返回全部定时任务（含启用状态、上次运行时间与结果）。",
)
async def list_schedules(ctx: CtxDep) -> dict[str, Any]:
    records = await ctx.db.list_schedules()
    return {"items": [_schedule_item(record) for record in records]}


@api_router.post(
    "/schedules",
    status_code=status.HTTP_201_CREATED,
    tags=["定时任务"],
    summary="新建定时任务",
    description="游戏/来源/时间（HH:MM，服务器本地时区）为必填；来源只能是榜单类，不含精品/搜索。",
)
async def create_schedule(payload: ScheduleIn, ctx: CtxDep) -> dict[str, Any]:
    game_name, kind, time_value, count = _validate_schedule_fields(
        game=payload.game, kind=payload.kind, time_value=payload.time, count=payload.count
    )
    record = await ctx.db.create_schedule(
        {
            "game": game_name,
            "kind": kind,
            "time": time_value,
            "count": int(count or 0),  # 0 = 全部图片
            "download": payload.download,
            "enabled": payload.enabled,
            "created_at": iso_now(),
        }
    )
    await ctx.scheduler.refresh()
    return _schedule_item(record)


@api_router.get(
    "/schedules/{schedule_id}",
    tags=["定时任务"],
    summary="单个定时任务",
    description="按任务 ID 查询；不存在返回 404。",
)
async def get_schedule(schedule_id: int, ctx: CtxDep) -> dict[str, Any]:
    record = await ctx.db.get_schedule(schedule_id)
    if record is None:
        raise ApiError(404, "定时任务不存在", code=ErrorCode.NOT_FOUND)
    return _schedule_item(record)


@api_router.patch(
    "/schedules/{schedule_id}",
    tags=["定时任务"],
    summary="修改定时任务",
    description="仅支持改 enabled / time / count / download；游戏与来源不可改。",
)
async def update_schedule(schedule_id: int, payload: SchedulePatch, ctx: CtxDep) -> dict[str, Any]:
    _validate_schedule_fields(
        game=None,
        kind=None,
        time_value=payload.time,
        count=payload.count,
    )
    patch = payload.model_dump(exclude_unset=True, exclude_none=True)
    record = await ctx.db.update_schedule(schedule_id, patch)
    if record is None:
        raise HTTPException(status_code=404, detail="定时任务不存在")
    await ctx.scheduler.refresh()
    return _schedule_item(record)


@api_router.delete(
    "/schedules/{schedule_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    tags=["定时任务"],
    summary="删除定时任务",
    description="成功返回 204；不存在返回 404。",
)
async def delete_schedule(schedule_id: int, ctx: CtxDep) -> Response:
    if not await ctx.db.delete_schedule(schedule_id):
        raise HTTPException(status_code=404, detail="定时任务不存在")
    await ctx.scheduler.refresh()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ---------------------------------------------------------------------------
# 设置与统计
# ---------------------------------------------------------------------------
@api_router.get(
    "/config",
    tags=["设置与统计"],
    summary="读取运行参数",
    description="返回当前生效的运行参数（代理、超时、缓存 TTL、并发、图片来源、下载目录）。",
)
async def get_config(ctx: CtxDep) -> dict[str, Any]:
    return ctx.settings.to_config_dict()


@api_router.put(
    "/config",
    tags=["设置与统计"],
    summary="修改运行参数（登录级操作）",
    description=(
        "部分更新运行参数并即时生效（重建上游客户端）。"
        "仅接受 proxy / timeout / cache_ttl / concurrency / image_mode；"
        "对外服务建议开启 COS_API_TOKEN，否则任何调用方都能改配置。"
    ),
)
async def put_config(payload: ConfigPatch, ctx: CtxDep) -> dict[str, Any]:
    patch = {
        key: value
        for key, value in payload.model_dump(exclude_unset=True).items()
        if value is not None
    }
    if "image_mode" in patch:
        mode = str(patch["image_mode"]).strip().lower()
        if mode not in IMAGE_MODES:
            raise HTTPException(status_code=400, detail="图片来源仅支持 direct 或 proxy")
        patch["image_mode"] = mode
    if not patch:
        return ctx.settings.to_config_dict()
    try:
        settings = await ctx.apply_config(patch)
    except HTTPException:
        raise
    except Exception as exc:
        from pydantic import ValidationError

        if isinstance(exc, ValidationError):
            message = exc.errors()[0].get("msg", "配置项不合法")
            raise HTTPException(status_code=400, detail=f"配置项不合法：{message}") from exc
        logger.exception("保存配置失败")
        raise HTTPException(status_code=500, detail="配置保存失败") from exc
    return settings.to_config_dict()


@api_router.get(
    "/stats",
    tags=["设置与统计"],
    summary="统计信息",
    description="收藏/下载/定时任务数量、归档体积与运行时长。",
)
async def stats(ctx: CtxDep) -> dict[str, Any]:
    favorites = await ctx.db.count("favorites")
    downloads = await ctx.db.count("downloads")
    schedules = await ctx.db.count("schedules")
    _download_files, download_bytes = await asyncio.to_thread(
        dir_stats, ctx.settings.download_root
    )
    return {
        "favorites": favorites,
        "downloads": downloads,
        "schedules": schedules,
        "download_bytes": download_bytes,
        "uptime": round(_uptime(ctx), 1),
    }


def _uptime(ctx: AppContext) -> float:
    import time

    return time.monotonic() - ctx.started_at


# v2 已移除 DELETE /api/cache：图片不再落盘，无缓存可清。

# ---------------------------------------------------------------------------
# /media 静态文件
# ---------------------------------------------------------------------------
@media_router.get(
    "/media/{rel_path:path}",
    tags=["静态资源"],
    summary="已下载原图",
    description=(
        "以文件流方式返回 data/downloads 下的原图（Content-Disposition: inline）。"
        "路径做了越界校验，越界或缺失一律 404。"
    ),
)
async def media(rel_path: str, ctx: CtxDep) -> FileResponse:
    root = ctx.settings.download_root
    target = root / rel_path
    if not is_within(target, root):
        raise HTTPException(status_code=404, detail="文件不存在")
    if not target.is_file():
        raise HTTPException(status_code=404, detail="文件不存在")
    filename = target.name
    return FileResponse(
        target,
        media_type=content_type_for(target),
        headers={
            "Content-Disposition": f"inline; filename*=UTF-8''{_quote_name(filename)}",
        },
    )


def _quote_name(name: str) -> str:
    from urllib.parse import quote

    return quote(name, safe="")
