/** GET /api/health：轻量探针，不访问上游、不写库。 */

import type { Hono } from "hono";
import { envStr, jsonResponse } from "../lib/http";
import { isoNow, roundUptime } from "../lib/time";
import type { AppEnv } from "../types";

const STARTED_AT = Date.now();

export function registerHealthRoutes(app: Hono<AppEnv>): void {
  app.get("/api/health", (c) => {
    const services = c.get("services");
    const nowMs = services.now();
    const env = c.env ?? ({} as AppEnv["Bindings"]);
    return jsonResponse({
      status: "ok",
      version: envStr(env.APP_VERSION, "1.0.0"),
      api_version: envStr(env.API_VERSION, "1"),
      now: isoNow(nowMs),
      uptime: roundUptime((nowMs - STARTED_AT) / 1000)
    });
  });
}
