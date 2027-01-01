/**
 * B 站上游 → EdgeOne relay（协议与 BetterStudio 的 bili-relay 保持一致）。
 *
 * 生产环境 Cloudflare 直连 B 站被 412 风控时，改由 EdgeOne 中转：
 *   - 请求：GET {relayUrl}/api/relay
 *     headers：x-bili-target（原始 https URL）、x-bili-ts（毫秒时间戳字符串）、
 *              x-bili-sig = hex(HMAC-SHA256(secret, `${ts}\n${target}`))、
 *              x-bili-ua / x-bili-referer / x-bili-origin / x-bili-accept /
 *              x-bili-accept-language / x-bili-cookie（有 Cookie 才带，且 relay 请求本身不带 Cookie 头）。
 *   - 响应：x-bili-relay: edgeone 表示中转成功（状态码与 body 原样回传 B 站结果）；
 *           x-bili-final-url = encodeURIComponent(跟随重定向后的最终 URL)；
 *           x-bili-set-cookie = encodeURIComponent(JSON 数组)，精简后的 `name=value` Cookie 列表
 *           （EdgeOne 运行时只会保留第一个 Set-Cookie，故用自定义头回传）。
 *
 * 只对 api.bilibili.com / www.bilibili.com 走中转（Bilibili provider 用到的目标）。
 * relay 自身基础设施失败（无 x-bili-relay: edgeone 的 3xx/401/403/5xx 或网络异常）时回退直连一次；
 * B 站 412 风控**绝不**回退直连（换出口硬撞只会更糟）。未配置 URL / secret 时与直连完全一致。
 */

import { timeoutSignal } from "./http";
import type { ProviderContext } from "../providers/base";

/** 允许经 EdgeOne 中转的 B 站上游主机（Bilibili provider 只用到这两个）。 */
const RELAY_HOSTS = new Set(["api.bilibili.com", "www.bilibili.com"]);
/** relay 端点路径。 */
export const BILI_RELAY_PATH = "/api/relay";
/** 回退直连时的超时：relay 已耗时，直连不再吃满整个 UPSTREAM_TIMEOUT_MS。 */
export const BILI_RELAY_DIRECT_TIMEOUT_MS = 4000;

export interface BiliRelayConfig {
  /** relay 基址（已去掉尾部斜杠），如 https://bilibili-proxy.sumuxi.cfd。 */
  url: string;
  /** HMAC 共享密钥（来自 env BILI_RELAY_SECRET，绝不硬编码）。 */
  secret: string;
}

export interface BiliRelayOptions {
  /** 强制直连（不走 relay）。 */
  direct?: boolean;
  /** relay 自身失败时是否回退直连一次（默认 true；412 风控绝不回退）。 */
  directFallback?: boolean;
  /** 回退直连的超时（默认 BILI_RELAY_DIRECT_TIMEOUT_MS，且不超过 PROVIDER 的 timeoutMs）。 */
  directTimeoutMs?: number;
}

const encoder = new TextEncoder();

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** hex(HMAC-SHA256(secret, text))；relay 端校验的就是 `HMAC(secret, ts + "\n" + target)`。 */
export async function signHmacSha256(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(text)));
}

/** 归一化 relay 配置：URL 或 secret 任一缺失即返回 null（= 维持直连）。 */
export function biliRelayConfig(
  relayUrl: string | null | undefined,
  relaySecret: string | null | undefined
): BiliRelayConfig | null {
  const url = (relayUrl ?? "").trim().replace(/\/+$/, "");
  const secret = (relaySecret ?? "").trim();
  if (!url || !secret) return null;
  return { url, secret };
}

