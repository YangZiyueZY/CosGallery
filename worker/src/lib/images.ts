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
    suffixes: [".hycdn.cn"]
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
  },
  {
    provider: "qq",
    // 发帖人头像（poster.icon.iconUrl —— author_info.avatar）两个线上主机都放行：
    // thirdqq.qlogo.cn 与 qqchannel-profile-*.file.myqcloud.com
    exact: [
      "channel.qpic.cn",
      "channelr.photo.store.qq.com",
      "thirdqq.qlogo.cn",
      "qqchannel-profile-1251316161.file.myqcloud.com"
    ],
    suffixes: [".qpic.cn"]
  },
  {
    // 微博：*.sinaimg.cn 在 Chrome UA + 无 Referer 下 403，必须由 /api/image 流式透传
    // 并在上游请求带 Referer: https://weibo.com/（见 routes/media.ts）。
    provider: "weibo",
    exact: [],
    suffixes: [".sinaimg.cn"]
  },
  {
    // Bilibili 专栏图床：i0..i3.hdslb.com（*.hdslb.com 后缀兜底）。CDN 有
    // Access-Control-Allow-Origin: * 与强缓存，无需 Referer、前端默认直连；
    // 白名单只服务于 /api/image?stream=1、/api/download 与 proxy 场景。
    provider: "bilibili",
    exact: ["i0.hdslb.com", "i1.hdslb.com", "i2.hdslb.com", "i3.hdslb.com"],
    suffixes: [".hdslb.com"]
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
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (rule.exact.some((entry) => host === entry.toLowerCase())) return true;
  return rule.suffixes.some((suffix) => host.endsWith(suffix.toLowerCase()) && host.length > suffix.length);
}

function hasForbiddenChars(text: string): boolean {
  if (text.includes("\\")) return true;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(text);
}

function assertCleanUrlText(raw: string): void {
  if (hasForbiddenChars(raw)) throw badRequest("图片地址包含非法字符");
  if (/%[0-9A-Fa-f]{2}/.test(raw)) {
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded.includes("\\")) throw badRequest("图片地址包含非法字符");
      for (let i = 0; i < decoded.length; i += 1) {
        const code = decoded.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) throw badRequest("图片地址包含非法控制字符");
      }
    } catch (error) {
      if (error instanceof Error && error.name === "URIError") {
        throw badRequest("图片地址编码非法");
      }
      throw error;
    }
  }
}

/** 按 provider（可选）校验图片地址；不合法抛 400。 */
export function validateImageUrl(raw: string | null | undefined, providerId?: string): ValidatedImage {
  const value = typeof raw === "string" ? raw : "";
  if (!value) {
    throw badRequest("缺少图片地址");
  }
  if (value.length > MAX_IMAGE_URL_LENGTH) {
    throw badRequest(`图片地址过长（上限 ${MAX_IMAGE_URL_LENGTH} 字符）`);
  }
  assertCleanUrlText(value);
  if (providerId !== undefined && providerId !== "") {
    if (!IMAGE_HOST_POLICY.some((rule) => rule.provider === providerId)) {
      throw badRequest(`不支持的数据源：${providerId}`);
    }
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
  // 规范化 hostname（小写 + 去末尾 '.'）
  url.hostname = url.hostname.toLowerCase().replace(/\.$/, "");

  const candidates = providerId
    ? IMAGE_HOST_POLICY.filter((rule) => rule.provider === providerId)
    : IMAGE_HOST_POLICY;
  for (const rule of candidates) {
    if (hostMatches(url.hostname.replace(/\.$/, ""), rule)) {
      return { url, provider: rule.provider };
    }
  }
  throw badRequest("图片域名不在白名单内");
}

/** 白名单所有主机（文档/测试用）。 */
export function allowedHosts(): string[] {
  return IMAGE_HOST_POLICY.flatMap((rule) => [...rule.exact, ...rule.suffixes.map((s) => `*${s}`)]);
}
