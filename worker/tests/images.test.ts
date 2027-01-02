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

/**
 * 作者头像主机（author_info.avatar）：画廊卡片与详情右栏的头像都会交给 /api/image
 * （weibo / skland 强制 stream=1，其余按 imageMode 直连或 302），所以各源头像主机
 * 必须全部落在白名单里。主机表与 backend/cosgallery/constants.py 一一对应，
 * 后端 tests/test_avatar_whitelist.py 还会把两份白名单逐条比对（防两端漂移）。
 */
const AVATAR_URLS: Record<string, string[]> = {
  miyoushe: [
    "https://upload-bbs.miyoushe.com/upload/avatar/274632377.png",
    // feed / 线上常见：社区头像在 bbs-static 上
    "https://bbs-static.miyoushe.com/communityweb/avatar/avatar40002.png"
  ],
  // avatar_hd → avatar_large → profile_image_url
  weibo: [
    "https://tvax4.sinaimg.cn/avatar/9000000001_hd.jpg",
    "https://tvax1.sinaimg.cn/crop.0.0.996.996.180/006abc123gy1.jpg",
    "https://face5.sinaimg.cn/avatar/9000000001.jpg"
  ],
  skland: [
    "https://bbs.hycdn.cn/asset/avatar/sk0.webp",
    "https://assets.skland.com/avatar/sk.png"
  ],
  kuro: [
    "https://prod-alicdn-community.kurobbs.com/newHead/k0.png",
    "https://img.kurobbs.com/head/k0.png"
  ],
  // poster.icon.iconUrl / iconUrl640 / iconUrl140 的两个线上主机
  qq: [
    "https://thirdqq.qlogo.cn/g?b=oidb&k=yueyu&s=100",
    "https://qqchannel-profile-1251316161.file.myqcloud.com/avatar/100"
  ],
  hoyolab: ["https://upload-os-bbs.hoyolab.com/avatar/hoyolab-author.jpg"],
  // 名片接口 data.card.face / opus module_author.face
  bilibili: [
    "https://i0.hdslb.com/bfs/face/7654321.jpg",
    "https://i2.hdslb.com/bfs/face/member/noface.jpg"
  ]
};

describe("作者头像主机白名单", () => {
  for (const [provider, urls] of Object.entries(AVATAR_URLS)) {
    it(`${provider} 的头像主机全部在白名单内（分组 + 并集两种调用都放行）`, () => {
      for (const url of urls) {
        expect(validateImageUrl(url, provider).provider, url).toBe(provider);
        expect(validateImageUrl(url).provider, url).toBe(provider);
      }
    });
  }

  it("头像走缩略策略后（@96w.webp / x-oss-process / 尺寸查询串）仍被放行", () => {
    const sized = [
      "https://i0.hdslb.com/bfs/face/7654321.jpg@96w.webp",
      "https://upload-bbs.miyoushe.com/upload/avatar/1.png?x-oss-process=image/resize,w_96,h_144/format,webp/quality,q_60",
      "https://bbs.hycdn.cn/asset/avatar/sk0.webp?x-oss-process=style/thumbnail"
    ];
    for (const url of sized) {
      expect(validateImageUrl(url).provider, url).toBeTruthy();
    }
  });

  it("X 的头像走 X-Proxy /media/* 直连，不进 /api/image 白名单", () => {
    expect(() =>
      validateImageUrl("https://x.ailian.kdns.fr/media/pbs.twimg.com/profile_images/a.jpg")
    ).toThrow(ApiError);
  });
});
