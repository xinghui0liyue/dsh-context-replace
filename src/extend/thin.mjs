import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { resolveFiles, readMeta, readBase, writeTextAtomic, stampLocal } from '../replace/files.mjs'
import { loadTagState, saveTagState } from '../replace/tags.mjs'

// zstd 会话日志瘦身（ctx_thin）：
// 清理目标会话 zstd 日志「开头到该会话 base marker 之间」已经被 base 覆盖的内容。
// 做法：逐帧解压 -> 找到 marker 对应的事件 -> 取包含它的那个 turn 的 turn/start 作切点（保留该 turn 及之后全部事件）
// -> 保留开头的会话设置事件（permission/preset、sandbox/mode、approval/policy）-> 重编号 seq 与 turn、同步重映射引用
// -> 逐帧用带校验和的 zstd 写回（先备份原日志到 baseDir 同目录）。
// 仅供已有 base 的休眠会话使用：活跃会话在 DSH 里有写句柄，直接改磁盘日志会冲突。

const ZSTD_MAGIC = 0xFD2FB528
const SETTING_TYPES = new Set(['permission/preset', 'sandbox/mode', 'approval/policy'])
const REAL_USER_KINDS = new Set(['user', 'plugin:dsh-talk', 'plugin:dsh-onebot'])
const FRAME_EVENTS = 128

function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error('会话日志结构损坏：字节 ' + offset + ' 处不是 zstd 帧魔数')
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) throw new Error('会话日志结构损坏：zstd 帧头保留位被置位')
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error('会话日志结构损坏：zstd 块类型保留值')
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

function requireZstd() {
  if (typeof zlib.zstdDecompressSync !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
    throw new Error('当前 Node 不支持 zstd（需要带内置 zstd 的 Node 24 运行时）')
  }
}

// 逐帧解压：第 0 帧只有一行 header（type=session），其余帧每行一个事件 JSON。
export function decompressLog(logPath, opts = {}) {
  requireZstd()
  const buf = fs.readFileSync(logPath)
  const scan = scanZstdFrames(buf)
  if (scan.tornStart !== undefined && opts.allowTorn !== true) throw new Error('会话日志尾部有未完整的帧（可能仍在写入），无法瘦身')
  if (!scan.frames.length) throw new Error('会话日志是空的')
  const texts = scan.frames.map((f) => zlib.zstdDecompressSync(buf.subarray(f.start, f.end)).toString('utf8'))
  const headerLines = texts[0].split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (headerLines.length !== 1) throw new Error('会话日志第一帧不是单行 header')
  let header
  try { header = JSON.parse(headerLines[0]) } catch { throw new Error('会话日志 header 不是合法 JSON') }
  if (!header || header.type !== 'session') throw new Error('不是 DSH 会话日志（header.type 不是 session）')
  if (header.version !== 4) throw new Error('只支持 v4 会话日志（当前 header.version=' + String(header.version) + '）')
  if (header.isSeeded === true) throw new Error('该会话是 seeded 会话（header.isSeeded=true），暂不支持瘦身')
  const events = []
  for (let i = 1; i < texts.length; i++) {
    for (const rawLine of texts[i].split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      let e
      try { e = JSON.parse(line) } catch { throw new Error('会话日志第 ' + (i + 1) + ' 帧里有无法解析的行') }
      events.push(e)
    }
  }
  for (let i = 0; i < events.length; i++) {
    if (!events[i] || events[i].seq !== i) throw new Error('会话日志的 seq 不是从 0 连续（第 ' + i + ' 条事件的 seq 是 ' + String(events[i] && events[i].seq) + '）')
  }
  return { header, headerLine: headerLines[0], events, frameCount: scan.frames.length }
}

function parseTagParts(marker) {
  const m = /^<ctxmark p="dsh-context-replace" t="(\d{2}:\d{2}:\d{2})">(\d+)<\/ctxmark>$/.exec(String(marker || ''))
  return m ? { hms: m[1], num: m[2] } : null
}

