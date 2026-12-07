import { describe, expect, it } from "vitest";
import { md5Hex } from "../src/lib/md5";

/** RFC 1321 附录 A.5 测试向量 + UTF-8/长串向量（Python hashlib 生成）。 */
describe("md5Hex", () => {
  it("matches RFC 1321 vectors", () => {
    expect(md5Hex("")).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(md5Hex("a")).toBe("0cc175b9c0f1b6a831c399e269772661");
    expect(md5Hex("abc")).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(md5Hex("message digest")).toBe("f96b697d7cb7938d525a2f31aaf161d0");
    expect(md5Hex("abcdefghijklmnopqrstuvwxyz")).toBe("c3fcd3d76192e4007dfb496cca67e13b");
    expect(md5Hex("12345678901234567890123456789012345678901234567890123456789012345678901234567890")).toBe(
      "57edf4a22be3c955ac49da2e2107b67a"
    );
  });

  it("handles UTF-8 and long inputs", () => {
    expect(md5Hex("米游社")).toBe("c443474dbcd8f4412f781bf69c837c40");
    expect(md5Hex("a".repeat(1000))).toBe("cabe45dcc9ae5b66ba86600cca6b8ba8");
    expect(md5Hex("cosgallery 画廊 🎨")).toBe("2de175c53ff205a1f72a56629d3493d9");
  });

  it("accepts Uint8Array input", () => {
    expect(md5Hex(new TextEncoder().encode("abc"))).toBe("900150983cd24fb0d6963f7d28e17f72");
  });
});
