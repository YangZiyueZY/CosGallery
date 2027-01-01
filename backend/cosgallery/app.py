"""应用装配：create_app() 工厂（无模块级副作用）。

启动方式：uvicorn cosgallery.app:create_app --factory
（或 python -m cosgallery --port 8974）
"""

from __future__ import annotations

import logging
import re
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any

import httpx
from fastapi import FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.datastructures import MutableHeaders
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.types import Message, Receive, Scope, Send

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

REQUEST_ID_PATTERN: re.Pattern[str] = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

OPENAPI_TAGS: list[dict[str, Any]] = [
    {"name": "基础", "description": "健康检查、元信息与文档"},
    {"name": "画廊", "description": "帖子/图片列表（按数据源 + 游戏 + 来源）"},
    {"name": "帖子", "description": "单帖详情"},
    {"name": "图片", "description": "白名单图片代理与单图下载中转"},
]

API_DESCRIPTION = f"""
cosgallery 公开只读 API（v{__version__}）。

- 基地址：http://<host>:<port>，接口统一前缀 /api，全部为 GET 只读。
- 语义版本：当前 v{API_VERSION}，随每个响应头 X-API-Version 返回。
- 响应头：X-Request-ID、X-API-Version、X-Cache(HIT|MISS|STALE|STALE-ERROR|BYPASS)、
  X-RateLimit-Limit/Remaining/Reset（限流）。
- 错误模型：失败统一返回 detail / code / request_id 三个字段。
- 数据源（固定顺序共 8 个）：米游社（miyoushe）、森空岛（skland）、库街区（kuro）、QQ 频道（qq）、
  微博（weibo，匿名游客 Cookie 走 weibo.com PC Ajax 搜索/详情接口）、
  Bilibili（bilibili，匿名 buvid Cookie 走专栏搜索接口 + 专栏详情页 __INITIAL_STATE__ 解析）、
  HoYoLAB（hoyolab）、X (Twitter)（x，经 X-Proxy 只读代理）。网页前端暂时隐藏 x（展示前 7 个数据源），
  但 /api/meta 返回全部 8 个，provider=x 可正常调用。游戏与来源以 /api/meta 为准（米游社 curated 已下线移除，
  QQ 仅支持 hot/latest；米游社 latest 按发布时间倒序）。
- 缓存：feed 600s、帖子 1800s（404 空结果仅 90s）、meta 600s；过期在 stale_grace（默认 3600s）内先返回旧值
  并后台刷新，后台刷新失败后返回 STALE-ERROR 旧值；refresh=1 失败有旧值时同样降级 STALE-ERROR。
- 媒体接口：/api/image 白名单图片兜底（拒 SVG、手动重定向 ≤3 跳）；/api/download 下载中转（attachment，上限 20MB）；
  /api/video 视频中转（白名单 qchannelvideo.photo.qq.com 与 f.video.weibocdn.com、Range 透传、
  Cache-Control: private, max-age=60）。微博图片（*.sinaimg.cn）与视频（f.video.weibocdn.com）有防盗链且不回 ACAO：
  /api/image 对 weibo 强制流式透传，上游请求带 Referer: https://weibo.com/。
  Bilibili 专栏图片（i0~i3.hdslb.com / *.hdslb.com）无需 Referer 且带 ACAO + 强缓存，前端直连，
  /api/image 默认 302 重定向（不强制流式）。
- 文档：/api/docs.md 与仓库 docs/API.md 同源；架构说明见 docs/API-ARCHITECTURE.md。
"""


def _error_payload(
    request_id: str | None, detail: str, code: str
) -> dict[str, Any]:
    return {
        "detail": detail,
        "code": code,
        "request_id": request_id,
    }


def _apply_response_headers(
    headers: MutableHeaders,
    *,
    path: str,
    status_code: int,
    request_id: str,
    cache: str,
) -> None:
    headers["X-Request-ID"] = request_id
    headers["X-API-Version"] = API_VERSION
    headers["X-Cache"] = cache
    is_media = path in {"/api/image", "/api/download"}
    success = 200 <= status_code < 300

    # /api/image 默认 302 到源站：按媒体成功响应处理缓存与安全头（不套 JSON 的 no-store/CSP）
    if path == "/api/image" and status_code == 302:
        headers["Cache-Control"] = "public, max-age=86400"
        headers["X-Content-Type-Options"] = "nosniff"
        headers["Referrer-Policy"] = "no-referrer"
        return

    if is_media and success:
        headers["Cache-Control"] = "public, max-age=86400"
        headers["X-Content-Type-Options"] = "nosniff"
        return

    if path == "/api/video" and success:
        headers["Cache-Control"] = "private, max-age=60"
        headers["X-Content-Type-Options"] = "nosniff"
        return

    if path == "/api/docs.md" and success:
        headers["Cache-Control"] = "public, max-age=300"
    else:
        headers["Cache-Control"] = "no-store"
    for name, value in SECURITY_HEADERS.items():
        headers.setdefault(name, value)


