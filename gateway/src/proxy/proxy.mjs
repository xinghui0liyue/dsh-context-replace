// dsh-request-gateway 代理核心：DSH → 本代理 → 上游模型接口。
// 每轮请求：解析会话 → 处理器型钩子（onRequest）→ 按路由找上游 → 发上游。
// 响应：SSE 原样透传，同时解析 usage 交给处理器（onResponse）。
// 本文件只认识「请求/响应」与钩子，不认识上下文替换/base 这些业务。
import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { loadConfig } from '../config/index.mjs'
import { loadProcessors } from '../hooks/processors.mjs'
import { isMessagesPath, resolveTarget } from './routes.mjs'
import { parseSession } from './session.mjs'

export const INSTANCE = 'dsh-request-gateway'
export const HEALTH_PATH = '/__dsh-gateway/health'
export const VERSION = '0.1.0'

function log(stateDir, ...args) {
  try {
    fs.mkdirSync(stateDir, { recursive: true })
    const line = new Date().toISOString() + ' ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
    fs.appendFileSync(path.join(stateDir, 'proxy.log'), line + '\n', 'utf8')
  } catch {}
}

function readBody(req, limit = 128 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); return } chunks.push(c) })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export function parseUsageFromStream(buf, contentType) {
  const text = buf.toString('utf8')
  let input = 0, output = 0
  const take = (u) => {
    if (!u || typeof u !== 'object') return
    if (u.input_tokens !== undefined || u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined) {
      const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
      input = Math.max(input, n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens))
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

export function createProxyHandler(configPath) {
  let lastCfg = loadConfig(configPath)
  let lastConfigErrorLogged = ''
  // 处理器实例缓存：hooks.processors 或 stateDir 变了才重新加载
  let loaded = { key: '', processors: null }
  const getProcessors = async (cfg) => {
    const key = JSON.stringify({ p: (cfg.hooks && cfg.hooks.processors) || [], stateDir: cfg.stateDir })
    if (loaded.key === key && loaded.processors) return loaded.processors
    const list = await loadProcessors({ cfg, configPath, log: (...a) => log(cfg.stateDir, ...a) })
    loaded = { key, processors: list }
    return list
  }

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
    const isMessages = isMessagesPath(url.pathname)
    let raw
    try { raw = await readBody(req) } catch (e) {
      res.writeHead(413, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: e.message } }))
      return
    }
    const sess = parseSession(req.headers)
    let outBuf = raw
    const meta = { sid: sess.sid, stateDir: cfg.stateDir, isMessages, skipUsage: false, changed: false }
    if (isMessages) {
      let processors = []
      try { processors = await getProcessors(cfg) } catch (e) { log(cfg.stateDir, '[hooks] load error', String((e && e.message) || e)) }
      meta.processors = processors
      try {
        const body = JSON.parse(raw.toString('utf8'))
        for (const p of processors) {
          const r = await p.onRequest({ sid: sess.sid, isCompact: sess.isCompact, body, headers: req.headers, config: cfg, log: (...a) => log(cfg.stateDir, ...a) })
          if (r && r.respond) {
            res.writeHead(r.respond.status || 400, { 'content-type': 'application/json' })
            res.end(JSON.stringify(r.respond.body))
            return
          }
          if (r && r.skipUsage) meta.skipUsage = true
          if (r && r.meta) Object.assign(meta, r.meta)
          if (r && r.changed) meta.changed = true
        }
        if (meta.changed) outBuf = Buffer.from(JSON.stringify(body), 'utf8')
      } catch (e) {
        log(cfg.stateDir, '[gateway] request error', String((e && e.message) || e))
      }
    }
    forward(req, res, cfg, url, outBuf, meta)
  }
}

function forward(req, res, cfg, url, bodyBuf, meta) {
  let target
  try {
    const r = resolveTarget(cfg, meta.stateDir || cfg.stateDir, url)
    if (r.error) {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'gateway_route_error', message: r.error } }))
      return
    }
    target = r.target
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
            for (const p of (meta.processors || [])) {
              if (typeof p.onResponse !== 'function') continue
              try { p.onResponse({ sid: meta.sid, usage: u, status: upRes.statusCode, meta }) } catch (e) { log(meta.stateDir, '[hooks] onResponse error', String((e && e.message) || e)) }
            }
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
  const pref = Number(cfg.gateway && cfg.gateway.port) || 18900
  for (let p = pref; p < pref + 20; p++) {
    const err = await tryListen(server, p)
    if (!err) {
      fs.writeFileSync(path.join(stateDir, 'proxy.json'), JSON.stringify({ instance: INSTANCE, version: VERSION, port: p, pid: process.pid, startedAt: new Date().toISOString() }, null, 2), 'utf8')
      log(stateDir, '[proxy] listening 127.0.0.1:' + p, 'version=' + VERSION)
      return { server, port: p }
    }
    if (err && err.code === 'EADDRINUSE') {
      const h = await healthCheck(p)
      if (h && h.ok && h.instance === INSTANCE) {
        fs.writeFileSync(path.join(stateDir, 'proxy.json'), JSON.stringify({ instance: INSTANCE, version: VERSION, port: p, pid: h.pid || 0, startedAt: new Date().toISOString() }, null, 2), 'utf8')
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
  const configPath = path.resolve(args.config || process.env.DSH_REQUEST_GATEWAY_CONFIG || 'config/config.json')
  startProxy(configPath).then((r) => { if (r && r.existing) process.exit(0) }).catch((e) => {
    console.error('[proxy] failed:', (e && e.stack) || e)
    process.exit(1)
  })
}
