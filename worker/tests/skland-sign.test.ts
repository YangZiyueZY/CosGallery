import { describe, expect, it } from "vitest";
import { buildSklandHeaders, buildSklandSignature } from "../src/providers/skland";

/**
 * 签名向量：由 Python 参考实现生成（hmac.new(token, s, sha256).hexdigest() -> md5(hex)）。
 * s = path + query + ts + json.dumps({platform,timestamp,dId,vName}, separators=(",",":"))
 */
describe("skland 签名", () => {
  it("vector 1：带 query 的列表请求", async () => {
    const token = "0123456789abcdef0123456789abcdef";
    const path = "/web/v2/home/index";
    const query = "cateId=33&gameId=3&listId=ABCDEFGH12345678&pageSize=10&sortType=1";
    const ts = 1796634034;
    // 参考串（含 HMAC 中间值，便于排查）：
    // s = /web/v2/home/index + query + 1796634034 + {"platform":"3","timestamp":"1796634034","dId":"","vName":"1.0.0"}
    // hmac = cf0f5a11c80d59e1e37dccc459e17d61de03bfd62d6973a70ec6ef5add616d15
    await expect(buildSklandSignature(token, path, query, ts)).resolves.toBe("fed0dd120e929610eab851863556af9d");
  });

  it("vector 2：无 query 的详情请求", async () => {
    await expect(
      buildSklandSignature("fedcba9876543210fedcba9876543210", "/web/v2/item", "", 1700000000)
    ).resolves.toBe("544a42fbb3998ce8f6348838f537b1dc");
  });

  it("vector 3：空 token 也可签名（游客态降级路径）", async () => {
    await expect(buildSklandSignature("", "/web/v1/game", "", 1)).resolves.toBe(
      "62dab661d809e7a5b172dc17954d7443"
    );
  });

  it("buildSklandHeaders 输出契约要求的头", async () => {
    const headers = await buildSklandHeaders("0123456789abcdef0123456789abcdef", "/web/v2/item", "id=1", 1796634034);
    expect(headers.sign).toMatch(/^[0-9a-f]{32}$/);
    expect(headers.platform).toBe("3");
    expect(headers.timestamp).toBe("1796634034");
    expect(headers.dId).toBe("");
    expect(headers.vName).toBe("1.0.0");
    expect(headers.cred).toBe("0123456789abcdef0123456789abcdef");
  });
});
