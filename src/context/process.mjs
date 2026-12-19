import fs from 'node:fs'
import path from 'node:path'
import { resolveFiles, readMeta, writeTextAtomic, metaFilename, backupGuidance, backupFilename, disabledFilename, enabledFilename } from '../replace/files.mjs'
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

function backupBeforeWrite({ files, config }) {
  if (!files.exists || !files.basePath) return []
  if (config && config.autoBackup === false) return []
  const dir = path.dirname(files.basePath)
  const baseName = path.basename(files.basePath)
  const metaName = metaFilename(baseName)
  const stampStr = stamp()
  let b = '', m = ''
  for (let k = 1; k < 50; k++) {
    const suf = k === 1 ? stampStr : stampStr + '-' + k
    b = path.join(dir, backupFilename(baseName, suf))
    m = path.join(dir, backupFilename(metaName, suf))
    if (!fs.existsSync(b) && !fs.existsSync(m)) break
  }
  const out = []
  try { if (fs.existsSync(files.basePath)) { fs.copyFileSync(files.basePath, b); out.push(b) } } catch {}
  try { if (files.metaPath && fs.existsSync(files.metaPath)) { fs.copyFileSync(files.metaPath, m); out.push(m) } } catch {}
  return out
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes())
}

function writeBase({ config, stateDir, sid, files, baseText, marker, now }) {
  const dir = files.dir
  const basePath = path.join(dir, files.canonical)
  const metaPath = path.join(dir, metaFilename(files.canonical))
  fs.mkdirSync(dir, { recursive: true })
  const backup = backupBeforeWrite({ files, config })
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
  return { ok: true, basePath, metaPath, bytes: backMeta.baseBytes, marker, renamed: !!(files.exists && files.needRename), backup }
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
    return { ok: false, mode: 'closed', reason: 'closed', sid, oldMarker: '', newMarker: '', rules, processRule: usedRule, ruleSource, basePath: files.basePath || '', metaPath: files.metaPath || '', baseBytes: 0, baseDir: files.dir || '', backupHint, disabledPath: files.disabledPath || '', configError: config.configError || '', hint: '这个会话的 base 已被停用（文件带 _disable 后缀，或旧格式 .disabled- / .off- 后缀）：不要重建，先问主人（可用 ctx_toggle 启用）。' }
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
    configError: config.configError || '',
    hint: bad.join('；'),
  }
}

export function ctxStatus({ config, stateDir, sid }) {
  const files = resolveFiles({ config, stateDir, sid })
  const meta = files.exists ? readMeta(files.metaPath) : null
  return { sid, dir: files.dir, canonical: files.canonical, exists: files.exists, isFirst: files.isFirst, closed: files.closed, disabledPath: files.disabledPath || '', needRename: files.needRename, matchedBy: files.matchedBy, titleReason: files.titleReason, marker: meta && meta.marker, baseBytes: meta && meta.baseBytes, updatedAt: meta && meta.updatedAt, configError: config.configError || '' }
}

// 禁用/启用上下文替换（把目标会话的 base 与 meta 改成 _disable 后缀或去掉该后缀）。
// action: 'disable' | 'enable'
export function ctxToggle({ config, stateDir, sid, action }) {
  const id = String(sid || '').trim()
  if (!id) throw new Error('缺少参数：sid 必填')
  const act = String(action || '').trim().toLowerCase()
  if (act !== 'disable' && act !== 'enable') throw new Error('参数 action 必须是 disable（禁用）或 enable（启用）')
  const files = resolveFiles({ config, stateDir, sid: id })
  if (!files.dir) throw new Error('无法确定目标会话的 base 目录（拿不到 cwd 且未配置 baseDir）')
  const dir = files.dir
  let entries = []
  try { entries = fs.readdirSync(dir) } catch {}
  if (act === 'disable') {
    if (files.closed) return { ok: false, action: 'disable', sid: id, message: '目标会话已禁用上下文替换功能（' + (files.disabledPath || '') + '）' }
    if (!files.exists) return { ok: false, action: 'disable', sid: id, message: '目标会话还没有 base（还没做初次全量上下文处理），无法禁用上下文替换' }
    const baseName = path.basename(files.basePath)
    const metaName = path.basename(files.metaPath)
    const newBase = path.join(dir, disabledFilename(baseName))
    const newMeta = path.join(dir, disabledFilename(metaName))
    if (fs.existsSync(newBase) || fs.existsSync(newMeta)) throw new Error('目标会话已有 _disable 文件，请先检查：' + newBase)
    fs.renameSync(files.basePath, newBase)
    try { fs.renameSync(files.metaPath, newMeta) } catch (e) { try { fs.renameSync(newBase, files.basePath) } catch {}; throw e }
    return { ok: true, action: 'disabled', sid: id, message: '已禁用目标会话的上下文替换功能：base 与 meta 已改为 _disable 后缀，下一轮请求起不再替换（代理只做透传）。', basePath: newBase, metaPath: newMeta }
  }
  // enable：只认新格式 _disable 后缀
  const disBase = entries.find((f) => f.endsWith('_disable.md') && f.includes(id))
  const disMeta = entries.find((f) => f.endsWith('_disable.meta.json') && f.includes(id))
  if (!disBase || !disMeta) {
    if (files.exists) return { ok: false, action: 'enable', sid: id, message: '目标会话的上下文替换功能当前是启用状态（未禁用）' }
    if (files.closed) return { ok: false, action: 'enable', sid: id, message: '目标会话的 base 是旧格式停用命名（.disabled- / .off-），请手工改回文件名后再启用', disabledPath: files.disabledPath || '' }
    return { ok: false, action: 'enable', sid: id, message: '目标会话还没有 base（还没做初次全量上下文处理），无需启用' }
  }
  const oldBase = path.join(dir, disBase)
  const oldMeta = path.join(dir, disMeta)
  const newBase = path.join(dir, enabledFilename(disBase))
  const newMeta = path.join(dir, enabledFilename(disMeta))
  if (fs.existsSync(newBase) || fs.existsSync(newMeta)) throw new Error('目标会话已有同名的生效 base/meta 文件，无法启用：' + newBase)
  fs.renameSync(oldBase, newBase)
  try { fs.renameSync(oldMeta, newMeta) } catch (e) { try { fs.renameSync(newBase, oldBase) } catch {}; throw e }
  return { ok: true, action: 'enabled', sid: id, message: '已启用目标会话的上下文替换功能：已去掉 _disable 后缀，下一轮请求起恢复替换。', basePath: newBase, metaPath: newMeta }
}
