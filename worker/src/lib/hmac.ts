/** HMAC-SHA256（WebCrypto）：森空岛签名第一步。 */

import { toHex } from "./hash";

/** HMAC-SHA256，返回小写 hex。key = 森空岛游客 token，message = 待签串。 */
export async function hmacSha256Hex(key: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const rawKey = encoder.encode(key);
  // WebCrypto 拒绝零长度 key；HMAC 规范下空 key 等价于一个 SHA-256 分组的全零 key。
  const normalizedKey = rawKey.length === 0 ? new Uint8Array(64) : rawKey;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    normalizedKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
  return toHex(new Uint8Array(signature));
}
