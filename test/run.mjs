import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseSession } from '../src/replace/session.mjs'
import { replaceMessages, loadGlobalSettingsText, findMarkerHit } from '../src/replace/replace.mjs'
import { tagMessages, injectTag, loadTagState, saveTagState, newestTag, realignTagState, contentSig } from '../src/replace/tags.mjs'
import { resolveFiles, sanitizeTitle, baseFilename, metaFilename } from '../src/replace/files.mjs'
import { readTokens, recordUsage, growthOf, resetTokenBaseline, syncTokenMonitorSwitch } from '../src/reminder/monitor.mjs'
import { decideNudge, markNudged, takeNotice } from '../src/reminder/notify.mjs'
import { getRulesText, shouldReturnRules } from '../src/context/rules.mjs'
import { ctxInit, ctxIncr, ctxCheck, ctxStatus, ctxProcess, ctxToggle } from '../src/context/process.mjs'
import { ctxAppend } from '../src/context/append.mjs'
import { loadConfig } from '../src/config/index.mjs'
import { fixMissingTitleExtendMatch } from '../src/replace/title-fallback.mjs'
import { ctxMove } from '../src/extend/move.mjs'
import { ctxThin, scanLogFrames } from '../src/extend/thin.mjs'
import { ctxInspect } from '../src/extend/inspect.mjs'
import { ctxSearch } from '../src/extend/search.mjs'
import { parseArgs, runThinOnExit, buildWorkerCommandLine } from '../src/extend/thin-on-exit.mjs'
import zlib from 'node:zlib'
import { startProxy, healthCheck, INSTANCE, isSessionTitleRequest, resolveMarker, tagsAligned } from '../src/proxy/proxy.mjs'
import { parentAlive } from '../src/proxy/watchdog.mjs'
import { syncRuntimeBaseURL, runtimeBaseURLFor } from '../src/proxy/endpoint.mjs'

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
ok('ctx_init: 返回带自动校验 check', res1.check && res1.check.ok === true && Array.isArray(res1.check.problems) && res1.check.problems.length === 0)
let chk = ctxCheck({ config: cfg, stateDir, sid: 'session-abc' })
ok('ctx_check: PASS', chk.ok === true && chk.problems.length === 0)
const base2 = base1 + '\n\n## 新增一段\n\n第二版追加的内容，保持第一版不动。'
const marker2 = 'type="text" time="2026-12-18 12:05:00">m222</acp>'
const res2 = ctxIncr({ config: cfg, stateDir, sid: 'session-abc', baseText: base2, marker: marker2 })
ok('ctx_incr: 增量落盘', res2.ok === true && res2.bytes === Buffer.byteLength(base2))
ok('ctx_incr: 返回带自动校验 check', res2.check && res2.check.ok === true && Array.isArray(res2.check.problems) && res2.check.problems.length === 0)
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
ok('nudge: 初次全量未到阈值不提醒', d.nudge === false && d.reason === 'below-threshold')
d = decideNudge({ config: cfgN, stateDir, sid: 'session-new', files: filesFirst, growth: 60000, messages: nmsgs })
ok('nudge: 初次全量到阈值才提醒', d.nudge === true && d.mode === 'first' && d.text.includes('还没有 base'))
ok('nudge: 提醒里带备份目录和命名规范', d.text.includes('需要备份 base/meta 时，请备份到目录：') && d.text.includes('原文件名_<YYYYMMDD-HHMM>.md') && d.text.includes('原文件名_disable.md'))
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
ok('rules: 激进档含完整基线（非保护内容/必须留/旧段结论）', (() => { const t = getRulesText({ processRule: 'aggressive' }); return t.includes('非保护内容任何档都能删改') && t.includes('必须留') && t.includes('旧段结论') && t.includes('注入不是独立消息') })())
ok('rules: 激进=中立+按判断删改的许可（不是随便删）', (() => { const t = getRulesText({ processRule: 'aggressive' }); return t.includes('按判断删改') && t.includes('这是许可不是要求') && t.includes('规则类') })())
ok('rules: 保守=中立+增量不改已处理内容', (() => { const n = getRulesText({ processRule: 'neutral' }), c = getRulesText({ processRule: 'conservative' }); return n.includes('一个字不改') && !n.includes('增量时不允许修改 base 里已经处理过的内容') && c.includes('一个字不改') && c.includes('增量时不允许修改 base 里已经处理过的内容') && c.includes('旧段结论') })())
ok('rules: 恢复 base 不许回退旧 marker', getRulesText({ processRule: 'aggressive' }).includes('不许把 marker 退回到已被顶掉的旧标签'))
ok('rules: 备份统一到 baseDir', getRulesText({ processRule: 'neutral' }).includes('原文件名_<YYYYMMDD-HHMM>.md') && getRulesText({ processRule: 'neutral' }).includes('原文件名_disable.md') && getRulesText({ processRule: 'neutral' }).includes('不要备份到别的路径'))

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
// 9b. 标题生成请求（DSH 内部）原样透传，不替换、不打标签、不提醒、不记 usage
cfgFile.replace.enabled = true; fs.writeFileSync(e2eCfgPath, JSON.stringify(cfgFile))
const titleText = 'Generate the session title from this JSON array of human messages:\n[{"seq":1,"text":"你好"}]'
ok('title: 识别生成标题请求', isSessionTitleRequest({ messages: [{ role: 'user', content: titleText }] }) === true)
ok('title: 识别更新标题请求', isSessionTitleRequest({ messages: [{ role: 'user', content: 'Update the session title from this JSON object:\n{"currentTitle":"a","messages":[]}' }] }) === true)
ok('title: 普通消息不算标题请求', isSessionTitleRequest({ messages: [{ role: 'user', content: '你好' }] }) === false)
resp = await post('session-title-new', { model: 'deepseek-flash', stream: false, messages: [{ role: 'user', content: [{ type: 'text', text: titleText }] }] })
const sentTitle = upBodies[upBodies.length - 1].body
ok('e2e: 标题生成请求原样透传', resp.status === 200 && sentTitle.messages.length === 1 && sentTitle.messages[0].content[0].text === titleText)
ok('e2e: 标题生成请求不记 usage', !(readTokens(e2eState)['session-title-new']))
// 9c. 新会话（没有 base）首轮未到阈值，不注入初次全量提醒
resp = await post('session-fresh', { model: 'deepseek-flash', stream: false, messages: [{ role: 'user', content: [{ type: 'text', text: '新会话第一条消息' }] }] })
const sentFresh = upBodies[upBodies.length - 1].body
ok('e2e: 新会话首轮不注入初次提醒', resp.status === 200 && sentFresh.messages.length === 1 && !JSON.stringify(sentFresh.messages).includes('这个会话还没有 base'))
// 9d. 替换失败默认报错（不静默透传），开启 passThroughOnError 才透传
const e2eCfgNow = JSON.parse(fs.readFileSync(e2eCfgPath, 'utf8'))
e2eCfgNow.autoBackup = false
fs.writeFileSync(e2eCfgPath, JSON.stringify(e2eCfgNow))
const e2eMap = JSON.parse(fs.readFileSync(path.join(e2eState, 'sessions.json'), 'utf8'))
e2eMap['session-e2e2'] = { title: 'E2E2 失败测试', cwd: e2eWd }
fs.writeFileSync(path.join(e2eState, 'sessions.json'), JSON.stringify(e2eMap))
const badMarker = '<ctxmark p="dsh-context-replace" t="23:59:59">0999</ctxmark>'
ctxInit({ config: { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: '' }, stateDir: e2eState, sid: 'session-e2e2', baseText: e2eBase, marker: badMarker })
const upCountBeforeFail = upBodies.length
resp = await post('session-e2e2', { model: 'deepseek-flash', stream: false, messages: [{ role: 'user', content: [{ type: 'text', text: '这条消息里没有 marker' }] }] })
ok('e2e: marker 找不到默认报错不透传', resp.status === 400 && resp.body.includes('上下文替换功能异常') && resp.body.includes('marker 找不到') && resp.body.includes('ctx_toggle') && upBodies.length === upCountBeforeFail)
e2eCfgNow.replace.passThroughOnError = true
fs.writeFileSync(e2eCfgPath, JSON.stringify(e2eCfgNow))
resp = await post('session-e2e2', { model: 'deepseek-flash', stream: false, messages: [{ role: 'user', content: [{ type: 'text', text: '这条消息里没有 marker' }] }] })
ok('e2e: 开启静默透传后替换失败照旧透传', resp.status === 200 && upBodies.length === upCountBeforeFail + 1)
e2eCfgNow.replace.passThroughOnError = false
fs.writeFileSync(e2eCfgPath, JSON.stringify(e2eCfgNow))
// 9e. notice（标题回退提示）附加到请求末尾
fs.writeFileSync(path.join(e2eState, 'notices.json'), JSON.stringify({ 'session-e2e2': { text: '会话标题暂时取不到，已临时把 extendMatch 设为 true', at: Date.now() }, 'session-e2e': { text: '会话标题暂时取不到，已临时把 extendMatch 设为 true', at: Date.now() } }))
resp = await post('session-e2e2', { model: 'deepseek-flash', stream: false, messages: [{ role: 'user', content: [{ type: 'text', text: '这条消息里没有 marker' }] }] })
ok('e2e: 替换失败报错时不丢 notice（notice 还留着）', resp.status === 400 && JSON.parse(fs.readFileSync(path.join(e2eState, 'notices.json'), 'utf8'))['session-e2e2'] !== undefined)
resp = await post('session-e2e', { model: 'deepseek-flash', stream: false, messages: e2eMessages.concat([{ role: 'user', content: e2eNewTag + '\n带 notice 的请求' }]) })
const sentNotice = upBodies[upBodies.length - 1]
ok('e2e: notice 附加到请求末尾并取走', resp.status === 200 && sentNotice.body.messages[sentNotice.body.messages.length - 1].content[0].text.includes('会话标题暂时取不到') && !JSON.parse(fs.readFileSync(path.join(e2eState, 'notices.json'), 'utf8'))['session-e2e'])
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
ok('tags: 记录消息 kind（text / tool_result）', st1.entries['0'].kind === 'text' && st1.entries['1'].kind === 'tool_result')
ok('tags: 纯 tool_use 的 assistant 不加标签', tm.tagged[2] === tmsgs[2])
ok('tags: 带文本的 assistant 也不加标签', tm.tagged[3] === tmsgs[3])
ok('tags: 标签格式含插件名+时间+序号', /^<ctxmark p="dsh-context-replace" t="\d{2}:\d{2}:\d{2}">\d{4,}<\/ctxmark>$/.test(st1.entries['0'].tag) && [...st1.entries['0'].tag].length <= 60)
ok('tags: 序号递增', st1.next === 3)
st1.order = tm.order
saveTagState(tdir, 'session-t', st1)
ok('tags: newestTag 跳过 tool_result 标签，取最新文本标签', newestTag(tdir, 'session-t') === st1.entries['0'].tag)
// 只有 tool_result 标签时退回取任意最新
saveTagState(tdir, 'session-tr-only', { next: 4, entries: { '5': { tag: st1.entries['1'].tag, t: st1.entries['1'].t, kind: 'tool_result' } }, order: ['5'] })
ok('tags: 全是 tool_result 标签时 newestTag 退回取它', newestTag(tdir, 'session-tr-only') === st1.entries['1'].tag)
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
ok('ctx_process: 返回带 baseDir 和备份提示', pinfo.baseDir === path.dirname(pinfo.basePath) && pinfo.backupHint.includes('备份到目录') && pinfo.backupHint.includes(pinfo.baseDir) && pinfo.backupHint.includes('原文件名_<YYYYMMDD-HHMM>.md'))
pinfo = ctxProcess({ config: pcfgO, stateDir: pstate, sid: 'session-p', processRule: 'aggressive' })
ok('ctx_process: 传 processRule=aggressive 返回激进档规则', pinfo.rules.includes('内容规则（激进）') && pinfo.processRule === 'aggressive' && pinfo.ruleSource === 'tier')
pinfo = ctxProcess({ config: pcfgO, stateDir: pstate, sid: 'session-p', processRule: 'conservative' })
ok('ctx_process: 传 processRule=conservative 返回保守档规则', pinfo.rules.includes('内容规则（保守）') && pinfo.processRule === 'conservative')
pinfo = ctxProcess({ config: pcfgO, stateDir: pstate, sid: 'session-p', processRule: '' })
ok('ctx_process: 档位传空用配置规则', pinfo.rules.includes('内容规则（中立）') && pinfo.processRule === 'neutral')
assert.throws(() => ctxProcess({ config: pcfgO, stateDir: pstate, sid: 'session-p', processRule: 'bogus' }), /未知档位/)
passed++; console.log('ok', passed, 'ctx_process: 未知档位报错')
const rfile = path.join(pdir, 'my-rules.md'); fs.writeFileSync(rfile, '## 我的自定义规则\n内容')
pinfo = ctxProcess({ config: { ...pcfgO, rulesFile: rfile }, stateDir: pstate, sid: 'session-p', processRule: 'aggressive' })
ok('ctx_process: rulesFile 优先于档位', pinfo.rules.includes('我的自定义规则') && pinfo.processRule === 'file' && pinfo.ruleSource === 'file')
pinfo = ctxProcess({ config: { ...pcfgO, rulesApplyMode: 'once' }, stateDir: pstate, sid: 'session-p' })
ok('ctx_process: once + incr + 未指定档位 → 省略规则全文', pinfo.rules === '' && pinfo.rulesOmitted === true && pinfo.processRule === 'neutral')
pinfo = ctxProcess({ config: { ...pcfgO, rulesApplyMode: 'once' }, stateDir: pstate, sid: 'session-p', processRule: 'aggressive' })
ok('ctx_process: once + incr + 显式指定档位 → 返回该档位规则', pinfo.rules.includes('内容规则（激进）') && pinfo.rulesOmitted === false)
pinfo = ctxProcess({ config: { ...pcfgO, rulesApplyMode: 'once', rulesFile: rfile }, stateDir: pstate, sid: 'session-p' })
ok('ctx_process: once + 自定义规则 + incr → 省略规则全文', pinfo.rules === '' && pinfo.rulesOmitted === true && pinfo.processRule === 'file' && pinfo.ruleSource === 'file')
pinfo = ctxProcess({ config: { ...pcfgO, rulesApplyMode: 'inject', rulesFile: rfile }, stateDir: pstate, sid: 'session-p' })
ok('ctx_process: inject + 自定义规则 + incr → 返回规则全文', pinfo.rules.includes('我的自定义规则') && pinfo.rulesOmitted === false)
ok('rules: shouldReturnRules first 总是返回', shouldReturnRules({ mode: 'first', ruleSource: 'file', requestedRule: '', rulesApplyMode: 'once' }) === true)
const pclosed = path.join(pwd, 'dsh-context-replace_memory'); fs.renameSync(path.join(pclosed, 'P测试_session-p.md'), path.join(pclosed, 'P测试_session-p_disable.md')); fs.renameSync(path.join(pclosed, 'P测试_session-p.meta.json'), path.join(pclosed, 'P测试_session-p_disable.meta.json'))
pinfo = ctxProcess({ config: pcfgO, stateDir: pstate, sid: 'session-p' })
ok('ctx_process: _disable 命名可识别为 closed 且提示不重建', pinfo.ok === false && pinfo.mode === 'closed' && pinfo.hint.includes('不要重建') && String(pinfo.disabledPath || '').endsWith('P测试_session-p_disable.md'))
fs.renameSync(path.join(pclosed, 'P测试_session-p_disable.md'), path.join(pclosed, 'P测试_session-p_disable.md.disabled-20261218'))
pinfo = ctxProcess({ config: pcfgO, stateDir: pstate, sid: 'session-p' })
ok('ctx_process: 旧格式 .disabled- 仍识别为 closed', pinfo.ok === false && pinfo.mode === 'closed')

