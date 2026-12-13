/**
 * 图片地址白名单与校验（契约第 6 节）。
 * 按 provider 分组维护，避免白名单无限膨胀成 SSRF 缺口。
 */

import { badRequest } from "./errors";

export interface ImageHostRule {
  provider: string;
  /** 精确主机名。 */
  exact: string[];
  /** 域名后缀（含前导点），支持任意子域。 */
  suffixes: string[];
}

export const IMAGE_HOST_POLICY: readonly ImageHostRule[] = [
  {
    provider: "miyoushe",
    exact: ["upload-bbs.miyoushe.com", "upload-bbs.mihoyo.com"],
    suffixes: [".miyoushe.com", ".mihoyo.com"]
  },
  {
    provider: "skland",
    exact: ["bbs.hycdn.cn", "assets.skland.com"],
    suffixes: [".hycdn.cn", ".skland.com"]
  },
  {
    provider: "kuro",
    exact: ["prod-alicdn-community.kurobbs.com"],
    suffixes: [".kurobbs.com"]
  },
  {
    provider: "hoyolab",
    exact: ["upload-os-bbs.hoyolab.com"],
    suffixes: [".hoyolab.com"]
  }
];

export const MAX_IMAGE_URL_LENGTH = 2048;
export const MAX_REDIRECT_HOPS = 3;

export interface ValidatedImage {
  url: URL;
  /** 命中的 provider（跨源共享地址时为第一个匹配）。 */
  provider: string;
}

function hostMatches(hostname: string, rule: ImageHostRule): boolean {
  const host = hostname.toLowerCase();
  if (rule.exact.some((entry) => host === entry.toLowerCase())) return true;
  return rule.suffixes.some((suffix) => host.endsWith(suffix.toLowerCase()) && host.length > suffix.length);
}

/** 按 provider（可选）校验图片地址；不合法抛 400。 */
export function validateImageUrl(raw: string | null | undefined, providerId?: string): ValidatedImage {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) {
    throw badRequest("缺少图片地址");
  }
  if (value.length > MAX_IMAGE_URL_LENGTH) {
    throw badRequest(`图片地址过长（上限 ${MAX_IMAGE_URL_LENGTH} 字符）`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw badRequest("图片地址非法");
  }
  if (url.protocol !== "https:") {
    throw badRequest("仅支持 https 图片地址");
  }
  if (url.username || url.password) {
    throw badRequest("图片地址不得包含认证信息");
  }
  const port = url.port;
  if (port !== "" && port !== "443") {
    throw badRequest("图片地址端口仅支持 443");
  }
  if (!url.hostname) {
    throw badRequest("图片地址非法");
  }

  const candidates = providerId
    ? IMAGE_HOST_POLICY.filter((rule) => rule.provider === providerId)
    : IMAGE_HOST_POLICY;
  for (const rule of candidates) {
    if (hostMatches(url.hostname, rule)) {
      return { url, provider: rule.provider };
    }
  }
  throw badRequest("图片域名不在白名单内");
}

/** 白名单所有主机（文档/测试用）。 */
export function allowedHosts(): string[] {
  return IMAGE_HOST_POLICY.flatMap((rule) => [...rule.exact, ...rule.suffixes.map((s) => `*${s}`)]);
}
