import fs from 'node:fs'
import path from 'node:path'
import { resolveFiles, readMeta, writeTextAtomic, metaFilename, backupGuidance } from '../replace/files.mjs'
import { resetTokenBaseline } from '../reminder/monitor.mjs'
import { resetNudge } from '../reminder/notify.mjs'
import { newestTag } from '../replace/tags.mjs'
import { getRulesText, getRulesWithRule } from './rules.mjs'

function charLen(s) { return [...String(s || '')].length }

const TOOL_USE_RESIDUE_RE = /^\s*\[tool_use\b/m
const TOOL_RESULT_RESIDUE_RE = /^\s*\[tool_result\b/m

function validateBase({ baseText, marker, oldMarker }) {
  if (typeof baseText !== 'string' || !baseText.trim()) throw new Error('baseText 为空')
  if (baseText.charCodeAt(0) === 0xFEFF) throw new Error('baseText 带 BOM')
  if (typeof marker !== 'string' || charLen(marker) < 20 || charLen(marker) > 60) throw new Error('marker 长度必须是 20–60 字（当前 ' + charLen(marker) + '）')
  if (baseText.includes(marker)) throw new Error('marker 不能出现在 base 里')
  if (oldMarker && oldMarker === marker) throw new Error('新 marker 必须与旧 marker 不同')
  if (TOOL_USE_RESIDUE_RE.test(baseText)) throw new Error('base 里不应保留 [tool_use 结构字样')
  if (TOOL_RESULT_RESIDUE_RE.test(baseText)) throw new Error('base 里不应保留 [tool_result 结构字样')
}

function resetAfterHandled(stateDir, sid) {
  try { resetTokenBaseline(stateDir, sid) } catch {}
  try { resetNudge(stateDir, sid) } catch {}
}

function writeBase({ config, stateDir, sid, files, baseText, marker, now }) {
  const dir = files.dir
  const basePath = path.join(dir, files.canonical)
  const metaPath = path.join(dir, metaFilename(files.canonical))
  fs.mkdirSync(dir, { recursive: true })
  writeTextAtomic(basePath, baseText)
  const meta = { version: 1, sid, sessionName: files.title || '', marker, baseBytes: Buffer.byteLength(baseText, 'utf8'), updatedAt: now || new Date().toISOString() }
  writeTextAtomic(metaPath, JSON.stringify(meta, null, 2))
  if (files.exists && files.needRename && files.basePath && files.basePath !== basePath) {
    try { fs.rmSync(files.basePath, { force: true }); fs.rmSync(files.metaPath, { force: true }) } catch {}
  }
  resetAfterHandled(stateDir, sid)
  const back = fs.readFileSync(basePath, 'utf8')
  const backMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
  if (back !== baseText) throw new Error('回读 base 不一致')
  if (backMeta.baseBytes !== Buffer.byteLength(baseText, 'utf8')) throw new Error('回读 baseBytes 不一致')
  return { ok: true, basePath, metaPath, bytes: backMeta.baseBytes, marker, renamed: !!(files.exists && files.needRename) }
}

export function ctxInit({ config, stateDir, sid, baseText, marker, now }) {
  const files = resolveFiles({ config, stateDir, sid })
  if (!files.dir) throw new Error('无法确定 base 目录（没有 cwd 且 baseDir 为空）')
  validateBase({ baseText, marker })
  return writeBase({ config, stateDir, sid, files, baseText, marker, now })
}

export function ctxIncr({ config, stateDir, sid, baseText, marker, now }) {
  const files = resolveFiles({ config, stateDir, sid })
  if (!files.dir) throw new Error('无法确定 base 目录（没有 cwd 且 baseDir 为空）')
  if (!files.exists) throw new Error('没有已存在的 base，应该用 ctx_init')
  const oldMeta = readMeta(files.metaPath) || {}
  validateBase({ baseText, marker, oldMarker: oldMeta.marker })
  return writeBase({ config, stateDir, sid, files, baseText, marker, now })
}

export function ctxCheck({ config, stateDir, sid }) {
  const files = resolveFiles({ config, stateDir, sid })
  const problems = []
  if (!files.exists) return { ok: false, problems: ['base 不存在'], basePath: files.basePath, metaPath: files.metaPath }
  const raw = fs.readFileSync(files.basePath)
  if (raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) problems.push('base 带 BOM')
  const text = raw.toString('utf8')
  const meta = readMeta(files.metaPath)
  if (!meta) problems.push('meta 缺失或不是 JSON')
  else {
    for (const k of ['version', 'sid', 'marker', 'baseBytes', 'updatedAt']) if (!(k in meta)) problems.push('meta 缺字段 ' + k)
    if (charLen(meta.marker) < 20 || charLen(meta.marker) > 60) problems.push('marker 长度不是 20–60')
    if (meta.baseBytes !== raw.length) problems.push('baseBytes 不一致')
    if (meta.marker && text.includes(meta.marker)) problems.push('base 里出现了 marker')
  }
  if (TOOL_USE_RESIDUE_RE.test(text)) problems.push('base 里含 [tool_use')
  if (TOOL_RESULT_RESIDUE_RE.test(text)) problems.push('base 里含 [tool_result')
  return { ok: problems.length === 0, problems, basePath: files.basePath, metaPath: files.metaPath, bytes: raw.length, needRename: files.needRename }
}

// 主动增量/全量处理前调：一次返回 mode、旧 marker、新 marker、规则和路径状态。
// processRule 可选：aggressive / neutral / conservative，传了就按该档位返回规则；不传用配置的 rulesFile / processRule。
export function ctxProcess({ config, stateDir, sid, processRule }) {
  const { rules, processRule: usedRule, ruleSource } = getRulesWithRule(config, processRule)
  const files = resolveFiles({ config, stateDir, sid })
  const backupHint = files.dir ? backupGuidance(files.dir) : ''
  if (files.closed) {
    return { ok: false, mode: 'closed', reason: 'closed', sid, oldMarker: '', newMarker: '', rules, processRule: usedRule, ruleSource, basePath: files.basePath || '', metaPath: files.metaPath || '', baseBytes: 0, baseDir: files.dir || '', backupHint, disabledPath: files.disabledPath || '', hint: '这个会话的 base 已被停用（文件带 _disable 后缀，或旧格式 .disabled- / .off- 后缀）：不要重建，先问主人。' }
  }
  if (!files.dir) {
    return { ok: false, mode: 'none', reason: 'no-workdir', sid, oldMarker: '', newMarker: '', rules, processRule: usedRule, ruleSource, basePath: '', metaPath: '', baseBytes: 0, baseDir: '', backupHint, hint: '拿不到会话工作目录（no-workdir），无法确定 base 目录。' }
  }
  const mode = files.exists ? 'incr' : 'first'
  const meta = files.exists ? readMeta(files.metaPath) : null
  const oldMarker = mode === 'incr' ? String((meta && meta.marker) || '') : ''
  const newMarker = newestTag(stateDir, sid) || ''
  const bad = []
  if (mode === 'incr' && !oldMarker) bad.push('meta 里没有旧 marker')
  if (!newMarker) bad.push('这个会话还没有 marker 标签（代理还没给它分配过，或替换没开）：等下一轮请求后再调')
  return {
    ok: bad.length === 0, mode, sid, oldMarker, newMarker, rules,
    processRule: usedRule, ruleSource,
    basePath: files.basePath, metaPath: files.metaPath,
    baseBytes: meta ? (Number(meta.baseBytes) || 0) : 0,
    baseDir: files.dir, backupHint,
    baseExists: !!files.exists, titleReason: files.titleReason || '',
    hint: bad.join('；'),
  }
}

export function ctxStatus({ config, stateDir, sid }) {
  const files = resolveFiles({ config, stateDir, sid })
  const meta = files.exists ? readMeta(files.metaPath) : null
  return { sid, dir: files.dir, canonical: files.canonical, exists: files.exists, isFirst: files.isFirst, closed: files.closed, disabledPath: files.disabledPath || '', needRename: files.needRename, matchedBy: files.matchedBy, titleReason: files.titleReason, marker: meta && meta.marker, baseBytes: meta && meta.baseBytes, updatedAt: meta && meta.updatedAt }
}