// 13. ctx_move 会话搬家（场景 1）
const mdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-move-'))
const mwd = path.join(mdir, 'wd'); fs.mkdirSync(mwd, { recursive: true })
const mstate = path.join(mdir, 'state'); fs.mkdirSync(mstate, { recursive: true })
fs.writeFileSync(path.join(mstate, 'sessions.json'), JSON.stringify({
  'session-src': { title: '源会话', cwd: mwd },
  'session-tgt': { title: '目标会话', cwd: mwd },
  'session-none': { title: '无base', cwd: mwd },
  'session-notag': { title: '无标签', cwd: mwd },
  'session-tgt2': { title: '目标2', cwd: mwd },
}))
const mcfg = { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: '' }
const srcBase = '## base\n\n源会话整理稿内容，足够长一点用于校验四十个字应该在这里吧。'
const srcMarker = '<ctxmark p="dsh-context-replace" t="10:00:00">0001</ctxmark>'
const srcTag2 = '<ctxmark p="dsh-context-replace" t="10:05:00">0002</ctxmark>'
ctxInit({ config: mcfg, stateDir: mstate, sid: 'session-src', baseText: srcBase, marker: srcMarker })
saveTagState(mstate, 'session-src', { next: 2, entries: { '0': { tag: srcMarker, t: '2026-12-19T10:00:00+08:00' } }, order: ['0'] })
const tgtTag = '<ctxmark p="dsh-context-replace" t="11:00:00">0009</ctxmark>'
saveTagState(mstate, 'session-tgt', { next: 10, entries: { '0': { tag: tgtTag, t: '2026-12-19T11:00:00+08:00' } }, order: ['0'] })
let mv = ctxMove({ config: mcfg, stateDir: mstate, sourceSid: 'session-src', targetSid: 'session-tgt' })
ok('ctx_move: 搬家成功', mv.ok === true && mv.marker === tgtTag && mv.sourceMarker === srcMarker && mv.bytes === Buffer.byteLength(srcBase))
const tgtBasePath = path.join(mwd, 'dsh-context-replace_memory', '目标会话_session-tgt.md')
ok('ctx_move: 目标 base 等于源 base', fs.readFileSync(tgtBasePath, 'utf8') === srcBase)
const tgtMeta = JSON.parse(fs.readFileSync(tgtBasePath.replace(/\.md$/, '.meta.json'), 'utf8'))
ok('ctx_move: 目标 meta 换 sid / 标题 / 新 marker', tgtMeta.sid === 'session-tgt' && tgtMeta.marker === tgtTag && tgtMeta.sessionName === '目标会话' && tgtMeta.baseBytes === Buffer.byteLength(srcBase))
ok('ctx_move: 原会话文件未动', fs.readFileSync(path.join(mwd, 'dsh-context-replace_memory', '源会话_session-src.md'), 'utf8') === srcBase)
ok('ctx_move: 原会话已处理到最新且目标无旧 base 时无 warning/backup', mv.warning === '' && mv.backupDir === '')
// 目标已有 base：覆盖前先备份、提醒状态与基线重置
const tgtOld = '## 目标旧 base\n\n目标会话原来的 base 内容，用来确认搬家前会先备份。'
ctxInit({ config: mcfg, stateDir: mstate, sid: 'session-tgt', baseText: tgtOld, marker: tgtTag })
recordUsage(mstate, 'session-tgt', 5000)
fs.writeFileSync(path.join(mstate, 'nudge-session-tgt.json'), JSON.stringify({ fp: 'x', at: 1 }))
const tgtTagNew = '<ctxmark p="dsh-context-replace" t="11:10:00">0010</ctxmark>'
saveTagState(mstate, 'session-tgt', { next: 11, entries: { '0': { tag: tgtTag, t: '2026-12-19T11:00:00+08:00' }, '1': { tag: tgtTagNew, t: '2026-12-19T11:10:00+08:00' } }, order: ['0', '1'] })
mv = ctxMove({ config: mcfg, stateDir: mstate, sourceSid: 'session-src', targetSid: 'session-tgt' })
ok('ctx_move: 已有旧 base 时先备份再覆盖', mv.ok === true && !!mv.backupDir && mv.backupDir === path.dirname(tgtBasePath) && Array.isArray(mv.backupFiles) && mv.backupFiles.length === 2 && fs.existsSync(mv.backupFiles[0]) && fs.readFileSync(mv.backupFiles[0], 'utf8') === tgtOld && fs.readFileSync(tgtBasePath, 'utf8') === srcBase)
ok('ctx_move: 备份文件按 原文件名_YYYYMMDD-HHMM 命名', /^目标会话_session-tgt_\d{8}-\d{4}\.md$/.test(path.basename(mv.backupFiles[0])) && /^目标会话_session-tgt_\d{8}-\d{4}\.meta\.json$/.test(path.basename(mv.backupFiles[1])))
ok('ctx_move: 目标提醒状态与 token 基线已重置', !(readTokens(mstate)['session-tgt']) && !fs.existsSync(path.join(mstate, 'nudge-session-tgt.json')))
// 原会话 meta.marker 之后有更新的标签 → warning
saveTagState(mstate, 'session-src', { next: 3, entries: { '0': { tag: srcMarker, t: '2026-12-19T10:00:00+08:00' }, '1': { tag: srcTag2, t: '2026-12-19T10:05:00+08:00' } }, order: ['0', '1'] })
mv = ctxMove({ config: mcfg, stateDir: mstate, sourceSid: 'session-src', targetSid: 'session-tgt' })
ok('ctx_move: 原会话还有未处理消息时给 warning', mv.ok === true && mv.warning.includes('未处理消息') && mv.warning.includes(srcTag2))
saveTagState(mstate, 'session-src', { next: 3, entries: { '0': { tag: srcMarker, t: '2026-12-19T10:00:00+08:00', kind: 'text' }, '1': { tag: srcTag2, t: '2026-12-19T10:05:00+08:00', kind: 'tool_result' } }, order: ['0', '1'] })
mv = ctxMove({ config: mcfg, stateDir: mstate, sourceSid: 'session-src', targetSid: 'session-tgt' })
ok('ctx_move: marker 之后只有 tool_result 消息的新标签时不报 warning', mv.ok === true && mv.warning === '')
saveTagState(mstate, 'session-src', { next: 3, entries: { '0': { tag: srcMarker, t: '2026-12-19T10:00:00+08:00', kind: 'text' }, '1': { tag: srcTag2, t: '2026-12-19T10:05:00+08:00', kind: 'text' } }, order: ['0', '1'] })
// 报错分支
assert.throws(() => ctxMove({ config: mcfg, stateDir: mstate, sourceSid: 'session-none', targetSid: 'session-tgt' }), /尚未进行初次全量上下文处理，无法进行搬家/)
passed++; console.log('ok', passed, 'ctx_move: 原会话没 base 报错')
assert.throws(() => ctxMove({ config: mcfg, stateDir: mstate, sourceSid: 'session-src', targetSid: 'session-notag' }), /未发送过最新消息，请发送消息后重试/)
passed++; console.log('ok', passed, 'ctx_move: 目标会话没标签报错')
assert.throws(() => ctxMove({ config: mcfg, stateDir: mstate, sourceSid: 'session-src', targetSid: 'session-src' }), /同一个会话/)
passed++; console.log('ok', passed, 'ctx_move: 同 sid 报错')
assert.throws(() => ctxMove({ config: mcfg, stateDir: mstate, sourceSid: '', targetSid: 'session-tgt' }), /都必填/)
passed++; console.log('ok', passed, 'ctx_move: 缺参数报错')
const srcBasePath = path.join(mwd, 'dsh-context-replace_memory', '源会话_session-src.md')
const srcMetaPath = srcBasePath.replace(/\.md$/, '.meta.json')
fs.renameSync(srcBasePath, srcBasePath + '.disabled-20261219'); fs.renameSync(srcMetaPath, srcMetaPath + '.disabled-20261219')
assert.throws(() => ctxMove({ config: mcfg, stateDir: mstate, sourceSid: 'session-src', targetSid: 'session-tgt' }), /已被停用/)
passed++; console.log('ok', passed, 'ctx_move: 原会话 base 停用时报错')
fs.renameSync(srcBasePath + '.disabled-20261219', srcBasePath); fs.renameSync(srcMetaPath + '.disabled-20261219', srcMetaPath)