// user/message 事件里的文本（data.content 文本块拼接）
function eventText(e) {
  const c = e && e.data && e.data.content
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

// meta.marker 是原文片段（瘦身重写后）时，按原文在 user 消息里找它所在的那条事件
function locateOriginalMarker(events, marker) {
  const find = (pred) => {
    for (const e of events) {
      if (!e || e.type !== 'user/message' || !pred(e)) continue
      if (eventText(e).includes(marker)) return e.seq
    }
    return -1
  }
  let seq = find((e) => REAL_USER_KINDS.has(String(((e.data || {}).source || {}).kind || '')))
  if (seq < 0) seq = find(() => true)
  return seq
}

// 瘦身后给 meta 挑一条新的 marker：保留区「第一条真实用户消息」的原文片段。
// 为什么不沿用 ctxmark 标签：tags 分配表是按「消息在请求 messages 里的下标」存的，瘦身重编号后旧下标全对不上，
// 旧标签再也不会被注入 → 代理 anchor-not-found（2026-12-19 主会话实测）。原文片段不依赖下标。
// 条件：20–60 字（码点）、原文的连续子串（不归一化）、保留区里只出现一次（user/assistant 文本都算）、不在 base 里。
// 取保留区第一条真实用户消息是因为它就在保留区开头的 turn 里：之后再调 ctx_thin 也是 already-thin，不会误删保留区内容。
export function pickOriginalMarker(newEvents, baseText) {
  const baseStr = String(baseText || '')
  const userTexts = []
  const otherTexts = []
  for (const e of newEvents) {
    if (!e) continue
    if (e.type === 'user/message') {
      const t = eventText(e)
      if (!t) continue
      const kind = String(((e.data || {}).source || {}).kind || '')
      if (REAL_USER_KINDS.has(kind) && t.trim()) userTexts.push(t)
      else otherTexts.push(t)
    } else if (e.type === 'assistant/message') {
      const m = e.data && e.data.message
      const c = m && m.content
      if (typeof c === 'string') otherTexts.push(c)
      else if (Array.isArray(c)) {
        const t = c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
        if (t) otherTexts.push(t)
      }
    }
  }
  for (const t of userTexts) {
    const chars = [...t]
    if (chars.length < 20) continue
    for (const len of [40, 60]) {
      const frag = chars.slice(0, Math.min(len, chars.length)).join('')
      const fl = [...frag].length
      if (fl < 20 || fl > 60) continue
      if (baseStr.includes(frag)) continue
      if (otherTexts.some((x) => x.includes(frag))) continue
      if (userTexts.filter((x) => x.includes(frag)).length !== 1) continue
      return frag
    }
  }
  return ''
}

// 用基 marker 在日志里找它对应的那条消息：tags state 里有 entry（t 是分配标签的本地时间，带日期和时区），
// 找不到 entry 时从 marker 的 t（只有时分秒）结合日志末尾时间推日期。优先找真实用户类消息（user / dsh-talk / dsh-onebot），
// 找不到再放宽到任意 user/message；kind=tool_result 的标签找 tool/result 事件。
export function locateMarker(events, marker, stateDir, sid) {
  const st = loadTagState(stateDir, sid)
  let entry = null
  for (const k of Object.keys(st.entries || {})) {
    const e = st.entries[k]
    if (e && e.tag === marker) { entry = e; break }
  }
  let tms
  let kind
  if (entry && entry.t) {
    const parsed = new Date(entry.t).getTime()
    if (!Number.isFinite(parsed)) throw new Error('tags state 里该 marker 的时间无法解析：' + String(entry.t))
    tms = parsed
    kind = entry.kind === 'tool_result' ? 'tool_result' : 'text'
  } else {
    const p = parseTagParts(marker)
    if (!p) {
      // 不是 ctxmark 标签：当原文片段找（瘦身后 meta.marker 被换成保留区第一条真实用户消息的原文片段）
      const seq = locateOriginalMarker(events, String(marker || ''))
      if (seq >= 0) return { seq, kind: 'text' }
      throw new Error('marker 既不是 dsh-context-replace 的 ctxmark 标签，也找不到会话日志里的原文片段：' + String(marker))
    }
    const last = events.length && typeof events[events.length - 1].time === 'number' ? events[events.length - 1].time : Date.now()
    const d = new Date(last)
    const [h, mi, s] = p.hms.split(':').map(Number)
    tms = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, mi, s).getTime()
    if (tms > last + 60 * 60 * 1000) tms -= 24 * 60 * 60 * 1000
    kind = 'text'
  }
  // 标签在「请求经过代理时」分配，消息写入日志的时间可能更早（2026-12-19 实测：醒来先做纸条 19:32:34 写入，标签 19:32:43 分配，差 9 秒），
  // 所以容差放宽到 120 秒，取时间差最小的候选。
  const pick = (pred) => {
    let best = null
    for (const e of events) {
      if (!e || typeof e.time !== 'number' || !pred(e)) continue
      const diff = Math.abs(e.time - tms)
      if (diff > 120000) continue
      if (!best || diff < best.diff) best = { seq: e.seq, diff }
    }
    return best
  }
  let best = null
  if (kind === 'tool_result') {
    best = pick((e) => e.type === 'tool/result')
  } else {
    best = pick((e) => e.type === 'user/message' && REAL_USER_KINDS.has(String(((e.data || {}).source || {}).kind || '')))
    if (!best) best = pick((e) => e.type === 'user/message')
  }
  if (!best) throw new Error('无法在会话日志里定位 marker 对应的消息（' + marker + '）：日志里 120 秒内没有匹配的事件，可能日志已被改过或 marker 与这条会话不匹配')
  return { seq: best.seq, kind }
}

