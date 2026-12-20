import path from 'node:path'
import { resolveFiles, readMeta, readBase, readSessionsMap } from '../replace/files.mjs'
import { findSessionLog, decompressLog, locateMarker } from './thin.mjs'

// ctx_inspect：排障用——读取目标会话「base marker 之后」的原始会话日志内容（未折进 base 的那段现场）。
// 和 ctx_append 不同：这里要的是排障现场，所以工具调用参数、工具输出（报错行）都保留，只截断超长段。
// 可选 includeBase=true 时一并返回目标会话的 base 全文（base 用久了可能很大，默认不读）。
// 只读，不改任何文件（meta/base/log/tags 都不动）。

const TAG_RE = /<ctxmark[^>]*>[^<]*<\/ctxmark>\s*/g
const DEFAULT_MAX_ITEM_CHARS = 3000
const DEFAULT_MAX_CHARS = 48000

function pad2(n) { return String(n).padStart(2, '0') }
export function formatTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  const d = new Date(ms)
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
}

function cleanText(t) {
  return String(t || '').replace(TAG_RE, '').replace(/\r\n/g, '\n').trim()
}

function textOfContent(c) {
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  const parts = []
  for (const b of c) {
    if (!b) continue
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
    else if (typeof b.content === 'string') parts.push(b.content)
  }
  return parts.join('\n')
}

function clip(s, max) {
  const str = String(s || '')
  const chars = [...str]
  if (chars.length <= max) return { text: str, clipped: false, total: chars.length }
  return { text: chars.slice(0, max).join('') + '\n…（已截断：原文 ' + chars.length + ' 字符，只显示前 ' + max + ' 字符）', clipped: true, total: chars.length }
}

// 把 marker 之后的事件抽成可读项：user 文本、assistant 文本、工具调用（名字+参数）、工具结果（截断）。
// 跳过 thinking/reasoning、系统事件（turn/step/tool/call 等）与空消息；工具名从 assistant 的 tool-call 块 / tool/call 事件里取。
export function collectAfterEvents({ events, fromSeq, maxItemChars = DEFAULT_MAX_ITEM_CHARS }) {
  const callNames = new Map()
  for (const e of events) {
    if (!e) continue
    if (e.type === 'tool/call' && e.data && e.data.callId) callNames.set(String(e.data.callId), String(e.data.name || ''))
    if (e.type === 'assistant/message') {
      const c = e.data && e.data.message && e.data.message.content
      if (Array.isArray(c)) for (const b of c) if (b && b.type === 'tool-call' && b.id) callNames.set(String(b.id), String(b.name || ''))
    }
  }
  const items = []
  for (const e of events) {
    if (!e || typeof e.seq !== 'number' || e.seq < fromSeq) continue
    if (e.type === 'user/message') {
      const kind = String(((e.data || {}).source || {}).kind || '')
      const text = cleanText(textOfContent((e.data || {}).content))
      if (!text) continue
      const c = clip(text, maxItemChars)
      items.push({ seq: e.seq, time: e.time, label: 'user' + (kind && kind !== 'user' ? ' (kind=' + kind + ')' : ''), text: c.text, chars: c.total, clipped: c.clipped })
    } else if (e.type === 'assistant/message') {
      const blocks = e.data && e.data.message && Array.isArray(e.data.message.content) ? e.data.message.content : []
      for (const b of blocks) {
        if (!b) continue
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          const c = clip(cleanText(b.text), maxItemChars)
          items.push({ seq: e.seq, time: e.time, label: 'assistant', text: c.text, chars: c.total, clipped: c.clipped })
        } else if (b.type === 'tool-call') {
          const args = typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments === undefined ? '' : b.arguments)
          const c = clip(cleanText(args), maxItemChars)
          items.push({ seq: e.seq, time: e.time, label: 'tool_call ' + String(b.name || ''), text: c.text, chars: c.total, clipped: c.clipped })
        }
      }
    } else if (e.type === 'tool/result') {
      const m = (e.data && e.data.message) || {}
      const id = String(m.toolCallId || '')
      const name = callNames.get(id) || ''
      const raw = textOfContent(m.content)
      const c = clip(cleanText(raw), maxItemChars)
      const head = 'tool_result' + (name ? ' ' + name : '') + (m.isError ? ' [isError]' : '')
      const body = c.text || '(空输出)'
      items.push({ seq: e.seq, time: e.time, label: head, text: body, chars: c.total, clipped: c.clipped })
    }
  }
  return items
}

function renderItem(it) {
  return '[seq' + it.seq + '] ' + (formatTime(it.time) || '(无时间)') + ' ' + it.label + '\n' + it.text
}

