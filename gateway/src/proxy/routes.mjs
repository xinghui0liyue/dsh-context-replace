// 上游路由：把入口路径映射到上游地址。
// - /r/<id>/...      → 路由表里的 upstream（插件同步 provider 的 baseURL 时登记进 state/routes.json；
//                       也可以在 config.gateway.routes 里手写，手写的优先）
// - /anthropic/...   → gateway.upstream（旧式入口，默认 https://api.deepseek.com/anthropic，剥掉 /anthropic 前缀）
// - 其它路径          → gateway.upstream 直接拼
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

// 由上游地址生成稳定、可读的路由 id（如 api-deepseek-com-1a2b3c4d）。同一个上游永远得到同一个 id。
export function routeIdFor(upstream) {
  const s = String(upstream || '')
  let host = ''
  try { host = new URL(s).host.toLowerCase() } catch {}
  const slug = host.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'upstream'
  const hash = crypto.createHash('sha1').update(s).digest('hex').slice(0, 8)
  return slug + '-' + hash
}

export function stateRoutesPath(stateDir) {
  return path.join(stateDir || '', 'routes.json')
}

export function readStateRoutes(stateDir) {
  try {
    const j = JSON.parse(fs.readFileSync(stateRoutesPath(stateDir), 'utf8'))
    return j && j.routes && typeof j.routes === 'object' ? j.routes : {}
  } catch { return {} }
}

export function writeStateRoutes(stateDir, routes) {
  try {
    fs.mkdirSync(stateDir, { recursive: true })
    const p = stateRoutesPath(stateDir)
    const tmp = p + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), routes: routes || {} }, null, 2), 'utf8')
    fs.renameSync(tmp, p)
  } catch {}
}

// 按请求路径找上游：返回 { target: URL } 或 { error: '…' }
export function resolveTarget(cfg, stateDir, url) {
  const routes = { ...readStateRoutes(stateDir), ...((cfg.gateway && cfg.gateway.routes) || {}) }
  const m = /^\/r\/([^/]+)(.*)$/.exec(url.pathname)
  if (m) {
    let id = m[1]
    try { id = decodeURIComponent(id) } catch {}
    const up = routes[id]
    if (typeof up !== 'string' || !up) return { error: 'unknown-route: ' + id }
    const rest = m[2] || ''
    try { return { target: new URL(up.replace(/\/+$/, '') + rest + (url.search || '')) } } catch (e) { return { error: 'bad-upstream: ' + ((e && e.message) || e) } }
  }
  const base = String((cfg.gateway && cfg.gateway.upstream) || '').replace(/\/+$/, '')
  const p = url.pathname.replace(/^\/anthropic(?=\/)/, '')
  try { return { target: new URL(base + p + (url.search || '')) } } catch (e) { return { error: 'bad-upstream: ' + ((e && e.message) || e) } }
}

// 需要钩子处理（Anthropic Messages 形状）的路径。
export function isMessagesPath(pathname) {
  return pathname === '/v1/messages' || pathname === '/anthropic/v1/messages' || /^\/r\/[^/]+\/v1\/messages$/.test(pathname)
}
