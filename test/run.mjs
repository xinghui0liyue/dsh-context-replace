import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseSession } from '../src/replace/session.mjs'
import { replaceMessages, loadGlobalSettingsText, findMarkerHit } from '../src/replace/replace.mjs'
import { tagMessages, injectTag, loadTagState, saveTagState, newestTag } from '../src/replace/tags.mjs'
import { resolveFiles, sanitizeTitle, baseFilename, metaFilename } from '../src/replace/files.mjs'
import { readTokens, recordUsage, growthOf, resetTokenBaseline, syncTokenMonitorSwitch } from '../src/reminder/monitor.mjs'
import { decideNudge, markNudged } from '../src/reminder/notify.mjs'
import { getRulesText } from '../src/context/rules.mjs'
import { ctxInit, ctxIncr, ctxCheck, ctxStatus, ctxProcess } from '../src/context/process.mjs'
import { startProxy, healthCheck, INSTANCE } from '../src/proxy/proxy.mjs'
import { parentAlive } from '../src/proxy/watchdog.mjs'

let passed = 0
function ok(name, cond) { assert.ok(cond, name); passed++; console.log('ok', passed, name) }
function eq(name, a, b) { assert.deepEqual(a, b, name); passed++; console.log('ok', passed, name) }

// 1. session
eq('session: 头解析', parseSession({ 'x-deepseek-harness-session-id': 'session-abc', 'x-deepseek-harness-compact': '1' }), { sid: 'session-abc', isCompact: true })
eq('session: 无头', parseSession({}), { sid: '', isCompact: false })

// 2. replace
const gsText = '<system-reminder>\nThe following workspace instructions may be relevant to your work.\n\nInstructions from: $DSH_HOME/AGENTS.md\n\n全局设置测试内容\n</system-reminder>'
const marker = 'type="text" time="2026-12-18 12:00:00">m1</acp>'
const msgs = [
  { role: 'user', content: '早期用户消息' },
  { role: 'assistant', content: '早期回复' },
  { role: 'user', content: marker + ' 这条带 marker' },
  { role: 'assistant', content: '后续回复' },
]
const base = '## base\n\n这是整理好的 base 内容，足够长一点用于自检的前四十个字应该在这里。'
let r = replaceMessages({ messages: msgs, marker, base, globalSettings: gsText })
ok('replace: 替换成功', r.changed === true)
ok('replace: 开头一条消息放全局设置+base', r.messages[0].role === 'user' && r.messages[0].content[0].text === gsText && r.messages[0].content[1].text === base)
ok('replace: marker 及之后保留', r.messages[1].content.includes('m1') && r.messages[2].content === '后续回复')
ok('replace: 长度正确', r.messages.length === 3)
r = replaceMessages({ messages: msgs, marker: '不存在的 marker 字符串 xxxxxxxxx', base, globalSettings: gsText })
ok('replace: anchor-not-found', r.changed === false && r.reason === 'anchor-not-found')
r = replaceMessages({ messages: msgs, marker, base })
ok('replace: 无全局设置只放 base', r.changed === true && r.messages[0].content.length === 1 && r.messages[0].content[0].text === base)
r = replaceMessages({ messages: [{ role: 'user', content: 'marker-text-1234567890 abc' }], marker: 'marker-text-1234567890 abc', base })
ok('replace: marker 在开头消息也能替换', r.changed === true && r.messages[0].content[0].text === base && r.messages[1].content.includes('marker-text'))
const tr = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'marker-text-1234567890 abc' }] }
r = replaceMessages({ messages: [tr, { role: 'user', content: 'marker-text-1234567890 abc' }], marker: 'marker-text-1234567890 abc', base })
ok('replace: tool_result 消息跳过', r.changed === true && r.hitIndex === 1)
const orphan = [{ role: 'user', content: 'marker-text-1234567890 abc' }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't9', content: 'x' }] }]
r = replaceMessages({ messages: orphan, marker: 'marker-text-1234567890 abc', base })
ok('replace: 孤儿 tool_result 补 tool_use', r.changed === true && JSON.stringify(r.messages).includes('context_replace_placeholder') && JSON.stringify(r.messages).includes('"id":"t9"'))
const gsTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-gs-'))
const gsFile = path.join(gsTmp, 'AGENTS.md')
fs.writeFileSync(gsFile, '# 全局规则\n\n- 测试行一\n')
const gsLoaded = loadGlobalSettingsText({ globalSettingsFiles: [gsFile] })
ok('replace: 读全局设置文件并包装', gsLoaded.errors.length === 0 && gsLoaded.text.includes('Instructions from: ' + gsFile) && gsLoaded.text.includes('- 测试行一') && gsLoaded.text.startsWith('<system-reminder>'))
const gsMulti = loadGlobalSettingsText({ globalSettingsFiles: [gsFile, path.join(gsTmp, 'missing.md')] })
ok('replace: 多文件缺一个记错误但其余照用', gsMulti.text.includes('- 测试行一') && gsMulti.errors.length === 1)

