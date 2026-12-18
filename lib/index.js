import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { loadConfig } from '../src/config/index.mjs'
import { ensureProxy } from '../src/proxy/loader.mjs'
import { ctxInit, ctxIncr, ctxCheck, ctxProcess } from '../src/context/process.mjs'
import { resolveFiles } from '../src/replace/files.mjs'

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
    try {
      const nodePath = findNode()
      const r = await ensureProxy({ configPath, nodePath: nodePath || undefined, forceRestart: true, waitMs: 15000 })
      if (r.ok) {
        ctx.logger?.info?.('[context-replace] proxy ready port=' + r.port + ' pid=' + r.pid + ' node=' + (nodePath || process.execPath) + ' killed=' + JSON.stringify(r.killed || null))
        if (Number(r.port) !== Number(cfg.proxy.port)) {
          ctx.logger?.warn?.('[context-replace] 代理端口 ' + r.port + ' 与配置 ' + cfg.proxy.port + ' 不一致：DSH 的 baseURL 固定指向配置端口，请释放该端口')
        }
        if (!cfg.watchdog || cfg.watchdog.enabled !== false) {
          try {
            const wd = spawn(nodePath || process.execPath, [WATCHDOG_ENTRY, '--config', configPath, '--parent', String(process.pid)], {
              detached: true, windowsHide: true, stdio: 'ignore', env: process.env,
            })
            wd.unref()
            ctx.logger?.info?.('[context-replace] watchdog started pid=' + (wd.pid || '?'))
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

  // 按 agent 注册上下文处理工具（ctx_process / ctx_init / ctx_incr / ctx_check，
  // 同 dsh-memory-cut / dsh-memory-planner 的做法：agent.ctx.tools.register，闭包固定该 agent 的会话 id）。
  // 不再对外提供 ctx_marker：新旧 marker 由 ctx_process 一起返回。
  const mountedAgents = new Set()
  const currentConfig = () => { try { return loadConfig(configPath) } catch { return cfg } }
  const fmtProcessInfo = (r) => {
    const modeLabel = r.mode === 'incr' ? '（增量）' : r.mode === 'first' ? '（初次全量）' : ''
    const lines = ['mode: ' + r.mode + modeLabel]
    lines.push('oldMarker: ' + (r.oldMarker || '（无）'))
    lines.push('newMarker: ' + (r.newMarker || '（暂无）'))
    if (r.basePath) lines.push('basePath: ' + r.basePath)
    if (r.metaPath) lines.push('metaPath: ' + r.metaPath)
    lines.push('baseBytes: ' + (r.baseBytes || 0))
    if (r.hint) lines.push('说明: ' + r.hint)
    lines.push('rules:')
    lines.push(r.rules || '')
    return lines.join('\n')
  }
  const textOutput = { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] }
  const makeCommitTool = (sid, kind) => defineTool({
    name: kind === 'init' ? 'ctx_init' : 'ctx_incr',
    description: kind === 'init'
      ? '初次全量写入 base 与 meta（还没有 base 时用）：提交 marker 和完整 base 文本（或先写进 basePath 再只传 marker）'
      : '增量写入 base 与 meta：提交新 marker 和完整 base 文本（或先编辑好 basePath 的文件再只传 marker），成功后自动校验并重置提醒状态与 token 基线',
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
        return '已写入：' + JSON.stringify({ ok: r.ok, basePath: r.basePath, metaPath: r.metaPath, bytes: r.bytes, marker: r.marker, renamed: r.renamed })
      } catch (e) {
        return '写入失败：' + ((e && e.message) || e)
      }
    },
  })
  const makeTools = (sid) => [
    defineTool({
      name: 'ctx_process',
      description: '主动增量/全量处理上下文前先调它：返回 mode（first 初次全量 / incr 增量 / closed 已停用）、oldMarker、newMarker、basePath、metaPath 和本次应遵守的处理规则（含怎么做）。不用再自己找 marker 或读 meta',
      parameters: {},
      output: textOutput,
      isConcurrencySafe: () => true,
      execute: async () => {
        const c = currentConfig()
        return fmtProcessInfo(ctxProcess({ config: c, stateDir: c.stateDir || stateDir, sid }))
      },
    }),
    makeCommitTool(sid, 'init'),
    makeCommitTool(sid, 'incr'),
    defineTool({
      name: 'ctx_check',
      description: '校验当前会话的 base 与 meta（BOM、字段、marker 长度、baseBytes、结构字样残留）',
      parameters: {},
      output: textOutput,
      isConcurrencySafe: () => true,
      execute: async () => {
        const c = currentConfig()
        return JSON.stringify(ctxCheck({ config: c, stateDir: c.stateDir || stateDir, sid }))
      },
    }),
  ]
  const mountTools = (agent) => {
    try {
      const sid = (agent && agent.session && agent.session.id) || (agent && agent.id) || ''
      if (!sid || mountedAgents.has(agent)) return
      mountedAgents.add(agent)
      if (agent.ctx && agent.ctx.tools && typeof agent.ctx.tools.register === 'function') {
        for (const t of makeTools(sid)) agent.ctx.tools.register(t)
      }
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

  ctx.logger?.info?.('[context-replace] loaded config=' + configPath + ' stateDir=' + stateDir)
}