export function findSessionLog(sessionsRoot, sid) {
  if (!sessionsRoot) throw new Error('没有配置 sessionsRoot（也不在 DSH_HOME 下），无法找会话日志')
  if (!fs.existsSync(sessionsRoot)) throw new Error('sessionsRoot 不存在：' + sessionsRoot)
  const wanted = new Set([sid, sid.startsWith('session-') ? sid : 'session-' + sid])
  for (const proj of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!proj.isDirectory()) continue
    const projDir = path.join(sessionsRoot, proj.name)
    let children = []
    try { children = fs.readdirSync(projDir, { withFileTypes: true }) } catch { continue }
    for (const child of children) {
      if (!child.isDirectory() || !wanted.has(child.name)) continue
      const dir = path.join(projDir, child.name)
      let names = []
      try { names = fs.readdirSync(dir) } catch { continue }
      const logs = names.filter((f) => /^session\.v(\d+)\.jsonl\.zstd$/.test(f))
      if (!logs.length) continue
      logs.sort((a, b) => Number((b.match(/v(\d+)/) || [])[1] || 0) - Number((a.match(/v(\d+)/) || [])[1] || 0))
      return { logPath: path.join(dir, logs[0]), version: Number((logs[0].match(/v(\d+)/) || [])[1] || 0) }
    }
  }
  throw new Error('找不到该会话的会话日志（sessionsRoot 下没有 ' + sid + ' 的目录或 session.v*.jsonl.zstd）')
}

// 重写保留区：seq 从 0 连续、turn 号从 1 连续，引用字段同步映射。
// dropSeqs 是要删掉的旧事件（目前只有：保留区首表面不是 system/message 时，保留区里那些 system/message 更新）。
// 任何引用指回被删前缀或指向被删事件都记进 errors（调用方直接报错、不写文件）。
function rewriteEvents({ events, cut, T0, settingsSeqs, dropSeqs, carriedTitle, carriedSystemHead }) {
  const drop = dropSeqs || new Set()
  const keep = []
  const newEvents = []
  for (const s of settingsSeqs) { keep.push(s); newEvents.push(JSON.parse(JSON.stringify(events[s]))) }
  // carriedTitle：被清理前缀里最后一条 session/title（保留区没有更新的标题时），复制到新日志开头，messageSeqs 已清空。
  if (carriedTitle) { keep.push(null); newEvents.push(JSON.parse(JSON.stringify(carriedTitle))) }
  let headInserted = !carriedSystemHead
  for (let i = cut; i < events.length; i++) {
    if (drop.has(i)) continue
    keep.push(i)
    newEvents.push(JSON.parse(JSON.stringify(events[i])))
    // carriedSystemHead：受保护 system 头，插在保留区第一个 step/start 之后（第一个表面事件之前）。
    if (!headInserted && events[i].type === 'step/start') {
      keep.push(null)
      newEvents.push(JSON.parse(JSON.stringify(carriedSystemHead)))
      headInserted = true
    }
  }
  if (!headInserted) return { newEvents, errors: [{ seq: -1, type: 'internal', field: 'carriedSystemHead（保留区里没有 step/start，无法插入受保护 system 头）' }] }
  const oldToNew = new Map()
  keep.forEach((old, i) => { if (old !== null) oldToNew.set(old, i) })
  const mapSeq = (old) => (typeof old === 'number' && Number.isInteger(old) && old >= 0 && oldToNew.has(old)) ? oldToNew.get(old) : -1
  const errors = []
  const mapArray = (holder, key, seq, type) => {
    const v = holder[key]
    if (!Array.isArray(v)) return
    holder[key] = v.map((x) => {
      if (typeof x !== 'number') return x
      const n = mapSeq(x)
      if (n < 0) { errors.push({ seq, type, field: key, old: x }); return x }
      return n
    })
  }
  const mapOne = (holder, key, seq, type) => {
    const v = holder[key]
    if (typeof v !== 'number') return
    const n = mapSeq(v)
    if (n < 0) { errors.push({ seq, type, field: key, old: v }); return }
    holder[key] = n
  }
  for (let i = 0; i < newEvents.length; i++) {
    const e = newEvents[i]
    e.seq = i
    if (e.surfaceOp && typeof e.surfaceOp === 'object') {
      mapOne(e.surfaceOp, 'startSeq', i, e.type)
      mapOne(e.surfaceOp, 'endSeq', i, e.type)
    }
    mapArray(e, 'sourceEventSeqs', i, e.type)
    const d = e.data
    if (d && typeof d === 'object' && !Array.isArray(d)) {
      if (typeof d.turn === 'number') {
        const nt = d.turn - T0 + 1
        if (nt < 1) errors.push({ seq: i, type: e.type, field: 'data.turn', old: d.turn })
        else d.turn = nt
      }
      mapArray(d, 'messageSeqs', i, e.type)
      mapArray(d, 'shadowedSeqs', i, e.type)
      if (d.shadowedRange && typeof d.shadowedRange === 'object') {
        for (const k of ['start', 'end']) {
          if (typeof d.shadowedRange[k] !== 'number') continue
          const n = mapSeq(d.shadowedRange[k])
          if (n < 0) errors.push({ seq: i, type: e.type, field: 'shadowedRange.' + k, old: d.shadowedRange[k] })
          else d.shadowedRange[k] = n
        }
      }
      for (const k of ['headerSeq', 'sourceEventSeq', 'throughSeq']) mapOne(d, k, i, e.type)
    }
  }
  return { newEvents, errors }
}