// 3. files
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-'))
const stateDir = path.join(tmp, 'state')
fs.mkdirSync(stateDir, { recursive: true })
const wd = path.join(tmp, 'wd')
fs.mkdirSync(wd, { recursive: true })
const cfg = { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: '' }
fs.writeFileSync(path.join(stateDir, 'sessions.json'), JSON.stringify({ 'session-abc': { title: '测试: A/B', cwd: wd }, 'session-notitle': { cwd: wd } }))
let f = resolveFiles({ config: cfg, stateDir, sid: 'session-abc' })
ok('files: 初次全量', f.isFirst === true && f.exists === false)
eq('files: 清理标题非法字符', sanitizeTitle('测试: A/B ?'), '测试_ A_B _')
eq('files: 规范文件名', f.canonical, '测试_ A_B_session-abc.md')
f = resolveFiles({ config: cfg, stateDir, sid: 'session-notitle' })
ok('files: 无标题回退 sid 名', f.canonical === 'session-notitle.md' && f.titleReason === 'title-empty')

// 4. ctx_init / ctx_incr / ctx_check
const base1 = '## base v1\n\n第一版整理内容。用户原话和回复正文一个字不改，这里是测试用的 base 文本内容。'
const marker1 = 'type="text" time="2026-12-18 12:00:01">m111</acp>'
const res1 = ctxInit({ config: cfg, stateDir, sid: 'session-abc', baseText: base1, marker: marker1 })
ok('ctx_init: 落盘', res1.ok === true && res1.basePath.endsWith('测试_ A_B_session-abc.md') && res1.bytes === Buffer.byteLength(base1))
let chk = ctxCheck({ config: cfg, stateDir, sid: 'session-abc' })
ok('ctx_check: PASS', chk.ok === true && chk.problems.length === 0)
const base2 = base1 + '\n\n## 新增一段\n\n第二版追加的内容，保持第一版不动。'
const marker2 = 'type="text" time="2026-12-18 12:05:00">m222</acp>'
const res2 = ctxIncr({ config: cfg, stateDir, sid: 'session-abc', baseText: base2, marker: marker2 })
ok('ctx_incr: 增量落盘', res2.ok === true && res2.bytes === Buffer.byteLength(base2))
chk = ctxCheck({ config: cfg, stateDir, sid: 'session-abc' })
ok('ctx_check: 增量后 PASS', chk.ok === true)
assert.throws(() => ctxIncr({ config: cfg, stateDir, sid: 'session-abc', baseText: base2, marker: marker2 }), /新 marker/)
passed++; console.log('ok', passed, 'ctx_incr: 相同 marker 拒绝')
assert.throws(() => ctxInit({ config: cfg, stateDir, sid: 'session-abc', baseText: 'x'.repeat(10) + marker1, marker: marker1 }), /marker 不能出现在 base/)
passed++; console.log('ok', passed, 'ctx_init: marker 在 base 里拒绝')
const st = ctxStatus({ config: cfg, stateDir, sid: 'session-abc' })
ok('ctx_status: 读回状态', st.exists === true && st.marker === marker2 && st.baseBytes === Buffer.byteLength(base2))
const baseRuleText = base2 + '\n\n不要保留 `[tool_use …]` / `[tool_result …]` 这种结构字样（规则讨论示例）。'
const marker3 = 'type="text" time="2026-12-18 12:06:00">m333</acp>'
const res3 = ctxIncr({ config: cfg, stateDir, sid: 'session-abc', baseText: baseRuleText, marker: marker3 })
ok('ctx_incr: 规则文字里的结构示例不算残留', res3.ok === true)
chk = ctxCheck({ config: cfg, stateDir, sid: 'session-abc' })
ok('ctx_check: 规则文字里的结构示例 PASS', chk.ok === true)
assert.throws(() => ctxIncr({ config: cfg, stateDir, sid: 'session-abc', baseText: baseRuleText + '\n[tool_use ...]', marker: 'type="text" time="2026-12-18 12:07:00">m444</acp>' }), /\[tool_use/)
passed++; console.log('ok', passed, 'ctx_incr: 行首结构残留拒绝')

// 5. extendMatch
const cfgOld = { ...cfg, filenameWithSessionName: false }
const filesOld = resolveFiles({ config: cfgOld, stateDir, sid: 'session-abc' })
ok('files: 不带会话名规范名', filesOld.canonical === 'session-abc.md')
const cfgExt = { ...cfg, filenameWithSessionName: false, extendMatch: true }
const fExt = resolveFiles({ config: cfgExt, stateDir, sid: 'session-abc' })
ok('files: 扩展匹配找回并需改名', fExt.exists === true && fExt.needRename === true && fExt.matchedBy === 'suffix')

// 6. 监控与提醒
recordUsage(stateDir, 's1', 1000)
ok('token: 首次设基线', growthOf(stateDir, 's1') === 0)
recordUsage(stateDir, 's1', 4000)
ok('token: 增量 3000', growthOf(stateDir, 's1') === 3000)
resetTokenBaseline(stateDir, 's1')
ok('token: 重置后 0', growthOf(stateDir, 's1') === 0)
syncTokenMonitorSwitch(stateDir, true); syncTokenMonitorSwitch(stateDir, false); syncTokenMonitorSwitch(stateDir, true)
eq('token: 关后重开清零', readTokens(stateDir), {})
recordUsage(stateDir, 's2', 1000, { baseKey: 'k1' })
recordUsage(stateDir, 's2', 2000, { baseKey: 'k1' })
ok('token: 同一 base 不重置基线', growthOf(stateDir, 's2') === 1000)
recordUsage(stateDir, 's2', 3000, { baseKey: 'k2' })
ok('token: base 变了才重置基线', growthOf(stateDir, 's2') === 0 && readTokens(stateDir)['s2'].baselineTokens === 3000)
recordUsage(stateDir, 's2', 3100, { baseKey: 'k2', resetBaseline: true })
ok('token: 显式 resetBaseline 才重置', growthOf(stateDir, 's2') === 0 && readTokens(stateDir)['s2'].baselineTokens === 3100)
recordUsage(stateDir, 's3', 61000, { baseKey: 'k3' })
recordUsage(stateDir, 's3', 61200, { baseKey: 'k3' })
ok('token: 同 base 再记 usage 不重置（提醒注入不参与）', growthOf(stateDir, 's3') === 200 && readTokens(stateDir)['s3'].baselineTokens === 61000)
const cfgN = { ...cfg, replace: { enabled: true }, nudge: true, tokenMonitor: true, nudgeCooldownMin: 30, nudgeGrowthThreshold: 50000, rulesApplyMode: 'inject', processRule: 'neutral', globalSettingsFiles: [] }
const filesOldBase = { dir: wd, closed: false, exists: true, isFirst: false, baseMtime: Date.now() - 3600 * 1000 }
const nmsgs = [{ role: 'user', content: '用户当前的请求内容' }]
let d = decideNudge({ config: cfgN, stateDir, sid: 'session-abc', files: filesOldBase, growth: 100, messages: nmsgs })
ok('nudge: 阈值下不提醒', d.nudge === false && d.reason === 'below-threshold')
d = decideNudge({ config: cfgN, stateDir, sid: 'session-abc', files: filesOldBase, growth: 60000, messages: nmsgs })
ok('nudge: 超阈值提醒并带规则', d.nudge === true && d.mode === 'incr' && d.text.includes('处理规则') && !d.text.includes('marker 介绍'))
markNudged(stateDir, 'session-abc', d.fp)
d = decideNudge({ config: cfgN, stateDir, sid: 'session-abc', files: filesOldBase, growth: 60000, messages: nmsgs })
ok('nudge: 同一轮不重复提醒', d.nudge === false && d.reason === 'nudged-this-turn')
d = decideNudge({ config: cfgN, stateDir, sid: 'session-abc', files: filesOldBase, growth: 60000, messages: nmsgs.concat([{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'r' }] }]) })
ok('nudge: tool_result 结尾不算本轮结束', d.nudge === false && d.reason === 'turn-not-ended')
const filesFirst = { dir: wd, closed: false, exists: false, isFirst: true, baseMtime: 0 }
d = decideNudge({ config: cfgN, stateDir, sid: 'session-new', files: filesFirst, growth: 0, messages: nmsgs })
ok('nudge: 初次全量提醒', d.nudge === true && d.mode === 'first' && d.text.includes('还没有 base'))
const cfgOff = { ...cfgN, replace: { enabled: false } }
d = decideNudge({ config: cfgOff, stateDir, sid: 'session-abc', files: filesOldBase, growth: 60000, messages: nmsgs })
ok('nudge: 替换关闭不提醒', d.nudge === false && d.reason === 'off')

