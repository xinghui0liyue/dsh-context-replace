import fs from 'node:fs'
import path from 'node:path'

export const DEFAULTS = {
  proxy: { enabled: true, port: 18900, upstream: 'https://api.deepseek.com/anthropic', providerLoadMode: 'llm-deepseek', providerFallback: false },
  replace: { enabled: true, passThroughOnError: false },
  autoBackup: true,
  autoBackupKeep: 3,
  autoThin: { enabled: true, minBytes: 1048576, sids: [] },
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
  sessionsRoot: '',
  stateDir: '',
  watchdog: { enabled: true, intervalMs: 3000, failThreshold: 2 },
}

export function mergeConfig(base, over) {
  const out = { ...base, ...(over || {}) }
  out.proxy = { ...base.proxy, ...((over && over.proxy) || {}) }
  out.replace = { ...base.replace, ...((over && over.replace) || {}) }
  out.watchdog = { ...(base.watchdog || {}), ...((over && over.watchdog) || {}) }
  out.autoThin = { ...(base.autoThin || {}), ...((over && over.autoThin) || {}) }
  if (over && typeof over.enabled === 'boolean' && !(over.replace && typeof over.replace.enabled === 'boolean')) {
    out.replace.enabled = over.enabled
  }
  return out
}

export function loadConfig(configPath) {
  let over = {}
  let configError = ''
  try {
    const raw = fs.readFileSync(configPath, 'utf8')
    try {
      over = JSON.parse(raw)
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
