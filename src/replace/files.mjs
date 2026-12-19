import fs from 'node:fs'
import path from 'node:path'

export const PLUGIN_DIR_NAME = 'dsh-context-replace_memory'
const ILLEGAL_CHARS = /[\\/:*?"<>|\x00-\x1f]/g

export function sanitizeTitle(title) {
  let t = String(title || '').replace(ILLEGAL_CHARS, '_').replace(/\s+/g, ' ').trim()
  t = t.replace(/[. ]+$/g, '')
  return [...t].slice(0, 80).join('')
}

export function baseFilename({ sid, title, filenameWithSessionName }) {
  if (filenameWithSessionName) {
    const t = sanitizeTitle(title)
    if (t) return `${t}_${sid}.md`
  }
  return `${sid}.md`
}

export function metaFilename(baseName) { return baseName.replace(/\.md$/, '.meta.json') }

function pad2(n) { return String(n).padStart(2, '0') }

// 备份与禁用文件命名规范：
// 原文件名.md → 备份 原文件名_YYYYMMDD-HHMM.md；禁用 原文件名_disable.md
// 原文件名.meta.json → 备份 原文件名_YYYYMMDD-HHMM.meta.json；禁用 原文件名_disable.meta.json
export function stampLocal(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`
}
export function backupFilename(baseName, stamp) {
  if (baseName.endsWith('.meta.json')) return baseName.slice(0, -'.meta.json'.length) + '_' + stamp + '.meta.json'
  if (baseName.endsWith('.md')) return baseName.slice(0, -3) + '_' + stamp + '.md'
  return baseName + '_' + stamp
}
export function disabledFilename(baseName) {
  if (baseName.endsWith('.meta.json')) return baseName.slice(0, -'.meta.json'.length) + '_disable.meta.json'
  return baseName.replace(/\.md$/, '_disable.md')
}
// 去掉启用/禁用后缀（只认 _disable；旧格式 .disabled- / .off- 需手工改回）
export function enabledFilename(name) {
  if (name.endsWith('_disable.meta.json')) return name.slice(0, -'_disable.meta.json'.length) + '.meta.json'
  if (name.endsWith('_disable.md')) return name.slice(0, -'_disable.md'.length) + '.md'
  return name
}
export function backupPaths(basePath, stamp) {
  const baseName = path.basename(basePath)
  const dir = path.dirname(basePath)
  return [path.join(dir, backupFilename(baseName, stamp)), path.join(dir, backupFilename(metaFilename(baseName), stamp))]
}
export function isDisabledFilename(f) {
  return /_disable(\.meta\.json|\.md)$/.test(f) || f.includes('.disabled-') || f.includes('.off-')
}
export function backupGuidance(dir) {
  return '需要备份 base/meta 时，请备份到目录：' + dir + '（与生效文件同一目录；命名规范：原文件名.md → 原文件名_<YYYYMMDD-HHMM>.md，原文件名.meta.json → 原文件名_<YYYYMMDD-HHMM>.meta.json，例如 会话_20261219-1200.md；不要备份到别的路径。禁用时的命名：原文件名_disable.md 和 原文件名_disable.meta.json）'
}

export function readSessionsMap(stateDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(stateDir, 'sessions.json'), 'utf8'))
    return j && typeof j === 'object' ? j : {}
  } catch { return {} }
}

export function cwdFromSessionsRoot(sessionsRoot, sid) {
  if (!sessionsRoot) return ''
  try {
    for (const d of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      if (!fs.existsSync(path.join(sessionsRoot, d.name, 'session-' + sid))) continue
      const enc = d.name.replace(/^--|--$/g, '')
      const parts = enc.split('-')
      if (parts.length >= 2 && /^[A-Za-z]$/.test(parts[0])) return parts[0] + ':\\' + parts.slice(1).join('\\')
      return enc
    }
  } catch {}
  return ''
}

export function resolveFiles({ config, stateDir, sid }) {
  const map = readSessionsMap(stateDir)
  const info = map[sid] || {}
  const title = sanitizeTitle(info.title || '')
  let titleReason = ''
  if (!info.title) titleReason = Object.keys(map).length ? 'title-empty' : 'state-mapping-missing'
  else if (!title) titleReason = 'title-invalid-chars'
  const cwd = String(info.cwd || '') || cwdFromSessionsRoot(config.sessionsRoot || '', sid)
  const dir = config.baseDir ? config.baseDir : (cwd ? path.join(cwd, PLUGIN_DIR_NAME) : '')
  const canonical = baseFilename({ sid, title, filenameWithSessionName: config.filenameWithSessionName })
  const res = { dir, canonical, title, titleReason, basePath: dir ? path.join(dir, canonical) : '', metaPath: dir ? path.join(dir, metaFilename(canonical)) : '', exists: false, isFirst: false, closed: false, needRename: false, matchedBy: '', baseMtime: 0 }
  if (!dir) { res.reason = 'no-workdir'; return res }
  const complete = (n) => fs.existsSync(path.join(dir, n)) && fs.existsSync(path.join(dir, metaFilename(n)))
  if (complete(canonical)) {
    res.exists = true; res.matchedBy = 'canonical'
    try { res.baseMtime = fs.statSync(res.basePath).mtimeMs } catch {}
    return res
  }
  let entries = []
  try { entries = fs.readdirSync(dir) } catch {}
  if (config.extendMatch) {
    for (const f of entries.filter((x) => x.endsWith('_' + sid + '.md') || x === sid + '.md')) {
      if (!complete(f)) continue
      res.exists = true; res.basePath = path.join(dir, f); res.metaPath = path.join(dir, metaFilename(f))
      res.needRename = f !== canonical; res.matchedBy = f === sid + '.md' ? 'sid' : 'suffix'
      try { res.baseMtime = fs.statSync(res.basePath).mtimeMs } catch {}
      return res
    }
  }
  const disabledEntries = entries.filter((f) => isDisabledFilename(f) && f.includes(sid))
  disabledEntries.sort((a, b) => (a.endsWith('.md') ? 0 : 1) - (b.endsWith('.md') ? 0 : 1))
  res.closed = disabledEntries.length > 0
  if (res.closed) res.disabledPath = path.join(dir, disabledEntries[0])
  res.isFirst = !res.closed
  res.reason = res.closed ? 'closed' : 'first'
  return res
}

export function readBase(p) { try { return fs.readFileSync(p, 'utf8') } catch { return null } }
export function readMeta(p) {
  try { const j = JSON.parse(fs.readFileSync(p, 'utf8')); return j && typeof j === 'object' ? j : null } catch { return null }
}
export function writeTextAtomic(p, text) {
  const tmp = p + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, text, { encoding: 'utf8' })
  fs.renameSync(tmp, p)
}
export function upsertSessionInfo(stateDir, sid, info) {
  const map = readSessionsMap(stateDir)
  const prev = map[sid] || {}
  map[sid] = { ...prev, ...(info || {}) }
  fs.mkdirSync(stateDir, { recursive: true })
  const p = path.join(stateDir, 'sessions.json')
  const tmp = p + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf8')
  fs.renameSync(tmp, p)
  return map[sid]
}
