"""应用装配：create_app() 工厂 + 模块级 app 实例。"""

from __future__ import annotations

import hmac
import logging
import uuid
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import __version__
from .config import Settings
from .constants import API_VERSION, APP_NAME
from .errors import STATUS_TO_CODE, ErrorCode
from .routes import api_router, media_router
from .services import AppContext

logger = logging.getLogger(__name__)

#: 始终免鉴权的路径（监控探针 / 接口文档）
_OPEN_PATHS = frozenset(
    {
        "/api/health",
        "/api/version",
        "/api/openapi.json",
        "/api/docs.md",
        "/docs",
        "/redoc",
        "/openapi.json",
        "/api.html",
    }
)

API_DESCRIPTION = """
米游社 Cos 画廊的对外 HTTP API（v{version}）。

- **基地址**：`http://<host>:<port>`，接口统一前缀 `/api`，图片归档在 `/media`。
- **语义版本**：当前为 **v{api_version}**，随每个响应头 `X-API-Version` 返回；不兼容变更将另开 `/api/v2`，不改现有语义。
- **鉴权（可选）**：服务端设置 `COS_API_TOKEN` 后，除 `/api/health`、`/api/version` 与文档外都需带
  `Authorization: Bearer <token>` 或 `X-API-Key: <token>`；未设置则完全开放。
- **错误模型**：失败统一返回 `{{"detail": 中文说明, "code": 机器可读错误码, "request_id": 请求 ID}}`。
- **追踪**：每个响应都带 `X-Request-ID`（也可由调用方传入同名请求头）。
- **时间**：所有时间字段为 ISO 8601 带本地时区（如 `2026-12-07T01:36:43+08:00`）；
  `created_at`（帖子/图片）为**秒级 Unix 时间戳**。
- **分页**：列表接口用 `limit`/`offset`；画廊 `/api/feed` 用上游游标 `cursor`/`next_cursor`。

完整中文文档见仓库 `docs/API.md`。
""".format(version=__version__, api_version=API_VERSION)

OPENAPI_TAGS: list[dict[str, Any]] = [
    {"name": "基础", "description": "健康检查、版本与元信息"},
    {"name": "画廊", "description": "帖子/图片列表（按游戏 + 来源），游标分页"},
    {"name": "帖子", "description": "单帖详情（原帖地址、图文、统计）"},
    {"name": "图片", "description": "图片字节流的后端代理兜底"},
    {"name": "收藏", "description": "收藏 CRUD（幂等）"},
    {"name": "下载", "description": "下载任务与归档管理"},
    {"name": "定时任务", "description": "按 HH:MM 定时抓取（服务器本地时区）"},
    {"name": "设置与统计", "description": "运行参数与统计信息"},
    {"name": "静态资源", "description": "已下载原图的访问入口"},
]


@asynccontextmanager
async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
    ctx: AppContext = app.state.ctx
    await ctx.start()
    try:
        yield
    finally:
        await ctx.stop()


def _error_payload(request: Request, detail: str, code: str) -> dict[str, Any]:
    return {
        "detail": detail,
        "code": code,
        "request_id": getattr(request.state, "request_id", None),
    }


