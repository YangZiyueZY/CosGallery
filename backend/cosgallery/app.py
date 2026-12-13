"""应用装配：create_app() 工厂（无模块级副作用）。

启动方式：uvicorn cosgallery.app:create_app --factory
（或 python -m cosgallery --port 8974）
"""

from __future__ import annotations

import logging
import uuid
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

import httpx
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import __version__
from .config import Settings
from .constants import API_VERSION, APP_NAME
from .errors import STATUS_TO_CODE, ErrorCode
from .ratelimit import RateLimiter, client_ip
from .routes import api_router
from .services import AppContext

logger = logging.getLogger(__name__)

SECURITY_HEADERS: dict[str, str] = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    "X-Frame-Options": "DENY",
}

OPENAPI_TAGS: list[dict[str, Any]] = [
    {"name": "基础", "description": "健康检查、元信息与文档"},
    {"name": "画廊", "description": "帖子/图片列表（按数据源 + 游戏 + 来源）"},
    {"name": "帖子", "description": "单帖详情"},
    {"name": "图片", "description": "白名单图片代理与单图下载中转"},
]

API_DESCRIPTION = """
cosgallery 公开只读 API（v{version}）。

- 基地址：http://<host>:<port>，接口统一前缀 /api，全部为 GET 只读。
- 语义版本：当前 v{api_version}，随每个响应头 X-API-Version 返回。
- 响应头：X-Request-ID、X-API-Version、X-Cache(HIT|MISS|STALE|STALE-ERROR|BYPASS)、
  X-RateLimit-Limit/Remaining/Reset（限流）。
- 错误模型：失败统一返回 detail / code / request_id 三个字段。
- 数据源：米游社（miyoushe）、森空岛（skland）、库街区（kuro）、HoYoLAB（hoyolab），
  游戏与来源以 /api/meta 为准。
- 缓存：feed 600s、帖子 1800s、meta 86400s；过期先返回旧值并后台刷新。
""".format(version=__version__, api_version=API_VERSION)


def _error_payload(request: Request, detail: str, code: str) -> dict[str, Any]:
    return {
        "detail": detail,
        "code": code,
        "request_id": getattr(request.state, "request_id", None),
    }


def create_app(
    settings: Settings | None = None,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> FastAPI:
    """创建 FastAPI 应用（工厂）。settings 省略时从环境变量加载。"""

    resolved = settings if settings is not None else Settings.load()

    @asynccontextmanager
    async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
        ctx: AppContext = app.state.ctx
        await ctx.start()
        try:
            yield
        finally:
            await ctx.stop()

    app = FastAPI(
        title=APP_NAME + " API",
        version=__version__,
        description=API_DESCRIPTION,
        openapi_tags=OPENAPI_TAGS,
        license_info={"name": "MIT"},
        lifespan=_lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.state.ctx = AppContext(resolved, transport=transport)
    app.state.limiter = RateLimiter(
        capacity=resolved.rate_limit_capacity,
        refill_per_sec=resolved.rate_limit_refill_per_sec,
    )

    app.include_router(api_router)

    # ---- 异常处理 -------------------------------------------------------
    @app.exception_handler(RequestValidationError)
    async def _validation_error_handler(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        logger.debug("请求参数校验失败 %s：%s", request.url.path, exc.errors())
        return JSONResponse(
            status_code=400,
            content=_error_payload(request, "请求参数校验失败", ErrorCode.BAD_REQUEST),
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
            exc.status_code, ErrorCode.BAD_REQUEST
        )
        return JSONResponse(
            status_code=exc.status_code,
            content=_error_payload(request, detail, code),
            headers=getattr(exc, "headers", None),
        )

    @app.exception_handler(Exception)
    async def _unhandled_handler(request: Request, exc: Exception) -> JSONResponse:
        logger.exception("未处理异常 %s：%s", request.url.path, exc)
        return JSONResponse(
            status_code=500,
            content=_error_payload(request, "服务器内部错误", ErrorCode.INTERNAL_ERROR),
        )

    # ---- 中间件：先注册的在内层，后注册的在外层 -------------------------
    # 执行顺序（外 -> 内）：CORS -> 安全响应头 -> 请求上下文 -> 限流 -> 路由
    limiter: RateLimiter = app.state.limiter

    @app.middleware("http")
    async def _rate_limit(request: Request, call_next):  # type: ignore[no-untyped-def]
        path = request.url.path
        if not path.startswith("/api") or path == "/api/health":
            return await call_next(request)
        ip = client_ip(request, trust_proxy=resolved.trust_proxy_headers)
        decision = limiter.decision(ip)
        if not decision.allowed:
            return JSONResponse(
                status_code=429,
                content=_error_payload(request, "请求过于频繁，请稍后重试", ErrorCode.RATE_LIMITED),
                headers=decision.headers(),
            )
        response = await call_next(request)
        response.headers.update(decision.headers())
        return response

    @app.middleware("http")
    async def _request_context(request: Request, call_next):  # type: ignore[no-untyped-def]
        incoming = (request.headers.get("X-Request-ID") or "").strip()[:64]
        request_id = incoming or uuid.uuid4().hex[:12]
        request.state.request_id = request_id
        request.state.cache = "BYPASS"
        response = await call_next(request)
        response.headers["X-Request-ID"] = request_id
        response.headers["X-API-Version"] = API_VERSION
        response.headers["X-Cache"] = getattr(request.state, "cache", "BYPASS")
        return response

    @app.middleware("http")
    async def _security_headers(request: Request, call_next):  # type: ignore[no-untyped-def]
        response = await call_next(request)
        for name, value in SECURITY_HEADERS.items():
            response.headers.setdefault(name, value)
        return response

    app.add_middleware(
        CORSMiddleware,
        allow_origins=resolved.cors_origin_list,
        allow_credentials=False,
        allow_methods=["GET", "OPTIONS", "HEAD"],
        allow_headers=["*"],
        expose_headers=[
            "X-Request-ID",
            "X-API-Version",
            "X-Cache",
            "X-RateLimit-Limit",
            "X-RateLimit-Remaining",
            "X-RateLimit-Reset",
            "Retry-After",
            "Content-Disposition",
        ],
        max_age=600,
    )

    return app
