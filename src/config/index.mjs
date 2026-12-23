import fs from 'node:fs'
import path from 'node:path'

export const DEFAULTS = {
  proxy: { enabled: true, port: 18900, upstream: 'https://api.deepseek.com/anthropic', providerLoadMode: 'llm-deepseek', providerFallback: false },
  gateway: { enabled: false },
  replace: { enabled: true, passThroughOnError: false },
  autoBackup: true,
  autoBackupKeep: 3,
  baseDir: '',
  filenameWithSessionName: true,
  extendMatch: false,
  tokenMonitor: true,
  nudge: true,
  rulesFile: '',
  rulesApplyMode: 'inject',
  processRule: 'neutral',
  globalSettingsFiles: ['$DSH_HOME/AGENTS.md'],
  nudgeGrowthThreshold: 50000,
  nudgeCooldownMin: 30,
  nudgeText: '',
  nudgeTextNoBase: '',
  processExtra: { command: '', args: [], timeoutMs: 3000 },
  sessionsRoot: '',
  stateDir: '',
  watchdog: { enabled: true, intervalMs: 3000, failThreshold: 2 },
}

export function mergeConfig(base, over) {
  const out = { ...base, ...(over || {}) }
  out.proxy = { ...base.proxy, ...((over && over.proxy) || {}) }
  out.gateway = { ...(base.gateway || {}), ...((over && over.gateway) || {}) }
  out.replace = { ...base.replace, ...((over && over.replace) || {}) }
  out.watchdog = { ...(base.watchdog || {}), ...((over && over.watchdog) || {}) }
  out.processExtra = { ...(base.processExtra || {}), ...((over && over.processExtra) || {}) }
  if (over && typeof over.enabled === 'boolean' && !(over.replace && typeof over.replace.enabled === 'boolean')) {
    out.replace.enabled = over.enabled
  }
  return out
}

// 剥掉 JSON 里的注释（// 行注释、/* */ 块注释）：字符串里的 // 和 /* 不受影响
export function stripJsonComments(text) {
  let out = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const n = text[i + 1]
    if (inStr) {
      out += c
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') { inStr = true; out += c; continue }
    if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (c === '/' && n === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    out += c
  }
  return out
}

export function loadConfig(configPath) {
  let over = {}
  let configError = ''
  try {
    const raw = fs.readFileSync(configPath, 'utf8')
    try {
      over = JSON.parse(stripJsonComments(raw.replace(/^\uFEFF/, '')))
      if (!over || typeof over !== 'object' || Array.isArray(over)) { over = {}; configError = '配置文件解析失败（' + configPath + '）：顶层不是 JSON 对象；已回退默认值' }
    } catch (e) {
      over = {}
      configError = '配置文件解析失败（' + configPath + '）：' + ((e && e.message) || e) + '；已回退默认值'
    }
  } catch (e) {
    over = {}
    if (e && e.code !== 'ENOENT') configError = '配置文件读取失败（' + configPath + '）：' + ((e && e.message) || e) + '；已回退默认值'
  }
  const cfg = mergeConfig(DEFAULTS, over)
  if (!cfg.stateDir) cfg.stateDir = path.join(path.dirname(configPath), 'state')
  if (!cfg.sessionsRoot && process.env.DSH_HOME) cfg.sessionsRoot = path.join(process.env.DSH_HOME, 'sessions')
  if (configError) cfg.configError = configError
  return cfg
}