def create_app(settings: Settings | None = None) -> FastAPI:
    """创建 FastAPI 应用；settings 省略时从 data/config.json + 环境变量加载。"""

    resolved = settings if settings is not None else Settings.load()
    app = FastAPI(
        title=APP_NAME + " API",
        version=__version__,
        description=API_DESCRIPTION,
        openapi_tags=OPENAPI_TAGS,
        license_info={"name": "MIT"},
        lifespan=_lifespan,
    )
    app.state.ctx = AppContext(resolved)

    app.include_router(api_router)
    app.include_router(media_router)

    @app.exception_handler(RequestValidationError)
    async def _validation_error_handler(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        logger.debug("请求参数校验失败 %s：%s", request.url.path, exc.errors())
        return JSONResponse(
            status_code=422,
            content=_error_payload(request, "请求参数校验失败", ErrorCode.VALIDATION_ERROR),
        )

    @app.exception_handler(StarletteHTTPException)
    async def _http_error_handler(
        request: Request, exc: StarletteHTTPException
    ) -> JSONResponse:
        detail = exc.detail if isinstance(exc.detail, str) else "请求失败"
        if detail == "Not Found":
            detail = "接口不存在"
        elif detail == "Method Not Allowed":
            detail = "不支持该请求方法"
        code = getattr(exc, "code", None) or STATUS_TO_CODE.get(
            exc.status_code, "error"
        )
        headers = getattr(exc, "headers", None)
        return JSONResponse(
            status_code=exc.status_code,
            content=_error_payload(request, detail, code),
            headers=headers,
        )

    @app.exception_handler(Exception)
    async def _unhandled_handler(request: Request, exc: Exception) -> JSONResponse:
        logger.exception("未处理异常 %s：%s", request.url.path, exc)
        return JSONResponse(
            status_code=500,
            content=_error_payload(request, "服务器内部错误", ErrorCode.INTERNAL_ERROR),
        )

    # ---- 中间件：越晚注册越靠外层 -------------------------------------
    # 1) 前端 HTML/JS/CSS 每次回源校验，避免「改了代码页面还是旧的」
    no_store_suffixes = (".html", ".js", ".css")

    @app.middleware("http")
    async def _no_store_frontend(request: Request, call_next):  # type: ignore[no-untyped-def]
        response = await call_next(request)
        path = request.url.path
        if path in ("/", "/index.html") or path.endswith(no_store_suffixes):
            response.headers["Cache-Control"] = "no-store, must-revalidate"
            response.headers["Pragma"] = "no-cache"
        return response

    # 2) 可选鉴权（配置了 COS_API_TOKEN 才生效）
    token = str(resolved.api_token or "").strip()

    @app.middleware("http")
    async def _auth(request: Request, call_next):  # type: ignore[no-untyped-def]
        path = request.url.path
        if not token or not path.startswith("/api") or path in _OPEN_PATHS:
            return await call_next(request)
        header = request.headers.get("Authorization") or ""
        provided = ""
        if header.lower().startswith("bearer "):
            provided = header[7:].strip()
        if not provided:
            provided = (request.headers.get("X-API-Key") or "").strip()
        if not provided or not hmac.compare_digest(provided, token):
            return JSONResponse(
                status_code=401,
                content=_error_payload(
                    request, "未提供或提供了错误的 API 令牌", ErrorCode.UNAUTHORIZED
                ),
                headers={"WWW-Authenticate": "Bearer"},
            )
        return await call_next(request)

    # 3) 请求追踪 + API 版本头（在鉴权外层，保证 401 也带 X-Request-ID）
    @app.middleware("http")
    async def _request_context(request: Request, call_next):  # type: ignore[no-untyped-def]
        incoming = (request.headers.get("X-Request-ID") or "").strip()[:64]
        request_id = incoming or uuid.uuid4().hex[:12]
        request.state.request_id = request_id
        response = await call_next(request)
        response.headers["X-Request-ID"] = request_id
        response.headers["X-API-Version"] = API_VERSION
        return response

    # 4) CORS（最外层，保证错误响应也带跨域头）
    app.add_middleware(
        CORSMiddleware,
        allow_origins=resolved.cors_origin_list,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
        allow_headers=["*"],
        expose_headers=["X-Request-ID", "X-API-Version", "Content-Disposition"],
        max_age=600,
    )

    web_dir = resolved.web_dir
    if web_dir.is_dir():
        app.mount("/", StaticFiles(directory=str(web_dir), html=True), name="web")
        logger.info("已挂载前端静态目录：%s", web_dir)
    else:
        logger.warning("前端目录不存在：%s（仅提供 API）", web_dir)

        @app.get("/", include_in_schema=False)
        async def _root() -> JSONResponse:
            return JSONResponse(
                status_code=404,
                content={"detail": "前端资源未找到，请先构建 web/ 目录"},
            )

    return app


app = create_app()