// 轻量关系校验（对应 DSH 原生 V4 的关键规则）：seq 连续已由位置保证；这里查 turn/step/surface/tool/引用的合法性。
function validateThin(events) {
  const errors = []
  const SURFACE = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])
  let turn = null, step = null, nextTurn = 1, nextStep = 1
  let surface = [], protectedHead
  const tools = new Map()
  let openCompaction = null
  const requireTurn = (e) => { if (turn === null) errors.push('seq ' + e.seq + ' ' + e.type + ' 不在打开的 turn 内') }
  const requireStep = (e) => {
    const d = e.data || {}
    if (turn === null || step === null || d.turn !== turn || d.step !== step) errors.push('seq ' + e.seq + ' ' + e.type + ' 与当前打开的 turn/step 不匹配')
  }
  for (const e of events) {
    if (SETTING_TYPES.has(e.type)) continue
    const d = e.data || {}
    if (SURFACE.has(e.type)) {
      if (e.type === 'system/message' && surface.length > 0 && protectedHead === undefined) errors.push('seq ' + e.seq + ' system/message 之前缺少受保护的首个表面节点')
      const op = e.surfaceOp
      if (op === 'append') {
        if (e.type === 'system/message' && surface.length === 0) protectedHead = e.seq
        surface.push(e.seq)
      } else if (op && typeof op === 'object') {
        const first = surface.indexOf(op.startSeq)
        const last = surface.indexOf(op.endSeq)
        if (first < 0 || last < first) errors.push('seq ' + e.seq + ' 表面替换区间不在当前表面上')
        else {
          const removed = surface.slice(first, last + 1)
          const sources = Array.isArray(e.sourceEventSeqs) ? e.sourceEventSeqs : []
          if (removed.some((s) => !sources.includes(s))) errors.push('seq ' + e.seq + ' 表面替换的 sourceEventSeqs 少了被移除节点')
          if (protectedHead !== undefined && removed.includes(protectedHead)) {
            if (e.type !== 'system/message' || removed.length !== 1) errors.push('seq ' + e.seq + ' 表面替换不能遮蔽受保护的 system head')
            else protectedHead = e.seq
          }
          surface.splice(first, removed.length, e.seq)
        }
      } else errors.push('seq ' + e.seq + ' 表面事件缺少 surfaceOp')
    }
    switch (e.type) {
      case 'turn/start':
        if (turn !== null || d.turn !== nextTurn) errors.push('seq ' + e.seq + ' turn/start 编号不对（期望 ' + nextTurn + '，实际 ' + d.turn + '）')
        turn = nextTurn; nextStep = 1; tools.clear()
        break
      case 'turn/end':
        if (turn === null || d.turn !== turn || step !== null) errors.push('seq ' + e.seq + ' turn/end 与打开的 turn 不匹配')
        if (tools.size) errors.push('seq ' + e.seq + ' turn/end 留下未结算工具')
        turn = null; nextTurn += 1
        break
      case 'step/start':
        if (turn === null || d.turn !== turn || step !== null || d.step !== nextStep) errors.push('seq ' + e.seq + ' step/start 与打开的 turn 或下一步不匹配')
        step = nextStep
        break
      case 'step/end':
        if (turn === null || step === null || d.turn !== turn || d.step !== step) errors.push('seq ' + e.seq + ' step/end 与当前 step 不匹配')
        if (tools.size) errors.push('seq ' + e.seq + ' step/end 留下未结算工具')
        step = null; nextStep += 1
        break
      case 'system/message': case 'developer/message': case 'assistant/attempt':
        requireStep(e)
        if (e.type === 'developer/message' && typeof d.headerSeq === 'number') {
          const h = events[d.headerSeq]
          if (d.headerSeq >= e.seq || !h || h.type !== 'request/header') errors.push('seq ' + e.seq + ' developer headerSeq 没有指向更早的 request/header')
        }
        break
      case 'assistant/message': {
        requireStep(e)
        for (const b of (d.message && Array.isArray(d.message.content) ? d.message.content : [])) {
          if (b && b.type === 'tool-call') {
            if (tools.has(b.id)) errors.push('seq ' + e.seq + ' 重复声明工具调用 ' + b.id)
            else tools.set(b.id, { started: false })
          }
        }
        break
      }
      case 'tool/call': {
        requireStep(e)
        const id = d.callId
        if (!tools.has(id)) errors.push('seq ' + e.seq + ' tool/call 没有对应的声明 ' + id)
        else tools.get(id).started = true
        break
      }
      case 'tool/result': {
        if (e.surfaceOp !== 'append') { requireTurn(e); break }
        requireStep(e)
        const id = d.message && d.message.toolCallId
        if (!tools.has(id)) errors.push('seq ' + e.seq + ' tool/result 没有对应的声明 ' + id)
        else tools.delete(id)
        break
      }
      case 'request/header':
        requireTurn(e)
        break
      case 'request/context':
        requireTurn(e)
        break
      case 'session-log-deepseek/delivery-accepted':
        if (typeof d.throughSeq === 'number' && d.throughSeq >= e.seq) errors.push('seq ' + e.seq + ' delivery throughSeq 必须早于本事件')
        break
      case 'session/end-seed':
        if (d.inherited === true) errors.push('seq ' + e.seq + ' seeded 会话才允许 inherited 的 end-seed')
        openCompaction = null
        break
      case 'compaction/prune': {
        const range = d.shadowedRange || {}
        const first = surface.indexOf(range.start)
        const last = surface.indexOf(range.end)
        const seqs = Array.isArray(d.shadowedSeqs) ? d.shadowedSeqs : []
        if (first < 0 || last < first || JSON.stringify(surface.slice(first, last + 1)) !== JSON.stringify(seqs)) errors.push('seq ' + e.seq + ' compaction/prune 没有对应当前表面的精确区间')
        break
      }
      case 'compaction/summary': case 'compaction/end': case 'compaction/start':
        break
      case 'session/title': case 'session/title-llm-request': {
        for (const s of (Array.isArray(d.messageSeqs) ? d.messageSeqs : [])) {
          const src = events[s]
          if (s >= e.seq || !src || src.type !== 'user/message') errors.push('seq ' + e.seq + ' title 引用的消息不存在或不是更早的 user/message')
        }
        break
      }
      case 'user/message': {
        const src = d.source || {}
        if (e.surfaceOp !== 'append' && src.kind === 'compact-checkpoint' && openCompaction === null) errors.push('seq ' + e.seq + ' compact-checkpoint 找不到打开的 compaction')
        break
      }
      default:
        break
    }
    // 引用的通用检查：都不能越界、必须更早
    const checkSeq = (holder, key) => {
      if (!holder || typeof holder[key] !== 'number') return
      const v = holder[key]
      if (v < 0 || v >= e.seq || v >= events.length) errors.push('seq ' + e.seq + ' 的 ' + key + ' 引用无效（' + v + '）')
    }
    if (e.surfaceOp && typeof e.surfaceOp === 'object') { checkSeq(e.surfaceOp, 'startSeq'); checkSeq(e.surfaceOp, 'endSeq') }
    for (const x of (Array.isArray(e.sourceEventSeqs) ? e.sourceEventSeqs : [])) if (x < 0 || x >= e.seq) errors.push('seq ' + e.seq + ' 的 sourceEventSeqs 引用无效（' + x + '）')
    for (const k of ['messageSeqs', 'shadowedSeqs']) for (const x of (Array.isArray(d[k]) ? d[k] : [])) if (x < 0 || x >= e.seq) errors.push('seq ' + e.seq + ' 的 ' + k + ' 引用无效（' + x + '）')
    for (const k of ['headerSeq', 'sourceEventSeq', 'throughSeq']) checkSeq(d, k)
    if (d.shadowedRange && typeof d.shadowedRange === 'object') { checkSeq(d.shadowedRange, 'start'); checkSeq(d.shadowedRange, 'end') }
  }
  return errors
}