// 14. 端口动态切换：llm-deepseek 运行时 baseURL 同步
let epUpdates = []
const epEntry = {
  options: { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', config: { baseURL: 'http://127.0.0.1:18900/anthropic', thinking: 'enabled' } },
  update(o) { epUpdates.push(o); this.options.config = o.config; return Promise.resolve() },
}
const epLoader = { entries: function* () { yield epEntry } }
let ep = syncRuntimeBaseURL(epLoader, 18901)
ok('endpoint: 端口变化时改 llm-deepseek 运行时 baseURL（保留 pathname 与其它字段）', ep.ok && ep.changed && ep.url === 'http://127.0.0.1:18901/anthropic' && epUpdates.length === 1 && epUpdates[0].config.baseURL === 'http://127.0.0.1:18901/anthropic' && epUpdates[0].config.thinking === 'enabled' && epUpdates[0].config.baseURL !== undefined && epEntry.options.id === 'llm-deepseek')
ep = syncRuntimeBaseURL(epLoader, 18901)
ok('endpoint: 端口一致时不重复改', ep.ok && !ep.changed && epUpdates.length === 1)
ep = syncRuntimeBaseURL({ entries: function* () { yield { options: { id: 'llm-deepseek', config: { baseURL: 'https://api.deepseek.com/anthropic' } }, update() {} } } }, 18901)
ok('endpoint: 外部 baseURL 不改', ep.ok === false && ep.reason === 'external-baseurl')
ep = syncRuntimeBaseURL({ entries: function* () {} }, 18901)
ok('endpoint: 找不到 entry 返回 no-entry', ep.ok === false && ep.reason === 'no-entry')
eq('endpoint: runtimeBaseURLFor 保留路径与处理默认端口', runtimeBaseURLFor('http://127.0.0.1:18900/anthropic', 18900), { ok: true, changed: false, url: 'http://127.0.0.1:18900/anthropic' })

// 14b. 多 provider：加载方式（providerLoadMode）与失败换链路（providerFallback）
const mkEntry = (id, name, cfg) => ({
  options: { id, name, config: cfg },
  updates: [],
  update(o) { this.updates.push(o); this.options.config = o.config; return Promise.resolve() },
})
const mpDs = mkEntry('llm-deepseek', '@deepseek-ai/dsh-llm-deepseek-api-key', { baseURL: 'http://127.0.0.1:18900/anthropic' })
const mpPi = mkEntry('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { foo: { baseURL: 'http://localhost:18900/v1', apiKey: 'x' }, bar: { baseURL: 'https://api.example.com' } } })
const mpLoader = { entries: function* () { yield mpDs; yield mpPi } }
let mp = syncRuntimeBaseURL(mpLoader, 18902)
ok('endpoint: 默认加载方式只改 llm-deepseek', mp.ok && mp.entryId === 'llm-deepseek' && mpDs.updates.length === 1 && mpPi.updates.length === 0)
mp = syncRuntimeBaseURL(mpLoader, 18902, { mode: 'llm-pi-ai' })
ok('endpoint: 指定加载方式改对应 provider 的嵌套 baseURL（保留外部地址与其它字段）', mp.ok && mp.changed && mp.entryId === 'llm-pi-ai' && mpPi.updates.length === 1 && mpPi.updates[0].config.providers.foo.baseURL === 'http://127.0.0.1:18902/v1' && mpPi.updates[0].config.providers.bar.baseURL === 'https://api.example.com' && mpPi.updates[0].config.providers.foo.apiKey === 'x')
mp = syncRuntimeBaseURL(mpLoader, 18902, { mode: 'auto' })
ok('endpoint: auto 加载方式扫描所有 llm-* 条目（已同步的不重复改）', mp.ok && mp.entryId === 'llm-deepseek' && mp.changed === false && mpDs.updates.length === 1 && mpPi.updates.length === 1)
const mpDsOnly = { entries: function* () { yield mpDs } }
mp = syncRuntimeBaseURL(mpDsOnly, 18903, { mode: 'llm-pi-ai', fallback: false })
ok('endpoint: 配置链路不存在且 fallback=false 报 no-entry', mp.ok === false && mp.reason === 'no-entry')
mp = syncRuntimeBaseURL(mpDsOnly, 18903, { mode: 'llm-pi-ai', fallback: true })
ok('endpoint: 配置链路不存在且 fallback=true 改用它并标 fallbackUsed', mp.ok && mp.changed && mp.fallbackUsed === true && mp.entryId === 'llm-deepseek' && mpDs.updates.length === 2 && mp.urls[0] === 'http://127.0.0.1:18903/anthropic')
const mpExt = mkEntry('llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', { providers: { foo: { baseURL: 'https://api.example.com' } } })
const mpExtLoader = { entries: function* () { yield mpExt; yield mpDs } }
mp = syncRuntimeBaseURL(mpExtLoader, 18904, { mode: 'llm-pi-ai', fallback: true })
ok('endpoint: 配置链路无可改回环地址时 fallback=true 换其它链路', mp.ok && mp.fallbackUsed === true && mp.entryId === 'llm-deepseek' && mpExt.updates.length === 0 && mpDs.updates.length === 3)

// 15. zstd 会话日志瘦身 ctx_thin
if (typeof zlib.zstdCompressSync !== 'function') {
  console.log('SKIP zstd thin tests (当前 node 不支持内置 zstd，请用 DSH 的 node 24 运行)')
} else {
  const thinDir = path.join(os.tmpdir(), 'dsh-ctx-thin-' + process.pid)
  fs.rmSync(thinDir, { recursive: true, force: true })
  const thinWd = path.join(thinDir, 'wd'); fs.mkdirSync(thinWd, { recursive: true })
  const thinState = path.join(thinDir, 'state'); fs.mkdirSync(thinState, { recursive: true })
  const thinSessions = path.join(thinDir, 'sessions')
  const thinLogDir = path.join(thinSessions, '--E-rpg-dsh-dafeiyu--', 'session-thin')
  fs.mkdirSync(thinLogDir, { recursive: true })
  fs.writeFileSync(path.join(thinState, 'sessions.json'), JSON.stringify({
    'session-thin': { title: '瘦身会话', cwd: thinWd },
    'session-thin2': { title: '瘦身会话2', cwd: thinWd },
    'session-thin3': { title: '瘦身会话3', cwd: thinWd },
    'session-thin4': { title: '瘦身会话4', cwd: thinWd },
    'session-thin5': { title: '瘦身会话5', cwd: thinWd },
  }))
  const thinCfg = { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: thinSessions }
  const thinMarker = '<ctxmark p="dsh-context-replace" t="11:20:00">0100</ctxmark>'
  const thinBase = '## 瘦身测试 base\n\n这是 base 内容，足够长用于自检。'
  ctxInit({ config: thinCfg, stateDir: thinState, sid: 'session-thin', baseText: thinBase, marker: thinMarker })
  saveTagState(thinState, 'session-thin', { next: 101, entries: { '0': { tag: thinMarker, t: '2026-12-19T11:20:00+08:00', kind: 'text' } }, order: ['0'] })
  const tagT = Date.parse('2026-12-19T11:20:00+08:00')
  const mkLog = (crossRef) => {
    let seq = 0
    const ev = (type, data, extra = {}, timeOverride) => ({ seq: seq++, type, time: timeOverride !== undefined ? timeOverride : tagT - 60000 + seq * 1000, data, ...extra })
    const arr = [
      ev('permission/preset', { preset: 'standard' }),
      ev('sandbox/mode', { mode: 'full-access' }),
      ev('approval/policy', { policy: 'never' }),
      ev('turn/start', { turn: 1 }),
      ev('step/start', { turn: 1, step: 1 }),
      ev('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: '旧用户消息' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
      ev('assistant/message', { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '旧回复' }] }, usage: {} }, { surfaceOp: 'append' }),
      ev('step/end', { turn: 1, step: 1 }),
      ev('turn/end', { turn: 1 }),
      ev('turn/start', { turn: 2 }),
      ev('step/start', { turn: 2, step: 1 }),
      ev('user/message', { id: 'u2', role: 'user', content: [{ type: 'text', text: '这一轮是 marker 所在的用户消息，文本要足够长才能截取二十到六十字的原文片段用于测试' }], source: { kind: 'user' } }, { surfaceOp: 'append' }, tagT - 800),
      ev('user/message', { id: 'u2i', role: 'user', content: [{ type: 'text', text: 'runtime' }], source: { kind: 'runtime-context' } }, { surfaceOp: 'append' }),
      ev('request/header', { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash' } }, reason: 'resume' }),
      ev('developer/message', { turn: 2, step: 1, headerSeq: 13, message: { role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'text', text: '工具变更' }] } }, { surfaceOp: 'append' }),
      ev('assistant/message', { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: '第二轮回复' }] }, usage: {} }, { surfaceOp: 'append' }),
      ev('step/end', { turn: 2, step: 1 }),
      ev('turn/end', { turn: 2 }),
      ev('turn/start', { turn: 3 }),
      ev('step/start', { turn: 3, step: 1 }),
      ev('user/message', { id: 'u3', role: 'user', content: [{ type: 'text', text: '更晚的消息' }], source: { kind: 'user' } }, { surfaceOp: 'append', sourceEventSeqs: crossRef ? [5] : [11] }),
      ev('assistant/message', { turn: 3, step: 1, message: { id: 'a3', role: 'assistant', content: [{ type: 'text', text: '第三轮回复' }] }, usage: {} }, { surfaceOp: 'append' }),
      ev('step/end', { turn: 3, step: 1 }),
      ev('turn/end', { turn: 3 }),
    ]
    return arr
  }
  const writeZstdLog = (logPath, header, events) => {
    const opts = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
    const frames = [zlib.zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n', 'utf8'), opts)]
    for (let i = 0; i < events.length; i += 4) frames.push(zlib.zstdCompressSync(Buffer.from(events.slice(i, i + 4).map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8'), opts))
    fs.writeFileSync(logPath, Buffer.concat(frames))
  }
  const readZstdLog = (logPath) => {
    const buf = fs.readFileSync(logPath); const scan = scanLogFrames(buf)
    const texts = scan.frames.map((f) => zlib.zstdDecompressSync(buf.subarray(f.start, f.end)).toString('utf8'))
    const lines = texts.map((t) => t.split('\n').filter(Boolean))
    return { header: JSON.parse(lines[0][0]), events: lines.slice(1).flat().map((l) => JSON.parse(l)) }
  }
  const thinHeader = { type: 'session', version: 4, id: 'session-thin', createdAt: 1, cwd: thinWd, isSeeded: false, delegationDepth: 0 }
  const logPath = path.join(thinLogDir, 'session.v4.jsonl.zstd')
  writeZstdLog(logPath, thinHeader, mkLog(false))
  const oldBytes = fs.readFileSync(logPath)
  const thinBasePath = path.join(thinWd, 'dsh-context-replace_memory', '瘦身会话_session-thin.md')
  const thinBaseRaw = fs.readFileSync(thinBasePath)
  const thinMetaRaw = fs.readFileSync(thinBasePath.replace(/\.md$/, '.meta.json'))
  let tr = ctxThin({ config: thinCfg, stateDir: thinState, sessionsRoot: thinSessions, sid: 'session-thin', activeSids: [] })
  ok('ctx_thin: 瘦身成功', tr.ok && tr.changed && tr.cutSeq === 9 && tr.keptFromTurn === 2 && tr.settingsKept === 3)
  ok('ctx_thin: 备份到 baseDir 同目录且内容等于原日志', !!tr.backupPath && path.dirname(tr.backupPath) === path.dirname(thinBasePath) && /_zstd_\d{8}-\d{4}\.zstd$/.test(path.basename(tr.backupPath)) && Buffer.compare(fs.readFileSync(tr.backupPath), oldBytes) === 0)
  const nl = readZstdLog(logPath)
  ok('ctx_thin: 新日志 header 保留、seq 从 0 连续', nl.header.version === 4 && nl.header.id === 'session-thin' && nl.events.every((e, i) => e.seq === i))
  ok('ctx_thin: 开头保留会话设置事件、事件数正确', nl.events[0].type === 'permission/preset' && nl.events[1].type === 'sandbox/mode' && nl.events[2].type === 'approval/policy' && nl.events.length === 18)
  ok('ctx_thin: 从 marker 所在 turn 开始（turn 重编号为 1）', nl.events[3].type === 'turn/start' && nl.events[3].data.turn === 1 && nl.events[5].type === 'user/message' && nl.events[5].data.content[0].text.includes('marker'))
  ok('ctx_thin: turn/step 同步重编号', nl.events[9].data.turn === 1 && nl.events[9].data.step === 1 && nl.events[12].data.turn === 2 && nl.events[13].data.turn === 2)
  ok('ctx_thin: headerSeq 与 sourceEventSeqs 引用重映射', nl.events[8].type === 'developer/message' && nl.events[8].data.headerSeq === 7 && nl.events[7].type === 'request/header' && JSON.stringify(nl.events[14].sourceEventSeqs) === '[5]')
  const thinMetaPath = thinBasePath.replace(/\.md$/, '.meta.json')
  const thinMetaBefore = JSON.parse(thinMetaRaw.toString('utf8'))
  const thinMetaAfter = JSON.parse(fs.readFileSync(thinMetaPath, 'utf8'))
  ok('ctx_thin: base 未动', Buffer.compare(fs.readFileSync(thinBasePath), thinBaseRaw) === 0)
  ok('ctx_thin: 瘦身后 meta.marker 换成保留区原文片段（非 ctxmark 标签、20–60 字、不在 base 里）', tr.markerReset === true && !!tr.newMarker && thinMetaAfter.marker === tr.newMarker && tr.newMarker.startsWith('这一轮是 marker 所在的用户消息') && [...tr.newMarker].length >= 20 && [...tr.newMarker].length <= 60 && !thinBase.includes(tr.newMarker) && tr.newMarker !== thinMarker && thinMetaAfter.baseBytes === thinMetaBefore.baseBytes && typeof tr.previousMarker === 'string' && tr.warning === undefined)
  const tagStateAfter = loadTagState(thinState, 'session-thin')
  ok('ctx_thin: 瘦身后该会话 tags 分配表重置（next 保留、entries/order 清空）', tagStateAfter.next === 101 && Object.keys(tagStateAfter.entries).length === 0 && tagStateAfter.order.length === 0)
  const tr2 = ctxThin({ config: thinCfg, stateDir: thinState, sessionsRoot: thinSessions, sid: 'session-thin', activeSids: [] })
  ok('ctx_thin: 再次调用不重复瘦身', tr2.ok && tr2.changed === false)
  assert.throws(() => ctxThin({ config: thinCfg, stateDir: thinState, sessionsRoot: thinSessions, sid: 'session-thin', activeSids: ['session-thin'] }), /正在运行/)
  passed++; console.log('ok', passed, 'ctx_thin: 活跃会话拒绝')
  assert.throws(() => ctxThin({ config: thinCfg, stateDir: thinState, sessionsRoot: thinSessions, sid: 'session-thin2', activeSids: [] }), /还没有 base/)
  passed++; console.log('ok', passed, 'ctx_thin: 没有 base 的会话拒绝')
  const thinLogDir2 = path.join(thinSessions, '--E-rpg-dsh-dafeiyu--', 'session-thin2'); fs.mkdirSync(thinLogDir2, { recursive: true })
  ctxInit({ config: thinCfg, stateDir: thinState, sid: 'session-thin2', baseText: thinBase, marker: thinMarker })
  saveTagState(thinState, 'session-thin2', { next: 101, entries: { '0': { tag: thinMarker, t: '2026-12-19T11:20:00+08:00', kind: 'text' } }, order: ['0'] })
  const logPath2 = path.join(thinLogDir2, 'session.v4.jsonl.zstd')
  writeZstdLog(logPath2, { ...thinHeader, id: 'session-thin2' }, mkLog(true))
  const crossBefore = fs.readFileSync(logPath2)
  assert.throws(() => ctxThin({ config: thinCfg, stateDir: thinState, sessionsRoot: thinSessions, sid: 'session-thin2', activeSids: [] }), /指向被清理前缀/)
  passed++; console.log('ok', passed, 'ctx_thin: 保留区跨引用时报错')
  ok('ctx_thin: 报错时不改日志', Buffer.compare(fs.readFileSync(logPath2), crossBefore) === 0)
  // 保留区首表面不是 system/message 时，保留区里的 system/message（system-prompt 更新）要删掉，否则 DSH 校验报缺受保护头
  const thinLogDir3 = path.join(thinSessions, '--E-rpg-dsh-dafeiyu--', 'session-thin3'); fs.mkdirSync(thinLogDir3, { recursive: true })
  ctxInit({ config: thinCfg, stateDir: thinState, sid: 'session-thin3', baseText: thinBase, marker: thinMarker })
  saveTagState(thinState, 'session-thin3', { next: 101, entries: { '0': { tag: thinMarker, t: '2026-12-19T11:20:00+08:00', kind: 'text' } }, order: ['0'] })
  const ev3 = mkLog(false)
  ev3.splice(21, 0, { seq: 0, type: 'system/message', time: tagT, data: { turn: 3, step: 1, message: { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '系统更新' }] } }, surfaceOp: 'append' })
  ev3.forEach((e, i) => { e.seq = i })
  const logPath3 = path.join(thinLogDir3, 'session.v4.jsonl.zstd')
  writeZstdLog(logPath3, { ...thinHeader, id: 'session-thin3' }, ev3)
  const tr3 = ctxThin({ config: thinCfg, stateDir: thinState, sessionsRoot: thinSessions, sid: 'session-thin3', activeSids: [] })
  ok('ctx_thin: 保留区非首个表面的 system/message 被删掉后校验通过', tr3.ok && tr3.changed && tr3.droppedSystemMessages === 1)
  const nl3 = readZstdLog(logPath3)
  ok('ctx_thin: 新日志里不再有非首表面 system/message', !nl3.events.some((e) => e.type === 'system/message') && nl3.events.every((e, i) => e.seq === i))
  // 会话标题保留：被清理前缀里最后一条 session/title 要复制到新日志开头，否则瘦身后标题变「未命名」
  const thinLogDir4 = path.join(thinSessions, '--E-rpg-dsh-dafeiyu--', 'session-thin4'); fs.mkdirSync(thinLogDir4, { recursive: true })
  ctxInit({ config: thinCfg, stateDir: thinState, sid: 'session-thin4', baseText: thinBase, marker: thinMarker })
  saveTagState(thinState, 'session-thin4', { next: 101, entries: { '0': { tag: thinMarker, t: '2026-12-19T11:20:00+08:00', kind: 'text' } }, order: ['0'] })
  const ev4 = mkLog(false)
  ev4.splice(3, 0, { seq: 0, type: 'session/title', time: tagT - 30000, data: { title: '瘦身前的标题', messageSeqs: [], source: { kind: 'user' } } })
  ev4.forEach((e, i) => { e.seq = i })
  const hIdx4 = ev4.findIndex((e) => e.type === 'request/header')
  for (const e of ev4) if (e.type === 'developer/message' && e.data && typeof e.data.headerSeq === 'number') e.data.headerSeq = hIdx4
  const logPath4 = path.join(thinLogDir4, 'session.v4.jsonl.zstd')
  writeZstdLog(logPath4, { ...thinHeader, id: 'session-thin4' }, ev4)
  const tr4 = ctxThin({ config: thinCfg, stateDir: thinState, sessionsRoot: thinSessions, sid: 'session-thin4', activeSids: [] })
  ok('ctx_thin: 被清理前缀里的 session/title 被保留', tr4.ok && tr4.changed && tr4.keptTitle === '瘦身前的标题')
  const nl4 = readZstdLog(logPath4)
  ok('ctx_thin: 标题事件在设置之后、turn 开始之前，messageSeqs 清空', nl4.events[3].type === 'session/title' && nl4.events[3].data.title === '瘦身前的标题' && Array.isArray(nl4.events[3].data.messageSeqs) && nl4.events[3].data.messageSeqs.length === 0 && nl4.events[4].type === 'turn/start')
  const tr4b = ctxThin({ config: thinCfg, stateDir: thinState, sessionsRoot: thinSessions, sid: 'session-thin4', activeSids: [] })
  ok('ctx_thin: 带保留标题时再次调用仍是 already-thin（不重复瘦身）', tr4b.ok && tr4b.changed === false && tr4b.reason === 'already-thin')
  // 受保护 system 头：前缀里有 system/message、保留区首表面不是 system/message 时，复制前缀最后一条作为头插到保留区开头
  const thinLogDir5 = path.join(thinSessions, '--E-rpg-dsh-dafeiyu--', 'session-thin5'); fs.mkdirSync(thinLogDir5, { recursive: true })
  ctxInit({ config: thinCfg, stateDir: thinState, sid: 'session-thin5', baseText: thinBase, marker: thinMarker })
  saveTagState(thinState, 'session-thin5', { next: 101, entries: { '0': { tag: thinMarker, t: '2026-12-19T11:20:00+08:00', kind: 'text' } }, order: ['0'] })
  const ev5 = mkLog(false)
  ev5.splice(5, 0, { seq: 0, type: 'system/message', time: tagT - 59000, data: { turn: 1, step: 1, message: { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '原始系统提示头' }] } }, surfaceOp: 'append' })
  ev5.forEach((e, i) => { e.seq = i })
  const i3s = ev5.findIndex((e) => e.type === 'step/start' && e.data.turn === 3)
  ev5.splice(i3s + 1, 0, { seq: 0, type: 'system/message', time: tagT + 5000, data: { turn: 3, step: 1, message: { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '系统更新' }] } }, surfaceOp: 'append' })
  ev5.forEach((e, i) => { e.seq = i })
  const hIdx5 = ev5.findIndex((e) => e.type === 'request/header')
  for (const e of ev5) if (e.type === 'developer/message' && e.data && typeof e.data.headerSeq === 'number') e.data.headerSeq = hIdx5
  const logPath5 = path.join(thinLogDir5, 'session.v4.jsonl.zstd')
  writeZstdLog(logPath5, { ...thinHeader, id: 'session-thin5' }, ev5)
  const tr5 = ctxThin({ config: thinCfg, stateDir: thinState, sessionsRoot: thinSessions, sid: 'session-thin5', activeSids: [] })
  ok('ctx_thin: 缺受保护头时复制前缀最后一条 system/message 作为头（carriedSystemHead）', tr5.ok && tr5.changed && tr5.carriedSystemHead === true && tr5.droppedSystemMessages === 0)
  const nl5 = readZstdLog(logPath5)
  const head5 = nl5.events.find((e) => e.type === 'system/message')
  ok('ctx_thin: 受保护头在保留区第一个 step 开头（surfaceOp append、turn/step 对齐、内容来自前缀）', !!head5 && head5.seq === 5 && head5.surfaceOp === 'append' && head5.data.turn === 1 && head5.data.step === 1 && head5.data.message.content[0].text === '原始系统提示头' && nl5.events[4].type === 'step/start' && nl5.events[6].type === 'user/message')
  ok('ctx_thin: 有受保护头后保留区的 system/message 不再被删', nl5.events.filter((e) => e.type === 'system/message').length === 2 && nl5.events.some((e) => e.type === 'system/message' && e.data.message.content[0].text === '系统更新'))

  // 21. DSH 退出后瘦身指定会话的一次性脚本（thin-on-exit.mjs）：两个参数 <sid> <是否拉起DSH>
  {
    const xtCfgPath = path.join(thinDir, 'xt-config.json')
    fs.writeFileSync(xtCfgPath, JSON.stringify({ sessionsRoot: thinSessions }))
    const smapPath = path.join(thinState, 'sessions.json')
    const smap = JSON.parse(fs.readFileSync(smapPath, 'utf8'))
    smap['session-thin7'] = { title: '瘦身会话7', cwd: thinWd }
    smap['session-thin8'] = { title: '瘦身会话8', cwd: thinWd }
    fs.writeFileSync(smapPath, JSON.stringify(smap))
    for (const sid of ['session-thin7', 'session-thin8']) {
      const dir = path.join(thinSessions, '--E-rpg-dsh-dafeiyu--', sid); fs.mkdirSync(dir, { recursive: true })
      ctxInit({ config: thinCfg, stateDir: thinState, sid, baseText: thinBase, marker: thinMarker })
      saveTagState(thinState, sid, { next: 101, entries: { '0': { tag: thinMarker, t: '2026-12-19T11:20:00+08:00', kind: 'text' } }, order: ['0'] })
      writeZstdLog(path.join(dir, 'session.v4.jsonl.zstd'), { ...thinHeader, id: sid }, mkLog(false))
    }
    const log7 = path.join(thinSessions, '--E-rpg-dsh-dafeiyu--', 'session-thin7', 'session.v4.jsonl.zstd')
    const log8 = path.join(thinSessions, '--E-rpg-dsh-dafeiyu--', 'session-thin8', 'session.v4.jsonl.zstd')
    const before7 = fs.statSync(log7).size, before8 = fs.statSync(log8).size
    const errOf = (fn) => { try { fn(); return '' } catch (e) { return String((e && e.message) || e) } }

    ok('thin-on-exit: 缺 sid / sid 格式不对 / 第二个参数非法 / 多余参数都报错', /用法/.test(errOf(() => parseArgs([]))) && /格式不对/.test(errOf(() => parseArgs(['abc', 'true']))) && /只能是/.test(errOf(() => parseArgs(['session-x', 'maybe']))) && /只接受两个参数/.test(errOf(() => parseArgs(['session-x', 'true', 'extra']))))
    ok('thin-on-exit: 参数解析为 sid + pullUp（第二个参数缺省 false）', parseArgs(['session-x']).pullUp === false && parseArgs(['session-x', 'true']).pullUp === true && parseArgs(['session-x', 'FALSE']).pullUp === false)

    let killed = 0, started = 0, startedExe = ''
    const deps1 = { sleep: async () => {}, settleMs: 0, findDsh: async () => ({ pid: 4242, exePath: 'E:\\fake\\DSH NEXT.exe' }), killDsh: async () => { killed++ }, dshAlive: async () => false, startDsh: async (exe) => { started++; startedExe = exe }, thin: (a) => ctxThin(a) }
    const xr1 = await runThinOnExit({ sid: 'session-thin7', pullUp: false, configPath: xtCfgPath, delayMs: 0, deps: deps1 })
    ok('thin-on-exit: 杀 DSH 后只瘦指定 sid（其它会话不动），默认不拉起 DSH', xr1.ok === true && killed === 1 && started === 0 && xr1.killed === true && xr1.startedDsh === false && xr1.thin && xr1.thin.changed === true && xr1.thin.beforeBytes === before7 && xr1.thin.afterBytes < before7 && fs.statSync(log7).size === xr1.thin.afterBytes && fs.statSync(log8).size === before8)
    ok('thin-on-exit: 备份原日志、写 thin-on-exit.log', !!xr1.thin.backupPath && fs.existsSync(xr1.thin.backupPath) && fs.readFileSync(path.join(thinState, 'thin-on-exit.log'), 'utf8').includes('thinned session-thin7'))

    const deps2 = { sleep: async () => {}, settleMs: 0, findDsh: async () => ({ pid: 4242, exePath: 'E:\\fake\\DSH NEXT.exe' }), killDsh: async () => { killed++ }, dshAlive: async () => false, startDsh: async (exe) => { started++; startedExe = exe }, thin: (a) => ctxThin(a) }
    const xr2 = await runThinOnExit({ sid: 'session-thin8', pullUp: true, configPath: xtCfgPath, delayMs: 0, deps: deps2 })
    ok('thin-on-exit: pullUp=true 时瘦身后用原 DSH exe 路径拉起 DSH', xr2.ok === true && xr2.startedDsh === true && started === 1 && startedExe === 'E:\\fake\\DSH NEXT.exe' && xr2.thin && xr2.thin.changed === true)

    let killed3 = 0
    const deps3 = { sleep: async () => {}, settleMs: 0, findDsh: async () => null, killDsh: async () => { killed3++ }, dshAlive: async () => false, startDsh: async () => { started++ }, thin: (a) => ctxThin(a) }
    const xr3 = await runThinOnExit({ sid: 'session-nope', pullUp: false, configPath: xtCfgPath, delayMs: 0, deps: deps3 })
    ok('thin-on-exit: DSH 未运行时不杀进程直接瘦身，瘦身失败记错误不抛', killed3 === 0 && xr3.ok === false && typeof xr3.error === 'string' && xr3.error.length > 0)
    const wcmd = buildWorkerCommandLine({ nodePath: 'E:\\node\\node.exe', sid: 'session-x', pullUp: true, configPath: 'E:\\cfg\\config.json', dshHome: 'E:\\rpg\\dsh\\dsh-home' })
    const wcmdNoHome = buildWorkerCommandLine({ nodePath: 'E:\\node\\node.exe', sid: 'session-y', pullUp: false, configPath: 'E:\\cfg\\config.json' })
    ok('thin-on-exit: worker 命令行带引号、参数顺序正确、DSH_HOME 随参数传入（CIM 创建不继承用户环境）', /^"E:\\node\\node\.exe" ".+thin-on-exit\.mjs" --worker session-x true "E:\\cfg\\config\.json" "E:\\rpg\\dsh\\dsh-home"$/.test(wcmd) && wcmdNoHome === '"E:\\node\\node.exe" "' + wcmd.split('"')[3] + '" --worker session-y false "E:\\cfg\\config.json"')
    fs.rmSync(xtCfgPath, { force: true })
  }
}

