// dsh-request-gateway 自测：node test/run.mjs
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { loadConfig, mergeConfig, DEFAULTS } from '../src/config/index.mjs'
import { routeIdFor, resolveTarget, readStateRoutes, writeStateRoutes, isMessagesPath } from '../src/proxy/routes.mjs'
import { planBaseURL, syncRuntimeBaseURL } from '../src/proxy/endpoint.mjs'
import { createProxyHandler, parseUsageFromStream } from '../src/proxy/proxy.mjs'

const tests = []
function test(name, fn) { tests.push([name, fn]) }
function tmpDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- config ----------
test('config: defaults + merge + json comments', () => {
  const c = mergeConfig(DEFAULTS, { gateway: { port: 19000, routes: { a: 'http://x' } } })
  assert.equal(c.gateway.port, 19000)
  assert.equal(c.gateway.upstream, DEFAULTS.gateway.upstream)
  assert.equal(c.gateway.routes.a, 'http://x')
  assert.equal(c.hooks.processors.length, 0)
  assert.equal(c.hooks.rules, undefined)
  const dir = tmpDir('rg-cfg-')
  const p = path.join(dir, 'config.json')
  fs.writeFileSync(p, '{\n  // 注释\n  "gateway": { "port": 18888 } /* 块注释 */\n}\n', 'utf8')
  const cfg = loadConfig(p)
  assert.equal(cfg.gateway.port, 18888)
  assert.equal(cfg.configError, undefined)
  assert.equal(cfg.stateDir, path.join(dir, 'state'))
})

// ---------- routes ----------
test('routes: routeIdFor is deterministic and readable', () => {
  const id1 = routeIdFor('https://api.deepseek.com/anthropic')
  const id2 = routeIdFor('https://api.deepseek.com/anthropic')
  const id3 = routeIdFor('https://api.openai.com/v1')
  assert.equal(id1, id2)
  assert.notEqual(id1, id3)
  assert.ok(/^[a-z0-9-]+$/.test(id1), id1)
  assert.ok(id1.startsWith('api-deepseek-com-'), id1)
})

test('routes: resolveTarget maps /r/<id>, legacy /anthropic and plain paths', () => {
  const dir = tmpDir('rg-routes-')
  writeStateRoutes(dir, { 'r1': 'https://up.example.com/anthropic' })
  const cfg = { gateway: { upstream: 'https://api.deepseek.com/anthropic', routes: { 'hand': 'https://hand.example.com/v1' } }, stateDir: dir }
  const u = (p) => new URL('http://127.0.0.1:18900' + p)
  assert.equal(resolveTarget(cfg, dir, u('/r/r1/v1/messages')).target.href, 'https://up.example.com/anthropic/v1/messages')
  assert.equal(resolveTarget(cfg, dir, u('/r/hand/chat/completions')).target.href, 'https://hand.example.com/v1/chat/completions')
  assert.equal(resolveTarget(cfg, dir, u('/anthropic/v1/messages')).target.href, 'https://api.deepseek.com/anthropic/v1/messages')
  assert.equal(resolveTarget(cfg, dir, u('/v1/messages')).target.href, 'https://api.deepseek.com/anthropic/v1/messages')
  assert.ok(resolveTarget(cfg, dir, u('/r/nope/v1/messages')).error)
  assert.equal(readStateRoutes(dir).r1, 'https://up.example.com/anthropic')
})

test('routes: isMessagesPath covers routed and legacy anthropic paths', () => {
  assert.equal(isMessagesPath('/v1/messages'), true)
  assert.equal(isMessagesPath('/anthropic/v1/messages'), true)
  assert.equal(isMessagesPath('/r/abc-123/v1/messages'), true)
  assert.equal(isMessagesPath('/r/abc-123/chat/completions'), false)
  assert.equal(isMessagesPath('/r/abc-123/v1/other'), false)
})

// ---------- endpoint sync ----------
function fakeEntry(id, config) {
  return {
    options: { id, config },
    lastUpdate: null,
    update(o) { this.lastUpdate = o; this.options.config = o.config; return Promise.resolve() },
  }
}

test('endpoint: external baseURLs become /r/<id> routes; loopback only follows port', () => {
  const dir = tmpDir('rg-ep-')
  const stateDir = path.join(dir, 'state')
  const deepseek = fakeEntry('llm-deepseek', { baseURL: 'https://api.deepseek.com/anthropic', apiKey: 'k' })
  const piai = fakeEntry('llm-pi-ai', { providers: { tokens: { baseURL: 'https://api.tokens-anywhere.cn/v1' }, local: { baseURL: 'http://127.0.0.1:18900/anthropic' } } })
  const loader = { entries: () => [deepseek, piai] }
  const s = syncRuntimeBaseURL(loader, 19001, { stateDir })
  assert.equal(s.ok, true)
  assert.equal(s.failures.length, 0)
  assert.equal(s.results.length, 3)

  const dsId = routeIdFor('https://api.deepseek.com/anthropic')
  assert.equal(deepseek.options.config.baseURL, 'http://127.0.0.1:19001/r/' + dsId)
  assert.equal(piai.options.config.providers.local.baseURL, 'http://127.0.0.1:19001/anthropic')
  const tkId = routeIdFor('https://api.tokens-anywhere.cn/v1')
  assert.equal(piai.options.config.providers.tokens.baseURL, 'http://127.0.0.1:19001/r/' + tkId)

  const routes = readStateRoutes(stateDir)
  assert.equal(routes[dsId], 'https://api.deepseek.com/anthropic')
  assert.equal(routes[tkId], 'https://api.tokens-anywhere.cn/v1')

  // 再同步（同端口）：已是本机入口，不再改
  const s2 = syncRuntimeBaseURL(loader, 19001, { stateDir })
  assert.equal(s2.ok, true)
  assert.equal(s2.changed, false)

  // 换端口：回环入口跟新端口
  const s3 = syncRuntimeBaseURL(loader, 19002, { stateDir })
  assert.equal(s3.ok, true)
  assert.equal(deepseek.options.config.baseURL, 'http://127.0.0.1:19002/r/' + dsId)
  assert.equal(piai.options.config.providers.local.baseURL, 'http://127.0.0.1:19002/anthropic')
})

