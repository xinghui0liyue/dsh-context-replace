import fs from 'node:fs'
import path from 'node:path'
import { resolveFiles, readMeta, writeTextAtomic, metaFilename, backupPaths, stampLocal } from '../replace/files.mjs'
import { newestTag, loadTagState } from '../replace/tags.mjs'
import { resetTokenBaseline } from '../reminder/monitor.mjs'
import { resetNudge } from '../reminder/notify.mjs'

function charLen(s) { return [...String(s || '')].length }
function safeSid(sid) { return String(sid || 'anon').replace(/[^a-zA-Z0-9_.-]/g, '_') }

// 会话搬家（场景 1）：把原会话已处理好的 base/meta 复制给目标会话，marker 换成目标会话最新标签。
// 原会话的文件和 tags 不动；目标原有 base/meta 先备份到目标 base 目录（与 base 同目录、按 原文件名_<YYYYMMDD-HHMM>.md 规范）再覆盖。
export function ctxMove({ config, stateDir, sourceSid, targetSid, now }) {
  const src = String(sourceSid || '').trim()
  const tgt = String(targetSid || '').trim()
  if (!src || !tgt) throw new Error('缺少参数：sourceSid 和 targetSid 都必填')
  if (src === tgt) throw new Error('原会话和目标会话是同一个会话，无法搬家')

  const sf = resolveFiles({ config, stateDir, sid: src })
  if (sf.closed) throw new Error('原会话的 base 已被停用（_disable 或旧格式 .disabled- / .off-），无法搬家')
  if (!sf.dir) throw new Error('原会话无法确定 base 目录（拿不到工作目录），无法搬家')
  if (!sf.exists) throw new Error('原会话尚未进行初次全量上下文处理，无法进行搬家')
  const smeta = readMeta(sf.metaPath)
  if (!smeta || typeof smeta.marker !== 'string' || !smeta.marker) throw new Error('原会话 meta 缺失或不完整，无法搬家')
  const raw = fs.readFileSync(sf.basePath)
  if (raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) throw new Error('原会话 base 带 BOM，无法搬家（请先检查原会话 base）')
  const baseText = raw.toString('utf8')
  if (!baseText.trim()) throw new Error('原会话 base 为空，无法搬家')

  const tf = resolveFiles({ config, stateDir, sid: tgt })
  if (tf.closed) throw new Error('目标会话的 base 已被停用（_disable 或旧格式 .disabled- / .off-），不覆盖；请先启用再搬家')
  if (!tf.dir) throw new Error('目标会话无法确定 base 目录（拿不到工作目录，映射可能还没刷新），请稍后重试')
  const newMarker = newestTag(stateDir, tgt)
  if (!newMarker) throw new Error('目标会话在安装 dsh-context-replace 插件后未发送过最新消息，请发送消息后重试')
  if (charLen(newMarker) < 20 || charLen(newMarker) > 60) throw new Error('目标会话最新 marker 长度不合法（' + charLen(newMarker) + '），无法搬家')
  if (baseText.includes(newMarker)) throw new Error('目标会话的最新 marker 出现在原会话 base 里，无法搬家')

  // 目标已有 base/meta：先备份再覆盖
  let backupDir = ''
  let backupFiles = []
  if (tf.exists) {
    const stamp = stampLocal()
    backupDir = tf.dir
    fs.mkdirSync(backupDir, { recursive: true })
    backupFiles = backupPaths(tf.basePath, stamp)
    fs.copyFileSync(tf.basePath, backupFiles[0])
    fs.copyFileSync(tf.metaPath, backupFiles[1])
  }

  const tbasePath = path.join(tf.dir, tf.canonical)
  const tmetaPath = path.join(tf.dir, metaFilename(tf.canonical))
  fs.mkdirSync(tf.dir, { recursive: true })
  writeTextAtomic(tbasePath, baseText)
  const meta = { version: 1, sid: tgt, sessionName: tf.title || '', marker: newMarker, baseBytes: Buffer.byteLength(baseText, 'utf8'), updatedAt: now || new Date().toISOString() }
  writeTextAtomic(tmetaPath, JSON.stringify(meta, null, 2))
  if (tf.exists && tf.needRename && tf.basePath && tf.basePath !== tbasePath) {
    try { fs.rmSync(tf.basePath, { force: true }); fs.rmSync(tf.metaPath, { force: true }) } catch {}
  }
  try { resetTokenBaseline(stateDir, tgt) } catch {}
  try { resetNudge(stateDir, tgt) } catch {}

  const back = fs.readFileSync(tbasePath, 'utf8')
  if (back !== baseText) throw new Error('回读 base 不一致')
  const backMeta = JSON.parse(fs.readFileSync(tmetaPath, 'utf8'))
  if (backMeta.baseBytes !== meta.baseBytes) throw new Error('回读 baseBytes 不一致')

  // warning：原会话 meta.marker 之后出现了新的文本用户消息标签（tool_result 消息的标签不算，工具调用轮不是未处理消息）
  const srcState = loadTagState(stateDir, src)
  const order = srcState.order || []
  const markerPos = order.findIndex((k) => { const e = srcState.entries[k]; return e && e.tag === smeta.marker })
  let newerTextTag = ''
  if (markerPos >= 0) {
    for (let i = order.length - 1; i > markerPos; i--) {
      const e = srcState.entries[order[i]]
      if (e && e.tag && e.kind !== 'tool_result') { newerTextTag = e.tag; break }
    }
  } else {
    const srcNewest = newestTag(stateDir, src)
    if (srcNewest && srcNewest !== smeta.marker) newerTextTag = srcNewest
  }
  let warning = ''
  if (newerTextTag) {
    warning = '原会话还有未处理消息（原会话 meta.marker 之后出现了新的文本用户消息标签 ' + newerTextTag + '），建议先在原会话做一次增量再搬家。'
  }
  const hint = '搬家后目标会话的旧上下文会被原会话已处理进 base 的内容覆盖；原会话 marker 那条消息本身不在 base 里（按增量约定留在原会话保留区）。'
  return {
    ok: true, sourceSid: src, targetSid: tgt,
    basePath: tbasePath, metaPath: tmetaPath, bytes: meta.baseBytes,
    marker: newMarker, sourceMarker: smeta.marker,
    backupDir, backupFiles, warning, hint,
  }
}
