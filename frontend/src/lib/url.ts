/**
 * 仅允许合法的 http/https URL；返回规范化字符串，非法或危险协议（javascript:、data: 等）返回空串。
 * 防止 XSS、javascript: 伪协议跳转以及畸形 URL 导致的异常。
 */
export function safeHttpUrl(u: unknown): string {
  if (typeof u !== 'string' || !u) return ''
  // 拒绝控制字符与首尾/内部危险空白混淆
  const trimmed = u.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return ''
    if (!parsed.hostname) return ''
    return parsed.toString()
  } catch {
    return ''
  }
}