// 16. 配置解析失败：记 configError，在提醒与工具返回里提示
const cdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-cfg-'))
const goodCfg = path.join(cdir, 'config.json')
fs.writeFileSync(goodCfg, JSON.stringify({ replace: { enabled: true }, autoBackup: false }))
let lcfg = loadConfig(goodCfg)
ok('config: 正常配置无 configError 且合并默认', !lcfg.configError && lcfg.replace.passThroughOnError === false && lcfg.autoBackup === false)
const badCfg = path.join(cdir, 'broken.json')
fs.writeFileSync(badCfg, '{"replace": {"enabled": true},}')
lcfg = loadConfig(badCfg)
ok('config: JSON 写坏记 configError 并回退默认', !!lcfg.configError && lcfg.configError.includes('解析失败') && lcfg.replace.enabled === true && lcfg.replace.passThroughOnError === false)
ok('config: 不存在的配置文件不算错误', !loadConfig(path.join(cdir, 'nope.json')).configError)
const nudgeWarn = decideNudge({ config: { ...cfgN, configError: lcfg.configError }, stateDir, sid: 'session-abc-warn', files: filesOldBase, growth: 60000, messages: nmsgs })
ok('nudge: 配置解析失败在提醒里提示', nudgeWarn.nudge === true && nudgeWarn.text.includes('[配置警告]') && nudgeWarn.text.includes('解析失败'))
const procWarn = ctxProcess({ config: { ...pcfgO, configError: lcfg.configError }, stateDir: pstate, sid: 'session-p' })
ok('ctx_process: 返回 configError', procWarn.configError === lcfg.configError)
// 16b. 配置支持 // 与 /* */ 注释和 BOM 头（字段说明直接写在 config.json 里）
const commentsCfg = path.join(cdir, 'comments.json')
fs.writeFileSync(commentsCfg, '\uFEFF{\n  // 行注释\n  /* 块注释 */\n  "replace": { "enabled": false }, // 行尾注释\n  "nudgeText": "a//b 不是注释 /* 也不是 */"\n}\n')
lcfg = loadConfig(commentsCfg)
ok('config: 支持 // 与 /* */ 注释和 BOM 头（字符串里的 // 不误剥）', !lcfg.configError && lcfg.replace.enabled === false && lcfg.nudgeText === 'a//b 不是注释 /* 也不是 */')

