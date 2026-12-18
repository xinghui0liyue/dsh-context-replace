export function parseSession(headers) {
  const h = headers || {}
  const raw = h['x-deepseek-harness-session-id']
  const sid = (Array.isArray(raw) ? String(raw[0] || '') : String(raw || '')).trim()
  const c = h['x-deepseek-harness-compact']
  const cs = (Array.isArray(c) ? String(c[0] || '') : String(c || '')).trim().toLowerCase()
  return { sid, isCompact: cs === '1' || cs === 'true' }
}