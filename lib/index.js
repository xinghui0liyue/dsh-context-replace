import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { loadConfig } from '../src/config/index.mjs'
import { ensureProxy, readProxyState } from '../src/proxy/loader.mjs'
import { syncRuntimeBaseURL } from '../src/proxy/endpoint.mjs'
import { ctxInit, ctxIncr, ctxCheck, ctxProcess, ctxStatus, ctxToggle } from '../src/context/process.mjs'
import { ctxAppend } from '../src/context/append.mjs'
import { ctxMove } from '../src/extend/move.mjs'
import { ctxThin } from '../src/extend/thin.mjs'
import { ctxInspect } from '../src/extend/inspect.mjs'
import { ctxSearch } from '../src/extend/search.mjs'
import { resolveFiles, metaFilename } from '../src/replace/files.mjs'
import { fixMissingTitleExtendMatch } from '../src/replace/title-fallback.mjs'

export const name = 'context-replace'
export const inject = ['agents', 'tools']

const WATCHDOG_ENTRY = fileURLToPath(new URL('../src/proxy/watchdog.mjs', import.meta.url))

const COMPACTION_PLUGINS = new Set([
  '@deepseek-ai/dsh-compaction-basic',
  '@deepseek-ai/dsh-command-compact',
])

function nodeCandidates() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return [
    path.join(home, 'dsh-runtimes', 'dsh-next-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    path.join(home, 'dsh-runtimes', 'dsh-next-primary-runtime', 'dependencies', 'node', 'node.exe'),
  ]
}

function findNode() {
  const env = process.env.DSH_CONTEXT_REPLACE_NODE
  if (env && fs.existsSync(env)) return env
  for (const p of nodeCandidates()) if (fs.existsSync(p)) return p
  return ''
}

const SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url))

function newestSourceMtime(dir = SRC_ROOT) {
  let newest = 0
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) newest = Math.max(newest, newestSourceMtime(p))
      else if (e.name.endsWith('.mjs')) newest = Math.max(newest, fs.statSync(p).mtimeMs)
    }
  } catch {}
  return newest
}

// 热重载/重复 apply 时要不要强制重启代理：
// 只有「代理已在跑、且源码比代理新」（改过代码）才重启；否则复用健康代理，
// 不因为无关配置热重载把正在服务的代理杀掉（2026-12-20 热重载 anchor-not-found 事故）。
function shouldForceRestartProxy(stateDir) {
  const st = readProxyState(stateDir)
  if (!st || !st.port) return false
  const started = Date.parse(st.startedAt || '') || 0
  if (!started) return false
  return newestSourceMtime() > started
}

function countCompactionRows(rows) {
  let n = 0
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (COMPACTION_PLUGINS.has(row.name)) n += 1
    else if (Array.isArray(row.config)) n += countCompactionRows(row.config)
  }
  return n
}

function disableCompactionRows(rows) {
  return rows.map((row) => {
    if (!row || typeof row !== 'object') return row
    if (COMPACTION_PLUGINS.has(row.name)) return { ...row, disabled: true }
    if (Array.isArray(row.config)) return { ...row, config: disableCompactionRows(row.config) }
    return row
  })
}

function titleOf(ctx, agent) {
  const s = agent && agent.session
  try {
    const svc = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
    const t = svc && typeof svc.get === 'function' ? svc.get(s) : undefined
    if (typeof t === 'string' && t !== '') return t
    if (t && typeof t.title === 'string' && t.title !== '') return t.title
  } catch {}
  const header = s && s.header
  const h = header && (header.title || header.name)
  return typeof h === 'string' ? h : ''
}

function cwdOf(agent) {
  const s = agent && agent.session
  const header = s && s.header
  const cands = [s && s.cwd, s && s.workdir, s && s.workingDirectory, s && s.workspace, header && header.cwd, agent && agent.cwd]
  for (const c of cands) if (typeof c === 'string' && c) return c
  return ''
}

function writeSessionsMap(stateDir, active) {
  const p = path.join(stateDir, 'sessions.json')
  let old = {}
  try { old = JSON.parse(fs.readFileSync(p, 'utf8')) || {} } catch {}
  const next = { ...old }
  for (const [k, v] of Object.entries(active)) {
    const prev = next[k] || {}
    next[k] = { ...prev, ...(v.title ? { title: v.title } : {}), ...(v.cwd ? { cwd: v.cwd } : {}) }
  }
  fs.mkdirSync(stateDir, { recursive: true })
  const tmp = p + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
  fs.renameSync(tmp, p)
  return next
}

