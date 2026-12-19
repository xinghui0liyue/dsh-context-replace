import fs from 'node:fs'
import path from 'node:path'

export const TAG_PLUGIN = 'dsh-context-replace'

function pad4(n) { return String(n).padStart(4, '0') }

export function localIso(d = new Date()) {
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const a = Math.abs(off)
  const hh = String(Math.floor(a / 60)).padStart(2, '0')
  const mm = String(a % 60).padStart(2, '0')
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') +
    'T' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0') +
    sign + hh + ':' + mm
}

export function formatTag(timeIso, n) {
  const hms = String(timeIso || '').slice(11, 19)
  return '<ctxmark p="' + TAG_PLUGIN + '" t="' + hms + '">' + pad4(n) + '</ctxmark>'
}

export function tagStatePath(stateDir, sid) {
  const safe = String(sid || 'anon').replace(/[^a-zA-Z0-9_.-]/g, '_')
  return path.join(stateDir, 'tags', safe + '.json')
}

export function loadTagState(stateDir, sid) {
  try {
    const j = JSON.parse(fs.readFileSync(tagStatePath(stateDir, sid), 'utf8'))
    if (j && j.entries && typeof j.entries === 'object') return { next: Number(j.next) || 1, entries: j.entries, order: Array.isArray(j.order) ? j.order : [] }
  } catch {}
  return { next: 1, entries: {}, order: [] }
}

export function saveTagState(stateDir, sid, st) {
  const p = tagStatePath(stateDir, sid)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = p + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify({ next: st.next, entries: st.entries, order: st.order }, null, 2), 'utf8')
  fs.renameSync(tmp, p)
}

// 给一条消息的文本注入标签（返回新对象，不改原消息；无可注入文本时返回 null）。
// 位置固定是消息文本的最前面：若已有 text 块/字符串，前置到第一个文本；若含 tool_result 且没有文本块，则在末尾追加一个 text 块（tool_result 后面带文字是合法的）。
export function injectTag(message, tag) {
  if (!message || !tag) return null
  const m = { ...message }
  const c = m.content
  if (typeof c === 'string') {
    m.content = tag + '\n' + c
    return m
  }
  if (Array.isArray(c)) {
    const blocks = c.map((b) => (b && typeof b === 'object' ? { ...b } : b))
    const ti = blocks.findIndex((b) => b && b.type === 'text' && typeof b.text === 'string')
    if (ti >= 0) {
      blocks[ti].text = tag + '\n' + blocks[ti].text
      m.content = blocks
      return m
    }
    if (m.role === 'user' && blocks.some((b) => b && b.type === 'tool_result')) {
      blocks.push({ type: 'text', text: tag })
      m.content = blocks
      return m
    }
  }
  return null
}

// 给 [start..] 的消息注入稳定标签：key 是消息在请求 messages 里的下标（只追加时下标稳定）。
// alloc=false 只注入已有标签（用于搜索 marker，不改状态）；alloc=true 给没有标签的消息分配（时间+递增序号）。
export function tagMessages(messages, tagState, { alloc = false, start = 0, now = new Date() } = {}) {
  const tagged = []
  const order = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (i < start) { tagged.push(m); continue }
    if (!m || m.role !== 'user') { tagged.push(m); continue }
    const key = String(i)
    const kind = Array.isArray(m.content) && m.content.some((b) => b && b.type === 'tool_result') ? 'tool_result' : 'text'
    let e = tagState.entries[key]
    if ((!e || !e.tag) && alloc) {
      const t = localIso(now)
      e = { tag: formatTag(t, tagState.next++), t }
      tagState.entries[key] = e
    }
    if (e && e.tag) {
      e.kind = kind
      const out = injectTag(m, e.tag)
      if (out) { tagged.push(out); order.push(key); continue }
    }
    tagged.push(m)
  }
  return { tagged, order }
}

// 最新标签：优先取「文本类」用户消息的标签（ctx_process / ctx_append / ctx_move 用它当最新 marker，
// 工具轮里的 tool_result 消息不是新消息，不能当 marker）；只有全是 tool_result 标签时才退回取任意最新。
export function latestTagOf(state, order) {
  const ord = order || state.order || []
  for (let i = ord.length - 1; i >= 0; i--) {
    const e = state.entries && state.entries[ord[i]]
    if (e && e.tag && e.kind !== 'tool_result') return e.tag
  }
  for (let i = ord.length - 1; i >= 0; i--) {
    const e = state.entries && state.entries[ord[i]]
    if (e && e.tag) return e.tag
  }
  return ''
}

export function newestTag(stateDir, sid) {
  const st = loadTagState(stateDir, sid)
  return latestTagOf(st, st.order)
}