function compressAll(headerLine, events) {
  requireZstd()
  const opts = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
  const frames = [zlib.zstdCompressSync(Buffer.from(headerLine + '\n', 'utf8'), opts)]
  for (let i = 0; i < events.length; i += FRAME_EVENTS) {
    const text = events.slice(i, i + FRAME_EVENTS).map((e) => JSON.stringify(e)).join('\n') + '\n'
    frames.push(zlib.zstdCompressSync(Buffer.from(text, 'utf8'), opts))
  }
  return Buffer.concat(frames)
}

// 供测试/外部使用：扫描帧边界。
export function scanLogFrames(buffer) { return scanZstdFrames(buffer) }

// 压缩写回：先在内存里验证字节可逐帧解压、事件数一致，再备份原日志、写回、回读校验（失败用备份还原）。
function encodeAndWriteLog({ logPath, headerLine, newEvents, backupPath }) {
  const out = compressAll(headerLine, newEvents)
  const testScan = scanZstdFrames(out)
  if (testScan.tornStart !== undefined) throw new Error('生成的日志结构不完整')
  let decodedCount = 0
  for (let i = 0; i < testScan.frames.length; i++) {
    const txt = zlib.zstdDecompressSync(out.subarray(testScan.frames[i].start, testScan.frames[i].end)).toString('utf8')
    if (i === 0) continue
    for (const l of txt.split('\n')) if (l.trim()) decodedCount++
  }
  if (decodedCount !== newEvents.length) throw new Error('写出的日志事件数与预期不一致')
  fs.copyFileSync(logPath, backupPath)
  const tmp = logPath + '.thin-tmp-' + process.pid
  try {
    fs.writeFileSync(tmp, out)
    try { fs.renameSync(tmp, logPath) } catch { fs.copyFileSync(tmp, logPath); fs.rmSync(tmp, { force: true }) }
  } catch (e) {
    try { fs.copyFileSync(backupPath, logPath) } catch {}
    throw new Error('写入会话日志失败，已尝试用备份恢复：' + ((e && e.message) || e))
  }
  // 回读校验：确认替换后的文件可被本模块完整解压且 seq 连续
  try {
    const check = decompressLog(logPath)
    if (check.events.length !== newEvents.length) throw new Error('回读事件数不一致')
  } catch (e) {
    try { fs.copyFileSync(backupPath, logPath) } catch {}
    throw new Error('回读校验失败，已还原原日志：' + ((e && e.message) || e))
  }
  return { framesAfter: testScan.frames.length, afterBytes: out.length }
}