export function ctxInspect({ config, stateDir, sessionsRoot, sid, includeBase, limit, maxChars, maxItemChars }) {
  const id = String(sid || '').trim()
  if (!id) throw new Error('缺少参数：sid 必填')
  const files = resolveFiles({ config: config || {}, stateDir, sid: id })
  let basePath = files.basePath
  let metaPath = files.metaPath
  let disabled = false
  if (files.closed) {
    // 停用会话（_disable 或旧格式 .disabled- / .off-）：同样可以读，meta 取同前缀的 .meta.json
    if (!files.disabledPath) throw new Error('该会话的 base 已被停用，但找不到停用文件名：' + id)
    basePath = files.disabledPath
    metaPath = basePath.replace(/\.md$/, '.meta.json')
    disabled = true
  }
  if (!files.exists && !disabled) throw new Error('该会话还没有 base/meta（未启用上下文替换），没有 marker 可定位：' + id)
  const meta = readMeta(metaPath)
  if (!meta || typeof meta.marker !== 'string' || !meta.marker) throw new Error('该会话的 meta 缺失或没有 marker，无法定位要读的起点：' + metaPath)
  const baseText = readBase(basePath)
  const baseBytes = baseText === null ? 0 : Buffer.byteLength(baseText, 'utf8')

  const root = sessionsRoot || (config && config.sessionsRoot) || (process.env.DSH_HOME ? path.join(process.env.DSH_HOME, 'sessions') : '')
  const { logPath } = findSessionLog(root, id)
  // allowTorn：目标会话可能正在运行（日志正在写），尾部可能有不完整的帧；丢掉尾部残帧照读完整部分。
  const { events } = decompressLog(logPath, { allowTorn: true })
  const loc = locateMarker(events, meta.marker, stateDir, id)
  const fromSeq = loc.seq
  const afterEvents = events.filter((e) => e && typeof e.seq === 'number' && e.seq >= fromSeq).length

  const maxItem = Number(maxItemChars) > 0 ? Number(maxItemChars) : DEFAULT_MAX_ITEM_CHARS
  const allItems = collectAfterEvents({ events, fromSeq, maxItemChars: maxItem })
  const lim = Number(limit) > 0 ? Math.floor(Number(limit)) : 0
  let items = lim && allItems.length > lim ? allItems.slice(allItems.length - lim) : allItems
  const limitDropped = allItems.length - items.length
  const cap = Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : DEFAULT_MAX_CHARS
  let totalChars = 0
  let start = items.length
  for (let i = items.length - 1; i >= 0; i--) {
    const len = renderItem(items[i]).length + 2
    if (totalChars + len > cap && start < items.length) break
    totalChars += len
    start = i
  }
  const capDropped = start
  items = items.slice(start)

  const title = String(((readSessionsMap(stateDir)[id] || {}).title || '')).trim()
  const locateKind = /^<ctxmark\b/.test(meta.marker) ? 'ctxmark 标签' : '原文片段'
  const lines = []
  lines.push('ctx_inspect：' + id + (title ? '（' + title + '）' : ''))
  lines.push('marker：' + meta.marker)
  lines.push('marker 定位：seq ' + fromSeq + '（' + locateKind + '）' + (disabled ? '；注意：该会话 base 已被停用' : ''))
  lines.push('base：' + basePath + '（' + baseBytes + ' 字节）')
  lines.push('日志：' + logPath + '（共 ' + events.length + ' 条事件；marker 之后 ' + afterEvents + ' 条事件，可显示项 ' + allItems.length + ' 条）')
  if (!allItems.length) {
    lines.push('marker 之后没有可显示的内容（用户原话 / 回复 / 工具调用 / 工具输出）。可能该会话刚做过增量处理，现场已经折进 base；需要前情时用 includeBase=true 一起读 base。')
  } else {
    lines.push('—— 以下为 marker 之后的内容（按 seq 升序；共 ' + allItems.length + ' 项，显示 ' + items.length + ' 项' + (limitDropped ? '，limit 省略较早 ' + limitDropped + ' 项' : '') + (capDropped ? '，超长省略更早 ' + capDropped + ' 项' : '') + '）——')
    for (const it of items) lines.push(renderItem(it))
  }
  if (includeBase === true) {
    lines.push('')
    lines.push('===== 目标会话 base 全文（' + baseBytes + ' 字节）=====')
    lines.push(baseText === null ? '(base 文件读不到：' + basePath + ')' : baseText)
  }
  return {
    ok: true, sid: id, title, logPath, basePath, metaPath, baseBytes, disabled,
    marker: meta.marker, markerSeq: fromSeq, locateKind,
    totalEvents: events.length, afterEvents, itemCount: allItems.length, shownCount: items.length,
    dropped: limitDropped + capDropped, items: items.map((it) => ({ seq: it.seq, time: it.time, label: it.label, chars: it.chars, clipped: it.clipped })),
    text: lines.join('\n'),
  }
}
