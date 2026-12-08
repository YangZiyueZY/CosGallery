/** GET /api/health：轻量探针，不访问上游、不写库。 */

import type { Hono } from "hono";
import { envStr, jsonResponse } from "../lib/http";
import { isoNow, roundUptime } from "../lib/time";
import type { AppEnv } from "../types";

/**
 * 模块级初始化时间。Workers 里模块级 Date.now() 可能被折叠成 0，
 * 这里改为「首次请求时落定」，保证 uptime 从 0 开始递增。
 */
let startedAt = 0;

export function registerHealthRoutes(app: Hono<AppEnv>): void {
  app.get("/api/health", (c) => {
    const services = c.get("services");
    const nowMs = services.now();
    if (!startedAt) startedAt = nowMs;
    const env = c.env ?? ({} as AppEnv["Bindings"]);
    return jsonResponse({
      status: "ok",
      version: envStr(env.APP_VERSION, "1.0.0"),
      api_version: envStr(env.API_VERSION, "1"),
      now: isoNow(nowMs),
      uptime: roundUptime((nowMs - startedAt) / 1000)
    });
  });
}
