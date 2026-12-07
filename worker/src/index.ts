/** Worker 入口：Hono fetch + Cron 清理。 */

import { createApp } from "./app";
import type { Env } from "./env";
import { pruneExpiredCache } from "./lib/maintenance";

const app = createApp();

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(pruneExpiredCache(env));
  }
} satisfies ExportedHandler<Env>;

export { createApp };
