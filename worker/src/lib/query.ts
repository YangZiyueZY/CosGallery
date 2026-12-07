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

/** refresh：1/true → true。 */
export function parseFlag(raw: string | undefined | null): boolean {
  if (!raw) return false;
  const text = raw.trim().toLowerCase();
  return text === "1" || text === "true";
}

/** provider 参数（默认 miyoushe）。 */
export function parseProviderId(raw: string | undefined | null, fallback = "miyoushe"): string {
  const text = (raw ?? "").trim();
  return text === "" ? fallback : text;
}