export function apply(ctx, config = {}) {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const configPath = path.resolve(
    (config && config.configPath) || process.env.DSH_CONTEXT_REPLACE_CONFIG || path.join(dshHome, 'context-replace', 'config.json'),
  )
  let cfg
  try { cfg = loadConfig(configPath) } catch (e) {
    ctx.logger?.warn?.('[context-replace] 读取配置失败: ' + ((e && e.message) || e))
    return
  }
  const stateDir = cfg.stateDir
  const disposers = []

  // 1) 关闭 DSH 原生压缩（含 Web preset 内嵌套的 compaction-basic / command-compact 行），
  //    做法与 bili 的 compaction gate 相同：internal/config hook 按插件名把行标成 disabled。
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('internal/config', (fiber, next) => {
        const resolved = next()
        try {
          if (resolved && Array.isArray(resolved.plugins) && countCompactionRows(resolved.plugins) > 0) {
            return { ...resolved, plugins: disableCompactionRows(resolved.plugins) }
          }
        } catch {}
        return resolved
      }, { global: true })
    } catch (e) {
      ctx.logger?.warn?.('[context-replace] internal/config hook 注册失败: ' + ((e && e.message) || e))
    }
  }

  // 2) 拉起本地代理：先停掉上一个自建代理再起新的，保证跑的是当前代码
  ;(async () => {
    // 关联 dsh-request-gateway（gateway.enabled=true）：不起自带代理与 watchdog，请求处理由网关加载
    // 本插件的处理器模块（src/processor/index.mjs）完成；ctx_* 工具、状态目录、sessions 映射照旧。
    if (cfg.gateway && cfg.gateway.enabled === true) {
      ctx.logger?.info?.('[context-replace] gateway.enabled=true：关联 dsh-request-gateway，不起自带代理/watchdog（处理器模块 src/processor/index.mjs，由网关 hooks.processors 加载）')
      return
    }
    try {
      const nodePath = findNode()
      const forceRestart = shouldForceRestartProxy(stateDir)
      const r = await ensureProxy({ configPath, nodePath: nodePath || undefined, forceRestart, waitMs: 15000 })
      if (r.ok) {
        ctx.logger?.info?.('[context-replace] proxy ready port=' + r.port + ' pid=' + r.pid + ' node=' + (nodePath || process.execPath) + ' killed=' + JSON.stringify(r.killed || null))
        // 让 llm provider 的运行时 baseURL 跟着实际代理端口走（加载方式 proxy.providerLoadMode，默认 llm-deepseek；
        // proxy.providerFallback 为 true 时配置的链路失败就换其它 llm-* 链路；entry 还没挂好时重试几次）
        const getLoader = () => { try { return (typeof ctx.get === 'function' ? ctx.get('loader') : null) || ctx.loader || null } catch { return null } }
        const syncMode = (cfg.proxy && cfg.proxy.providerLoadMode) || 'llm-deepseek'
        const syncFallback = !!(cfg.proxy && cfg.proxy.providerFallback)
        const triedText = (tried) => (tried || []).map((t) => t.entryId + ':' + t.reason).join('，') || '无候选'
        let syncAttempt = 0
        const trySync = () => {
          const s = syncRuntimeBaseURL(getLoader(), r.port, { mode: syncMode, fallback: syncFallback })
          if (s.ok) {
            if (s.fallbackUsed) ctx.logger?.warn?.('[context-replace] 配置的加载方式 ' + syncMode + ' 未命中/失败（' + triedText(s.tried) + '），已改用其它链路 ' + (s.entryId || '?'))
            else if (s.tried && s.tried.some((t) => t.ok === false && !t.fallback)) ctx.logger?.warn?.('[context-replace] 加载方式 ' + syncMode + ' 前序链路失败（' + triedText(s.tried.filter((t) => !t.ok)) + '），已用 ' + (s.entryId || '?'))
            if (s.changed) {
              ctx.logger?.info?.('[context-replace] ' + (s.entryId || '?') + ' 运行时 baseURL 改到 ' + s.url + ((s.urls && s.urls.length > 1) ? ' 等 ' + s.urls.length + ' 处' : '') + '（entry ' + (s.entryId || '?') + '，实际代理端口 ' + r.port + '，配置端口 ' + cfg.proxy.port + '；只改运行期，未写盘）')
            } else {
              ctx.logger?.info?.('[context-replace] ' + (s.entryId || '?') + ' 运行时 baseURL 已是 ' + s.url + '（entry ' + (s.entryId || '?') + '）')
            }
            return
          }
          if (s.reason === 'no-entry' && syncAttempt < 5) {
            syncAttempt++
            const t = setTimeout(trySync, 2000)
            if (t && typeof t.unref === 'function') t.unref()
            return
          }
          ctx.logger?.warn?.('[context-replace] 运行时 baseURL 同步失败（加载方式 ' + syncMode + '，fallback=' + syncFallback + '，已尝试：' + triedText(s.tried) + '；reason=' + s.reason + (s.oldURL ? ' old=' + s.oldURL : '') + (s.message ? ' err=' + s.message : '') + '）' + (Number(r.port) !== Number(cfg.proxy.port) ? '；代理端口 ' + r.port + ' ≠ 配置 ' + cfg.proxy.port + '，DSH 请求会打配置端口，请释放端口或改配置后重启' : '；代理端口与配置一致，仅运行时同步失败'))
        }
        trySync()
        if (!cfg.watchdog || cfg.watchdog.enabled !== false) {
          try {
            // 热重载/重复 apply：先停掉同一个 DSH 进程（host pid 相同）留下的旧 watchdog，避免叠加
            const wdStatePath = path.join(stateDir, 'watchdog.json')
            try {
              const prev = JSON.parse(fs.readFileSync(wdStatePath, 'utf8'))
              if (prev && Number(prev.parent) === process.pid && Number(prev.pid) > 0 && Number(prev.pid) !== process.pid) {
                try { process.kill(Number(prev.pid)) } catch {}
                ctx.logger?.info?.('[context-replace] stopped old watchdog pid=' + prev.pid)
              }
            } catch {}
            const wd = spawn(nodePath || process.execPath, [WATCHDOG_ENTRY, '--config', configPath, '--parent', String(process.pid)], {
              detached: true, windowsHide: true, stdio: 'ignore', env: process.env,
            })
            wd.unref()
            try {
              fs.mkdirSync(stateDir, { recursive: true })
              fs.writeFileSync(wdStatePath, JSON.stringify({ pid: wd.pid || 0, parent: process.pid, startedAt: new Date().toISOString() }), 'utf8')
            } catch {}
            ctx.logger?.info?.('[context-replace] watchdog started pid=' + (wd.pid || '?'))
            if (typeof ctx.effect === 'function') {
              try {
                ctx.effect(() => () => {
                  try { if (wd && !wd.killed) wd.kill() } catch {}
                  try {
                    const cur = JSON.parse(fs.readFileSync(wdStatePath, 'utf8'))
                    if (cur && Number(cur.pid) === Number(wd.pid)) fs.rmSync(wdStatePath, { force: true })
                  } catch {}
                }, 'context-replace: watchdog')
              } catch {}
            }
          } catch (e) {
            ctx.logger?.warn?.('[context-replace] 启动 watchdog 失败: ' + ((e && e.message) || e))
          }
        }
      } else {
        ctx.logger?.warn?.('[context-replace] 代理未就绪: ' + r.reason)
      }
    } catch (e) {
      ctx.logger?.warn?.('[context-replace] 启动代理异常: ' + ((e && e.message) || e))
    }
  })()

  // 3) 定时写会话映射 sessions.json（标题 + cwd；空值不覆盖已有非空值）
  const currentConfig = () => { try { return loadConfig(configPath) } catch { return cfg } }
  const noticed = new Set()
  const fixExtendMatch = (active) => {
    try {
      const c = currentConfig()
      if (!c || c.filenameWithSessionName === false || c.extendMatch === true) return
      for (const [sid, info] of Object.entries(active)) {
        if (info && info.title) continue
        if (noticed.has(sid)) continue
        const files = resolveFiles({ config: c, stateDir, sid })
        if (!files.dir) continue
        let named = []
        try { named = fs.readdirSync(files.dir).filter((f) => f.endsWith('_' + sid + '.md') && fs.existsSync(path.join(files.dir, metaFilename(f)))) } catch {}
        if (!named.length) continue
        const r = fixMissingTitleExtendMatch({
          configPath, stateDir, sid, titleReason: files.titleReason || 'title-empty', hasNamedBase: true,
          extendMatch: c.extendMatch, filenameWithSessionName: c.filenameWithSessionName,
          log: (lvl, msg) => (ctx.logger && typeof ctx.logger[lvl] === 'function' ? ctx.logger[lvl](msg) : undefined),
        })
        if (!r || r.reason !== 'already-true') noticed.add(sid)
      }
    } catch (e) { ctx.logger?.warn?.('[context-replace] 标题回退检查失败: ' + ((e && e.message) || e)) }
  }
  let lastLog = ''
  const refresh = () => {
    try {
      const list = (ctx.agents && typeof ctx.agents.list === 'function' ? ctx.agents.list() : []) || []
      const active = {}
      for (const a of list) {
        const s = a && a.session
        const id = String((s && s.id) || '')
        if (!id) continue
        active[id] = { title: titleOf(ctx, a), cwd: cwdOf(a) }
      }
      if (Object.keys(active).length) writeSessionsMap(stateDir, active)
      fixExtendMatch(active)
      const brief = Object.entries(active).map(([k, v]) => k + ' title=' + JSON.stringify(v.title) + ' cwd=' + JSON.stringify(v.cwd)).join(' | ')
      if (brief !== lastLog) {
        lastLog = brief
        ctx.logger?.info?.('[context-replace] sessions: ' + brief)
      }
    } catch (e) {
      ctx.logger?.warn?.('[context-replace] 写 sessions 映射失败: ' + ((e && e.message) || e))
    }
  }
  refresh()
  const timer = setInterval(refresh, 5000)
  if (timer && typeof timer.unref === 'function') timer.unref()
  if (typeof ctx.effect === 'function') {
    try { ctx.effect(() => () => clearInterval(timer), 'context-replace: session map timer') } catch {}
  }

  // 按 agent 注册上下文处理工具（ctx_process / ctx_status / ctx_init / ctx_incr / ctx_check，
  // 同 dsh-memory-cut / dsh-memory-planner 的做法：agent.ctx.tools.register，闭包固定该 agent 的会话 id）。
  // 不再对外提供 ctx_marker：新旧 marker 由 ctx_process 一起返回。
  const mountedAgents = new Set()
  const MOUNT_KEY = Symbol.for('dsh-context-replace.mountedTools')
  const fmtProcessInfo = (r) => {
    const modeLabel = r.mode === 'incr' ? '（增量）' : r.mode === 'first' ? '（初次全量）' : ''
    const lines = ['mode: ' + r.mode + modeLabel]
    if (r.processRule) lines.push('processRule: ' + r.processRule + (r.ruleSource === 'file' ? '（rulesFile 自定义规则）' : '（档位规则）'))
    lines.push('oldMarker: ' + (r.oldMarker || '（无）'))
    lines.push('newMarker: ' + (r.newMarker || '（暂无）'))
    if (r.basePath) lines.push('basePath: ' + r.basePath)
    if (r.metaPath) lines.push('metaPath: ' + r.metaPath)
    if (r.baseDir) lines.push('baseDir: ' + r.baseDir)
    lines.push('baseBytes: ' + (r.baseBytes || 0))
    if (r.backupHint) lines.push('备份提示: ' + r.backupHint)
    if (r.hint) lines.push('说明: ' + r.hint)
    if (r.configError) lines.push('配置警告: ' + r.configError + '（请检查配置文件：JSON 合法、UTF-8 无 BOM）')
    if (r.rules) {
      lines.push('rules:')
      lines.push(r.rules)
    } else if (r.rulesOmitted) {
      lines.push('rules: （已省略：rulesApplyMode=once，增量时默认不返回规则全文（规则已在上下文或 base 里）；要全文看 rulesFile，或把 rulesApplyMode 设为 inject）')
    }
    return lines.join('\n')
  }
  // processExtra：按配置执行一条自定义命令，把 stdout 放在 ctx_process 返回末尾（2026-12-23 主人定）。
  // args 里可用占位符：{basePath} {baseDir} {metaPath} {mode} {oldMarker} {newMarker} {sid} {stateDir}
  const runProcessExtra = (config, r) => {
    const pe = (config && config.processExtra) || {}
    const rawCmd = String(pe.command || '').trim()
    if (!rawCmd) return ''
    const cmd = /^node(\.exe)?$/i.test(rawCmd) ? (findNode() || rawCmd) : rawCmd
    const timeoutMs = Number.isFinite(Number(pe.timeoutMs)) && Number(pe.timeoutMs) > 0 ? Math.floor(Number(pe.timeoutMs)) : 3000
    const vals = { basePath: r.basePath || '', baseDir: r.baseDir || '', metaPath: r.metaPath || '', mode: r.mode || '', oldMarker: r.oldMarker || '', newMarker: r.newMarker || '', sid: r.sid || '', stateDir: config.stateDir || '' }
    const args = (Array.isArray(pe.args) ? pe.args : []).map((a) => String(a).replace(/\{(basePath|baseDir|metaPath|mode|oldMarker|newMarker|sid|stateDir)\}/g, (m, k) => vals[k]))
    let res
    try { res = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }) } catch (e) { return 'extra: [执行失败] ' + ((e && e.message) || e) }
    if (res.error) return 'extra: [执行失败] ' + (res.error.code === 'ETIMEDOUT' ? ('超时 ' + timeoutMs + 'ms') : (res.error.message || String(res.error)))
    let out = (String(res.stdout || '') + (res.stderr ? '\n' + String(res.stderr) : '')).trim()
    if (out.length > 4000) out = out.slice(0, 4000) + '…'
    if (res.status !== 0) return 'extra: [退出码 ' + res.status + '] ' + (out || '（无输出）')
    return 'extra: ' + (out || '（无输出）')
  }
  const textOutput = { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] }
  const makeCommitTool = (sid, kind) => defineTool({
    name: kind === 'init' ? 'ctx_init' : 'ctx_incr',
    description: kind === 'init'
      ? '初次全量写入 base 与 meta（还没有 base 时用）：提交 marker 和完整 base 文本（或先写进 basePath 再只传 marker）；提交后内部自动跑一次 ctx_check 并把结果放在返回的 check 里，check.ok 为 true 即算完，不用再单独调 ctx_check'
      : '增量写入 base 与 meta：提交新 marker 和完整 base 文本（或先编辑好 basePath 的文件再只传 marker）；提交后内部自动跑一次 ctx_check 并把结果放在返回的 check 里，check.ok 为 true（problems 为空）即算完，不用再单独调 ctx_check；同时重置提醒状态与 token 基线',
    parameters: {
      marker: { type: 'string', required: true, description: 'ctx_process 返回的 newMarker，原样含尖括号' },
      baseText: { type: 'string', description: '可选：完整的新 base 文本；不填则读取 basePath 当前已改好的文件内容' },
    },
    output: textOutput,
    isConcurrencySafe: () => false,
    execute: async (args) => {
      try {
        const c = currentConfig()
        const sd = c.stateDir || stateDir
        let baseText = args && typeof args.baseText === 'string' ? args.baseText : ''
        if (!baseText) {
          const f = resolveFiles({ config: c, stateDir: sd, sid })
          if (f.basePath) { try { baseText = fs.readFileSync(f.basePath, 'utf8') } catch {} }
        }
        const marker = String((args && args.marker) || '')
        const r = kind === 'init'
          ? ctxInit({ config: c, stateDir: sd, sid, baseText, marker })
          : ctxIncr({ config: c, stateDir: sd, sid, baseText, marker })
        return '已写入：' + JSON.stringify({ ok: r.ok, basePath: r.basePath, metaPath: r.metaPath, bytes: r.bytes, marker: r.marker, renamed: r.renamed, backup: r.backup || [], check: r.check })
      } catch (e) {
        return '写入失败：' + ((e && e.message) || e)
      }
    },
  })
  const makeTools = (sid) => [
    defineTool({
      name: 'ctx_process',
      description: '主动增量/全量处理上下文前先调它：返回 mode（first 初次全量 / incr 增量 / closed 已停用）、oldMarker、newMarker、basePath、metaPath、baseDir、backupHint 和本次应遵守的处理规则（含怎么做）。不用再自己找 marker 或读 meta。需要备份 base/meta 时按 backupHint 备份到 baseDir（配置的目录；为空时默认是工作空间下 dsh-context-replace_memory）同目录，命名规范：原文件名_YYYYMMDD-HHMM.md，meta 同名 .meta.json。可选参数 processRule 传档位：aggressive（激进）/ neutral（中立）/ conservative（保守）——传了就返回该档位的规则；用户要求主动增量但没有特别指定档位时该参数传空（不传，返回配置的规则）；用户明确要求按某档位处理时按用户要求的传；配置了自定义规则文件（rulesFile）时返回自定义规则',
      parameters: {
        processRule: { type: 'string', description: '可选，处理档位，不传则用配置的规则。可传：aggressive（激进）/ neutral（中立）/ conservative（保守）。用户要求主动增量、没有特别指定档位时请传空；用户明确要求某档位时按用户要求传（例如「激进档」传 aggressive）' },
      },
      output: textOutput,
      isConcurrencySafe: () => true,
      execute: async (args) => {
        try {
          const c = currentConfig()
          const info = ctxProcess({ config: c, stateDir: c.stateDir || stateDir, sid, processRule: args && args.processRule })
          const extra = runProcessExtra(c, info)
          return fmtProcessInfo(info) + (extra ? '\n' + extra : '')
        } catch (e) {
          return 'ctx_process 失败：' + ((e && e.message) || e)
        }
      },
    }),
    defineTool({
      name: 'ctx_status',
      description: '查看当前会话的 base/meta 状态（是否存在、marker、字节数、扩展匹配/改名标记）',
      parameters: {},
      output: textOutput,
      isConcurrencySafe: () => true,
      execute: async () => {
        const c = currentConfig()
        return JSON.stringify(ctxStatus({ config: c, stateDir: c.stateDir || stateDir, sid }))
      },
    }),
    makeCommitTool(sid, 'init'),
    makeCommitTool(sid, 'incr'),
    defineTool({
      name: 'ctx_check',
      description: '校验当前会话的 base 与 meta（BOM、字段、marker 长度、baseBytes、结构字样残留）。ctx_incr / ctx_init 提交时已自动跑过一次并把结果放在返回的 check 里，正常流程不用再单独调这个工具；只有想手动复查时才调。',
      parameters: {},
      output: textOutput,
      isConcurrencySafe: () => true,
      execute: async () => {
        const c = currentConfig()
        return JSON.stringify(ctxCheck({ config: c, stateDir: c.stateDir || stateDir, sid }))
      },
    }),
    defineTool({
      name: 'ctx_move',
      description: '会话搬家（场景 1）：把原会话已处理好的 base/meta 复制给目标会话，marker 换成目标会话的最新标签，目标会话旧上下文（已处理进 base 的部分）会被覆盖。使用流程：用户让原会话搬到目标会话时——1) 原会话先调 ctx_process 做一次主动增量，防止丢失未处理消息；2) 调 ctx_move（sourceSid=原会话 sid，targetSid=目标会话 sid；sid 可在 state 下的 sessions.json 按标题查）；3) 可选：用 session_talk 通知目标会话核对搬家结果。前提：原会话已有 base 和 meta；目标会话在安装插件后发过消息（有最新标签）；两个 sid 都要填完整的 sid。',
      parameters: {
        sourceSid: { type: 'string', required: true, description: '原会话的完整 sid（要搬出上下文的那个会话）' },
        targetSid: { type: 'string', required: true, description: '目标会话的完整 sid（接收 base 的那个会话）' },
      },
      output: textOutput,
      isConcurrencySafe: () => false,
      execute: async (args) => {
        try {
          const c = currentConfig()
          const r = ctxMove({ config: c, stateDir: c.stateDir || stateDir, sourceSid: args && args.sourceSid, targetSid: args && args.targetSid })
          const lines = ['搬家完成：' + JSON.stringify({ ok: r.ok, sourceSid: r.sourceSid, targetSid: r.targetSid, basePath: r.basePath, metaPath: r.metaPath, bytes: r.bytes, marker: r.marker, sourceMarker: r.sourceMarker, backupDir: r.backupDir || '' })]
          if (r.warning) lines.push('注意：' + r.warning)
          if (r.hint) lines.push('说明：' + r.hint)
          return lines.join('\n')
        } catch (e) {
          return '搬家失败：' + ((e && e.message) || e)
        }
      },
    }),
    defineTool({
      name: 'ctx_thin',
      description: 'zstd 会话日志瘦身（仅供已有 base 的会话使用）：清理目标会话 zstd 会话日志「开头到该会话 base marker 之间」已经被 base 覆盖的旧内容，保留包含 marker 的那一轮 turn 及之后的全部日志。参数 sid 是目标会话的完整 sid（可以不是当前会话）。前提：目标会话已有 base/meta；会话当前未运行（活跃会话有写句柄不能改）；日志为当前 v4、非 seeded。会逐帧解压、重编号保留区的 seq/turn 并重映射引用，再逐帧写回；原日志先备份到 baseDir 同目录（<base 文件名>_zstd_<YYYYMMDD-HHMM>.zstd）；瘦身后会重置该会话 tags 分配表并把 meta.marker 换成保留区第一条真实用户消息的原文片段（base 不动，不用重新处理上下文）。被清理的旧内容只能从备份里找回。活跃会话（如主会话）本工具会拒绝：要瘦身活跃会话，用同一插件的一次性脚本 src/extend/thin-on-exit.mjs（命令：node thin-on-exit.mjs <sid> <是否拉起DSH：true|false>，用 DSH 运行时 node24 跑）：主进程用 CIM 创建独立 worker，延迟 15 秒关闭 DSH → 只对指定 sid 瘦身 → 第二个参数为 true 时重新拉起 DSH，结果写 state/thin-on-exit.log；该脚本非常驻、无配置项、不加新工具，调用后会关闭 DSH（先写好要告知的事再调用）。注意：绑定了该会话的插件会在 DSH 启动时把它加载进内存（dsh-onebot 的 chat-sessions 映射、dsh-bili-whale 的自主生物钟），用工具瘦身前要先把这些加载停掉或退出 DSH 后跑脚本。',
      parameters: {
        sid: { type: 'string', required: true, description: '目标会话的完整 sid（如 session-xxxxxxxx-...；可查 state 下 sessions.json 按标题）' },
      },
      output: textOutput,
      isConcurrencySafe: () => false,
      execute: async (args) => {
        try {
          const c = currentConfig()
          const activeSids = (ctx.agents && typeof ctx.agents.list === 'function' ? ctx.agents.list() : [])
            .map((a) => (a && a.session && a.session.id) || (a && a.id) || '').filter(Boolean)
          const r = ctxThin({ config: c, stateDir: c.stateDir || stateDir, sessionsRoot: c.sessionsRoot || '', sid: args && args.sid, activeSids })
          if (!r.changed) return '未修改：' + (r.message || r.reason || '')
          return '瘦身完成：' + JSON.stringify({ ok: r.ok, sid: r.sid, logPath: r.logPath, backupPath: r.backupPath, beforeBytes: r.beforeBytes, afterBytes: r.afterBytes, beforeEvents: r.beforeEvents, afterEvents: r.afterEvents, removedEvents: r.removedEvents, framesBefore: r.framesBefore, framesAfter: r.framesAfter, markerSeq: r.markerSeq, cutSeq: r.cutSeq, keptFromTurn: r.keptFromTurn, keptTurns: r.keptTurns, settingsKept: r.settingsKept, droppedSystemMessages: r.droppedSystemMessages, carriedSystemHead: r.carriedSystemHead, keptTitle: r.keptTitle, previousMarker: r.previousMarker, newMarker: r.newMarker, markerReset: r.markerReset }) + (r.warning ? '\n注意：' + r.warning : '') + (r.hint ? '\n说明：' + r.hint : '')
        } catch (e) {
          return '瘦身失败：' + ((e && e.message) || e)
        }
      },
    }),
    defineTool({
      name: 'ctx_toggle',
      description: '禁用或启用目标会话的上下文替换功能：参数 sid（目标会话的完整 sid）和 action（disable=禁用 / enable=启用）。禁用会把该会话的 base 与 meta 文件名加 _disable 后缀（下一轮请求起只透传、不替换），启用则去掉后缀恢复替换。已禁用时再传 disable 会提示「目标会话已禁用上下文替换功能」；已启用时再传 enable 同理提示启用。sid 可在 state 下的 sessions.json 按标题查。',
      parameters: {
        sid: { type: 'string', required: true, description: '目标会话的完整 sid' },
        action: { type: 'string', required: true, description: 'disable（禁用）或 enable（启用）' },
      },
      output: textOutput,
      isConcurrencySafe: () => false,
      execute: async (args) => {
        try {
          const c = currentConfig()
          const r = ctxToggle({ config: c, stateDir: c.stateDir || stateDir, sid: args && args.sid, action: args && args.action })
          return (r.ok ? '' : '未执行：') + r.message + (r.basePath ? '\nbasePath: ' + r.basePath : '') + (r.metaPath ? '\nmetaPath: ' + r.metaPath : '')
        } catch (e) {
          return '操作失败：' + ((e && e.message) || e)
        }
      },
    }),
    defineTool({
      name: 'ctx_append',
      description: '从会话日志按 marker 区间把原文追加进当前会话的 base：旧 marker 那条消息（含）到新 marker 那条之前（不含）。只取用户原话（user 类型消息的文本）和 assistant 回复正文，自动清掉 ctxmark 标签，跳过工具输出、系统注入、空消息；按「--- [seqN] role (时间) ---」段头追加到 base 末尾。不改 meta 和 marker：追加后由你按规则删改，再调 ctx_incr 提交 newMarker。参数 oldMarker/newMarker 可选（默认用 meta 里的旧 marker 和当前最新标签，通常不用传）。仅供已有 base 的会话使用。',
      parameters: {
        oldMarker: { type: 'string', description: '可选：旧 marker（原样含尖括号），不传用 meta 里当前的 marker' },
        newMarker: { type: 'string', description: '可选：新 marker（ctx_process 返回的 newMarker），不传用当前最新标签' },
      },
      output: textOutput,
      isConcurrencySafe: () => false,
      execute: async (args) => {
        try {
          const c = currentConfig()
          const r = ctxAppend({ config: c, stateDir: c.stateDir || stateDir, sessionsRoot: c.sessionsRoot || '', sid, oldMarker: args && args.oldMarker, newMarker: args && args.newMarker })
          if (!r.changed) return '未追加：' + (r.hint || '')
          return '追加完成：' + JSON.stringify({ ok: r.ok, appended: r.appended, oldSeq: r.oldSeq, newSeq: r.newSeq, baseBytesBefore: r.baseBytesBefore, baseBytesAfter: r.baseBytesAfter, basePath: r.basePath }) + '\n段：' + r.items.map((x) => 'seq' + x.seq + ' ' + x.role + ' ' + x.chars + '字 ' + x.preview).join(' | ') + '\n说明：' + r.hint
        } catch (e) {
          return '追加失败：' + ((e && e.message) || e)
        }
      },
    }),
    defineTool({
      name: 'ctx_inspect',
      description: '排障用（只读，不改任何文件）：读取目标会话「base marker 之后」的原始会话日志内容——还没折进 base 的那段现场，包括用户原话、assistant 回复正文、工具调用（名字+参数）、工具输出（含报错行，超长截断）。参数 sid 是目标会话完整 sid（可查 state 下的 sessions.json）；includeBase 为 true 时一并返回目标会话的 base 全文（默认 false；base 用久了可能很大）。可选 limit（最多显示多少项，默认不限，超限保留最近）、maxChars（内容字符上限，默认 48000，超出保留最近）。目标会话有 base/meta 和 marker 才能读（停用会话也能读）；目标会话正在写日志时尾部残帧会被忽略。',
      parameters: {
        sid: { type: 'string', required: true, description: '目标会话的完整 sid（如 session-xxxxxxxx-...；可查 state 下 sessions.json 按标题）' },
        includeBase: { type: 'boolean', description: '可选：true = 同时返回目标会话的 base 全文；默认 false 只读 marker 之后的内容' },
        limit: { type: 'number', description: '可选：最多显示多少项（按最近优先保留）；默认 0 不限' },
        maxChars: { type: 'number', description: '可选：marker 之后内容的字符上限（默认 48000；超出保留最近的项，省略较早的项）' },
      },
      output: textOutput,
      isConcurrencySafe: () => true,
      execute: async (args) => {
        try {
          const c = currentConfig()
          const r = ctxInspect({ config: c, stateDir: c.stateDir || stateDir, sessionsRoot: c.sessionsRoot || '', sid: args && args.sid, includeBase: args && args.includeBase === true, limit: args && args.limit, maxChars: args && args.maxChars })
          return r.text
        } catch (e) {
          return 'ctx_inspect 失败：' + ((e && e.message) || e)
        }
      },
    }),
    defineTool({
      name: 'ctx_search',
      description: '查过去的原话（只读，不改任何文件）：在目标会话的 zstd 原始会话日志里按关键词搜索，取最近匹配的若干条、每条截短返回。和 ctx_inspect 互补（inspect 读 marker 之后的现场，ctx_search 读整份日志，含早已折进 base 的原文）；不建索引、不做向量/语义检索，纯字面匹配（大小写不敏感）。参数：terms 必填（关键词，空格分隔多个词时全部命中才算匹配）；sid 可选（默认当前会话，可传其它会话的完整 sid）；limit 默认 8 条（取最近的）；chars 每条截短字数默认 200（以命中词为中心截取）；includeTools 默认 false 只搜用户原话与 assistant 回复正文，true 时也搜工具调用参数与工具输出（报错原文在那里）。注意：做过 ctx_thin 的会话，marker 之前的旧日志已被清理，搜不到那段。',
      parameters: {
        terms: { type: 'string', required: true, description: '要查的关键词；空格分隔多个词时全部命中才算匹配（字面匹配，大小写不敏感，不是正则）' },
        sid: { type: 'string', description: '可选：目标会话完整 sid；不传 = 当前会话' },
        limit: { type: 'number', description: '可选：最多返回最近多少条匹配（默认 8）' },
        chars: { type: 'number', description: '可选：每条最多返回多少字（默认 200，以命中词为中心截取）' },
        includeTools: { type: 'boolean', description: '可选：true = 也搜工具调用参数与工具输出（带 [isError]）；默认 false 只搜用户原话与回复正文' },
      },
      output: textOutput,
      isConcurrencySafe: () => true,
      execute: async (args) => {
        try {
          const c = currentConfig()
          const r = ctxSearch({ config: c, stateDir: c.stateDir || stateDir, sessionsRoot: c.sessionsRoot || '', sid: (args && args.sid) || sid, terms: args && args.terms, limit: args && args.limit, chars: args && args.chars, includeTools: args && args.includeTools === true })
          return r.text
        } catch (e) {
          return 'ctx_search 失败：' + ((e && e.message) || e)
        }
      },
    }),
  ]
  const mountTools = (agent) => {
    try {
      const sid = (agent && agent.session && agent.session.id) || (agent && agent.id) || ''
      if (!sid || mountedAgents.has(agent)) return
      mountedAgents.add(agent)
      // 重复 apply（热重载）：先注销同一 agent 上旧实例挂的工具，避免 "already registered in this scope"
      const prev = agent[MOUNT_KEY]
      if (Array.isArray(prev)) {
        for (const d of prev) { try { if (typeof d === 'function') d() } catch {} }
      }
      const mine = []
      if (agent.ctx && agent.ctx.tools && typeof agent.ctx.tools.register === 'function') {
        for (const t of makeTools(sid)) {
          try {
            const d = agent.ctx.tools.register(t)
            if (typeof d === 'function') mine.push(d)
          } catch (e) {
            ctx.logger?.warn?.('[context-replace] 注册工具 ' + (t && t.name) + ' 失败: ' + ((e && e.message) || e))
          }
        }
      }
      agent[MOUNT_KEY] = mine
      disposers.push(() => {
        for (const d of mine) { try { if (typeof d === 'function') d() } catch {} }
        if (agent[MOUNT_KEY] === mine) delete agent[MOUNT_KEY]
      })
    } catch (e) {
      ctx.logger?.warn?.('[context-replace] 挂上下文处理工具失败: ' + ((e && e.message) || e))
    }
  }
  try {
    for (const a of (ctx.agents && typeof ctx.agents.list === 'function' ? ctx.agents.list() : []) || []) mountTools(a)
  } catch (e) {
    ctx.logger?.warn?.('[context-replace] 列 agent 失败: ' + ((e && e.message) || e))
  }
  try {
    ctx.on('agent/created', (payload) => { if (payload && payload.agent) mountTools(payload.agent) })
  } catch (e) {
    ctx.logger?.warn?.('[context-replace] 挂 agent/created 失败: ' + ((e && e.message) || e))
  }

  disposers.push(() => { mountedAgents.clear() })
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => {
        for (const d of disposers) { try { if (typeof d === 'function') d() } catch {} }
      }, 'context-replace: disposers')
    } catch {}
  }

  ctx.logger?.info?.('[context-replace] loaded config=' + configPath + ' stateDir=' + stateDir)
}
