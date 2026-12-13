/** GET /api/meta：provider / 游戏 / 来源枚举（本地生成，按 META_TTL 缓存）。 */

import type { Hono } from "hono";
import { metaCacheKey } from "../lib/cachekeys";
import { envStr, jsonResponse } from "../lib/http";
import { buildMetaPayload, type MetaPayload } from "../providers/catalog";
import type { AppEnv } from "../types";

export function registerMetaRoutes(app: Hono<AppEnv>): void {
  app.get("/api/meta", async (c) => {
    const services = c.get("services");
    const env = c.env ?? ({} as AppEnv["Bindings"]);
    const key = await metaCacheKey(services.providers.map((provider) => provider.id).join(","));
    const result = await services.cache.load<MetaPayload>(key, services.ttl.meta, async () =>
      buildMetaPayload(services.providers, {
        app: envStr(env.APP_NAME, "Cos 画廊"),
        version: envStr(env.APP_VERSION, "1.0.0"),
        apiVersion: envStr(env.API_VERSION, "1")
      })
    );
    c.set("cacheState", result.state);
    return jsonResponse(result.payload);
  });
}
