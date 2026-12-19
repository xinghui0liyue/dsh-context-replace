// 端口动态切换后，把 DSH 里 llm provider 的运行时 baseURL 跟到实际代理端口。
//
// 依据（DSH 0.3.0-rc.2 源码，app.asar 内 @deepseek-ai/dsh-llm-deepseek-api-key 与 cordis-plugin-loader）：
// - llm-deepseek 的 baseURL 是 volatile 字段，adapter 每次请求都通过 plainOptions(config) 现读它的当前值；
// - 条目 entry.update({ config }) 在“除 volatile 外没变”时只走 _commitVolatile()：更新 volatile 引用并发出
//   loader/volatile-update，不重载插件；
// - 这里只改运行期（不调用会写 cordis.patch.yml 的 loader.update），重启后 DSH 按配置端口重新分配，
//   插件启动时再同步一次。
// - 多 provider（2026-12-19）：配置 proxy.providerLoadMode（默认 llm-deepseek）选加载方式；proxy.providerFallback
//   为 true 时，配置的链路失败/找不到就依次尝试其它 llm-* 插件条目；只改 config 里指向本机回环的 baseURL
//   （含嵌套 providers 里的 baseURL），外部地址不动。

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

export function findLlmDeepSeekEntry(loader) {
  if (!loader || typeof loader.entries !== 'function') return null
  const list = entryList(loader)
  return list.find((e) => e.options.id === 'llm-deepseek')
    || list.find((e) => e.options.name === '@deepseek-ai/dsh-llm-deepseek-api-key')
    || list.find((e) => typeof e.options.name === 'string' && e.options.name.includes('dsh-llm-deepseek-api-key'))
    || null
}

// 只把指向本机回环的 baseURL 换端口（保留原 pathname，如 /anthropic）；外部地址不动。
export function runtimeBaseURLFor(currentURL, port) {
  const p = Number(port)
  if (!Number.isInteger(p) || p <= 0) return { ok: false, reason: 'bad-port' }
  let u
  try { u = new URL(String(currentURL || '')) } catch { return { ok: false, reason: 'bad-baseurl' } }
  if (!(u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return { ok: false, reason: 'external-baseurl' }
  const samePort = Number(u.port || (u.protocol === 'https:' ? 443 : 80)) === p
  const url = 'http://127.0.0.1:' + p + (u.pathname === '/' ? '' : u.pathname)
  return { ok: true, changed: !samePort, url }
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

function tryEntry(entry, port) {
  const id = nameOf(entry)
  const cfg = entry.options.config || {}
  const paths = baseURLPaths(cfg)
  if (!paths.length) return { ok: false, reason: 'no-baseurl', entryId: id }
  let changed = false
  let newCfg = null
  const urls = []
  const oldURLs = []
  const failures = []
  for (const pth of paths) {
    const oldURL = String(getAt(cfg, pth) || '')
    const r = runtimeBaseURLFor(oldURL, port)
    if (!r.ok) { failures.push({ oldURL, reason: r.reason }); continue }
    oldURLs.push(oldURL); urls.push(r.url)
    if (r.changed) {
      changed = true
      if (!newCfg) newCfg = JSON.parse(JSON.stringify(cfg))
      setAt(newCfg, pth, r.url)
    }
  }
  if (!urls.length) return { ok: false, reason: (failures[0] && failures[0].reason) || 'no-baseurl', oldURL: failures[0] ? failures[0].oldURL : '', entryId: id }
  if (!changed) return { ok: true, changed: false, url: urls[0], urls, oldURL: oldURLs[0], entryId: id }
  if (typeof entry.update !== 'function') return { ok: false, reason: 'no-update', oldURL: oldURLs[0], entryId: id }
  try {
    const p = entry.update({ config: newCfg })
    if (p && typeof p.catch === 'function') p.catch(() => {})
  } catch (e) {
    return { ok: false, reason: 'update-error', message: String((e && e.message) || e), oldURL: oldURLs[0], entryId: id }
  }
  return { ok: true, changed: true, url: urls[0], urls, oldURL: oldURLs[0], entryId: id }
}

function primaryCandidates(loader, mode) {
  const list = entryList(loader)
  if (mode === 'llm-deepseek' || mode === 'deepseek') {
    const e = findLlmDeepSeekEntry(loader)
    return e ? [e] : []
  }
  if (mode === 'auto') return list.filter(isLlmEntry)
  const exact = list.find((e) => String(e.options.id || '') === mode || String(e.options.name || '') === mode)
  if (exact) return [exact]
  return list.filter((e) => String(e.options.name || '').includes(mode) || String(e.options.id || '').includes(mode))
}

// opts.mode：加载方式，默认 llm-deepseek；可以是 llm-deepseek / auto / 具体 entry id 或包名（如 llm-pi-ai）。
// opts.fallback：配置的链路失败时，是否尝试其它 llm-* 条目（默认 false）。
export function syncRuntimeBaseURL(loader, port, opts = {}) {
  const mode = String((opts && opts.mode) || 'llm-deepseek')
  const fallback = !!(opts && opts.fallback)
  const list = entryList(loader)
  const tried = []
  const tryList = (entries, isFallback) => {
    for (const e of entries) {
      const r = tryEntry(e, port)
      r.fallbackUsed = isFallback
      tried.push({ entryId: r.entryId, ok: r.ok, reason: r.ok ? '' : (r.reason || ''), fallback: isFallback })
      if (r.ok) return r
    }
    return null
  }
  const primary = primaryCandidates(loader, mode)
  let res = tryList(primary, false)
  if (res) { res.mode = mode; res.tried = tried; return res }
  if (fallback) {
    const used = new Set(primary)
    const others = list.filter((e) => isLlmEntry(e) && !used.has(e))
    res = tryList(others, true)
    if (res) { res.mode = mode; res.fallbackUsed = true; res.tried = tried; return res }
  }
  if (!tried.length) return { ok: false, reason: primary.length ? 'no-baseurl' : 'no-entry', mode, tried }
  return { ok: false, reason: tried[tried.length - 1].reason || 'sync-failed', mode, tried }
}
