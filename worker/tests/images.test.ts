import { describe, expect, it } from "vitest";
import { ApiError } from "../src/lib/errors";
import { allowedHosts, validateImageUrl } from "../src/lib/images";

function expectRejected(url: string, provider?: string): ApiError {
  try {
    validateImageUrl(url, provider);
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error(`预期被拒绝：${url}`);
}

describe("validateImageUrl", () => {
  it("接受四家白名单域名（含子域）", () => {
    expect(validateImageUrl("https://upload-bbs.miyoushe.com/upload/a.jpg").provider).toBe("miyoushe");
    expect(validateImageUrl("https://upload-bbs.mihoyo.com/a.png").provider).toBe("miyoushe");
    expect(validateImageUrl("https://bbs.hycdn.cn/1.webp").provider).toBe("skland");
    expect(validateImageUrl("https://assets.skland.com/banner.png").provider).toBe("skland");
    expect(validateImageUrl("https://prod-alicdn-community.kurobbs.com/a.webp").provider).toBe("kuro");
    expect(validateImageUrl("https://img.kurobbs.com/a.jpg").provider).toBe("kuro");
    expect(validateImageUrl("https://upload-os-bbs.hoyolab.com/upload/a.webp").provider).toBe("hoyolab");
    expect(validateImageUrl("https://bbs.hoyolab.com/a.png").provider).toBe("hoyolab");
    // 伪造后缀仍然拒绝
    expectRejected("https://upload-os-bbs.hoyolab.com.evil.com/a.webp");
  });

  it("拒绝非 https / 带 userinfo / 非 443 端口", () => {
    expect(expectRejected("http://upload-bbs.miyoushe.com/a.jpg").message).toContain("https");
    expect(expectRejected("https://user:pass@upload-bbs.miyoushe.com/a.jpg").message).toContain("认证信息");
    expect(expectRejected("https://upload-bbs.miyoushe.com:8443/a.jpg").message).toContain("443");
  });

  it("拒绝非白名单域名与伪造后缀", () => {
    expect(expectRejected("https://evil.com/a.jpg").message).toContain("白名单");
    expect(expectRejected("https://miyoushe.com.evil.com/a.jpg").message).toContain("白名单");
    expect(expectRejected("https://notmiyoushe.com/a.jpg").message).toContain("白名单");
  });

  it("拒绝空值与超长地址", () => {
    expect(expectRejected("").message).toContain("缺少图片地址");
    const longUrl = `https://upload-bbs.miyoushe.com/${"a".repeat(2100)}.jpg`;
    expect(expectRejected(longUrl).message).toContain("过长");
  });

  it("按 provider 过滤：跨源地址在指定 provider 下被拒", () => {
    expect(validateImageUrl("https://bbs.hycdn.cn/1.webp", "skland").provider).toBe("skland");
    expect(expectRejected("https://bbs.hycdn.cn/1.webp", "kuro").message).toContain("白名单");
  });

  it("允许带 query 的地址（尺寸参数常见）", () => {
    const validated = validateImageUrl("https://upload-bbs.miyoushe.com/a.jpg?x-oss-process=image/resize,w_800");
    expect(validated.url.pathname).toBe("/a.jpg");
  });

  it("allowedHosts 覆盖四家", () => {
    const hosts = allowedHosts();
    expect(hosts).toContain("upload-bbs.miyoushe.com");
    expect(hosts).toContain("*.hycdn.cn");
    expect(hosts).toContain("*.kurobbs.com");
    expect(hosts).toContain("upload-os-bbs.hoyolab.com");
    expect(hosts).toContain("*.hoyolab.com");
  });
});
