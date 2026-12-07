/** 极简结构化日志：Workers 的 console 会进 wrangler tail / Workers Logs。 */

export interface LogFields {
  [key: string]: unknown;
}

function emit(level: "info" | "warn" | "error", event: string, fields: LogFields = {}): void {
  const payload = { level, event, ts: new Date().toISOString(), ...fields };
  try {
    const line = JSON.stringify(payload);
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  } catch {
    // 日志失败绝不影响请求
  }
}

export const log = {
  info: (event: string, fields?: LogFields) => emit("info", event, fields),
  warn: (event: string, fields?: LogFields) => emit("warn", event, fields),
  error: (event: string, fields?: LogFields) => emit("error", event, fields)
};