// 17. ctx_toggle 禁用/启用
const tgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-toggle-'))
const tgWd = path.join(tgDir, 'wd'); fs.mkdirSync(tgWd, { recursive: true })
const tgState = path.join(tgDir, 'state'); fs.mkdirSync(tgState, { recursive: true })
fs.writeFileSync(path.join(tgState, 'sessions.json'), JSON.stringify({ 'session-tg': { title: '开关测试', cwd: tgWd }, 'session-tg2': { title: '开关测试2', cwd: tgWd } }))
const tgCfg = { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: '' }
ctxInit({ config: tgCfg, stateDir: tgState, sid: 'session-tg', baseText: base1, marker: marker1 })
let tgr = ctxToggle({ config: tgCfg, stateDir: tgState, sid: 'session-tg', action: 'disable' })
ok('ctx_toggle: 禁用后 base/meta 加 _disable 后缀', tgr.ok === true && tgr.action === 'disabled' && fs.existsSync(path.join(tgWd, 'dsh-context-replace_memory', '开关测试_session-tg_disable.md')) && fs.existsSync(path.join(tgWd, 'dsh-context-replace_memory', '开关测试_session-tg_disable.meta.json')))
ok('ctx_toggle: 禁用后状态 closed', ctxStatus({ config: tgCfg, stateDir: tgState, sid: 'session-tg' }).closed === true)
tgr = ctxToggle({ config: tgCfg, stateDir: tgState, sid: 'session-tg', action: 'disable' })
ok('ctx_toggle: 已禁用再禁用提示', tgr.ok === false && tgr.message.includes('已禁用上下文替换功能'))
tgr = ctxToggle({ config: tgCfg, stateDir: tgState, sid: 'session-tg', action: 'enable' })
ok('ctx_toggle: 启用去掉后缀恢复', tgr.ok === true && tgr.action === 'enabled' && fs.existsSync(path.join(tgWd, 'dsh-context-replace_memory', '开关测试_session-tg.md')) && ctxStatus({ config: tgCfg, stateDir: tgState, sid: 'session-tg' }).exists === true)
tgr = ctxToggle({ config: tgCfg, stateDir: tgState, sid: 'session-tg', action: 'enable' })
ok('ctx_toggle: 已启用再启用提示', tgr.ok === false && tgr.message.includes('启用状态'))
tgr = ctxToggle({ config: tgCfg, stateDir: tgState, sid: 'session-tg2', action: 'disable' })
ok('ctx_toggle: 没 base 的会话禁用给出提示', tgr.ok === false && tgr.message.includes('还没有 base'))
assert.throws(() => ctxToggle({ config: tgCfg, stateDir: tgState, sid: 'session-tg', action: 'bogus' }), /disable/)
passed++; console.log('ok', passed, 'ctx_toggle: 非法 action 报错')