// 7. rules
const txt = getRulesText({ processRule: 'neutral' })
ok('rules: 只剩处理规则，无 marker 两节', txt.includes('处理规则') && !txt.includes('marker 介绍') && !txt.includes('marker 如何选取'))
ok('rules: aggressive 档', getRulesText({ processRule: 'aggressive' }).includes('激进'))
ok('rules: conservative 档', getRulesText({ processRule: 'conservative' }).includes('保守'))
ok('rules: 含怎么做（ctx_process/ctx_incr/ctx_check）', txt.includes('ctx_process') && txt.includes('ctx_incr') && txt.includes('ctx_check') && txt.includes('怎么做'))
ok('rules: 中立原话不改', txt.includes('一个字不改'))

// 8. proxy health
const pcfg = path.join(tmp, 'proxy-config.json')
fs.writeFileSync(pcfg, JSON.stringify({ proxy: { port: 18999, upstream: 'https://api.deepseek.com/anthropic' }, stateDir: path.join(tmp, 'pstate') }))
const pr = await startProxy(pcfg)
const h = await healthCheck(pr.port)
ok('proxy: 启动并 health 通过', h && h.ok === true && h.instance === INSTANCE && pr.port >= 18999)
if (pr.server) await new Promise((res) => pr.server.close(res))


