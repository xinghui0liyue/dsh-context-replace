import fs from 'node:fs'
import path from 'node:path'
import { getRulesText } from '../context/rules.mjs'
import { backupGuidance } from '../replace/files.mjs'

export const DEFAULT_NUDGE_INCR = '[dsh-context-replace] 这个会话的上下文增量已超过提醒阈值。请做一次上下文增量处理：先调 ctx_process 工具拿新旧 marker 和规则，按规则整理后写回并更新 marker。'
export const DEFAULT_NUDGE_FIRST = '[dsh-context-replace] 这个会话还没有 base（替换文件）。请做一次上下文初次处理：先调 ctx_process 工具拿新 marker 和规则，按规则把当前上下文整理成 base 并写回。'

export function nudgeStatePath(stateDir, sid) { return path.join(stateDir, 'nudge-' + sid + '.json') }
export function readNudgeState(stateDir, sid) {
  try { return JSON.parse(fs.readFileSync(nudgeStatePath(stateDir, sid), 'utf8')) || {} } catch { return {} }
}
export function markNudged(stateDir, sid, fp) {
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(nudgeStatePath(stateDir, sid), JSON.stringify({ fp: fp || '', at: Date.now() }), 'utf8')
}
export function resetNudge(stateDir, sid) { try { fs.rmSync(nudgeStatePath(stateDir, sid), { force: true }) } catch {} }
export function lastUserFingerprint(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    if (Array.isArray(m.content) && m.content.some((b) => b && b.type === 'tool_result')) return null
    const txt = typeof m.content === 'string' ? m.content
      : (Array.isArray(m.content) ? m.content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n') : '')
    const clean = txt.split('\n').filter((l) => !l.trim().startsWith('<system-reminder>')).join('\n').trim()
    if (!clean) continue
    return clean.slice(0, 300)
  }
  return null
}
export function decideNudge({ config, stateDir, sid, files, growth, messages }) {
  if (!config.replace.enabled || !config.nudge || !config.tokenMonitor) return { nudge: false, reason: 'off' }
  if (files.closed) return { nudge: false, reason: 'closed' }
  if (!files.dir) return { nudge: false, reason: 'no-workdir' }
  const fp = lastUserFingerprint(messages)
  if (!fp) return { nudge: false, reason: 'turn-not-ended' }
  const st = readNudgeState(stateDir, sid)
  if (st.fp === fp) return { nudge: false, reason: 'nudged-this-turn' }
  let mode
  if (!files.exists) {
    if (!files.isFirst) return { nudge: false, reason: 'no-base' }
    mode = 'first'
  } else {
    mode = 'incr'
    const cooldownMin = Number.isFinite(Number(config.nudgeCooldownMin)) ? Number(config.nudgeCooldownMin) : 30
    const age = files.baseMtime ? Date.now() - files.baseMtime : Infinity
    if (age < cooldownMin * 60000) return { nudge: false, reason: 'cooldown' }
  }
  // 初次全量提醒同样要等增长量到阈值才发（2026-12-19 主人定：新会话一开始不该收到提醒）
  const thr = Number.isFinite(Number(config.nudgeGrowthThreshold)) ? Number(config.nudgeGrowthThreshold) : 50000
  if ((Number(growth) || 0) < thr) return { nudge: false, reason: 'below-threshold' }
  const head = mode === 'first' ? (config.nudgeTextNoBase || DEFAULT_NUDGE_FIRST) : (config.nudgeText || DEFAULT_NUDGE_INCR)
  const rules = config.rulesApplyMode === 'inject' ? getRulesText(config) : ''
  const backupNote = backupGuidance(files.dir)
  return { nudge: true, mode, fp, text: (rules ? head + '\n\n' + rules : head) + '\n\n' + backupNote }
}
