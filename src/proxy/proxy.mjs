import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { loadConfig } from '../config/index.mjs'
import { parseSession } from '../replace/session.mjs'
import { resolveFiles, readBase, readMeta, writeTextAtomic } from '../replace/files.mjs'
import { replaceMessages, loadGlobalSettingsText, findMarkerHit } from '../replace/replace.mjs'
import { recordUsage, growthOf, syncTokenMonitorSwitch, usageTotal } from '../reminder/monitor.mjs'
import { decideNudge, markNudged, takeNotice } from '../reminder/notify.mjs'
import { loadTagState, saveTagState, tagMessages, latestTagOf, realignTagState, contentSig } from '../replace/tags.mjs'

export const INSTANCE = 'dsh-context-replace'
export const HEALTH_PATH = '/__dsh-ctx/health'
export const VERSION = '0.1.0'

function log(stateDir, ...args) {
  try {
    fs.mkdirSync(stateDir, { recursive: true })
    const line = new Date().toISOString() + ' ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
    fs.appendFileSync(path.join(stateDir, 'proxy.log'), line + '\n', 'utf8')
  } catch {}
}

function tagHint(oldMarker, newMarker, mode) {
  if (!newMarker) return ''
  const lines = ['\n\n[marker 信息]']
  if (mode === 'first') lines.push('旧 marker：无（这个会话还没有 base）')
  else lines.push('旧 marker（meta 里当前的）：' + (oldMarker || '（缺失）'))
  lines.push('新 marker（这次处理完要填的）：' + newMarker + '（每轮由 dsh-context-replace 注入，下一轮仍在）')
  lines.push(mode === 'first'
    ? '初次处理：把 base 写到它那条消息之前，marker 填这串新 marker。先调 ctx_process 工具，它会一次返回新旧 marker 和规则。'
    : '增量处理：把旧 marker 之后到新 marker 那条消息之前的内容折进 base，marker 换成这串新 marker。先调 ctx_process 工具，它会一次返回新旧 marker 和规则。')
  return lines.join('\n')
}

function readBody(req, limit = 128 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); return } chunks.push(c) })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