// 9. 端到端：假上游 + 代理替换 + 提醒注入 + usage + 关闭纯透传
const e2eDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-e2e-'))
const e2eState = path.join(e2eDir, 'state'); const e2eWd = path.join(e2eDir, 'wd')
fs.mkdirSync(e2eState, { recursive: true }); fs.mkdirSync(e2eWd, { recursive: true })
fs.writeFileSync(path.join(e2eState, 'sessions.json'), JSON.stringify({ 'session-e2e': { title: 'E2E 测试', cwd: e2eWd } }))
const e2eCfg = { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: '' }
const e2eMarker = 'type="text" time="2026-12-18 12:00:02">m777</acp>'
const e2eBase = '## base\n\n端到端测试用 base 内容，足够长一点用于自检的前四十个字应该在这里。'
ctxInit({ config: e2eCfg, stateDir: e2eState, sid: 'session-e2e', baseText: e2eBase, marker: e2eMarker })
const upBodies = []
const upSrv = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => b += c); req.on('end', () => {
    upBodies.push({ url: req.url, body: JSON.parse(b) })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'x', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: upBodies.length >= 2 ? 61000 : 1000, output_tokens: 1 } }))
  })
})
await new Promise((r) => upSrv.listen(0, '127.0.0.1', r))
const e2eCfgPath = path.join(e2eDir, 'config.json')
const e2eGsPath = path.join(e2eDir, 'AGENTS.md')
fs.writeFileSync(e2eGsPath, '# 全局规则\n\n- e2e 全局设置测试内容\n')
fs.writeFileSync(e2eCfgPath, JSON.stringify({ proxy: { port: 18997, upstream: 'http://127.0.0.1:' + upSrv.address().port }, replace: { enabled: true }, nudge: true, tokenMonitor: true, nudgeCooldownMin: 0, nudgeGrowthThreshold: 50000, globalSettingsFiles: [e2eGsPath], stateDir: e2eState }))
const e2eProxy = await startProxy(e2eCfgPath)
const post = (sid, body) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body)
  const rq = http.request({ hostname: '127.0.0.1', port: e2eProxy.port, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-deepseek-harness-session-id': sid } }, (rs) => {
    let s = ''; rs.on('data', (c) => s += c); rs.on('end', () => resolve({ status: rs.statusCode, body: s }))
  })
  rq.on('error', reject); rq.end(data)
})
const e2eMessages = [{ role: 'user', content: [{ type: 'text', text: '早期用户消息' }] }, { role: 'user', content: '旧消息' }, { role: 'user', content: e2eMarker + ' 带 marker' }, { role: 'assistant', content: '后续' }]
let resp = await post('session-e2e', { model: 'deepseek-flash', stream: false, messages: e2eMessages })
ok('e2e: 响应 200', resp.status === 200)
const sent = upBodies[0]
ok('e2e: 上游收到 /v1/messages', sent.url === '/v1/messages')
ok('e2e: 全局设置文件内容在 base 前', JSON.stringify(sent.body.messages[0].content[0].text).includes('e2e 全局设置测试内容') && JSON.stringify(sent.body.messages[0].content[0].text).includes('The following workspace instructions'))
ok('e2e: base 在同一消息第二个块', sent.body.messages[0].content[1].text === e2eBase)
ok('e2e: marker 之后保留', sent.body.messages.length === 3 && sent.body.messages[1].content.includes('m777') && sent.body.messages[2].content.includes('后续'))
ok('e2e: 保留区用户消息带稳定标签，assistant 不加', sent.body.messages[1].content.startsWith('<ctxmark ') && sent.body.messages[2].content === '后续')
ok('e2e: usage 记录基线', (readTokens(e2eState)['session-e2e'] || {}).baselineTokens === 1000)
const tk = readTokens(e2eState); tk['session-e2e'].lastInputTokens = 61000; fs.writeFileSync(path.join(e2eState, 'tokens.json'), JSON.stringify(tk))
resp = await post('session-e2e', { model: 'deepseek-flash', stream: false, messages: e2eMessages.concat([{ role: 'user', content: '新一轮的请求' }]) })
ok('e2e: 第二次响应 200', resp.status === 200)
const sent2 = upBodies[1]
ok('e2e: 增量提醒已注入', sent2.body.messages.length === 5 && sent2.body.messages[4].content[0].text.includes('上下文增量') && sent2.body.messages[4].content[0].text.includes('处理规则') && !sent2.body.messages[4].content[0].text.includes('marker 介绍'))
ok('e2e: 标签跨轮稳定', sent2.body.messages[1].content === sent.body.messages[1].content)
const nudgeTxt = sent2.body.messages[4].content[0].text
ok('e2e: 提醒带新旧 marker', nudgeTxt.includes('[marker 信息]') && nudgeTxt.includes('旧 marker（meta 里当前的）：' + e2eMarker) && nudgeTxt.includes('新 marker（这次处理完要填的）：<ctxmark '))
const tk2 = readTokens(e2eState)['session-e2e'] || {}
ok('e2e: 提醒注入不重置基线，growth 继续累计', tk2.baselineTokens === 1000 && tk2.lastInputTokens === 61000)
const e2eNewTag = sent2.body.messages[1].content.split('\n')[0]
const e2eCfgForIncr = { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: '' }
const e2eIncr = ctxIncr({ config: e2eCfgForIncr, stateDir: e2eState, sid: 'session-e2e', baseText: e2eBase + '\n\n追加内容', marker: e2eNewTag })
ok('e2e: ctx_incr 落盘后重置基线', e2eIncr.ok === true && !(readTokens(e2eState)['session-e2e']))
resp = await post('session-e2e', { model: 'deepseek-flash', stream: false, messages: e2eMessages.concat([{ role: 'user', content: e2eNewTag + '\n新的用户消息' }]) })
ok('e2e: 处理后下一请求以新 usage 为基线', resp.status === 200 && (readTokens(e2eState)['session-e2e'] || {}).baselineTokens === 61000)
const cfgFile = JSON.parse(fs.readFileSync(e2eCfgPath, 'utf8')); cfgFile.replace.enabled = false; fs.writeFileSync(e2eCfgPath, JSON.stringify(cfgFile))
resp = await post('session-e2e', { model: 'deepseek-flash', stream: false, messages: e2eMessages })
const passBody = upBodies[upBodies.length - 1].body
ok('e2e: replace.enabled=false 纯透传', passBody.messages.length === e2eMessages.length && passBody.messages[1].content === '旧消息')
if (e2eProxy.server) await new Promise((res) => e2eProxy.server.close(res))
await new Promise((res) => upSrv.close(res))

