/**
 * 时间工具：契约要求 ISO 8601 带本地时区，固定按东八区（+08:00）输出。
 * Worker 运行时是 UTC，这里手动偏移，不依赖 Intl。
 */

export const SHANGHAI_OFFSET_MINUTES = 480;
const SHANGHAI_SUFFIX = "+08:00";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 秒级 Unix 时间戳 -> ISO 8601（+08:00）。 */
export function isoFromUnixSeconds(seconds: number): string {
  const shifted = new Date((seconds + SHANGHAI_OFFSET_MINUTES * 60) * 1000);
  const date = [
    shifted.getUTCFullYear(),
    pad2(shifted.getUTCMonth() + 1),
    pad2(shifted.getUTCDate())
  ].join("-");
  const time = [
    pad2(shifted.getUTCHours()),
    pad2(shifted.getUTCMinutes()),
    pad2(shifted.getUTCSeconds())
  ].join(":");
  return `${date}T${time}${SHANGHAI_SUFFIX}`;
}

/** 当前时间 -> ISO 8601（+08:00）。 */
export function isoNow(nowMs: number = Date.now()): string {
  return isoFromUnixSeconds(Math.floor(nowMs / 1000));
}

/** 毫秒 -> 秒级 Unix 时间戳。 */
export function unixNowSeconds(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 1000);
}

/** 运行时长（秒，保留 1 位小数）。 */
export function roundUptime(seconds: number): number {
  return Math.round(Math.max(0, seconds) * 10) / 10;
}

/** 把上游毫秒/秒时间戳归一化为秒级整数（无法识别时返回 0）。 */
export function toUnixSeconds(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const seconds = value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
    return seconds > 0 ? seconds : 0;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? toUnixSeconds(parsed) : 0;
  }
  return 0;
}
