import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../config/index.mjs'
import { healthCheck, INSTANCE } from './proxy.mjs'

const PROXY_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'proxy.mjs')

export function readProxyState(stateDir) {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'proxy.json'), 'utf8')) } catch { return null }
}

function cmdLineOfPid(pid) {
  try {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const r = spawnSync(fs.existsSync(ps) ? ps : 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "(Get-CimInstance Win32_Process -Filter 'ProcessId=" + Number(pid) + "').CommandLine"], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    return String(r.stdout || '')
  } catch { return '' }
}

// 只在启动瞬间 healthCheck 失败时兜底：用 proxy.json 里的 pid，先核对命令行确实是我们的代理再杀，避免误杀被复用的 pid
export function isOurProxyPid(pid) {
  const c = cmdLineOfPid(pid)
  return c.includes('dsh-request-gateway') && c.includes('proxy.mjs')
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function waitDead(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const h = await healthCheck(port, 400)
    if (!h || !h.ok || h.instance !== INSTANCE) return true
    await sleep(150)
  }
  return false
}

export async function ensureProxy({ configPath, waitMs = 10000, nodePath, forceRestart = false }) {
  const cfg = loadConfig(configPath)
  const stateDir = cfg.stateDir
  if (!cfg.gateway.enabled) return { ok: false, reason: 'proxy-disabled', port: 0 }
  const old = readProxyState(stateDir)
  let killed = null
  if (old && old.port) {
    if (forceRestart) {
      const h0 = await healthCheck(old.port)
      let pid = (h0 && h0.ok && h0.instance === INSTANCE && h0.pid) ? h0.pid : 0
      let how = pid ? 'health' : ''
      if (!pid && old.pid && isOurProxyPid(old.pid)) { pid = old.pid; how = 'pid-fallback' }
      if (pid && pid !== process.pid) {
        const tkExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
        let tk = null
        try { tk = spawnSync(fs.existsSync(tkExe) ? tkExe : 'taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }) } catch (e) { tk = { error: e } }
        try { process.kill(pid) } catch {}
        const dead = await waitDead(old.port)
        killed = { pid, how, tkStatus: tk ? tk.status : null, tkErr: tk && tk.error ? (tk.error.code || tk.error.message) : null, dead }
      } else {
        killed = { health: h0 ? 'not-ok' : 'null', oldPid: old.pid, fallbackVerified: false, skipped: true }
      }
    } else {
      const h = await healthCheck(old.port)
      if (h && h.ok && h.instance === INSTANCE) return { ok: true, reused: true, port: old.port, pid: h.pid }
    }
  }
  const node = nodePath || process.env.DSH_REQUEST_GATEWAY_NODE || process.execPath
  const env = { ...process.env }
  if (process.versions.electron && node === process.execPath) env.ELECTRON_RUN_AS_NODE = '1'
  const child = spawn(node, [PROXY_ENTRY, '--config', configPath], {
    detached: true, windowsHide: true, stdio: 'ignore', env,
  })
  child.unref()
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    await sleep(200)
    const st = readProxyState(stateDir)
    if (!st || !st.port) continue
    const h = await healthCheck(st.port)
    if (h && h.ok && h.instance === INSTANCE) return { ok: true, reused: false, port: st.port, pid: h.pid, killed }
  }
  return { ok: false, reason: 'timeout', port: 0, killed }
}

export function stopProxy({ configPath }) {
  const cfg = loadConfig(configPath)
  const st = readProxyState(cfg.stateDir)
  if (st && st.pid) {
    try { process.kill(st.pid) } catch {}
    try { fs.rmSync(path.join(cfg.stateDir, 'proxy.json'), { force: true }) } catch {}
    return true
  }
  return false
}
