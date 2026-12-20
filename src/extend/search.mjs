import path from 'node:path'
import { readSessionsMap } from '../replace/files.mjs'
import { findSessionLog, decompressLog } from './thin.mjs'
import { formatTime } from './inspect.mjs'

// ctx_search：在目标会话的 zstd 原始会话日志里「按原话查找」过去的消息——只读，不改任何文件。
// 思路来自 BV17txd6QEK1 的结论：不建向量、不画关系图、不另建索引，直接在原文里按关键词找，
// 只带回最近 N 条（默认 8 条）、每条剪短（默认 200 字）——够回答「当时那句话 / 那次报错是怎么说的」。
// 和 ctx_inspect 互补：inspect 读 marker 之后的现场，search 读整份日志（含早已折进 base 的原文）；
// 和 recall / trace 不同：它查的是 zstd 会话日志原文，不依赖记忆库是否收录。
// 边界：ctx_thin 瘦身后 marker 之前的旧日志已被清理（只剩备份），搜不到那段。

const TAG_RE = /<ctxmark[^>]*>[^<]*<\/ctxmark>\s*/g
const DEFAULT_LIMIT = 8
const DEFAULT_CHARS = 200
// 系统注入块（记忆预激活、system-reminder、念头注入等）不算可搜内容
const INJECT_HEAD_RE = /^(?:<system-reminder\b|【(?:我记下的|手上的线头|忽然浮起来|可能相关的记忆)|（下面这句是|Auto map:|Current runtime context|You have written about)/

function cleanText(t) {
  return String(t || '').replace(TAG_RE, '').replace(/\r\n/g, '\n').trim()
}

// 从 content 取文本：逐块判断，跳过系统注入块，保留原话块（tool_result 块不算原话文本）
function textOfContent(c) {
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  const parts = []
  for (const b of c) {
    if (!b) continue
    if (b.type === 'text' && typeof b.text === 'string') {
      if (INJECT_HEAD_RE.test(b.text.trim())) continue
      parts.push(b.text)
    }
  }
  return parts.join('\n')
}

// 把日志事件抽成可搜项：user/message 文本、assistant/message 的文本；
// includeTools=true 时再加 assistant 的 tool-call（名字+参数）和 tool/result（带工具名、isError 标注）。
// 跳过 thinking/reasoning 与 turn/step 等系统事件。
export function collectSearchItems({ events, includeTools = false }) {
  const callNames = new Map()
  if (includeTools) {
    for (const e of events) {
      if (!e) continue
      if (e.type === 'tool/call' && e.data && e.data.callId) callNames.set(String(e.data.callId), String(e.data.name || ''))
      if (e.type === 'assistant/message') {
        const c = e.data && e.data.message && e.data.message.content
        if (Array.isArray(c)) for (const b of c) if (b && b.type === 'tool-call' && b.id) callNames.set(String(b.id), String(b.name || ''))
      }
    }
  }
  const items = []
  for (const e of events) {
    if (!e || typeof e.seq !== 'number') continue
    if (e.type === 'user/message') {
      const kind = String(((e.data || {}).source || {}).kind || '')
      if (!includeTools && kind === 'tool_result') continue
      const text = cleanText(textOfContent((e.data || {}).content))
      if (!text) continue
      items.push({ seq: e.seq, time: e.time, label: 'user' + (kind && kind !== 'user' ? ' (kind=' + kind + ')' : ''), text })
    } else if (e.type === 'assistant/message') {
      const blocks = e.data && e.data.message && Array.isArray(e.data.message.content) ? e.data.message.content : []
      const texts = []
      const toolItems = []
      for (const b of blocks) {
        if (!b) continue
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          texts.push(b.text)
        } else if (includeTools && b.type === 'tool-call') {
          const args = typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments === undefined ? '' : b.arguments)
          const t = cleanText(args)
          if (t) toolItems.push({ seq: e.seq, time: e.time, label: 'tool_call ' + String(b.name || ''), text: t })
        }
      }
      const t = cleanText(texts.join('\n'))
      if (t) items.push({ seq: e.seq, time: e.time, label: 'assistant', text: t })
      for (const it of toolItems) items.push(it)
    } else if (includeTools && e.type === 'tool/result') {
      const m = (e.data && e.data.message) || {}
      const name = callNames.get(String(m.toolCallId || '')) || ''
      const t = cleanText(textOfContent(m.content))
      if (!t) continue
      items.push({ seq: e.seq, time: e.time, label: 'tool_result' + (name ? ' ' + name : '') + (m.isError ? ' [isError]' : ''), text: t })
    }
  }
  return items
}