// 18. ctx_incr 提交前自动备份
const bkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-bak-'))
const bkWd = path.join(bkDir, 'wd'); fs.mkdirSync(bkWd, { recursive: true })
const bkState = path.join(bkDir, 'state'); fs.mkdirSync(bkState, { recursive: true })
fs.writeFileSync(path.join(bkState, 'sessions.json'), JSON.stringify({ 'session-bk': { title: '备份测试', cwd: bkWd } }))
const bkCfg = { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: '' }
ctxInit({ config: bkCfg, stateDir: bkState, sid: 'session-bk', baseText: base1, marker: marker1 })
ctxIncr({ config: bkCfg, stateDir: bkState, sid: 'session-bk', baseText: base2, marker: marker2 })
const markerBk3 = 'type="text" time="2026-12-18 12:06:00">m333</acp>'
const bkRes = ctxIncr({ config: bkCfg, stateDir: bkState, sid: 'session-bk', baseText: base2 + '\n\n第三版', marker: markerBk3 })
ok('backup: ctx_incr 自动备份旧 base/meta 到同目录', Array.isArray(bkRes.backup) && bkRes.backup.length === 2 && path.dirname(bkRes.backup[0]) === path.dirname(bkRes.basePath) && /^备份测试_session-bk_\d{8}-\d{4}(-\d+)?\.md$/.test(path.basename(bkRes.backup[0])) && /^备份测试_session-bk_\d{8}-\d{4}(-\d+)?\.meta\.json$/.test(path.basename(bkRes.backup[1])))
ok('backup: 备份内容是旧 base', fs.readFileSync(bkRes.backup[0], 'utf8') === base2)
const bkResOff = ctxIncr({ config: { ...bkCfg, autoBackup: false }, stateDir: bkState, sid: 'session-bk', baseText: base2 + '\n\n第三版\n四', marker: 'type="text" time="2026-12-18 12:07:00">m444</acp>' })
ok('backup: autoBackup=false 不备份', Array.isArray(bkResOff.backup) && bkResOff.backup.length === 0)

// 18b. autoBackupKeep：按会话只保留最新 N 份（默认 3），0 不自动删，不碰别的会话备份
const bkBaseDir = path.dirname(bkRes.basePath)
const bkGen = []
for (let i = 0; i < 4; i++) {
  bkGen.push(ctxIncr({ config: bkCfg, stateDir: bkState, sid: 'session-bk', baseText: base2 + '\n\n第' + (i + 5) + '版', marker: 'type="text" time="2026-12-18 12:1' + i + ':00">m55' + i + '</acp>' }))
}
const bkNames = () => fs.readdirSync(bkBaseDir).filter((f) => /^备份测试_session-bk_\d{8}-\d{4}(-\d+)?(\.md|\.meta\.json)$/.test(f))
const bkKept = bkNames().filter((f) => f.endsWith('.md')).sort()
const bkNewest = bkGen.slice(-3).map((r) => path.basename(r.backup[0])).sort()
ok('autoBackupKeep: 默认保留最新 3 份（md+meta 成对）', bkKept.length === 3 && JSON.stringify(bkKept) === JSON.stringify(bkNewest) && bkNames().filter((f) => f.endsWith('.meta.json')).length === 3 && !fs.existsSync(bkRes.backup[0]) && bkGen[3].pruned.length === 2 && bkGen[0].pruned.length === 0)
const bkOther = path.join(bkBaseDir, '别的会话_session-other_20260101-0000.md')
fs.writeFileSync(bkOther, 'other')
const bkKeep0 = ctxIncr({ config: { ...bkCfg, autoBackupKeep: 0 }, stateDir: bkState, sid: 'session-bk', baseText: base2 + '\n\n第9版', marker: 'type="text" time="2026-12-18 12:19:00">m559</acp>' })
ok('autoBackupKeep=0: 不自动删', bkKeep0.pruned.length === 0 && bkNames().filter((f) => f.endsWith('.md')).length === 4 && fs.existsSync(bkOther))
const bkKeep1 = ctxIncr({ config: { ...bkCfg, autoBackupKeep: 1 }, stateDir: bkState, sid: 'session-bk', baseText: base2 + '\n\n第10版', marker: 'type="text" time="2026-12-18 12:20:00">m560</acp>' })
ok('autoBackupKeep=1: 只留最新 1 份且不碰别的会话', bkNames().filter((f) => f.endsWith('.md')).length === 1 && path.basename(bkKeep1.backup[0]) === bkNames().find((f) => f.endsWith('.md')) && fs.existsSync(bkOther))

// 19. ctx_append：按 marker 区间从会话日志取原文追加
if (typeof zlib.zstdCompressSync === 'function') {
  const apDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-append-'))
  const apWd = path.join(apDir, 'wd'); fs.mkdirSync(apWd, { recursive: true })
  const apState = path.join(apDir, 'state'); fs.mkdirSync(apState, { recursive: true })
  const apSessions = path.join(apDir, 'sessions')
  const apLogDir = path.join(apSessions, '--E-rpg-dsh-dafeiyu--', 'session-append'); fs.mkdirSync(apLogDir, { recursive: true })
  fs.writeFileSync(path.join(apState, 'sessions.json'), JSON.stringify({ 'session-append': { title: '追加测试', cwd: apWd } }))
  const apCfg = { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: apSessions }
  const oldTag = '<ctxmark p="dsh-context-replace" t="11:00:00">0200</ctxmark>'
  const newTag = '<ctxmark p="dsh-context-replace" t="11:05:00">0201</ctxmark>'
  const apBase = '## base\n\n追加测试的 base，足够长的内容用于校验自检。'
  ctxInit({ config: apCfg, stateDir: apState, sid: 'session-append', baseText: apBase, marker: oldTag })
  saveTagState(apState, 'session-append', { next: 202, entries: { '0': { tag: oldTag, t: '2026-12-19T11:00:00+08:00', kind: 'text' }, '1': { tag: newTag, t: '2026-12-19T11:05:00+08:00', kind: 'text' } }, order: ['0', '1'] })
  const T0 = Date.parse('2026-12-19T11:00:00+08:00')
  let sq = 0
  const mkA = (type, data, extra = {}, tm) => ({ seq: sq++, type, time: tm !== undefined ? tm : T0 - 30000 + sq * 1000, data, ...extra })
  const apEvents = [
    mkA('user/message', { id: 'u0', role: 'user', content: [{ type: 'text', text: '旧 marker 这条原话' }], source: { kind: 'user' } }, { surfaceOp: 'append' }, T0 - 1000),
    mkA('assistant/message', { turn: 1, step: 1, message: { id: 'a0', role: 'assistant', content: [{ type: 'text', text: '旧 marker 后的回复' }] }, usage: {} }, { surfaceOp: 'append' }, T0 + 1000),
    mkA('user/message', { id: 'r1', role: 'user', content: [{ type: 'text', text: '<system-reminder>注入</system-reminder>' }, { type: 'text', text: '<ctxmark p="dsh-context-replace" t="11:01:00">0200</ctxmark>\n中间的用户原话' }], source: { kind: 'user' } }, { surfaceOp: 'append' }, T0 + 2000),
    mkA('user/message', { id: 'i1', role: 'user', content: [{ type: 'text', text: 'runtime 注入' }], source: { kind: 'runtime-context' } }, { surfaceOp: 'append' }, T0 + 2500),
    mkA('assistant/message', { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '中间回复 <ctxmark p="dsh-context-replace" t="11:02:00">0201</ctxmark> 结束' }] }, usage: {} }, { surfaceOp: 'append' }, T0 + 3000),
    mkA('user/message', { id: 'new', role: 'user', content: [{ type: 'text', text: '新 marker 这条不进 base' }], source: { kind: 'user' } }, { surfaceOp: 'append' }, T0 + 300000),
  ]
  const apHeader = { type: 'session', version: 4, id: 'session-append', createdAt: 1, cwd: apWd, isSeeded: false, delegationDepth: 0 }
  const zOpts = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
  const apLogPath = path.join(apLogDir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(apLogPath, Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(JSON.stringify(apHeader) + '\n', 'utf8'), zOpts),
    ...apEvents.map((e) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n', 'utf8'), zOpts)),
  ]))
  const apRes = ctxAppend({ config: apCfg, stateDir: apState, sessionsRoot: apSessions, sid: 'session-append' })
  ok('ctx_append: 追加 4 段且只取原话和回复正文', apRes.ok === true && apRes.changed === true && apRes.appended === 4 && apRes.items.map((x) => x.seq + ':' + x.role).join(',') === '0:user,1:assistant,2:user,4:assistant')
  const apBaseAfter = fs.readFileSync(apRes.basePath, 'utf8')
  ok('ctx_append: 按段头追加、清掉标签、跳过注入', apBaseAfter.startsWith(apBase) && apBaseAfter.includes('--- [seq0] user (') && apBaseAfter.includes('旧 marker 这条原话') && apBaseAfter.includes('--- [seq2] user (') && apBaseAfter.includes('中间的用户原话') && apBaseAfter.includes('--- [seq4] assistant (') && !apBaseAfter.includes('<ctxmark') && !apBaseAfter.includes('<system-reminder>') && !apBaseAfter.includes('runtime 注入') && !apBaseAfter.includes('新 marker 这条不进 base'))
  const apMeta = JSON.parse(fs.readFileSync(path.join(apWd, 'dsh-context-replace_memory', '追加测试_session-append.meta.json'), 'utf8'))
  ok('ctx_append: 不改 meta/marker', apMeta.marker === oldTag && apMeta.baseBytes === Buffer.byteLength(apBase))
  assert.throws(() => ctxAppend({ config: apCfg, stateDir: apState, sessionsRoot: apSessions, sid: 'session-append', newMarker: oldTag }), /相同/)
  passed++; console.log('ok', passed, 'ctx_append: 新旧 marker 相同报错')
  const apIncr = ctxIncr({ config: apCfg, stateDir: apState, sid: 'session-append', baseText: apBaseAfter, marker: newTag })
  ok('ctx_append: 追加后 ctx_incr 可提交', apIncr.ok === true && ctxCheck({ config: apCfg, stateDir: apState, sid: 'session-append' }).ok === true)
}

