// dsh-context-replace「DSH 退出后瘦身指定会话」一次性脚本（属拓展层）
// 用法：node src/extend/thin-on-exit.mjs <sid> <是否拉起DSH：true|false>
// 说明：
// - 非常驻、无配置项；每次执行只做一件事：对指定 sid 瘦身（ctx_thin 对活跃会话会拒绝，本脚本在 DSH 退出后跑，activeSids 传空）。
// - 流程：主进程解析两个参数后用 CIM（Win32_Process.Create）创建独立 worker 并立即返回（worker 父进程是 WmiPrvSE，不在 DSH 的进程树/job 里，
//   DSH 被杀时不会把 worker 一起带走；用 spawn detached 实测会被连带杀掉）；worker 等 15 秒（留时间给调用方把话说完）→ 找到 DSH 主进程并强杀
//   → 等 DSH 进程全部退出 → 对 sid 调 ctxThin（先备份原日志）→ 第二个参数为 true 时用原 DSH 可执行文件重新拉起 DSH。
// - 日志：<stateDir>/thin-on-exit.log；需要带内置 zstd 的 Node 24（worker 会自动换成 DSH_HOME 运行时里的 node.exe）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../config/index.mjs'
import { ctxThin } from './thin.mjs'

const SELF = path.resolve(fileURLToPath(import.meta.url))
export const EXIT_DELAY_MS = 15000
const KILL_WAIT_MS = 30000
const POLL_MS = 500

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

export function defaultConfigPath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return process.env.DSH_CONTEXT_REPLACE_CONFIG || path.join(home, 'context-replace', 'config.json')
}

export function node24Path() {
  const env = process.env.DSH_CONTEXT_REPLACE_NODE
  if (env && fs.existsSync(env)) return env
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  for (const p of [
    path.join(home, 'dsh-runtimes', 'dsh-next-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    path.join(home, 'dsh-runtimes', 'dsh-next-primary-runtime', 'dependencies', 'node', 'node.exe'),
  ]) if (fs.existsSync(p)) return p
  return ''
}

export function parseArgs(argv) {
  const list = Array.isArray(argv) ? argv : []
  const sid = String(list[0] || '').trim()
  if (!sid) throw new Error('用法：node thin-on-exit.mjs <sid> <是否拉起DSH：true|false>（缺少 sid，第一个参数必填）')
  if (!/^session-[A-Za-z0-9_-]+$/.test(sid)) throw new Error('sid 格式不对（应为 session-xxxx）：' + sid)
  if (list.length > 2) throw new Error('只接受两个参数：<sid> <是否拉起DSH：true|false>（多了：' + list.slice(2).join(' ') + '）')
  const raw = list.length < 2 ? 'false' : String(list[1]).trim().toLowerCase()
  if (['true', '1', 'yes', 'y'].includes(raw)) return { sid, pullUp: true }
  if (['false', '0', 'no', 'n'].includes(raw)) return { sid, pullUp: false }
  throw new Error('第二个参数「是否拉起DSH」只能是 true 或 false：' + list[1])
}

function runPs(command) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true })
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }
}

// 找 DSH 主进程（与 _restart-dsh.ps1 同口径：命令行带引号的 DSH NEXT.exe，可带 --next-* 开关）
export function findDshProcess() {
  const cmd = [
    "$p = Get-CimInstance Win32_Process -Filter \"Name='DSH NEXT.exe'\" -ErrorAction SilentlyContinue |",
    "  Where-Object { $_.CommandLine -match '^\\s*\"[^\"]*DSH NEXT\\.exe\"\\s*(--next-[a-z-]+\\s*)*$' } | Select-Object -First 1",
    "if ($p) { [pscustomobject]@{ pid = $p.ProcessId; exePath = $p.ExecutablePath } | ConvertTo-Json -Compress }",
  ].join('\n')
  const r = runPs(cmd)
  if (!r.out) return null
  try {
    const o = JSON.parse(r.out)
    if (!o || !o.pid) return null
    return { pid: Number(o.pid), exePath: String(o.exePath || '') }
  } catch { return null }
}