// 给「已被旧版瘦身、缺受保护 system 头」的日志补头（现场修复用；新版 ctxThin 已不会产出缺头的日志）。
// 从 donor 日志（通常是该会话瘦身前的 _zstd_ 备份）里取最后一条 system/message，插到保留区第一个
// step/start 之后，重排 seq 并同步引用。已有受保护头时返回 changed:false。不碰 base/meta/tags。
export function insertProtectedHead({ logPath, donorLogPath, backupPath }) {
  requireZstd()
  const loaded = decompressLog(logPath)
  const { headerLine, events } = loaded
  const SURFACE = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])
  const first = events.find((e) => SURFACE.has(e.type))
  if (first && first.type === 'system/message' && first.surfaceOp === 'append') return { ok: true, changed: false, reason: 'has-head', logPath, events: events.length }
  const donor = decompressLog(donorLogPath)
  let sample = null
  for (const e of donor.events) if (e.type === 'system/message') sample = e
  if (!sample) throw new Error('donor 日志里没有 system/message，无法补受保护头')
  const head = JSON.parse(JSON.stringify(sample))
  if (head.data && typeof head.data === 'object') { head.data.turn = 1; head.data.step = 1 }
  head.surfaceOp = 'append'
  delete head.sourceEventSeqs
  const { newEvents, errors } = rewriteEvents({ events, cut: 0, T0: 1, settingsSeqs: [], dropSeqs: new Set(), carriedTitle: null, carriedSystemHead: head })
  if (errors.length) throw new Error('补受保护头时引用映射出错：' + JSON.stringify(errors.slice(0, 6)))
  const vErrs = validateThin(newEvents)
  if (vErrs.length) throw new Error('补受保护头后的日志关系校验未通过：' + vErrs.slice(0, 6).join('；'))
  const bp = backupPath || (path.dirname(logPath) + path.sep + path.basename(logPath).replace(/\.zstd$/, '') + '_headfix_' + stampLocal() + '.zstd')
  const { framesAfter, afterBytes } = encodeAndWriteLog({ logPath, headerLine, newEvents, backupPath: bp })
  return { ok: true, changed: true, logPath, backupPath: bp, beforeEvents: events.length, afterEvents: newEvents.length, framesAfter, afterBytes, insertedAt: newEvents.findIndex((e) => e.type === 'system/message') }
}

