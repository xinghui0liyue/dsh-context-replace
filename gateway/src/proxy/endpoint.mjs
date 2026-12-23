// 把 DSH 里 llm provider 的运行时 baseURL 指到本网关，并按各 provider 原本的上游登记路由。
//
// 依据（DSH 0.3.0-rc.2 源码，app.asar 内 @deepseek-ai/dsh-llm-deepseek-api-key 与 cordis-plugin-loader）：
// - llm-deepseek 的 baseURL 是 volatile 字段，adapter 每次请求都通过 plainOptions(config) 现读它的当前值；
// - 条目 entry.update({ config }) 在“除 volatile 外没变”时只走 _commitVolatile()：更新 volatile 引用并发出
//   loader/volatile-update，不重载插件；这里只改运行期（不写 cordis.patch.yml），重启后插件启动时再同步一次。
// - 多上游（2026-12-23）：不再写死一个上游。扫所有 llm-* 条目里的 baseURL：
//     外部地址（如 https://api.deepseek.com/anthropic）→ 登记为路由 /r/<id>（写 state/routes.json），
//       该 provider 的运行时 baseURL 改成 http://127.0.0.1:<port>/r/<id>；上游由 DSH 自己的配置决定。
//     本机回环地址（旧式入口，如 http://127.0.0.1:18900/anthropic）→ 只把端口跟到实际端口，保留 pathname。
import { routeIdFor, writeStateRoutes } from './routes.mjs'

function entryList(loader) {
  if (!loader || typeof loader.entries !== 'function') return []
  let list = []
  try { list = [...loader.entries()] } catch { return [] }
  return list.filter((e) => e && e.options && typeof e.options === 'object')
}

function nameOf(e) { return String((e.options && (e.options.id || e.options.name)) || '?') }

function isLlmEntry(e) {
  const id = String((e.options && e.options.id) || '')
  const name = String((e.options && e.options.name) || '')
  return /^llm-/i.test(id) || /dsh-llm/i.test(name) || /dsh-llm/i.test(id)
}

// 找出 config 里所有叫 baseURL 的字符串字段路径（支持嵌套 providers 对象/数组，如 pi-ai 的 providers.<id>.baseURL）。
function baseURLPaths(obj, prefix = [], out = [], depth = 0) {
  if (depth > 6 || obj === null || typeof obj !== 'object') return out
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => baseURLPaths(v, prefix.concat(i), out, depth + 1))
    return out
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'baseURL' && typeof v === 'string') out.push(prefix.concat(k))
    else if (v && typeof v === 'object') baseURLPaths(v, prefix.concat(k), out, depth + 1)
  }
  return out
}
function getAt(obj, pth) { let cur = obj; for (const k of pth) cur = cur[k]; return cur }
function setAt(obj, pth, val) { let cur = obj; for (let i = 0; i < pth.length - 1; i++) cur = cur[pth[i]]; cur[pth[pth.length - 1]] = val }

// 规划一条 baseURL 的新值：返回 { ok, changed, url, routeId?, upstream? } 或 { ok:false, reason }
export function planBaseURL(urlStr, port, routesSink) {
  const p = Number(port)
  if (!Number.isInteger(p) || p <= 0) return { ok: false, reason: 'bad-port' }
  let u
  try { u = new URL(String(urlStr || '')) } catch { return { ok: false, reason: 'bad-baseurl' } }
  const loop = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
  if (loop) {
    const pathname = u.pathname === '/' ? '' : u.pathname
    const url = 'http://127.0.0.1:' + p + pathname
    return { ok: true, changed: String(urlStr).replace(/\/+$/, '') !== url, url, routeId: '' }
  }
  const upstream = u.href.replace(/\/+$/, '')
  const id = routeIdFor(upstream)
  if (routesSink) routesSink[id] = upstream
  return { ok: true, changed: true, url: 'http://127.0.0.1:' + p + '/r/' + id, routeId: id, upstream }
}

// 扫描所有 llm-* 条目并同步。opts: { stateDir, routes? }（routes 传给网关的静态路由，这里不用，留接口）
// 返回 { ok, changed, results: [{entryId, field, from, to, routeId, upstream}], failures: [...], routes }
export function syncRuntimeBaseURL(loader, port, opts = {}) {
  const stateDir = String((opts && opts.stateDir) || '')
  const list = entryList(loader).filter(isLlmEntry)
  const results = []
  const failures = []
  const routes = {}
  if (!list.length) return { ok: false, reason: 'no-entry', results, failures, routes }
  let changed = false
  for (const entry of list) {
    const id = nameOf(entry)
    const conf = entry.options.config || {}
    const paths = baseURLPaths(conf)
    if (!paths.length) continue
    let newCfg = null
    for (const pth of paths) {
      const field = pth.join('.')
      const oldURL = String(getAt(conf, pth) || '')
      const r = planBaseURL(oldURL, port, routes)
      if (!r.ok) { failures.push({ entryId: id, field, from: oldURL, reason: r.reason }); continue }
      if (r.changed) {
        changed = true
        if (!newCfg) newCfg = JSON.parse(JSON.stringify(conf))
        setAt(newCfg, pth, r.url)
      }
      results.push({ entryId: id, field, from: oldURL, to: r.url, routeId: r.routeId || '', upstream: r.upstream || '' })
    }
    if (newCfg) {
      if (typeof entry.update !== 'function') {
        failures.push({ entryId: id, field: '(update)', reason: 'no-update' })
        continue
      }
      try {
        const p = entry.update({ config: newCfg })
        if (p && typeof p.catch === 'function') p.catch(() => {})
      } catch (e) {
        failures.push({ entryId: id, field: '(update)', reason: 'update-error', message: String((e && e.message) || e) })
      }
    }
  }
  if (stateDir && Object.keys(routes).length) writeStateRoutes(stateDir, routes)
  if (!results.length) return { ok: false, reason: (failures[0] && failures[0].reason) || 'no-baseurl', results, failures, routes }
  return { ok: true, changed, results, failures, routes }
}