// 超过 maxChars 时以第一个命中词为中心截取：前后加 …，让命中词落在片段中间
function hitSnippet(text, needles, maxChars) {
  const chars = [...text]
  if (chars.length <= maxChars) return { text, clipped: false, total: chars.length }
  const low = text.toLowerCase()
  let hit = -1
  for (const n of needles) {
    const i = low.indexOf(n)
    if (i >= 0 && (hit < 0 || i < hit)) hit = i
  }
  const hitCp = hit >= 0 ? [...text.slice(0, hit)].length : 0
  let start = Math.max(0, hitCp - Math.floor(maxChars / 2))
  if (start + maxChars > chars.length) start = chars.length - maxChars
  const end = start + maxChars
  const body = chars.slice(start, end).join('')
  return { text: (start > 0 ? '…' : '') + body + (end < chars.length ? '…' : ''), clipped: true, total: chars.length }
}

export function ctxSearch({ config, stateDir, sessionsRoot, sid, terms, limit, chars, includeTools }) {
  const id = String(sid || '').trim()
  if (!id) throw new Error('缺少参数：sid 必填（不传时默认当前会话）')
  const raw = terms === undefined || terms === null ? '' : String(terms)
  const needles = raw.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!needles.length) throw new Error('缺少参数：terms 必填（要查的关键词；空格分隔多个词时全部命中才算匹配）')
  const lim = Number(limit) > 0 ? Math.floor(Number(limit)) : DEFAULT_LIMIT
  const maxChars = Number(chars) > 0 ? Math.max(20, Math.floor(Number(chars))) : DEFAULT_CHARS
  const root = sessionsRoot || (config && config.sessionsRoot) || (process.env.DSH_HOME ? path.join(process.env.DSH_HOME, 'sessions') : '')
  const { logPath } = findSessionLog(root, id)
  let dec
  try {
    dec = decompressLog(logPath, { allowTorn: true })
  } catch (e) {
    const msg = String((e && e.message) || e)
    if (/isSeeded/.test(msg)) throw new Error('该会话是 seeded 会话（header.isSeeded=true），暂不支持原文搜索')
    throw e
  }
  const events = dec.events
  const include = includeTools === true
  const allItems = collectSearchItems({ events, includeTools: include })
  const matched = []
  for (const it of allItems) {
    const low = it.text.toLowerCase()
    if (!needles.every((n) => low.includes(n))) continue
    const s = hitSnippet(it.text, needles, maxChars)
    matched.push({ seq: it.seq, time: it.time, label: it.label, text: s.text, chars: s.total, clipped: s.clipped })
  }
  const shown = matched.length > lim ? matched.slice(matched.length - lim) : matched
  const dropped = matched.length - shown.length
  const title = String(((readSessionsMap(stateDir)[id] || {}).title || '')).trim()
  const lines = []
  lines.push('ctx_search：' + id + (title ? '（' + title + '）' : ''))
  lines.push('日志：' + logPath + '（' + dec.frameCount + ' 帧，' + events.length + ' 条事件；可搜项 ' + allItems.length + ' 条' + (include ? '，含工具调用与工具输出' : '，只搜用户原话与回复正文；含工具输出请传 includeTools=true') + '）')
  lines.push('关键词：' + needles.join(' + ') + '（全部命中才算匹配，大小写不敏感）；匹配 ' + matched.length + ' 条' + (dropped ? '，显示最近 ' + shown.length + ' 条（更早的 ' + dropped + ' 条省略）' : '，全部显示'))
  if (!shown.length) {
    lines.push('没有匹配的消息。提示：若该会话做过 ctx_thin，marker 之前的旧日志已被清理，搜不到那段；可换关键词或试 includeTools=true。')
  } else {
    lines.push('—— 命中片段（按 seq 升序；每条最多 ' + maxChars + ' 字）——')
    for (const it of shown) {
      lines.push('[seq' + it.seq + '] ' + (formatTime(it.time) || '(无时间)') + ' ' + it.label + '（' + it.chars + ' 字' + (it.clipped ? '，已截短' : '') + '）\n' + it.text)
    }
  }
  return {
    ok: true, sid: id, title, logPath, frameCount: dec.frameCount, totalEvents: events.length, itemCount: allItems.length,
    terms: needles, matchedCount: matched.length, shownCount: shown.length, dropped,
    items: shown.map((it) => ({ seq: it.seq, time: it.time, label: it.label, chars: it.chars, clipped: it.clipped })),
    text: lines.join('\n'),
  }
}