// 强杀所有 DSH NEXT 进程（与 _restart-dsh.ps1 -Force 同口径）
export function killDshProcesses() {
  const r = runPs("Get-Process -Name 'DSH NEXT' -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }")
  if (r.status !== 0 && r.err) throw new Error(r.err)
  return true
}

export function dshProcessesAlive() {
  const r = runPs("if (Get-Process -Name 'DSH NEXT' -ErrorAction SilentlyContinue) { 'alive' } else { 'gone' }")
  return r.out === 'alive'
}

export function startDshProcess(exePath) {
  const q = String(exePath).replace(/'/g, "''")
  const r = runPs("Start-Process -FilePath '" + q + "'")
  if (r.status !== 0 && r.err) throw new Error(r.err)
  return true
}

export function buildWorkerCommandLine({ nodePath, sid, pullUp = false, configPath, dshHome = '' }) {
  const q = (s) => '"' + String(s) + '"'
  let cmd = q(nodePath) + ' ' + q(SELF) + ' --worker ' + sid + ' ' + (pullUp ? 'true' : 'false') + ' ' + q(configPath)
  if (dshHome) cmd += ' ' + q(dshHome)
  return cmd
}

// 用 CIM（Win32_Process.Create）创建 worker：父进程是 WmiPrvSE，不在 DSH 的进程树/job 里，杀 DSH 时不会被连带带走。
export function launchWorkerCim({ nodePath, sid, pullUp = false, configPath, dshHome = '' }) {
  const commandLine = buildWorkerCommandLine({ nodePath, sid, pullUp, configPath, dshHome })
  const ps = "Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='" + commandLine.replace(/'/g, "''") + "'} | ForEach-Object { if ($_.ReturnValue -ne 0) { 'ERR ' + $_.ReturnValue } else { $_.ProcessId } }"
  const r = runPs(ps)
  const out = (r.out || '').trim()
  if (/^\d+$/.test(out)) return Number(out)
  throw new Error('CIM 启动 worker 失败：' + (out || r.err || '无输出'))
}

export async function runThinOnExit({ sid, pullUp = false, configPath = defaultConfigPath(), delayMs = EXIT_DELAY_MS, deps = {} } = {}) {
  const doSleep = deps.sleep || sleep
  const findDsh = deps.findDsh || findDshProcess
  const killDsh = deps.killDsh || killDshProcesses
  const dshAlive = deps.dshAlive || dshProcessesAlive
  const startDsh = deps.startDsh || startDshProcess
  const thin = deps.thin || ((args) => ctxThin(args))
  let stateDir = ''
  try { stateDir = loadConfig(configPath).stateDir } catch {}
  const log = (...a) => {
    try {
      if (!stateDir) return
      fs.mkdirSync(stateDir, { recursive: true })
      fs.appendFileSync(path.join(stateDir, 'thin-on-exit.log'), new Date().toISOString() + ' ' + a.join(' ') + '\n', 'utf8')
    } catch {}
  }
  const out = { ok: false, sid, pullUp, delayMs, dsh: null, killed: false, thin: null, startedDsh: false }
  try {
    log('[thin-on-exit] start pid=' + process.pid + ' sid=' + sid + ' pullUp=' + pullUp + ' delayMs=' + delayMs)
    if (delayMs > 0) await doSleep(delayMs)
    let dsh = null
    try { dsh = await findDsh() } catch (e) { log('[thin-on-exit] find DSH failed: ' + ((e && e.message) || e)) }
    out.dsh = dsh || null
    if (dsh && dsh.pid) {
      log('[thin-on-exit] DSH pid=' + dsh.pid + ' exe=' + (dsh.exePath || ''))
      try { await killDsh(); out.killed = true } catch (e) { log('[thin-on-exit] kill failed: ' + ((e && e.message) || e)) }
      const deadline = Date.now() + KILL_WAIT_MS
      let alive = true
      while (Date.now() < deadline) {
        try { alive = !!(await dshAlive()) } catch { alive = false }
        if (!alive) break
        await doSleep(POLL_MS)
      }
      if (alive) log('[thin-on-exit] WARN DSH 进程在 ' + KILL_WAIT_MS + 'ms 后仍未退出')
      else log('[thin-on-exit] DSH 已退出，开始瘦身')
      if (deps.settleMs === undefined) await doSleep(1500)
      else if (deps.settleMs > 0) await doSleep(deps.settleMs)
    } else {
      log('[thin-on-exit] DSH 未在运行，直接瘦身')
    }
    const cfg = loadConfig(configPath)
    if (cfg.stateDir) stateDir = cfg.stateDir
    try {
      const r = thin({ config: cfg, stateDir: cfg.stateDir, sessionsRoot: cfg.sessionsRoot || '', sid, activeSids: [] })
      out.thin = r
      if (r && r.ok && r.changed) {
        out.ok = true
        log('[thin-on-exit] thinned ' + sid + ' ' + r.beforeBytes + ' -> ' + r.afterBytes + ' bytes, events ' + r.beforeEvents + ' -> ' + r.afterEvents + ', backup=' + r.backupPath + (r.keptTitle ? ', keptTitle=' + r.keptTitle : '') + (r.droppedSystemMessages ? ', droppedSystemMessages=' + r.droppedSystemMessages : ''))
      } else {
        out.ok = !!(r && r.ok)
        log('[thin-on-exit] no change: ' + ((r && (r.reason || r.message)) || ''))
      }
    } catch (e) {
      out.ok = false
      out.error = String((e && e.message) || e)
      log('[thin-on-exit] thin failed: ' + out.error)
    }
    if (pullUp) {
      const exe = (dsh && dsh.exePath) || process.env.DSH_NEXT_EXE || ''
      if (!exe) {
        log('[thin-on-exit] 无法拉起 DSH：没有找到 DSH 可执行文件路径')
      } else {
        try { await startDsh(exe); out.startedDsh = true; log('[thin-on-exit] DSH 已拉起: ' + exe) } catch (e) { log('[thin-on-exit] 拉起 DSH 失败: ' + ((e && e.message) || e)) }
      }
    }
    log('[thin-on-exit] done ok=' + out.ok + ' startedDsh=' + out.startedDsh)
    return out
  } catch (e) {
    log('[thin-on-exit] fatal: ' + ((e && e.stack) || e))
    out.ok = false
    out.error = String((e && e.message) || e)
    return out
  }
}

async function main(argv) {
  if (argv[0] === '--worker') {
    const sid = argv[1] || ''
    const pullUp = argv[2] === 'true'
    const configPath = argv[3] || defaultConfigPath()
    const dshHome = argv[4] || ''
    // CIM 创建的子进程不继承 DSH 进程的环境变量（DSH_HOME 是用户级变量，WmiPrvSE 拿不到），显式传进来兜底
    if (dshHome && !process.env.DSH_HOME) process.env.DSH_HOME = dshHome
    const r = await runThinOnExit({ sid, pullUp, configPath })
    process.exitCode = r.ok ? 0 : 1
    return
  }
  let args
  try { args = parseArgs(argv) } catch (e) {
    console.error(String((e && e.message) || e))
    process.exitCode = 2
    return
  }
  const configPath = defaultConfigPath()
  let stateDir = ''
  try { stateDir = loadConfig(configPath).stateDir } catch {}
  const node = node24Path() || process.execPath
  const dshHome = process.env.DSH_HOME || ''
  let workerPid
  try {
    workerPid = launchWorkerCim({ nodePath: node, sid: args.sid, pullUp: args.pullUp, configPath, dshHome })
  } catch (e) {
    console.error(String((e && e.message) || e))
    process.exitCode = 1
    return
  }
  console.log('已安排：约 ' + Math.round(EXIT_DELAY_MS / 1000) + ' 秒后关闭 DSH 并对 ' + args.sid + ' 瘦身，完成后' + (args.pullUp ? '会重新拉起 DSH' : '不拉起 DSH') + '。')
  console.log('worker pid=' + workerPid + '（CIM 独立进程）；日志：' + path.join(stateDir || 'state', 'thin-on-exit.log'))
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  main(process.argv.slice(2)).catch((e) => {
    try { console.error('[thin-on-exit] fatal', (e && e.stack) || e) } catch {}
    process.exitCode = 1
  })
}
