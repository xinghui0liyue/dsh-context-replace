// dsh-context-replace 关 DSH 时自动瘦身（ctx_thin 的脚本钩子，属拓展层）
// 由插件在释放（ctx.effect disposer）或进程退出时 spawn（detached）；本脚本等 DSH 宿主进程退出后，
// 对日志体积达到阈值的、已有 base 的会话逐个调用 ctxThin（activeSids=[]，此时 DSH 已不在）。
// 用法：node auto-thin.mjs --config <configPath> --parent <pid> [--wait-ms 180000]
// 说明：只对正常退出/关闭生效；被强杀（taskkill /F、Stop-Process -Force）时不触发。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../config/index.mjs'
import { ctxThin, findSessionLog } from './thin.mjs'

const SELF = path.resolve(fileURLToPath(import.meta.url))

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

export function parentAlive(pid) {
  if (!pid || !Number.isFinite(pid)) return true
  try { process.kill(pid, 0); return true } catch (e) { return !!(e && e.code === 'EPERM') }
}

function log(stateDir, ...args) {
  try {
    fs.mkdirSync(stateDir, { recursive: true })
    fs.appendFileSync(path.join(stateDir, 'auto-thin.log'), new Date().toISOString() + ' ' + args.join(' ') + '\n', 'utf8')
  } catch {}
}

// 列出 sessionsRoot 下所有会话目录（<项目>\<sid>，目录名就是 sid，形如 session-xxxx）
export function collectSessionIds(sessionsRoot) {
  const ids = []
  if (!sessionsRoot) return ids
  let projects = []
  try { projects = fs.readdirSync(sessionsRoot, { withFileTypes: true }) } catch { return ids }
  for (const proj of projects) {
    if (!proj.isDirectory()) continue
    let dirs = []
    try { dirs = fs.readdirSync(path.join(sessionsRoot, proj.name), { withFileTypes: true }) } catch { continue }
    for (const d of dirs) {
      if (d.isDirectory() && d.name.startsWith('session-')) ids.push(d.name)
    }
  }
  return ids
}

function readLock(stateDir) {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'auto-thin.lock'), 'utf8')) || null } catch { return null }
}

export async function runAutoThin({ configPath, parentPid = 0, waitMs = 180000, pollMs = 500, settleMs = 1500, deps = {} } = {}) {
  const isAlive = deps.isAlive || parentAlive
  const doSleep = deps.sleep || sleep
  let cfg = loadConfig(configPath)
  const stateDir = cfg.stateDir
  if (!cfg.autoThin || cfg.autoThin.enabled === false) {
    log(stateDir, '[auto-thin] disabled, skip')
    return { ok: false, reason: 'disabled', results: [] }
  }
  const lock = readLock(stateDir)
  if (lock && lock.pid && lock.pid !== process.pid && isAlive(lock.pid)) {
    log(stateDir, '[auto-thin] another auto-thin is waiting (pid=' + lock.pid + '), skip')
    return { ok: false, reason: 'already-running', results: [] }
  }
  try {
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(path.join(stateDir, 'auto-thin.lock'), JSON.stringify({ pid: process.pid, parentPid, startedAt: new Date().toISOString() }), 'utf8')
  } catch {}
  try {
    log(stateDir, '[auto-thin] started pid=' + process.pid + ' parent=' + parentPid + ' config=' + configPath)
    const deadline = Date.now() + Math.max(0, Number(waitMs) || 0)
    while (parentPid && isAlive(parentPid)) {
      if (Date.now() >= deadline) {
        log(stateDir, '[auto-thin] parent ' + parentPid + ' still alive after ' + waitMs + 'ms, give up')
        return { ok: false, reason: 'timeout', results: [] }
      }
      await doSleep(pollMs)
    }
    if (settleMs > 0) await doSleep(settleMs)
    try { cfg = loadConfig(configPath) } catch {}
    if (!cfg.autoThin || cfg.autoThin.enabled === false) {
      log(stateDir, '[auto-thin] disabled, skip')
      return { ok: false, reason: 'disabled', results: [] }
    }
    const minBytes = Number(cfg.autoThin.minBytes) || 0
    const sessionsRoot = cfg.sessionsRoot || ''
    const configured = Array.isArray(cfg.autoThin.sids) ? cfg.autoThin.sids.map(String).map((x) => x.trim()).filter(Boolean) : []
    const sids = configured.length ? configured : collectSessionIds(sessionsRoot)
    log(stateDir, '[auto-thin] parent gone, sessions=' + sids.length + ' minBytes=' + minBytes + (configured.length ? ' only=' + configured.join(',') : ''))
    const results = []
    for (const sid of sids) {
      let logPath = ''
      let size = 0
      try {
        const found = findSessionLog(sessionsRoot, sid)
        logPath = found.logPath
        size = fs.statSync(logPath).size
      } catch (e) {
        log(stateDir, '[auto-thin] ' + sid + ' skip: ' + ((e && e.message) || e))
        results.push({ sid, ok: false, skipped: true, reason: 'no-log' })
        continue
      }
      if (minBytes > 0 && size < minBytes) {
        results.push({ sid, ok: false, skipped: true, reason: 'below-min-bytes', bytes: size })
        continue
      }
      try {
        const r = ctxThin({ config: cfg, stateDir, sessionsRoot, sid, activeSids: [] })
        if (r.ok && r.changed) {
          log(stateDir, '[auto-thin] ' + sid + ' thinned ' + r.beforeBytes + ' -> ' + r.afterBytes + ' bytes, events ' + r.beforeEvents + ' -> ' + r.afterEvents + ', backup=' + r.backupPath)
          results.push({ sid, ok: true, changed: true, beforeBytes: r.beforeBytes, afterBytes: r.afterBytes, backupPath: r.backupPath })
        } else {
          log(stateDir, '[auto-thin] ' + sid + ' no change: ' + (r.reason || r.message || ''))
          results.push({ sid, ok: true, changed: false, reason: r.reason || '' })
        }
      } catch (e) {
        log(stateDir, '[auto-thin] ' + sid + ' failed: ' + ((e && e.message) || e))
        results.push({ sid, ok: false, changed: false, error: String((e && e.message) || e) })
      }
    }
    const thinned = results.filter((r) => r.ok && r.changed).length
    const failed = results.filter((r) => r.ok === false && !r.skipped).length
    log(stateDir, '[auto-thin] done: thinned=' + thinned + ' failed=' + failed + ' total=' + sids.length)
    return { ok: true, results, thinned, failed }
  } finally {
    try {
      const cur = readLock(stateDir)
      if (cur && cur.pid === process.pid) fs.rmSync(path.join(stateDir, 'auto-thin.lock'), { force: true })
    } catch {}
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  const argv = process.argv.slice(2)
  let configPath = ''
  let parentPid = 0
  let waitMs = 180000
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') configPath = argv[++i] || ''
    else if (argv[i] === '--parent') parentPid = Number(argv[++i] || 0)
    else if (argv[i] === '--wait-ms') waitMs = Number(argv[++i] || 180000)
  }
  configPath = path.resolve(configPath || process.env.DSH_CONTEXT_REPLACE_CONFIG || 'config/config.json')
  runAutoThin({ configPath, parentPid, waitMs }).catch((e) => {
    try { console.error('[auto-thin] fatal', (e && e.stack) || e) } catch {}
    process.exit(1)
  })
}
