/** 统一错误模型：见 docs/API-CONTRACT.md 第 2 节。 */

export type ErrorCode =
  | "bad_request"
  | "not_found"
  | "rate_limited"
  | "upstream_error"
  | "upstream_unavailable"
  | "internal_error";

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly headers: Record<string, string>;

  constructor(status: number, detail: string, code: ErrorCode, headers: Record<string, string> = {}) {
    super(detail);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export function badRequest(detail: string): ApiError {
  return new ApiError(400, detail, "bad_request");
}

export function notFound(detail = "资源不存在"): ApiError {
  return new ApiError(404, detail, "not_found");
}

export function rateLimited(detail: string, headers: Record<string, string> = {}): ApiError {
  return new ApiError(429, detail, "rate_limited", headers);
}

export function upstreamBadGateway(detail = "上游请求失败，请稍后重试"): ApiError {
  return new ApiError(502, detail, "upstream_error");
}

export function upstreamUnavailable(detail = "上游连续失败，正在降级"): ApiError {
  return new ApiError(503, detail, "upstream_unavailable");
}

export function internalError(detail = "服务内部错误"): ApiError {
  return new ApiError(500, detail, "internal_error");
}

/** 上游（米游社 / 森空岛 / 库街区）内部异常；路由层负责转成 502/503。 */
export class UpstreamError extends Error {
  constructor(
    readonly detail: string,
    readonly providerId = "",
    readonly cause?: unknown
  ) {
    super(detail);
    this.name = "UpstreamError";
  }
}