// 19b. ctx_inspect：读目标会话 marker 之后的内容（排障，只读）
if (typeof zlib.zstdCompressSync === 'function') {
  const inDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-inspect-'))
  const inWd = path.join(inDir, 'wd'); fs.mkdirSync(inWd, { recursive: true })
  const inState = path.join(inDir, 'state'); fs.mkdirSync(inState, { recursive: true })
  const inSessions = path.join(inDir, 'sessions')
  const inLogDir = path.join(inSessions, '--E-rpg-dsh-dafeiyu--', 'session-inspect'); fs.mkdirSync(inLogDir, { recursive: true })
  fs.writeFileSync(path.join(inState, 'sessions.json'), JSON.stringify({ 'session-inspect': { title: '排障测试', cwd: inWd } }))
  const inCfg = { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: inSessions }
  const inOldTag = '<ctxmark p="dsh-context-replace" t="12:00:00">0300</ctxmark>'
  const inBase = '## base\n\n排障测试的 base：这条是旧结论（base 文本足够长一些用于校验）。'
  ctxInit({ config: inCfg, stateDir: inState, sid: 'session-inspect', baseText: inBase, marker: inOldTag })
  saveTagState(inState, 'session-inspect', { next: 301, entries: { '0': { tag: inOldTag, t: '2026-12-19T12:00:00+08:00', kind: 'text' } }, order: ['0'] })
  const IT0 = Date.parse('2026-12-19T12:00:00+08:00')
  let iq = 0
  const mkI = (type, data, extra = {}, tm) => ({ seq: iq++, type, time: tm !== undefined ? tm : IT0 + iq * 1000, data, ...extra })
  const inEvents = [
    mkI('user/message', { id: 'u0', role: 'user', content: [{ type: 'text', text: inOldTag + '\nmarker 那条用户原话' }], source: { kind: 'user' } }, { surfaceOp: 'append' }, IT0),
    mkI('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: '思考不出现在结果里' }, { type: 'text', text: 'marker 之后的回复正文' }, { type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{"command":"echo boom"}' }] } }, { surfaceOp: 'append' }, IT0 + 1000),
    mkI('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'pwsh', arguments: '{"command":"echo boom"}' }, {}, IT0 + 1001),
    mkI('tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'boom: 报错行 42' }], isError: true } }, { surfaceOp: 'append' }, IT0 + 2000),
    mkI('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: '<system-reminder>注入块</system-reminder>' }, { type: 'text', text: '<ctxmark p="dsh-context-replace" t="12:01:00">0301</ctxmark>\n后面的新原话' }], source: { kind: 'user' } }, { surfaceOp: 'append' }, IT0 + 3000),
    mkI('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: '不该出现的思考' }, { type: 'text', text: '最后一条回复' }] } }, { surfaceOp: 'append' }, IT0 + 4000),
  ]
  const inHeader = { type: 'session', version: 4, id: 'session-inspect', createdAt: 1, cwd: inWd, isSeeded: false, delegationDepth: 0 }
  const inOpts = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
  const inLogPath = path.join(inLogDir, 'session.v4.jsonl.zstd')
  const inLogBytes = Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(JSON.stringify(inHeader) + '\n', 'utf8'), inOpts),
    ...inEvents.map((e) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n', 'utf8'), inOpts)),
  ])
  fs.writeFileSync(inLogPath, inLogBytes)
  const inRes = ctxInspect({ config: inCfg, stateDir: inState, sessionsRoot: inSessions, sid: 'session-inspect' })
  ok('ctx_inspect: 从 marker 那条起读到尾部（含原话/回复/工具调用/工具输出）', inRes.ok === true && inRes.markerSeq === 0 && inRes.text.includes('marker 那条用户原话') && inRes.text.includes('marker 之后的回复正文') && inRes.text.includes('tool_call pwsh') && inRes.text.includes('echo boom') && inRes.text.includes('tool_result pwsh [isError]') && inRes.text.includes('boom: 报错行 42') && inRes.text.includes('后面的新原话') && inRes.text.includes('最后一条回复'))
  const inBody = inRes.text.split('—— 以下为 marker 之后的内容')[1] || ''
  ok('ctx_inspect: 跳过思考、清掉 ctxmark 标签、默认不带 base 全文', !inRes.text.includes('思考不出现在结果里') && !inRes.text.includes('不该出现的思考') && !inBody.includes('<ctxmark') && !inRes.text.includes('这条是旧结论'))
  const inResBase = ctxInspect({ config: inCfg, stateDir: inState, sessionsRoot: inSessions, sid: 'session-inspect', includeBase: true })
  ok('ctx_inspect: includeBase=true 一并返回 base 全文', inResBase.text.includes('===== 目标会话 base 全文') && inResBase.text.includes(inBase))
  const inResLim = ctxInspect({ config: inCfg, stateDir: inState, sessionsRoot: inSessions, sid: 'session-inspect', limit: 2 })
  ok('ctx_inspect: limit 保留最近 N 项', inResLim.shownCount === 2 && inResLim.text.includes('最后一条回复') && !inResLim.text.includes('marker 那条用户原话') && inResLim.text.includes('limit 省略较早'))
  const inResCap = ctxInspect({ config: inCfg, stateDir: inState, sessionsRoot: inSessions, sid: 'session-inspect', maxChars: 120 })
  ok('ctx_inspect: maxChars 超限保留最近并说明省略', inResCap.shownCount >= 1 && inResCap.shownCount < inRes.shownCount && inResCap.text.includes('超长省略更早'))
  // 目标会话正在写日志（尾部有残帧）也要能读
  fs.writeFileSync(inLogPath, Buffer.concat([inLogBytes, Buffer.from([0x28, 0xB5, 0x2F, 0xFD, 0x00])]))
  const inResTorn = ctxInspect({ config: inCfg, stateDir: inState, sessionsRoot: inSessions, sid: 'session-inspect' })
  ok('ctx_inspect: 日志尾部有残帧时忽略残帧照样读', inResTorn.ok === true && inResTorn.text.includes('最后一条回复'))
  assert.throws(() => ctxInspect({ config: inCfg, stateDir: inState, sessionsRoot: inSessions, sid: 'session-other' }), /还没有 base/)
  passed++; console.log('ok', passed, 'ctx_inspect: 没有 base 的会话报错')
  // 只有 marker 一条、之后没有内容时的空态提示
  const in2Dir = path.join(inSessions, '--E-rpg-dsh-dafeiyu--', 'session-inspect2'); fs.mkdirSync(in2Dir, { recursive: true })
  fs.writeFileSync(path.join(inState, 'sessions.json'), JSON.stringify({ 'session-inspect': { title: '排障测试', cwd: inWd }, 'session-inspect2': { title: '空态测试', cwd: inWd } }))
  fs.writeFileSync(path.join(in2Dir, 'session.v4.jsonl.zstd'), Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(JSON.stringify({ ...inHeader, id: 'session-inspect2' }) + '\n', 'utf8'), inOpts),
    zlib.zstdCompressSync(Buffer.from(JSON.stringify({ seq: 0, type: 'user/message', time: IT0, data: { id: 'u0', role: 'user', content: [{ type: 'text', text: inOldTag }], source: { kind: 'user' } }, surfaceOp: 'append' }) + '\n', 'utf8'), inOpts),
  ]))
  ctxInit({ config: inCfg, stateDir: inState, sid: 'session-inspect2', baseText: inBase, marker: inOldTag })
  saveTagState(inState, 'session-inspect2', { next: 301, entries: { '0': { tag: inOldTag, t: '2026-12-19T12:00:00+08:00', kind: 'text' } }, order: ['0'] })
  const inResEmpty = ctxInspect({ config: inCfg, stateDir: inState, sessionsRoot: inSessions, sid: 'session-inspect2', includeBase: true })
  ok('ctx_inspect: marker 之后没有内容时给提示并可选带 base', inResEmpty.text.includes('marker 之后没有可显示的内容') && inResEmpty.text.includes(inBase))
}

