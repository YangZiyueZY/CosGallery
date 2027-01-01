"""统一错误模型：稳定错误码、结构化错误响应与上游异常类型（契约 §2）。"""

from __future__ import annotations

from typing import Any, Final

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict


class ErrorCode:
    """稳定的错误码枚举（v1 内不会改名）。"""

    BAD_REQUEST: Final[str] = "bad_request"
    NOT_FOUND: Final[str] = "not_found"
    RATE_LIMITED: Final[str] = "rate_limited"
    UPSTREAM_ERROR: Final[str] = "upstream_error"
    UPSTREAM_UNAVAILABLE: Final[str] = "upstream_unavailable"
    INTERNAL_ERROR: Final[str] = "internal_error"


#: HTTP 状态码 -> 默认错误码（业务层没指定时的兜底）
STATUS_TO_CODE: Final[dict[int, str]] = {
    400: ErrorCode.BAD_REQUEST,
    404: ErrorCode.NOT_FOUND,
    429: ErrorCode.RATE_LIMITED,
    500: ErrorCode.INTERNAL_ERROR,
    502: ErrorCode.UPSTREAM_ERROR,
    503: ErrorCode.UPSTREAM_UNAVAILABLE,
}


class ErrorResponse(BaseModel):
    """失败响应体（OpenAPI 文档用）。"""

    model_config = ConfigDict(
        json_schema_extra={
            "example": {
                "detail": "暂不支持该游戏：崩坏2",
                "code": "bad_request",
                "request_id": "8f3c1a7b2d54",
            }
        }
    )

    detail: str
    code: str
    request_id: str | None = None


#: 给路由用的默认错误响应声明（让 /docs 里每个接口都带错误结构）
ERROR_RESPONSES: Final[dict[int | str, dict[str, Any]]] = {
    400: {"model": ErrorResponse, "description": "参数不合法 / 业务校验失败"},
    404: {"model": ErrorResponse, "description": "资源不存在"},
    429: {"model": ErrorResponse, "description": "触发限流（带 Retry-After 与 X-RateLimit-*）"},
    500: {"model": ErrorResponse, "description": "服务器内部错误"},
    502: {
        "model": ErrorResponse,
        "description": (
            "上游（米游社 / 森空岛 / 库街区 / QQ 频道 / 微博 / Bilibili / HoYoLAB / X-Proxy）请求失败"
        ),
    },
    503: {"model": ErrorResponse, "description": "上游连续失败，正在降级"},
}


class ApiError(HTTPException):
    """带稳定错误码的 HTTPException。"""

    def __init__(
        self,
        status_code: int,
        detail: str,
        *,
        code: str | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(status_code=status_code, detail=detail, headers=headers)
        self.code = code or STATUS_TO_CODE.get(status_code, ErrorCode.BAD_REQUEST)


class UpstreamError(RuntimeError):
    """上游（各数据源）请求失败；路由层映射为 502 upstream_error。"""

    def __init__(self, detail: str = "上游请求失败，请稍后重试", *, status: int = 502) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status = status


class InvalidCursorError(UpstreamError, ValueError):
    """翻页游标语法非法：同时是 UpstreamError 与 ValueError 的子类，路由映射 400 bad_request。"""

    def __init__(self, detail: str = "翻页游标无效") -> None:
        super().__init__(detail, status=400)


class UpstreamUnavailable(UpstreamError):
    """上游连续失败、正在降级；映射为 503 upstream_unavailable。"""

    def __init__(self, detail: str = "上游暂时不可用，请稍后重试") -> None:
        super().__init__(detail, status=503)
