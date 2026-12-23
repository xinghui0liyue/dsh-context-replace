import fs from 'node:fs'
import path from 'node:path'

// 网关配置：$DSH_HOME/request-gateway/config.json（UTF-8；支持 // 与 /* */ 注释，BOM 可忽略）
// 只写要改的字段即可，缺的字段用内置默认值。改完热读（下一轮请求生效），只有 gateway.enabled 改了要重启 DSH。
export const DEFAULTS = {
  gateway: {
    enabled: true,
    port: 18900,
    upstream: 'https://api.deepseek.com/anthropic',
    routes: {},
    syncProviders: true,
  },
  stateDir: '',
  watchdog: { enabled: true, intervalMs: 3000, failThreshold: 2 },
  hooks: {
    // 处理器型钩子（有状态，node 模块）；网关自身不带业务处理器，由别的插件提供（如 dsh-context-replace）
    processors: [],
  },
}

export function mergeConfig(base, over) {
  const out = { ...base, ...(over || {}) }
  const og = (over && over.gateway) || {}
  out.gateway = { ...base.gateway, ...og, routes: { ...(base.gateway.routes || {}), ...(og.routes || {}) } }
  out.watchdog = { ...(base.watchdog || {}), ...((over && over.watchdog) || {}) }
  const oh = (over && over.hooks) || {}
  out.hooks = {
    processors: Array.isArray(oh.processors) ? oh.processors : ((base.hooks && base.hooks.processors) || []),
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
  if (configError) cfg.configError = configError
  return cfg
}
