import fs from 'node:fs'
import path from 'node:path'

export function tokensPath(stateDir) { return path.join(stateDir, 'tokens.json') }
export function readTokens(stateDir) {
  try { const j = JSON.parse(fs.readFileSync(tokensPath(stateDir), 'utf8')); return j && typeof j === 'object' ? j : {} } catch { return {} }
}
export function writeTokens(stateDir, obj) {
  fs.mkdirSync(stateDir, { recursive: true })
  const p = tokensPath(stateDir), tmp = p + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
  fs.renameSync(tmp, p)
}
export function usageTotal(usage) {
  if (!usage || typeof usage !== 'object') return 0
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  return n(usage.input_tokens) + n(usage.cache_read_input_tokens) + n(usage.cache_creation_input_tokens)
}
export function recordUsage(stateDir, sid, inputTokens, { resetBaseline = false, baseKey = '' } = {}) {
  if (!Number.isFinite(inputTokens) || inputTokens <= 0) return null
  const all = readTokens(stateDir)
  const t = all[sid] || { baselineTokens: 0, lastInputTokens: 0, lastUpdatedAt: 0, baseKey: '' }
  const keyChanged = !!(baseKey && t.baseKey !== baseKey)
  const didReset = resetBaseline || keyChanged || !t.baselineTokens
  if (didReset) t.baselineTokens = inputTokens
  if (baseKey) t.baseKey = baseKey
  t.lastInputTokens = inputTokens
  t.lastUpdatedAt = Date.now()
  all[sid] = t
  writeTokens(stateDir, all)
  return { growth: t.lastInputTokens - t.baselineTokens, reset: didReset, ...t }
}
export function growthOf(stateDir, sid) {
  const t = readTokens(stateDir)[sid]
  if (!t || !t.baselineTokens) return 0
  return Math.max(0, (t.lastInputTokens || 0) - t.baselineTokens)
}
export function resetTokenBaseline(stateDir, sid) {
  const all = readTokens(stateDir)
  if (all[sid]) { delete all[sid]; writeTokens(stateDir, all) }
}
export function syncTokenMonitorSwitch(stateDir, monitorEnabled) {
  const p = path.join(stateDir, 'token-switch.json')
  let prev = null
  try { prev = JSON.parse(fs.readFileSync(p, 'utf8')).tokenMonitor } catch {}
  if (prev === monitorEnabled) return
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(p, JSON.stringify({ tokenMonitor: monitorEnabled }), 'utf8')
  if (prev === false && monitorEnabled === true) {
    try { fs.rmSync(tokensPath(stateDir), { force: true }) } catch {}
  }
}