export function ctxThin({ config, stateDir, sessionsRoot, sid, activeSids }) {
  requireZstd()
  const id = String(sid || '').trim()
  if (!id) throw new Error('缺少参数：sid 必填')
  const active = Array.isArray(activeSids) ? activeSids.map(String) : []
  if (active.includes(id)) throw new Error('该会话当前正在运行或已加载（活跃会话），不能瘦身：请等该会话休眠或关闭后再试')

  const files = resolveFiles({ config: config || {}, stateDir, sid: id })
  if (files.closed) throw new Error('该会话的 base 已被停用（_disable 或旧格式 .disabled- / .off-），不进行瘦身')
  if (!files.exists) throw new Error('该会话还没有 base：瘦身仅供已有 base 的会话使用（请先做初次全量上下文处理）')
  const meta = readMeta(files.metaPath)
  if (!meta || typeof meta.marker !== 'string' || !meta.marker) throw new Error('该会话的 meta 缺失或不完整（没有 marker），无法确定瘦身范围')

  const root = sessionsRoot || (config && config.sessionsRoot) || (process.env.DSH_HOME ? path.join(process.env.DSH_HOME, 'sessions') : '')
  const { logPath } = findSessionLog(root, id)
  const loaded = decompressLog(logPath)
  const { headerLine, events } = loaded
  const loc = locateMarker(events, meta.marker, stateDir, id)

  let ts = -1
  for (let i = loc.seq; i >= 0; i--) if (events[i].type === 'turn/start') { ts = i; break }
  if (ts < 0) throw new Error('在 marker 消息之前找不到 turn/start，无法确定安全切点')
  // 把该 turn 的收件箱插入 splice（turn/start 之前紧邻的 agent/inbox/spliced）一起保留：
  // turn/start 之后紧跟着「移除 splice」（start 0, removedCount 1），若插入 splice 被裁掉，DSH 重放 inbox 会报
  // invalid persisted inbox splice（2026-12-19 测试鱼02 实测暴露）。
  let cut = ts
  while (cut > 0 && events[cut - 1].type === 'agent/inbox/spliced') cut--
  // 只有设置事件和会话标题（carriedTitle 会原样带过去）才算「没有可清理的内容」；
  // 漏掉 session/title 时，瘦身后带标题的会话再调一次会误判成有东西可清（2026-12-19 实测）。
  const onlySettingsBeforeCut = events.slice(0, cut).every((e) => SETTING_TYPES.has(e.type) || e.type === 'session/title')
  if (cut === 0 || onlySettingsBeforeCut) return { ok: true, changed: false, sid: id, logPath, reason: 'already-thin', message: 'marker 所在 turn 之前只有会话设置事件（或没有内容），没有可清理的内容' }
  for (let i = ts + 1; i <= loc.seq; i++) {
    if (events[i].type === 'turn/end') throw new Error('marker 所在消息不处于一个进行中的 turn（中间遇到 turn/end），暂不支持该情况')
  }
  const T0 = events[ts].data && events[ts].data.turn
  if (typeof T0 !== 'number') throw new Error('切点的 turn/start 没有 turn 编号')
  const settingsSeqs = []
  for (let i = 0; i < cut; i++) if (SETTING_TYPES.has(events[i].type)) settingsSeqs.push(i)

  // 表面合法性：DSH 要求 system/message 只能出现在「受保护的首个表面节点」之后（头须是表面上第一个 system/message）。
  // 裁剪后原 system prompt 头（开头那个 system/message）已被删。如果保留区首个表面事件不是 system/message，
  // 就从被清理前缀里复制最后一条 system/message（当时的 system prompt 快照/更新）作为受保护头，插到保留区
  // 第一个 step 开头。2026-12-19 实测：不带头时，瘦身后 DSH 再写一条 system/message（重启 / system prompt 更新）
  // 就校验失败，会话打不开（「system/message requires a protected first surface head」）。
  // 前缀里一条 system/message 都没有时才退回旧做法：删掉保留区的 system/message。
  const SURFACE_TYPES = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])
  let firstSurface = null
  for (let i = cut; i < events.length; i++) if (SURFACE_TYPES.has(events[i].type)) { firstSurface = events[i]; break }
  const hasProtectedHead = !!firstSurface && firstSurface.type === 'system/message' && firstSurface.surfaceOp === 'append'
  let carriedSystemHead = null
  const dropSeqs = new Set()
  if (!hasProtectedHead) {
    let lastSys = -1
    for (let i = 0; i < cut; i++) if (events[i].type === 'system/message') lastSys = i
    if (lastSys >= 0) {
      carriedSystemHead = JSON.parse(JSON.stringify(events[lastSys]))
      if (carriedSystemHead.data && typeof carriedSystemHead.data === 'object') { carriedSystemHead.data.turn = T0; carriedSystemHead.data.step = 1 }
      carriedSystemHead.surfaceOp = 'append'
      delete carriedSystemHead.sourceEventSeqs
    } else {
      for (let i = cut; i < events.length; i++) if (events[i].type === 'system/message') dropSeqs.add(i)
    }
  }
  // 会话标题（session/title）：DSH 取日志里最后一条 session/title 作为标题（findLast）。
  // 如果最后一条标题落在被清理前缀里、且保留区没有新的标题，就把它复制到新日志开头（会话设置之后），
  // messageSeqs 清空（它引用的旧消息可能已被清掉）；否则瘦身后一条标题都没有，侧栏变「未命名」。
  let carriedTitle = null
  let lastTitleSeq = -1
  for (let i = 0; i < cut; i++) if (events[i].type === 'session/title') lastTitleSeq = i
  if (lastTitleSeq >= 0 && !events.slice(cut).some((e) => e.type === 'session/title')) {
    carriedTitle = JSON.parse(JSON.stringify(events[lastTitleSeq]))
    if (carriedTitle.data && typeof carriedTitle.data === 'object') carriedTitle.data.messageSeqs = []
  }
  const { newEvents, errors } = rewriteEvents({ events, cut, T0, settingsSeqs, dropSeqs, carriedTitle, carriedSystemHead })
  if (errors.length) throw new Error('保留区有引用指向被清理前缀或要删除的事件，无法自动瘦身：' + JSON.stringify(errors.slice(0, 6)))
  const vErrs = validateThin(newEvents)
  if (vErrs.length) throw new Error('瘦身后的日志关系校验未通过：' + vErrs.slice(0, 6).join('；'))

  const stamp = stampLocal()
  const backupPath = path.join(path.dirname(files.basePath), path.basename(files.basePath, '.md') + '_zstd_' + stamp + '.zstd')
  const { framesAfter, afterBytes } = encodeAndWriteLog({ logPath, headerLine, newEvents, backupPath })

  const beforeBytes = fs.statSync(backupPath).size
  const turnStarts = newEvents.filter((e) => e.type === 'turn/start').length
  // 瘦身重排了日志、请求里的消息下标也全变了：
  // 1) tags 分配表按「消息下标」存标签 → 重置（next 保留，标签序号不回落）；
  // 2) meta.marker 原先是 ctxmark 标签（靠旧下标注入），之后再也不会出现 → 换成保留区第一条真实用户消息的原文片段。
  // base 未动，不用重新处理上下文。2026-12-19 实测：不做这两步主会话瘦身后一直 anchor-not-found。
  let newMarker = ''
  let markerReset = false
  let resetWarning = ''
  try {
    newMarker = pickOriginalMarker(newEvents, readBase(files.basePath) || '')
    if (newMarker) {
      writeTextAtomic(files.metaPath, JSON.stringify({ ...meta, marker: newMarker, updatedAt: new Date().toISOString() }, null, 2))
      const st = loadTagState(stateDir, id)
      saveTagState(stateDir, id, { next: st.next, entries: {}, order: [] })
      markerReset = true
    } else {
      resetWarning = '找不到可用的原文片段 marker（保留区真实用户消息文本都短于 20 字，或片段在 base 里出现过），meta.marker 与 tags 分配表未改'
    }
  } catch (e) {
    resetWarning = '重置 marker/tag 分配表失败：' + ((e && e.message) || e)
  }
  return {
    ok: true, changed: true, sid: id, logPath, backupPath,
    beforeBytes, afterBytes, framesBefore: loaded.frameCount,
    framesAfter, beforeEvents: events.length,
    afterEvents: newEvents.length, removedEvents: events.length - newEvents.length,
    markerSeq: loc.seq, cutSeq: cut, keptFromTurn: T0, settingsKept: settingsSeqs.length,
    droppedSystemMessages: dropSeqs.size,
    carriedSystemHead: !!carriedSystemHead,
    keptTitle: carriedTitle ? carriedTitle.data.title : null,
    keptTurns: turnStarts,
    previousMarker: meta.marker,
    newMarker: newMarker || null,
    markerReset,
    warning: resetWarning || undefined,
    hint: '保留区从包含 marker 的那一轮 turn 开始（整轮保留）；被清理的旧日志已备份到 baseDir；base 未动，不用重新处理上下文；meta.marker 已换成保留区第一条真实用户消息的原文片段，该会话 tags 分配表已重置，下一轮请求起直接生效。用目标会话下次打开后的历史/继续对话来验证是否正常。',
  }
}
