"""统一错误模型：稳定错误码 + 结构化错误响应。

对外约定（v1）：
- 所有失败响应都是 `{"detail": 中文说明, "code": 机器可读错误码, "request_id": 请求 ID}`；
- `detail` 的文案与历史版本保持一致（老调用方按文案分支不受影响）；
- `code` 才是新增的、供程序分支判断的稳定标识；
- `request_id` 与响应头 `X-Request-ID` 相同，便于双方对日志。
"""

from __future__ import annotations

from typing import Any, Final

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict


class ErrorCode:
    """稳定的错误码枚举（v1 内不会改名）。"""

    BAD_REQUEST: Final[str] = "bad_request"
    UNAUTHORIZED: Final[str] = "unauthorized"
    FORBIDDEN: Final[str] = "forbidden"
    NOT_FOUND: Final[str] = "not_found"
    METHOD_NOT_ALLOWED: Final[str] = "method_not_allowed"
    VALIDATION_ERROR: Final[str] = "validation_error"
    RATE_LIMITED: Final[str] = "rate_limited"
    INTERNAL_ERROR: Final[str] = "internal_error"
    UPSTREAM_ERROR: Final[str] = "upstream_error"


#: HTTP 状态码 -> 默认错误码（业务层没指定时的兜底）
STATUS_TO_CODE: Final[dict[int, str]] = {
    400: ErrorCode.BAD_REQUEST,
    401: ErrorCode.UNAUTHORIZED,
    403: ErrorCode.FORBIDDEN,
    404: ErrorCode.NOT_FOUND,
    405: ErrorCode.METHOD_NOT_ALLOWED,
    409: "conflict",
    422: ErrorCode.VALIDATION_ERROR,
    429: ErrorCode.RATE_LIMITED,
    500: ErrorCode.INTERNAL_ERROR,
    502: ErrorCode.UPSTREAM_ERROR,
    503: "upstream_unavailable",
    504: "upstream_timeout",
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
    401: {"model": ErrorResponse, "description": "缺少或错误的 API 令牌（服务端开启鉴权时）"},
    404: {"model": ErrorResponse, "description": "资源不存在"},
    422: {"model": ErrorResponse, "description": "请求参数校验失败"},
    500: {"model": ErrorResponse, "description": "服务器内部错误"},
    502: {"model": ErrorResponse, "description": "上游（米游社）请求失败"},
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
