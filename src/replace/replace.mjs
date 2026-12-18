import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function messageText(m) {
  if (!m) return ''
  const c = m.content
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}
function hasToolResult(m) {
  return !!(m && Array.isArray(m.content) && m.content.some((b) => b && b.type === 'tool_result'))
}

function expandPath(p) {
  const home = os.homedir()
  const dshHome = process.env.DSH_HOME || path.join(home, '.dsh')
  const agentsHome = process.env.DSH_AGENTS_HOME || path.join(home, '.agents')
  return String(p)
    .replace(/\$DSH_HOME/g, dshHome)
    .replace(/\$DSH_AGENTS_HOME/g, agentsHome)
    .replace(/^~(?=$|[\\/])/, home)
}

function wrapSettings(displayPath, content) {
  return [
    '<system-reminder>',
    'The following workspace instructions may be relevant to your work. Use them as guidance when applicable. More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions.',
    '',
    'Instructions from: ' + displayPath,
    '',
    String(content).replace(/\s+$/, ''),
    '</system-reminder>',
  ].join('\n')
}

// 从配置文件列出的全局设置文件读取全文（默认 [$DSH_HOME/AGENTS.md]），按顺序拼成要放在 base 前的块。
export function loadGlobalSettingsText(config) {
  const list = Array.isArray(config && config.globalSettingsFiles) ? config.globalSettingsFiles.filter(Boolean) : []
  const blocks = []
  const errors = []
  for (const raw of list) {
    const real = expandPath(raw)
    try {
      const content = fs.readFileSync(real, 'utf8')
      blocks.push(wrapSettings(raw, content))
    } catch (e) {
      errors.push(String(raw) + ': ' + ((e && e.message) || e))
    }
  }
  return { text: blocks.join('\n\n'), errors }
}

// 找第一条「消息文本开头 260 字符内」含 marker 的消息。
// 第一遍跳过含 tool_result 的消息（旧规则：切点不落在工具对中间）；
// 第二遍再找含 tool_result 的消息——代理注入的标签可能就在这类消息上，替换后由 fixOrphanToolResults 补占位 tool_use。
export function findMarkerHit(messages, marker, start = 0) {
  for (let pass = 0; pass < 2; pass++) {
    for (let i = start; i < messages.length; i++) {
      const m = messages[i]
      if (!m) continue
      const tr = hasToolResult(m)
      if (pass === 0 ? tr : !tr) continue
      const t = messageText(m)
      const p = t.indexOf(marker)
      if (p >= 0 && p <= 260) return i
    }
  }
  return -1
}
function fixOrphanToolResults(msgs) {
  for (let i = 1; i < msgs.length; i++) {
    const m = msgs[i]
    if (!m || m.role !== 'user' || !hasToolResult(m)) continue
    const prev = msgs[i - 1]
    const prevIds = new Set()
    if (prev && prev.role === 'assistant' && Array.isArray(prev.content)) {
      for (const b of prev.content) if (b && b.type === 'tool_use' && b.id) prevIds.add(b.id)
    }
    const orphans = m.content.filter((b) => b && b.type === 'tool_result' && !prevIds.has(b.tool_use_id))
    if (orphans.length) {
      msgs.splice(i, 0, { role: 'assistant', content: orphans.map((o) => ({ type: 'tool_use', id: o.tool_use_id || ('ctxrep_' + i), name: 'context_replace_placeholder', input: {} })) })
      i++
    }
  }
  return msgs
}
export function replaceMessages({ messages, marker, base, globalSettings, hitIndex }) {
  if (!Array.isArray(messages) || typeof marker !== 'string' || !marker || typeof base !== 'string' || !base) return { changed: false, reason: 'bad-input' }
  let hit = -1
  if (Number.isInteger(hitIndex) && hitIndex >= 0 && hitIndex < messages.length) hit = hitIndex
  else hit = findMarkerHit(messages, marker, 0)
  if (hit < 0) return { changed: false, reason: 'anchor-not-found' }
  const blocks = []
  if (typeof globalSettings === 'string' && globalSettings) blocks.push({ type: 'text', text: globalSettings })
  blocks.push({ type: 'text', text: base })
  const frontMsg = { role: 'user', content: blocks }
  let next = [frontMsg, ...messages.slice(hit)]
  next = fixOrphanToolResults(next)
  const probe = base.slice(0, Math.min(40, base.length))
  if (!next.some((m) => messageText(m).includes(probe))) return { changed: false, reason: 'self-check-failed' }
  return { changed: true, reason: 'applied', messages: next, hitIndex: hit }
}