// DSH 内部生成/更新会话标题的请求：只有一条 user 消息，文本以固定前缀开头（带同一个 session id）。
export function isSessionTitleRequest(body) {
  const msgs = body && Array.isArray(body.messages) ? body.messages : null
  if (!msgs || msgs.length !== 1) return false
  const m = msgs[0]
  if (!m || m.role !== 'user') return false
  const txt = typeof m.content === 'string'
    ? m.content
    : (Array.isArray(m.content) ? m.content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n') : '')
  return txt.startsWith('Generate the session title from this JSON array') || txt.startsWith('Update the session title from this JSON object')
}

export function parseUsageFromStream(buf, contentType) {
  const text = buf.toString('utf8')
  let input = 0, output = 0
  const take = (u) => {
    if (!u || typeof u !== 'object') return
    if (u.input_tokens !== undefined || u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined) {
      input = Math.max(input, usageTotal(u))
    }
    if (Number.isFinite(Number(u.output_tokens))) output = Math.max(output, Number(u.output_tokens))
  }
  if ((contentType || '').includes('application/json')) {
    try { const j = JSON.parse(text); take(j.usage); if (j.message) take(j.message.usage) } catch {}
  } else {
    for (const line of text.split('\n')) {
      const t = line.trim()
      if (!t.startsWith('data:')) continue
      const payload = t.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try { const j = JSON.parse(payload); take(j.usage); if (j.message) take(j.message.usage) } catch {}
    }
  }
  return { input, output }
}

// tags 的下标键是否还和当前 messages 对得上：逐条比内容签名（有 sig 的条目才算）。
export function tagsAligned(messages, tagState) {
  const entries = (tagState && tagState.entries) || {}
  let withSig = 0
  let matched = 0
  for (const k of Object.keys(entries)) {
    const e = entries[k]
    if (!e || !e.tag || !e.sig) continue
    withSig++
    const i = Number(k)
    const m = messages[i]
    if (m && m.role === 'user' && contentSig(m) === e.sig) matched++
  }
  return { withSig, matched, aligned: withSig > 0 ? matched === withSig : true }
}

// 找 marker 命中的消息下标：
// 1) tags 下标还对得上 → 按已有标签注出 marker 找（旧逻辑）；找不到再回退原始消息找原文 marker；
// 2) 下标漂移（如插件热重载后消息序列变了，按旧下标注入会错位）→ 按内容签名重新对齐 tags 再找；
// 3) 回退原始消息直接找（原文 marker 不依赖 tags）。
// 返回 { hit, state, realigned, matched }；hit=-1 表示找不到。
export function resolveMarker(messages, marker, tagState) {
  const st = tagsAligned(messages, tagState)
  if (st.aligned) {
    const pre = tagMessages(messages, tagState, { alloc: false })
    let hit = findMarkerHit(pre.tagged, marker, 0)
    if (hit < 0) hit = findMarkerHit(messages, marker, 0)
    if (hit >= 0) return { hit, state: tagState, realigned: false, matched: 0 }
  }
  const re = realignTagState(messages, tagState)
  if (re.changed) {
    const pre2 = tagMessages(messages, re.state, { alloc: false })
    let hit2 = findMarkerHit(pre2.tagged, marker, 0)
    if (hit2 < 0) hit2 = findMarkerHit(messages, marker, 0)
    if (hit2 >= 0) return { hit: hit2, state: re.state, realigned: true, matched: re.matched }
  }
  const hit0 = findMarkerHit(messages, marker, 0)
  return { hit: hit0, state: tagState, realigned: false, matched: 0 }
}

export function createProxyHandler(configPath) {
  let lastCfg = loadConfig(configPath)
  let lastConfigErrorLogged = ''
  return async function handler(req, res) {
    let cfg
    try { cfg = loadConfig(configPath) } catch { cfg = lastCfg }
    lastCfg = cfg
    if (cfg.configError && cfg.configError !== lastConfigErrorLogged) {
      lastConfigErrorLogged = cfg.configError
      log(cfg.stateDir, '[config] error', cfg.configError)
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === HEALTH_PATH) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, instance: INSTANCE, version: VERSION, pid: process.pid }))
      return
    }
    const isMessages = url.pathname === '/anthropic/v1/messages' || url.pathname === '/v1/messages'
    let raw
    try { raw = await readBody(req) } catch (e) {
      res.writeHead(413, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: e.message } }))
      return
    }
    const sess = parseSession(req.headers)
    let outBuf = raw
    const meta = { sid: sess.sid, replaced: false, nudged: false, isMessages, stateDir: cfg.stateDir }
    const replyReplaceError = (reason) => {
      log(cfg.stateDir, '[ctx] fail', 'sid=' + sess.sid, reason, 'passThrough=' + (cfg.replace.passThroughOnError === true))
      if (cfg.replace.passThroughOnError === true) return false
      const message = '本会话上下文替换功能异常：' + reason + '。请交由其它会话排查处理，或禁用本会话的上下文替换（调用 ctx_toggle 工具，sid=' + sess.sid + '，action=disable；或手工把该会话的 base/meta 文件名加 _disable 后缀）。'
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'context_replace_error', message } }))
      return true
    }
    if (isMessages && cfg.replace.enabled && sess.sid && !sess.isCompact) {
      try {
        syncTokenMonitorSwitch(cfg.stateDir, !!cfg.tokenMonitor)
        const body = JSON.parse(raw.toString('utf8'))
        if (isSessionTitleRequest(body)) {
          // DSH 生成/更新会话标题的内部请求（带同一个 session id）：原样透传，不替换、不打标签、不提醒、不记 usage
          meta.skipUsage = true
          log(cfg.stateDir, '[ctx] skip', 'sid=' + sess.sid, 'title-request')
        } else if (Array.isArray(body.messages)) {
          const files = resolveFiles({ config: cfg, stateDir: cfg.stateDir, sid: sess.sid })
          if (files.exists && files.basePath) {
            const base = readBase(files.basePath)
            const metaFile = readMeta(files.metaPath)
            if (!(base && metaFile && metaFile.marker)) {
              log(cfg.stateDir, '[ctx] skip', 'sid=' + sess.sid, 'base-or-meta-invalid')
              if (replyReplaceError('base 或 meta 缺失/损坏，无法替换（base 文件或 meta.marker 读不到）')) return
            } else {
              meta.baseKey = String(metaFile.updatedAt || '')
              const gs = loadGlobalSettingsText(cfg)
              if (gs.errors.length) log(cfg.stateDir, '[ctx] global-settings', gs.errors.join('; '))
              const marker = metaFile.marker
              let tagState = loadTagState(cfg.stateDir, sess.sid)
              // 1) 用已分配的稳定标签（不改状态）构造搜索视图，再回退原始消息
              //    都不中时按内容签名重新对齐 tags（2026-12-20 热重载后下标漂移的修复）
              const found = resolveMarker(body.messages, marker, tagState)
              let hit = found.hit
              if (found.realigned) {
                tagState = found.state
                log(cfg.stateDir, '[ctx] realign', 'sid=' + sess.sid, 'matched=' + found.matched, 'hit=' + hit)
              }
              if (hit >= 0) {
                const now = new Date()
                const { tagged, order } = tagMessages(body.messages, tagState, { alloc: true, start: hit, now })
                for (const k of Object.keys(tagState.entries)) {
                  const i = Number(k)
                  if (!(i >= hit && i < body.messages.length)) delete tagState.entries[k]
                }
                tagState.order = order
                saveTagState(cfg.stateDir, sess.sid, tagState)
                const latestTag = latestTagOf(tagState, order)
                const r = replaceMessages({ messages: tagged, marker, base, globalSettings: gs.text, hitIndex: hit })
                if (r.changed) {
                  body.messages = r.messages
                  meta.replaced = true
                  const growth = growthOf(cfg.stateDir, sess.sid)
                  const d = decideNudge({ config: cfg, stateDir: cfg.stateDir, sid: sess.sid, files, growth, messages: body.messages })
                  if (d.nudge) {
                    body.messages = [...body.messages, { role: 'user', content: [{ type: 'text', text: d.text + tagHint(marker, latestTag, d.mode) }] }]
                    meta.nudged = true
                    markNudged(cfg.stateDir, sess.sid, d.fp)
                  }
                  const nt = takeNotice(cfg.stateDir, sess.sid)
                  if (nt) {
                    body.messages = [...body.messages, { role: 'user', content: [{ type: 'text', text: '[dsh-context-replace] ' + nt + '\n（这是插件提示：请在本轮回复里向用户说明这件事。）' }] }]
                    log(cfg.stateDir, '[ctx] notice', 'sid=' + sess.sid)
                  }
                  outBuf = Buffer.from(JSON.stringify(body), 'utf8')
                  log(cfg.stateDir, '[ctx] applied', 'sid=' + sess.sid, 'n=' + (body.messages.length - r.hitIndex), 'growth=' + growth, 'tags=' + order.length, d.nudge ? 'nudge=' + d.mode : 'nudge=no(' + d.reason + ')')
                } else {
                  log(cfg.stateDir, '[ctx] skip', 'sid=' + sess.sid, r.reason)
                }
              } else {
                log(cfg.stateDir, '[ctx] skip', 'sid=' + sess.sid, 'anchor-not-found')
                if (replyReplaceError('marker 找不到（上下文里没有 meta.marker 对应的标签，可能 base 被改过或 marker 与当前上下文对不上）')) return
              }
            }
          } else if (files.isFirst) {
            const tagState = loadTagState(cfg.stateDir, sess.sid)
            const { tagged, order } = tagMessages(body.messages, tagState, { alloc: true, start: 0, now: new Date() })
            for (const k of Object.keys(tagState.entries)) {
              if (Number(k) >= body.messages.length) delete tagState.entries[k]
            }
            tagState.order = order
            saveTagState(cfg.stateDir, sess.sid, tagState)
            const latestTag = latestTagOf(tagState, order)
            body.messages = tagged
            const d = decideNudge({ config: cfg, stateDir: cfg.stateDir, sid: sess.sid, files, growth: growthOf(cfg.stateDir, sess.sid), messages: body.messages })
            if (d.nudge) {
              body.messages = [...body.messages, { role: 'user', content: [{ type: 'text', text: d.text + tagHint('', latestTag, d.mode) }] }]
              meta.nudged = true
              markNudged(cfg.stateDir, sess.sid, d.fp)
              log(cfg.stateDir, '[ctx] first-nudge', 'sid=' + sess.sid)
            }
            const ntFirst = takeNotice(cfg.stateDir, sess.sid)
            if (ntFirst) {
              body.messages = [...body.messages, { role: 'user', content: [{ type: 'text', text: '[dsh-context-replace] ' + ntFirst + '\n（这是插件提示：请在本轮回复里向用户说明这件事。）' }] }]
              log(cfg.stateDir, '[ctx] notice', 'sid=' + sess.sid)
            }
            outBuf = Buffer.from(JSON.stringify(body), 'utf8')
          }
        }
      } catch (e) {
        meta.replaced = false; meta.nudged = false
        log(cfg.stateDir, '[ctx] error', String((e && e.message) || e))
        if (replyReplaceError('替换处理出错（' + String((e && e.message) || e) + '）')) return
        outBuf = raw
      }
    }
    forward(req, res, cfg, url, outBuf, meta)
  }
}