test('endpoint: no llm entries / bad baseURL', () => {
  const none = syncRuntimeBaseURL({ entries: () => [] }, 19001, {})
  assert.equal(none.ok, false)
  assert.equal(none.reason, 'no-entry')
  const bad = fakeEntry('llm-x', { baseURL: 'not a url' })
  const s = syncRuntimeBaseURL({ entries: () => [bad] }, 19001, {})
  assert.equal(s.ok, false)
  assert.equal(s.failures[0].reason, 'bad-baseurl')
  assert.equal(planBaseURL('not a url', 1).ok, false)
})

// ---------- usage parse ----------
test('parseUsageFromStream: anthropic json + sse', () => {
  const j = parseUsageFromStream(Buffer.from(JSON.stringify({ usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 } })), 'application/json')
  assert.equal(j.input, 15)
  assert.equal(j.output, 3)
  const sse = 'data: {"message":{"usage":{"input_tokens":7,"cache_creation_input_tokens":3,"output_tokens":2}}}\n\ndata: {"usage":{"output_tokens":9}}\n'
  const s = parseUsageFromStream(Buffer.from(sse), 'text/event-stream')
  assert.equal(s.input, 10)
  assert.equal(s.output, 9)
})

// ---------- proxy e2e ----------
test('proxy e2e: processor module rewrites request; /r/<id> route forwards to its upstream; usage -> onResponse', async () => {
  const dir = tmpDir('rg-gw-')
  const stateDir = path.join(dir, 'state'); fs.mkdirSync(stateDir, { recursive: true })
  const modPath = path.join(dir, 'hook.mjs')
  fs.writeFileSync(modPath, `
export function create({ config }) {
  return {
    onRequest({ body }) {
      body.messages.push({ role: 'user', content: config.inject || 'INJECTED' })
      return { changed: true, meta: { fromHook: config.name || 'h' } }
    },
    onResponse({ usage, meta }) {
      globalThis.__gwTest = globalThis.__gwTest || []
      globalThis.__gwTest.push({ usage, meta })
    },
  }
}
`, 'utf8')

  const seen = []
  const up = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      seen.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, usage: { input_tokens: 1200, cache_read_input_tokens: 300, output_tokens: 42 } }))
    })
  })
  await new Promise((r) => up.listen(0, '127.0.0.1', r))
  const upPort = up.address().port

  const cfg = {
    gateway: {
      port: 0,
      upstream: 'http://127.0.0.1:' + upPort + '/legacy',
      routes: { 'test-route': 'http://127.0.0.1:' + upPort + '/anthropic' },
    },
    stateDir,
    hooks: { processors: [{ id: 'test-hook', module: modPath, enabled: true, config: { inject: 'INJECTED-LINE', name: 'h1' } }] },
  }
  const cfgPath = path.join(dir, 'config.json')
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8')
  const server = http.createServer(createProxyHandler(cfgPath))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  globalThis.__gwTest = []
  const body = { model: 'deepseek-flash', messages: [{ role: 'user', content: 'hello' }] }
  const resp = await fetch('http://127.0.0.1:' + port + '/r/test-route/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-deepseek-harness-session-id': 's-test-1' },
    body: JSON.stringify(body),
  })
  assert.equal(resp.status, 200)
  const j = await resp.json()
  assert.equal(j.usage.input_tokens, 1200)

  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, '/anthropic/v1/messages')
  assert.equal(seen[0].body.messages.length, 2)
  assert.equal(seen[0].body.messages[1].content, 'INJECTED-LINE')

  await sleep(200)
  assert.equal(globalThis.__gwTest.length, 1)
  assert.equal(globalThis.__gwTest[0].usage.input, 1500)
  assert.equal(globalThis.__gwTest[0].meta.fromHook, 'h1')

  // 旧式 /anthropic 入口 → gateway.upstream（剥 /anthropic 前缀）
  const r2 = await fetch('http://127.0.0.1:' + port + '/anthropic/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal(r2.status, 200)
  assert.equal(seen[1].url, '/legacy/v1/messages')

  // 未知路由 → 502
  const r3 = await fetch('http://127.0.0.1:' + port + '/r/unknown-xyz/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal(r3.status, 502)
  const e3 = await r3.json()
  assert.equal(e3.error.type, 'gateway_route_error')

  await new Promise((r) => server.close(r))
  await new Promise((r) => up.close(r))
})

// ---------- run ----------
let pass = 0, fail = 0
for (const [name, fn] of tests) {
  try { await fn(); pass++; console.log('PASS ' + name) }
  catch (e) { fail++; console.log('FAIL ' + name + ' -> ' + ((e && e.stack) || e)) }
}
console.log('\n' + pass + '/' + tests.length + ' pass')
process.exit(fail ? 1 : 0)
