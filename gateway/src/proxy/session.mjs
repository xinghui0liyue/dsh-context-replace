// 从 DSH 发给上游的请求头里取会话标识与「是否压缩请求」标记。
export function parseSession(headers) {
  const h = headers || {}
  const raw = h['x-deepseek-harness-session-id']
  const sid = (Array.isArray(raw) ? String(raw[0] || '') : String(raw || '')).trim()
  const c = h['x-deepseek-harness-compact']
  const cs = (Array.isArray(c) ? String(c[0] || '') : String(c || '')).trim().toLowerCase()
  return { sid, isCompact: cs === '1' || cs === 'true' }
}