class _HeaderEnvelopeMiddleware:
    """最外层纯 ASGI 中间件：统一兜底 500 并给所有响应（含 4xx/5xx）写齐契约响应头。

    纯 ASGI 实现而非 BaseHTTPMiddleware，避免 ServerErrorMiddleware 在更外层生成 500
    响应时丢失自定义头与 CORS 头的竞态。
    """

    def __init__(self, app: Any, cors_origins: list[str] | None = None) -> None:
        self.app = app
        self.cors_origins = cors_origins or []

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        request = Request(scope)
        incoming = request.headers.get("X-Request-ID") or ""
        request_id = (
            incoming if REQUEST_ID_PATTERN.fullmatch(incoming) else uuid.uuid4().hex
        )
        scope.setdefault("state", {})
        scope["state"]["request_id"] = request_id
        scope["state"].setdefault("cache", "BYPASS")

        path = scope.get("path", "")
        started = False

        async def send_wrapper(message: Message) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                raw = list(message.get("headers", []))
                headers = MutableHeaders(raw=raw)
                cache = str(scope["state"].get("cache") or "BYPASS")
                _apply_response_headers(
                    headers,
                    path=path,
                    status_code=message["status"],
                    request_id=request_id,
                    cache=cache,
                )
                message = {**message, "headers": headers.raw}
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        except Exception as exc:
            if started:
                raise
            logger.exception("未处理异常 %s：%s", path, exc)
            response: Response = JSONResponse(
                status_code=500,
                content=_error_payload(
                    request_id, "服务器内部错误", ErrorCode.INTERNAL_ERROR
                ),
            )
            origin = request.headers.get("origin")
            if origin and ("*" in self.cors_origins or origin in self.cors_origins):
                response.headers["Access-Control-Allow-Origin"] = (
                    "*" if "*" in self.cors_origins else origin
                )
            await response(scope, receive, send_wrapper)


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
            content=_error_payload(
                request.state.request_id, "请求参数校验失败", ErrorCode.BAD_REQUEST
            ),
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
            content=_error_payload(request.state.request_id, detail, code),
            headers=getattr(exc, "headers", None),
        )

    # ---- 中间件：后注册在外层 -------------------------------------------
    limiter: RateLimiter = app.state.limiter

    @app.middleware("http")
    async def _rate_limit(
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        path = request.url.path
        if not path.startswith("/api") or path == "/api/health":
            return await call_next(request)
        ip = client_ip(request, trust_proxy=resolved.trust_proxy_headers)
        decision = limiter.decision(ip)
        if not decision.allowed:
            return JSONResponse(
                status_code=429,
                content=_error_payload(
                    request.state.request_id,
                    "请求过于频繁，请稍后重试",
                    ErrorCode.RATE_LIMITED,
                ),
                headers=decision.headers(),
            )
        response = await call_next(request)
        response.headers.update(decision.headers())
        return response

    # CORS 在限流之外：预检请求不受限流，跨域错误响应也带 CORS 头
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
    # 最外层契约头信封（在 CORS 之外，500 / 429 / 404 也带 CORS 响应头与统一头）
    app.add_middleware(_HeaderEnvelopeMiddleware, cors_origins=resolved.cors_origin_list)

    _original_openapi = app.openapi

    def _custom_openapi() -> dict[str, Any]:
        spec = _original_openapi()
        # 将 count 的 nullable anyOf 展平为带 minimum/maximum 的对象，与契约 OpenAPI 对齐
        for param in spec.get("paths", {}).get("/api/feed", {}).get("get", {}).get("parameters", []):
            if param.get("name") == "count":
                schema = param.get("schema", {})
                any_of = schema.get("anyOf")
                if isinstance(any_of, list):
                    merged = {k: v for item in any_of if isinstance(item, dict) for k, v in item.items()}
                    merged["nullable"] = True
                    param["schema"] = merged
        return spec

    app.openapi = _custom_openapi  # type: ignore[method-assign]
    return app
