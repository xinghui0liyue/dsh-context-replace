import fs from 'node:fs'
import path from 'node:path'

export const DEFAULTS = {
  proxy: { enabled: true, port: 18900, upstream: 'https://api.deepseek.com/anthropic' },
  replace: { enabled: true },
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
  if (over && typeof over.enabled === 'boolean' && !(over.replace && typeof over.replace.enabled === 'boolean')) {
    out.replace.enabled = over.enabled
  }
  return out
}

export function loadConfig(configPath) {
  let over = {}
  try { over = JSON.parse(fs.readFileSync(configPath, 'utf8')) } catch { over = {} }
  const cfg = mergeConfig(DEFAULTS, over)
  if (!cfg.stateDir) cfg.stateDir = path.join(path.dirname(configPath), 'state')
  if (!cfg.sessionsRoot && process.env.DSH_HOME) cfg.sessionsRoot = path.join(process.env.DSH_HOME, 'sessions')
  return cfg
}
