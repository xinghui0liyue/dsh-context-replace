// dsh-request-gateway 代理守护进程（watchdog，属代理模块）
// 由 DSH 插件在拉起代理后 spawn；每 intervalMs 健康检查一次代理，连续 failThreshold 次失败就重新拉起代理。
// 父进程（--parent，DSH 宿主 pid）不在了就退出。
// 用法：node watchdog.mjs --config <configPath> --parent <pid>
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../config/index.mjs'
import { healthCheck, INSTANCE } from './proxy.mjs'
import { readProxyState } from './loader.mjs'

const PROXY_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'proxy.mjs')
const SELF = path.resolve(fileURLToPath(import.meta.url))

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

function log(stateDir, ...args) {
  try {
    fs.mkdirSync(stateDir, { recursive: true })
    fs.appendFileSync(path.join(stateDir, 'watchdog.log'), new Date().toISOString() + ' ' + args.join(' ') + '\n', 'utf8')
  } catch {}
}

export function parentAlive(pid) {
  if (!pid || !Number.isFinite(pid)) return true
  try { process.kill(pid, 0); return true } catch (e) {
    return !!(e && e.code === 'EPERM')
  }
}

export async function runWatchdog({ configPath, parentPid }) {
  let cfg = null
  try { cfg = loadConfig(configPath) } catch {}
  let stateDir = cfg ? cfg.stateDir : path.join(path.dirname(configPath), 'state')
  log(stateDir, '[watchdog] started pid=' + process.pid + ' parent=' + parentPid + ' config=' + configPath)
  let fails = 0
  let lastMsg = ''
  for (;;) {
    let wd = { enabled: true, intervalMs: 3000, failThreshold: 2 }
    try {
      cfg = loadConfig(configPath)
      stateDir = cfg.stateDir
      wd = { ...wd, ...(cfg.watchdog || {}) }
    } catch {}
    const interval = Math.max(1000, Number(wd.intervalMs) || 5000)
    const threshold = Math.max(1, Number(wd.failThreshold) || 3)
    if (!parentAlive(parentPid)) {
      log(stateDir, '[watchdog] parent gone (pid=' + parentPid + '), exit')
      return
    }
    if (wd.enabled === false || !cfg || !cfg.gateway.enabled) {
      await sleep(interval)
      continue
    }
    const st = readProxyState(stateDir)
    const port = (st && st.port) || cfg.gateway.port
    const h = await healthCheck(port)
    const healthy = !!(h && h.ok && h.instance === INSTANCE)
    if (healthy) {
      if (fails > 0) log(stateDir, '[watchdog] proxy healthy again port=' + port)
      fails = 0
      await sleep(interval)
      continue
    }
    fails++
    const msg = '[watchdog] health fail ' + fails + '/' + threshold + ' port=' + port
    if (msg !== lastMsg) { log(stateDir, msg); lastMsg = msg }
    if (fails < threshold) {
      await sleep(interval)
      continue
    }
    log(stateDir, '[watchdog] proxy unhealthy for ' + fails + ' checks; respawn ' + PROXY_ENTRY)
    try {
      const child = spawn(process.execPath, [PROXY_ENTRY, '--config', configPath], {
        detached: true, windowsHide: true, stdio: 'ignore', env: process.env,
      })
      child.unref()
    } catch (e) {
      log(stateDir, '[watchdog] spawn error ' + ((e && e.message) || e))
    }
    fails = 0
    lastMsg = ''
    await sleep(interval)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  const argv = process.argv.slice(2)
  let configPath = ''
  let parentPid = 0
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') configPath = argv[++i] || ''
    else if (argv[i] === '--parent') parentPid = Number(argv[++i] || 0)
  }
  configPath = path.resolve(configPath || process.env.DSH_REQUEST_GATEWAY_CONFIG || 'config/config.json')
  runWatchdog({ configPath, parentPid }).catch((e) => {
    try { console.error('[watchdog] fatal', (e && e.stack) || e) } catch {}
    process.exit(1)
  })
}