function forward(req, res, cfg, url, bodyBuf, meta) {
  let target
  try {
    const base = String(cfg.proxy.upstream || '').replace(/\/+$/, '')
    const p = url.pathname.replace(/^\/anthropic(?=\/)/, '')
    target = new URL(base + p + url.search)
  } catch (e) {
    res.writeHead(502, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'bad upstream: ' + e.message } }))
    return
  }
  const lib = target.protocol === 'https:' ? https : http
  const headers = { ...req.headers }
  delete headers.host; delete headers.connection; delete headers['accept-encoding']; delete headers['content-length']
  headers['content-length'] = String(bodyBuf.length)
  const up = lib.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    path: target.pathname + target.search,
    method: req.method,
    headers,
  }, (upRes) => {
    res.writeHead(upRes.statusCode || 502, upRes.headers)
    const chunks = []; let size = 0
    upRes.on('data', (c) => {
      res.write(c)
      if (meta.isMessages && size < 8 * 1024 * 1024) { chunks.push(c); size += c.length }
    })
    const finish = () => {
      res.end()
      if (meta.isMessages && chunks.length && meta.sid && !meta.skipUsage) {
        try {
          const u = parseUsageFromStream(Buffer.concat(chunks), upRes.headers['content-type'] || '')
          if (u.input > 0) {
            const r = recordUsage(meta.stateDir, meta.sid, u.input, { baseKey: meta.baseKey || '' })
            if (r) log(meta.stateDir, '[usage] sid=' + meta.sid, 'input=' + u.input, 'growth=' + r.growth, 'baseline=' + r.baselineTokens, 'reset=' + r.reset)
          }
        } catch (e) { log(meta.stateDir, '[usage] parse-error', String((e && e.message) || e)) }
      }
    }
    upRes.on('end', finish)
    upRes.on('error', () => { try { res.end() } catch {} })
  })
  up.on('error', (e) => {
    log(meta.stateDir || '', '[upstream] error', url.pathname, String((e && e.message) || e))
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'proxy_error', message: String((e && e.message) || e) } }))
    } else { try { res.end() } catch {} }
  })
  up.setTimeout(600000, () => up.destroy(new Error('upstream timeout')))
  req.on('aborted', () => { try { up.destroy() } catch {} })
  up.end(bodyBuf)
}