// 19c. ctx_search：按关键词在 zstd 原始日志里查过去的消息（只读，不要求有 base）
if (typeof zlib.zstdCompressSync === 'function') {
  const seDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-search-'))
  const seWd = path.join(seDir, 'wd'); fs.mkdirSync(seWd, { recursive: true })
  const seState = path.join(seDir, 'state'); fs.mkdirSync(seState, { recursive: true })
  const seSessions = path.join(seDir, 'sessions')
  const seLogDir = path.join(seSessions, '--E-rpg-dsh-dafeiyu--', 'session-search'); fs.mkdirSync(seLogDir, { recursive: true })
  fs.writeFileSync(path.join(seState, 'sessions.json'), JSON.stringify({ 'session-search': { title: '搜索测试', cwd: seWd } }))
  const seCfg = { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: seSessions }
  const ST0 = Date.parse('2026-12-20T10:00:00+08:00')
  let sq = 0
  const mkS = (type, data, tm) => ({ seq: sq++, type, time: tm !== undefined ? tm : ST0 + sq * 1000, data, surfaceOp: 'append' })
  const longText = '前面无关内容' + '甲'.repeat(120) + '缓存淘汰策略的关键一句话' + '乙'.repeat(120) + '后面无关内容'
  const seEvents = [
    mkS('user/message', { id: 'u0', role: 'user', content: [{ type: 'text', text: '<ctxmark p="dsh-context-replace" t="10:00:00">0400</ctxmark>\n第一条用户原话 alpha' }], source: { kind: 'user' } }, ST0),
    mkS('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: '思考里的秘密词 zeta' }, { type: 'text', text: '回复里提到缓存淘汰策略' }, { type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{"command":"echo boom"}' }] } }, ST0 + 1000),
    mkS('tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'boom: 报错行 42 缓存淘汰' }], isError: true } }, ST0 + 2000),
    mkS('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: '<system-reminder>注入块里的秘密词 omega</system-reminder>' }, { type: 'text', text: longText }], source: { kind: 'user' } }, ST0 + 3000),
    mkS('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '最后一条回复 缓存淘汰 收尾' }] } }, ST0 + 4000),
  ]
  const seHeader = { type: 'session', version: 4, id: 'session-search', createdAt: 1, cwd: seWd, isSeeded: false, delegationDepth: 0 }
  const seOpts = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
  const seLogPath = path.join(seLogDir, 'session.v4.jsonl.zstd')
  const seLogBytes = Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(JSON.stringify(seHeader) + '\n', 'utf8'), seOpts),
    ...seEvents.map((e) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n', 'utf8'), seOpts)),
  ])
  fs.writeFileSync(seLogPath, seLogBytes)
  // 没有 base 也能搜（不调 ctxInit）
  const seRes = ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-search', terms: '缓存淘汰' })
  ok('ctx_search: 无 base 也能搜；默认只搜原话与回复正文（3 条命中，不含工具输出）', seRes.ok === true && seRes.matchedCount === 3 && seRes.shownCount === 3 && !seRes.text.includes('boom: 报错行 42') && seRes.text.includes('回复里提到缓存淘汰策略') && seRes.text.includes('最后一条回复 缓存淘汰 收尾'))
  const seAlpha = ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-search', terms: 'alpha' })
  ok('ctx_search: 清掉 ctxmark 标签仍能命中原话，结果不含标签/注入/思考', seAlpha.matchedCount === 1 && seAlpha.text.includes('第一条用户原话 alpha') && !seAlpha.text.includes('<ctxmark') && !seAlpha.text.includes('注入块里的秘密词') && !seAlpha.text.includes('zeta'))
  const seOmega = ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-search', terms: 'omega' })
  ok('ctx_search: 注入块里的词搜不到（0 条）', seOmega.matchedCount === 0 && seOmega.text.includes('没有匹配的消息'))
  const seZeta = ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-search', terms: 'zeta' })
  ok('ctx_search: 思考里的词搜不到（0 条）', seZeta.matchedCount === 0)
  const seTag = ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-search', terms: 'ctxmark' })
  ok('ctx_search: 标签文本已清，搜不到（0 条）', seTag.matchedCount === 0)
  const seTools = ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-search', terms: 'boom', includeTools: true })
  ok('ctx_search: includeTools=true 搜到工具调用参数与工具输出（带 [isError]）', seTools.matchedCount === 2 && seTools.text.includes('tool_call pwsh') && seTools.text.includes('tool_result pwsh [isError]') && seTools.text.includes('boom: 报错行 42'))
  const seLim = ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-search', terms: '缓存淘汰', limit: 2 })
  ok('ctx_search: limit 取最近 N 条并说明省略更早的', seLim.matchedCount === 3 && seLim.shownCount === 2 && seLim.dropped === 1 && seLim.text.includes('更早的 1 条省略') && seLim.text.includes('最后一条回复 缓存淘汰 收尾') && !seLim.text.includes('回复里提到缓存淘汰策略'))
  const seAnd = ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-search', terms: '最后 收尾' })
  const seAnd0 = ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-search', terms: 'alpha 收尾' })
  ok('ctx_search: 多个词空格分隔是 AND（全命中才匹配）', seAnd.matchedCount === 1 && seAnd0.matchedCount === 0)
  const seUp = ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-search', terms: 'ALPHA' })
  ok('ctx_search: 大小写不敏感', seUp.matchedCount === 1 && seUp.text.includes('第一条用户原话 alpha'))
  const seClip = ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-search', terms: '缓存淘汰', chars: 40 })
  const seClipItem = seClip.items.find((x) => x.seq === 3)
  ok('ctx_search: chars 截短以命中词为中心（前后带 …，标注已截短）', !!seClipItem && seClipItem.clipped === true && seClipItem.chars === longText.length && seClip.text.includes('…') && seClip.text.includes('缓存淘汰策略的关键一句话') && seClip.text.includes('已截短'))
  ok('ctx_search: 只读，不改日志文件', fs.readFileSync(seLogPath).equals(seLogBytes))
  assert.throws(() => ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-search', terms: '   ' }), /terms 必填/)
  assert.throws(() => ctxSearch({ config: seCfg, stateDir: seState, sessionsRoot: seSessions, sid: 'session-no-such', terms: 'x' }), /找不到|不存在/)
  passed += 2; console.log('ok', passed, 'ctx_search: 缺 terms 报错、会话日志不存在报错')
}

// 20. 标题取不到回退：有配置自动开 extendMatch；无配置不改并写异常提示
const tfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxrep-title-'))
const tfWd = path.join(tfDir, 'wd'); fs.mkdirSync(tfWd, { recursive: true })
const tfState = path.join(tfDir, 'state'); fs.mkdirSync(tfState, { recursive: true })
fs.writeFileSync(path.join(tfState, 'sessions.json'), JSON.stringify({ 'session-tf': { title: '标题测试', cwd: tfWd } }))
const tfCfg = { baseDir: '', filenameWithSessionName: true, extendMatch: false, sessionsRoot: '' }
ctxInit({ config: tfCfg, stateDir: tfState, sid: 'session-tf', baseText: base1, marker: marker1 })
const tfCfgPath = path.join(tfDir, 'config.json')
fs.writeFileSync(tfCfgPath, JSON.stringify({ replace: { enabled: true }, filenameWithSessionName: true, extendMatch: false, nudgeText: 'keep-me' }))
let tfRes = fixMissingTitleExtendMatch({ configPath: path.join(tfDir, 'missing-config.json'), stateDir: tfState, sid: 'session-tf', titleReason: 'title-empty', hasNamedBase: true, extendMatch: false, filenameWithSessionName: true })
ok('title-fallback: 无配置文件不自动建配置，写异常提示', tfRes.ok === false && tfRes.reason === 'no-config' && !fs.existsSync(path.join(tfDir, 'missing-config.json')) && takeNotice(tfState, 'session-tf').includes('配置文件不存在'))
tfRes = fixMissingTitleExtendMatch({ configPath: tfCfgPath, stateDir: tfState, sid: 'session-tf', titleReason: 'title-empty', hasNamedBase: true, extendMatch: false, filenameWithSessionName: true })
const tfAfter = JSON.parse(fs.readFileSync(tfCfgPath, 'utf8'))
ok('title-fallback: 有配置时自动打开 extendMatch 且保留其它字段', tfRes.ok === true && tfRes.changed === true && tfAfter.extendMatch === true && tfAfter.filenameWithSessionName === true && tfAfter.nudgeText === 'keep-me')
const tfNotice = takeNotice(tfState, 'session-tf')
ok('title-fallback: 写 notice 提示模型向用户说明', tfNotice.includes('临时') && tfNotice.includes('extendMatch') && tfNotice.includes('filenameWithSessionName'))
ok('title-fallback: notice 取一次就删', takeNotice(tfState, 'session-tf') === '')
ok('title-fallback: 写回配置无 BOM', fs.readFileSync(tfCfgPath)[0] !== 0xEF)

// 21. tags 内容签名与下标漂移对齐（2026-12-20 热重载 anchor-not-found 回归）
{
  const ts = { next: 10, entries: {}, order: [] }
  const msgsA = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '第一条用户消息 AAA' },
    { role: 'assistant', content: '回复一' },
    { role: 'user', content: '第二条用户消息 BBB' },
    { role: 'assistant', content: '回复二' },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] },
    { role: 'user', content: '第三条用户消息 CCC' },
  ]
  const a = tagMessages(msgsA, ts, { alloc: true, start: 0, now: new Date('2026-12-20T12:00:00') })
  ok('tags: 分配时记录内容签名', !!ts.entries['1'].sig && !!ts.entries['3'].sig && ts.entries['5'].sig === 'tr:tu1' && !!ts.entries['6'].sig)
  const mTag = ts.entries['6'].tag
  ok('tags: 原下标命中 marker', findMarkerHit(a.tagged, mTag, 0) === 6 && resolveMarker(msgsA, mTag, ts).hit === 6)
  // 模拟热重载后请求前面多出一条系统消息 → 下标整体 +1
  const msgsB = [{ role: 'developer', content: '插进来的系统消息' }, ...msgsA]
  const preB = tagMessages(msgsB, ts, { alloc: false })
  ok('tags: 下标漂移时按旧下标注入会错位到别的消息（旧逻辑病根）', findMarkerHit(preB.tagged, mTag, 0) !== 7)
  const foundB = resolveMarker(msgsB, mTag, ts)
  ok('tags: resolveMarker 按内容签名重新对齐并命中', foundB.hit === 7 && foundB.realigned === true && foundB.matched === 4 && foundB.state.entries['7'].tag === mTag)
  const preB2 = tagMessages(msgsB, foundB.state, { alloc: false })
  ok('tags: 对齐后的状态注入可命中', findMarkerHit(preB2.tagged, mTag, 0) === 7)
  ok('tags: tagsAligned 识别错位', tagsAligned(msgsA, ts).aligned === true && tagsAligned(msgsB, ts).aligned === false)
  // 中间删掉一条 user 消息
  const msgsC = msgsA.filter((_, i) => i !== 1)
  const foundC = resolveMarker(msgsC, mTag, ts)
  ok('tags: 删除中间消息后重新对齐命中', foundC.hit === 5 && foundC.realigned === true)
  // 重复文本按顺序对齐
  const ts2 = { next: 1, entries: {}, order: [] }
  const dup = [{ role: 'user', content: '好' }, { role: 'assistant', content: 'a' }, { role: 'user', content: '好' }, { role: 'assistant', content: 'b' }, { role: 'user', content: '最后一条唯一内容 12345' }]
  tagMessages(dup, ts2, { alloc: true, start: 0 })
  const m2 = ts2.entries['4'].tag
  const dupShift = [{ role: 'system', content: 's' }, ...dup]
  const foundD = resolveMarker(dupShift, m2, ts2)
  ok('tags: 重复内容按顺序对齐仍命中 marker', foundD.hit === 5 && foundD.realigned === true)
  // 去掉 ctxmark 标签再算签名（原文里带旧标签不影响）
  ok('tags: contentSig 忽略 ctxmark 标签', contentSig({ role: 'user', content: mTag + '\n正文内容 XYZ' }) === contentSig({ role: 'user', content: '正文内容 XYZ' }))
  // 旧数据没有 sig → realign changed=false，不误伤
  const legacy = { next: 2, entries: { '0': { tag: '<ctxmark p="dsh-context-replace" t="00:00:00">0001</ctxmark>', t: '2026-12-20T00:00:00+08:00', kind: 'text' } }, order: ['0'] }
  ok('tags: 旧条目不参与 realign', realignTagState([{ role: 'user', content: 'x' }], legacy).changed === false)
  // 原文 marker（thin / 临时修复后的 meta.marker 形态）不依赖 tags
  const orig = '对了理论上它贴上git项目就够吧  不需要再加文档了吧'
  const msgsO = [{ role: 'user', content: '前面的话' }, { role: 'assistant', content: '回复' }, { role: 'user', content: orig }]
  const foundO = resolveMarker(msgsO, orig, { next: 1, entries: {}, order: [] })
  ok('tags: 原文 marker 仍直接命中', foundO.hit === 2 && foundO.realigned === false)
}

console.log('ALL PASS', passed)
