import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

export const TAG_PLUGIN = 'dsh-context-replace'

function pad4(n) { return String(n).padStart(4, '0') }

const CTX_TAG_RE = /<ctxmark\b[^>]*>[\s\S]*?<\/ctxmark>[ \t]*\n?/g

// 去掉注入过的 ctxmark 标签（计算内容签名前用，避免标签本身影响签名）
export function stripCtxTags(text) {
  return String(text || '').replace(CTX_TAG_RE, '').replace(/^[ \t]*\n/, '')
}

// 消息的内容签名：不依赖消息下标，用于下标漂移后按内容重新对齐标签。
// 文本消息用去标签后的正文 sha1；只有 tool_result 的消息用 tool_use_id 列表；空消息返回 '' 不参与对齐。
export function contentSig(message) {
  if (!message) return ''
  const c = message.content
  let text = ''
  if (typeof c === 'string') text = c
  else if (Array.isArray(c)) {
    text = c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
    if (!text) {
      const ids = c.filter((b) => b && b.type === 'tool_result').map((b) => String(b.tool_use_id || ''))
      if (ids.length) return 'tr:' + ids.join(',')
    }
  }
  text = stripCtxTags(text).trim()
  if (!text) return ''
  return 'tx:' + createHash('sha1').update(text).digest('hex').slice(0, 16)
}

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
    const sig = contentSig(m)
    let e = tagState.entries[key]
    if ((!e || !e.tag) && alloc) {
      const t = localIso(now)
      e = { tag: formatTag(t, tagState.next++), t, sig }
      tagState.entries[key] = e
    }
    if (e && e.tag) {
      e.kind = kind
      if (sig && !e.sig) e.sig = sig
      const out = injectTag(m, e.tag)
      if (out) { tagged.push(out); order.push(key); continue }
    }
    tagged.push(m)
  }
  return { tagged, order }
}

// 下标失效时按内容签名重新对齐 tags：把旧 entries 按旧 order 排成一列，
// 和新 messages 里的 user 消息按顺序贪心匹配（插入/删除几条消息时依然对得上），
// 匹配上的沿用原 tag，键换成新下标。返回 { changed, state, matched }；旧数据没有 sig 时 changed=false。
export function realignTagState(messages, tagState) {
  const entries = (tagState && tagState.entries) || {}
  const oldOrder = Array.isArray(tagState && tagState.order) && tagState.order.length
    ? tagState.order.slice()
    : Object.keys(entries).sort((a, b) => Number(a) - Number(b))
  const oldList = []
  for (const k of oldOrder) {
    const e = entries[k]
    if (e && e.tag && e.sig) oldList.push(e)
  }
  const next = { next: Number(tagState && tagState.next) || 1, entries: {}, order: [] }
  if (oldList.length === 0) return { changed: false, state: tagState, matched: 0 }
  let oi = 0
  let matched = 0
  for (let i = 0; i < (messages || []).length; i++) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const sig = contentSig(m)
    if (!sig) continue
    let found = -1
    for (let j = oi; j < oldList.length; j++) {
      if (oldList[j].sig === sig) { found = j; break }
    }
    if (found < 0) continue
    const src = oldList[found]
    const kind = Array.isArray(m.content) && m.content.some((b) => b && b.type === 'tool_result') ? 'tool_result' : 'text'
    next.entries[String(i)] = { tag: src.tag, t: src.t, kind, sig }
    next.order.push(String(i))
    oi = found + 1
    matched += 1
  }
  return { changed: matched > 0, state: next, matched }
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
