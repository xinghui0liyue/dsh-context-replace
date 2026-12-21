import fs from 'node:fs'
import path from 'node:path'
import { resolveFiles, readMeta, writeTextAtomic } from '../replace/files.mjs'
import { newestTag } from '../replace/tags.mjs'
import { findSessionLog, decompressLog, locateMarker } from '../extend/thin.mjs'

// ctx_append：按 marker 区间从会话日志取原文，直接按段头追加进 base。
// 只取「用户原话（user 类消息的 text 块）」和「assistant 回复正文（text 块）」，
// 跳过工具调用、工具输出、系统注入（按 source.kind 和块开头的 system-reminder 判断）、空消息，并清掉 ctxmark 标签。
// 这只是 ctx_append 的自动追加范围，不是 base 的内容边界：判断要留的注入文档、工具输出里的结论，由模型自己写进 base。
// 范围：旧 marker 那条消息（含，旧 marker 本身不在 base 里）到新 marker 那条消息之前（不含），与增量处理规则一致。
// 不改 meta、不改 marker：追加后由模型删改判断，再调 ctx_incr 提交新 marker。

const REAL_USER_KINDS = new Set(['user', 'plugin:dsh-talk', 'plugin:dsh-onebot'])
const TAG_RE = /<ctxmark[^>]*>[^<]*<\/ctxmark>\s*/g
const REMINDER_RE = /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/

function cleanText(t) {
  return String(t || '').replace(TAG_RE, '').replace(/\r\n/g, '\n').trim()
}

function userTextOf(e) {
  const c = (e.data || {}).content
  if (typeof c === 'string') return cleanText(c)
  if (!Array.isArray(c)) return ''
  return cleanText(c.filter((b) => b && b.type === 'text' && typeof b.text === 'string' && !REMINDER_RE.test(b.text)).map((b) => b.text).join('\n'))
}

function assistantTextOf(e) {
  const c = ((e.data || {}).message || {}).content
  if (typeof c === 'string') return cleanText(c)
  if (!Array.isArray(c)) return ''
  return cleanText(c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n'))
}

function pad2(n) { return String(n).padStart(2, '0') }
export function formatLocalTime(ms) {
  const d = new Date(ms)
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
}

export function collectSpanItems({ events, fromSeq, toSeq }) {
  const items = []
  for (const e of events) {
    if (!e || typeof e.seq !== 'number') continue
    if (e.seq < fromSeq || e.seq >= toSeq) continue
    if (e.type === 'user/message') {
      const kind = String(((e.data || {}).source || {}).kind || '')
      if (!REAL_USER_KINDS.has(kind)) continue
      const text = userTextOf(e)
      if (!text) continue
      items.push({ seq: e.seq, role: 'user', kind, time: e.time, text })
    } else if (e.type === 'assistant/message') {
      const text = assistantTextOf(e)
      if (!text) continue
      items.push({ seq: e.seq, role: 'assistant', type: 'assistant', time: e.time, text })
    }
  }
  return items
}

export function ctxAppend({ config, stateDir, sessionsRoot, sid, oldMarker, newMarker }) {
  const id = String(sid || '').trim()
  if (!id) throw new Error('缺少参数：sid 必填')
  const files = resolveFiles({ config, stateDir, sid: id })
  if (files.closed) throw new Error('该会话的 base 已被停用（_disable 或旧格式 .disabled- / .off-），不进行追加')
  if (!files.exists || !files.basePath) throw new Error('该会话还没有 base：追加仅供已有 base 的会话使用（请先做初次全量上下文处理）')
  const meta = readMeta(files.metaPath)
  const oldM = String(oldMarker || (meta && meta.marker) || '')
  const newM = String(newMarker || newestTag(stateDir, id) || '')
  if (!oldM) throw new Error('没有旧 marker（meta 里没有 marker），无法确定追加起点')
  if (!newM) throw new Error('没有新 marker（该会话还没有标签，或替换没开）：等下一轮请求后再调')
  if (oldM === newM) throw new Error('新 marker 与旧 marker 相同：没有需要追加的新消息（先做一次增量提交）')

  const root = sessionsRoot || (config && config.sessionsRoot) || (process.env.DSH_HOME ? path.join(process.env.DSH_HOME, 'sessions') : '')
  const { logPath } = findSessionLog(root, id)
  const { events } = decompressLog(logPath)
  const locOld = locateMarker(events, oldM, stateDir, id)
  const locNew = locateMarker(events, newM, stateDir, id)
  if (locNew.seq <= locOld.seq) throw new Error('新 marker 对应的消息不在旧 marker 之后（旧 seq=' + locOld.seq + ' 新 seq=' + locNew.seq + '），无法追加')
  const items = collectSpanItems({ events, fromSeq: locOld.seq, toSeq: locNew.seq })
  if (!items.length) {
    return { ok: true, changed: false, sid: id, basePath: files.basePath, appended: 0, oldMarker: oldM, newMarker: newM, oldSeq: locOld.seq, newSeq: locNew.seq, hint: '两条 marker 之间没有可追加的用户原话或 assistant 回复正文（标签会被清、工具输出与注入会跳过；要留的注入文档或结论请自行写进 base）。' }
  }
  const before = fs.readFileSync(files.basePath, 'utf8')
  let out = before.replace(/\s*$/, '\n')
  for (const it of items) {
    out += '\n--- [seq' + it.seq + '] ' + it.role + ' (' + formatLocalTime(Number(it.time) || Date.now()) + ') ---\n' + it.text + '\n'
  }
  writeTextAtomic(files.basePath, out)
  const list = items.map((it) => ({ seq: it.seq, role: it.role, chars: [...it.text].length, preview: it.text.slice(0, 40).replace(/\n/g, ' ') }))
  return {
    ok: true, changed: true, sid: id, basePath: files.basePath,
    oldMarker: oldM, newMarker: newM, oldSeq: locOld.seq, newSeq: locNew.seq,
    appended: items.length, addedBytes: Buffer.byteLength(out, 'utf8') - Buffer.byteLength(before, 'utf8'),
    baseBytesBefore: Buffer.byteLength(before, 'utf8'), baseBytesAfter: Buffer.byteLength(out, 'utf8'),
    items: list,
    hint: '已按段头把原文追加到 base 末尾（标签已清，非原话/回复正文的注入和工具输出已跳过；要留的注入文档或结论请自行写进 base）。追加后按规则做删改判断（要保留的段头编号不动），再调 ctx_incr 提交 newMarker（提交时内部会自动校验，不用再单独调 ctx_check）。',
  }
}
