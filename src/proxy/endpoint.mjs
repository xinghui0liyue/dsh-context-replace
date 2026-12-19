// 端口动态切换后，把 DSH 里 llm-deepseek 的运行时 baseURL 跟到实际代理端口。
//
// 依据（DSH 0.3.0-rc.2 源码，app.asar 内 @deepseek-ai/dsh-llm-deepseek-api-key 与 cordis-plugin-loader）：
// - llm-deepseek 的 baseURL 是 volatile 字段，adapter 每次请求都通过 plainOptions(config) 现读它的当前值；
// - 条目 entry.update({ config }) 在“除 volatile 外没变”时只走 _commitVolatile()：更新 volatile 引用并发出
//   loader/volatile-update，不重载插件；
// - 这里只改运行期（不调用会写 cordis.patch.yml 的 loader.update），重启后 DSH 按配置端口重新分配，
//   插件启动时再同步一次。

export function findLlmDeepSeekEntry(loader) {
  if (!loader || typeof loader.entries !== 'function') return null
  let list = []
  try { list = [...loader.entries()] } catch { return null }
  const ok = (e) => e && e.options && typeof e.options === 'object'
  return list.find((e) => ok(e) && e.options.id === 'llm-deepseek')
    || list.find((e) => ok(e) && e.options.name === '@deepseek-ai/dsh-llm-deepseek-api-key')
    || list.find((e) => ok(e) && typeof e.options.name === 'string' && e.options.name.includes('dsh-llm-deepseek-api-key'))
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

export function syncRuntimeBaseURL(loader, port) {
  const entry = findLlmDeepSeekEntry(loader)
  if (!entry) return { ok: false, reason: 'no-entry' }
  const cfg = entry.options.config || {}
  const oldURL = String(cfg.baseURL || '')
  const r = runtimeBaseURLFor(oldURL, port)
  if (!r.ok) return { ok: false, reason: r.reason, oldURL, entryId: entry.options.id }
  if (!r.changed) return { ok: true, changed: false, url: r.url, oldURL, entryId: entry.options.id }
  if (typeof entry.update !== 'function') return { ok: false, reason: 'no-update', oldURL, entryId: entry.options.id }
  try {
    const p = entry.update({ config: { ...cfg, baseURL: r.url } })
    if (p && typeof p.catch === 'function') p.catch(() => {})
  } catch (e) {
    return { ok: false, reason: 'update-error', message: String((e && e.message) || e), oldURL, entryId: entry.options.id }
  }
  return { ok: true, changed: true, url: r.url, oldURL, entryId: entry.options.id }
}
