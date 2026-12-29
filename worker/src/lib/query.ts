/** 查询参数解析（失败抛 400 bad_request）。 */

import { badRequest } from "./errors";

export const MAX_COUNT = 500;

/** count：省略/0 = 不截断；负数/非整数/超上限 → 400。 */
export function parseCount(raw: string | undefined | null): number | null {
  if (raw === undefined || raw === null) return null;
  const text = raw.trim();
  if (text === "") return null;
  if (!/^\d+$/.test(text)) {
    throw badRequest("count 必须是非负整数");
  }
  const value = Number(text);
  if (value === 0) return null;
  if (value > MAX_COUNT) {
    throw badRequest(`count 不能超过 ${MAX_COUNT}`);
  }
  return value;
}

/** refresh：仅省略 / "" / "0" / "1" 合法，其余（含 "true"/"2"）→ 400。 */
export function parseFlag(raw: string | undefined | null): boolean {
  if (raw === undefined || raw === null) return false;
  const text = raw.trim();
  if (text === "" || text === "0") return false;
  if (text === "1") return true;
  throw badRequest("refresh 仅支持 0 或 1");
}

/** provider 参数（默认 miyoushe）：trim + lowercase。 */
export function parseProviderId(raw: string | undefined | null, fallback = "miyoushe"): string {
  const text = (raw ?? "").trim().toLowerCase();
  return text === "" ? fallback : text;
}