/** 是否走 relay 的目标：https + api.bilibili.com / www.bilibili.com。 */
export function isBiliRelayTarget(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && RELAY_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** 响应是否由 relay 中转（成功标记）。 */
export function isRelayedResponse(response: Response): boolean {
  return response.headers.get("x-bili-relay") === "edgeone";
}

/**
 * 是否为 relay 自身的基础设施故障（而不是 B 站返回的业务/风控响应）：
 * 带 x-bili-relay: edgeone 的一律不是；412 是 B 站风控，也不是（绝不回退直连硬撞）。
 */
export function isRelayInfraFailure(response: Response): boolean {
  if (response.headers.get("x-bili-relay-error") === "1") return true;
  if (isRelayedResponse(response)) return false;
  if (response.status === 412) return false;
  return response.status >= 300;
}

/** relay 回传的最终 URL（x-bili-final-url 是 encodeURIComponent 过的）；缺失时用 fallback。 */
export function relayFinalUrl(response: Response, fallback = ""): string {
  const raw = response.headers.get("x-bili-final-url") ?? "";
  if (raw) {
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded) return decoded;
    } catch {
      // 编码非法时退回 fallback
    }
  }
  return fallback;
}

/**
 * 读取响应的 Set-Cookie（首页兜底取 buvid3 用）：
 * 优先读 relay 的 x-bili-set-cookie（encodeURIComponent(JSON 数组)），再退 getSetCookie() / set-cookie。
 */
export function readSetCookies(headers: Headers): string[] {
  const relayList = headers.get("x-bili-set-cookie");
  if (relayList) {
    try {
      const parsed = JSON.parse(decodeURIComponent(relayList)) as unknown;
      if (Array.isArray(parsed)) {
        const cookies = parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
        if (cookies.length > 0) return cookies;
      }
    } catch {
      // 解析失败则回退标准 Set-Cookie
    }
  }
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") return anyHeaders.getSetCookie();
  const raw = headers.get("set-cookie");
  return raw ? [raw] : [];
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // 忽略取消异常
  }
}

/**
 * B 站上游 GET：目标命中白名单且配置了 relay 时走 EdgeOne 中转，否则维持直连。
 * relay 自身基础设施失败时回退直连一次；B 站 412 风控绝不回退。
 */
export async function biliFetch(
  context: ProviderContext,
  url: string,
  init: RequestInit = {},
  relay: BiliRelayConfig | null,
  options: BiliRelayOptions = {}
): Promise<Response> {
  const config = !options.direct && relay && isBiliRelayTarget(url) ? relay : null;
  if (!config) return context.fetch(url, init);

  const source = new Headers(init.headers);
  const ts = String(Math.trunc(context.now ? context.now() : Date.now()));
  const signature = await signHmacSha256(config.secret, `${ts}\n${url}`);
  const headers: Record<string, string> = {
    "x-bili-target": url,
    "x-bili-ts": ts,
    "x-bili-sig": signature,
    "x-bili-ua": source.get("user-agent") ?? "",
    "x-bili-referer": source.get("referer") ?? "",
    "x-bili-origin": source.get("origin") ?? "",
    "x-bili-accept": source.get("accept") ?? "",
    "x-bili-accept-language": source.get("accept-language") ?? ""
  };
  // Cookie 只放 x-bili-cookie：relay 请求本身不带 Cookie 头（否则既泄露又无意义）。
  const cookie = source.get("cookie");
  if (cookie) headers["x-bili-cookie"] = cookie;

  const allowDirect = options.directFallback !== false;
  const directTimeoutMs = Math.min(
    options.directTimeoutMs ?? BILI_RELAY_DIRECT_TIMEOUT_MS,
    context.timeoutMs
  );
  const direct = (): Promise<Response> =>
    context.fetch(url, { ...init, signal: timeoutSignal(directTimeoutMs) });

  let response: Response;
  try {
    response = await context.fetch(`${config.url}${BILI_RELAY_PATH}`, {
      method: "GET",
      headers,
      signal: timeoutSignal(context.timeoutMs),
      // 契约 §3：Worker 上游 fetch 统一 manual；relay 端点本身不跳转（意外 3xx 按 infra 失败处理）。
      redirect: "manual"
    });
  } catch (error) {
    if (!allowDirect) throw error;
    return direct();
  }
  if (!isRelayInfraFailure(response)) return response;
  if (!allowDirect) return response;
  await cancelBody(response);
  return direct();
}