async function tryListen(server, port) {
  return await new Promise((resolve) => {
    const onError = (e) => { server.off('listening', onListening); resolve(e) }
    const onListening = () => { server.off('error', onError); resolve(null) }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

export function healthCheck(port, timeout = 800) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: HEALTH_PATH, timeout }, (res) => {
      let s = ''
      res.on('data', (c) => { s += c })
      res.on('end', () => { try { resolve(JSON.parse(s)) } catch { resolve(null) } })
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => { req.destroy(); resolve(null) })
  })
}

export async function startProxy(configPath) {
  const cfg = loadConfig(configPath)
  const stateDir = cfg.stateDir
  fs.mkdirSync(stateDir, { recursive: true })
  const server = http.createServer(createProxyHandler(configPath))
  const pref = Number(cfg.proxy.port) || 18900
  for (let p = pref; p < pref + 20; p++) {
    const err = await tryListen(server, p)
    if (!err) {
      writeTextAtomic(path.join(stateDir, 'proxy.json'), JSON.stringify({ instance: INSTANCE, version: VERSION, port: p, pid: process.pid, startedAt: new Date().toISOString() }, null, 2))
      log(stateDir, '[proxy] listening 127.0.0.1:' + p, 'version=' + VERSION)
      return { server, port: p }
    }
    if (err && err.code === 'EADDRINUSE') {
      const h = await healthCheck(p)
      if (h && h.ok && h.instance === INSTANCE) {
        writeTextAtomic(path.join(stateDir, 'proxy.json'), JSON.stringify({ instance: INSTANCE, version: VERSION, port: p, pid: h.pid || 0, startedAt: new Date().toISOString() }, null, 2))
        log(stateDir, '[proxy] port', p, 'already used by existing instance; reuse')
        return { server: null, port: p, existing: true }
      }
      log(stateDir, '[proxy] port', p, 'in use by other program; try next')
      continue
    }
    log(stateDir, '[proxy] listen error', String((err && err.code) || err))
    throw err
  }
  throw new Error('no free port in range ' + pref + '-' + (pref + 19))
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && argv[i + 1]) { out.config = argv[i + 1]; i++ }
  }
  return out
}

const self = path.resolve(fileURLToPath(import.meta.url))
const entry = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (entry && self === entry) {
  const args = parseArgs(process.argv.slice(2))
  const configPath = path.resolve(args.config || process.env.DSH_CONTEXT_REPLACE_CONFIG || 'config/config.json')
  startProxy(configPath).then((r) => { if (r && r.existing) process.exit(0) }).catch((e) => {
    console.error('[proxy] failed:', (e && e.stack) || e)
    process.exit(1)
  })
}