// 10. 稳定标签（marker 标签）
const tdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-tags-'))
const st1 = loadTagState(tdir, 'session-t')
const tmsgs = [
  { role: 'user', content: [{ type: 'text', text: '真实用户消息' }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [] }] },
  { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'x', input: {} }] },
  { role: 'assistant', content: [{ type: 'text', text: '助手回复' }] },
]
const tm = tagMessages(tmsgs, st1, { alloc: true })
ok('tags: 文本消息前置标签', tm.tagged[0].content[0].text.startsWith('<ctxmark ') && !tmsgs[0].content[0].text.startsWith('<ctxmark'))
ok('tags: tool_result 消息追加标签 text 块', tm.tagged[1].content.some((b) => b && b.type === 'text' && b.text.startsWith('<ctxmark ')))
ok('tags: 纯 tool_use 的 assistant 不加标签', tm.tagged[2] === tmsgs[2])
ok('tags: 带文本的 assistant 也不加标签', tm.tagged[3] === tmsgs[3])
ok('tags: 标签格式含插件名+时间+序号', /^<ctxmark p="dsh-context-replace" t="\d{2}:\d{2}:\d{2}">\d{4,}<\/ctxmark>$/.test(st1.entries['0'].tag) && [...st1.entries['0'].tag].length <= 60)
ok('tags: 序号递增', st1.next === 3)
st1.order = tm.order
saveTagState(tdir, 'session-t', st1)
ok('tags: newestTag 读回最新标签', newestTag(tdir, 'session-t') === st1.entries['1'].tag)
// 标签做 marker：tool_result 消息上的标签也能命中，替换后补 placeholder tool_use
const trTagged = tm.tagged[1]
const hitTr = findMarkerHit([trTagged], st1.entries['1'].tag)
ok('tags: tool_result 消息上的标签能命中', hitTr === 0)
const rTags = replaceMessages({ messages: [trTagged], marker: st1.entries['1'].tag, base: e2eBase, globalSettings: '', hitIndex: hitTr })
ok('tags: 标签做 marker 替换后补占位 tool_use', rTags.changed && rTags.messages.length === 3 && rTags.messages[1].role === 'assistant' && rTags.messages[1].content[0].type === 'tool_use' && rTags.messages[2].role === 'user')
// 第二轮不重新分配：同一下标同一标签
const st2 = loadTagState(tdir, 'session-t')
const tm2 = tagMessages(tmsgs, st2, { alloc: true })
ok('tags: 同下标标签稳定', tm2.tagged[0].content[0].text.startsWith(st1.entries['0'].tag + '\n'))

// 11. watchdog 小检查
ok('watchdog: 当前进程 parentAlive 为 true', parentAlive(process.pid) === true)
ok('watchdog: 不存在的 pid 为 false', parentAlive(99999999) === false)
ok('watchdog: parent 为 0 视为不检查(存活)', parentAlive(0) === true)

// 12. ctx_process：返回新旧 marker 和规则
const pdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-proc-'))
const pwd = path.join(pdir, 'wd'); fs.mkdirSync(pwd, { recursive: true })
const pstate = path.join(pdir, 'state'); fs.mkdirSync(pstate, { recursive: true })
fs.writeFileSync(path.join(pstate, 'sessions.json'), JSON.stringify({ 'session-p': { title: 'P测试', cwd: pwd } }))
saveTagState(pstate, 'session-p', { next: 2, entries: { '0': { tag: '<ctxmark p="dsh-context-replace" t="21:00:00">0001</ctxmark>', t: '2026-12-18T21:00:00+08:00' } }, order: ['0'] })
const pcfgO = { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: '', processRule: 'neutral' }
let pinfo = ctxProcess({ config: pcfgO, stateDir: pstate, sid: 'session-p' })
ok('ctx_process: first 模式返回新旧 marker 和规则', pinfo.ok === true && pinfo.mode === 'first' && pinfo.oldMarker === '' && pinfo.newMarker.includes('0001') && pinfo.rules.includes('ctx_process') && pinfo.rules.includes('处理规则'))
ctxInit({ config: pcfgO, stateDir: pstate, sid: 'session-p', baseText: '## base\n\n测试 base 内容，足够长一点用于校验用的四十个字应该在这里吧', marker: '<ctxmark p="dsh-context-replace" t="20:00:00">0000</ctxmark>' })
pinfo = ctxProcess({ config: pcfgO, stateDir: pstate, sid: 'session-p' })
ok('ctx_process: incr 模式返回旧 marker 与新 marker', pinfo.ok === true && pinfo.mode === 'incr' && pinfo.oldMarker.includes('0000') && pinfo.newMarker.includes('0001') && pinfo.baseBytes > 0 && pinfo.basePath.endsWith('session-p.md'))
ok('ctx_process: 规则含怎么做和内容规则', pinfo.rules.includes('怎么做') && pinfo.rules.includes('内容规则（中立）'))
const pclosed = path.join(pwd, 'dsh-context-replace_memory'); fs.renameSync(path.join(pclosed, 'P测试_session-p.md'), path.join(pclosed, 'P测试_session-p.md.disabled-20261218'))
pinfo = ctxProcess({ config: pcfgO, stateDir: pstate, sid: 'session-p' })
ok('ctx_process: closed 时提示不重建', pinfo.ok === false && pinfo.mode === 'closed' && pinfo.hint.includes('不要重建'))

console.log('ALL PASS', passed)
