// dsh-context-replace 处理器模块：供 dsh-request-gateway 在 hooks.processors 里加载（关联模式）。
// 请求处理逻辑与 src/proxy/proxy.mjs 的 createProxyHandler 请求段一致（独立模式仍走自带代理那份）；
// 改处理逻辑时两处都要改。
//
// 网关配置示例（$DSH_HOME/request-gateway/config.json）：
//   "hooks": { "processors": [ { "id": "context-replace",
//     "module": "E:/rpg/dsh/publish/dsh-context-replace/src/processor/index.mjs",
//     "config": { "configPath": "E:/rpg/dsh/dsh-home/context-replace/config.json" } } ] }
// 本模块的配置来自 dsh-context-replace 自己的 config.json（每轮热读）；config.configPath 不传则用
// 环境变量 DSH_CONTEXT_REPLACE_CONFIG 或 $DSH_HOME/context-replace/config.json。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../config/index.mjs'
import { resolveFiles, readBase, readMeta } from '../replace/files.mjs'
import { replaceMessages, loadGlobalSettingsText } from '../replace/replace.mjs'
import { recordUsage, growthOf, syncTokenMonitorSwitch } from '../reminder/monitor.mjs'
import { decideNudge, markNudged, takeNotice } from '../reminder/notify.mjs'
import { loadTagState, saveTagState, tagMessages, latestTagOf } from '../replace/tags.mjs'
import { isSessionTitleRequest, resolveMarker } from '../proxy/proxy.mjs'

function log(stateDir, ...args) {
  try {
    fs.mkdirSync(stateDir, { recursive: true })
    const line = new Date().toISOString() + ' ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
    fs.appendFileSync(path.join(stateDir, 'proxy.log'), line + '\n', 'utf8')
  } catch {}
}

function tagHint(oldMarker, newMarker, mode) {
  if (!newMarker) return ''
  const lines = ['\n\n[marker 信息]']
  if (mode === 'first') lines.push('旧 marker：无（这个会话还没有 base）')
  else lines.push('旧 marker（meta 里当前的）：' + (oldMarker || '（缺失）'))
  lines.push('新 marker（这次处理完要填的）：' + newMarker + '（每轮由 dsh-context-replace 注入，下一轮仍在）')
  lines.push(mode === 'first'
    ? '初次处理：把 base 写到它那条消息之前，marker 填这串新 marker。先调 ctx_process 工具，它会一次返回新旧 marker 和规则。'
    : '增量处理：把旧 marker 之后到新 marker 那条消息之前的内容折进 base，marker 换成这串新 marker。先调 ctx_process 工具，它会一次返回新旧 marker 和规则。')
  return lines.join('\n')
}

export function create({ config = {} } = {}) {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const configPath = path.resolve(
    (config && config.configPath) || process.env.DSH_CONTEXT_REPLACE_CONFIG || path.join(dshHome, 'context-replace', 'config.json'),
  )
  let lastCfg = null
  const readCfg = () => {
    try { lastCfg = loadConfig(configPath); return lastCfg } catch (e) {
      if (lastCfg) return lastCfg
      return loadConfig(configPath)
    }
  }

  return {
    async onRequest({ sid, isCompact, body }) {
      const cfg = readCfg()
      const stateDir = cfg.stateDir
      if (!cfg.replace.enabled || !sid || isCompact) return {}
      if (!body || !Array.isArray(body.messages)) return {}
      const fail = (reason) => {
        log(stateDir, '[ctx] fail', 'sid=' + sid, reason, 'passThrough=' + (cfg.replace.passThroughOnError === true))
        if (cfg.replace.passThroughOnError === true) return {}
        const message = '本会话上下文替换功能异常：' + reason + '。请交由其它会话排查处理，或禁用本会话的上下文替换（调用 ctx_toggle 工具，sid=' + sid + '，action=disable；或手工把该会话的 base/meta 文件名加 _disable 后缀）。'
        return { respond: { status: 400, body: { type: 'error', error: { type: 'context_replace_error', message } } } }
      }
      try {
        syncTokenMonitorSwitch(stateDir, !!cfg.tokenMonitor)
        if (isSessionTitleRequest(body)) {
          // DSH 生成/更新会话标题的内部请求：原样透传，不替换、不打标签、不提醒、不记 usage
          log(stateDir, '[ctx] skip', 'sid=' + sid, 'title-request')
          return { skipUsage: true }
        }
        const files = resolveFiles({ config: cfg, stateDir, sid })
        if (files.exists && files.basePath) {
          const base = readBase(files.basePath)
          const metaFile = readMeta(files.metaPath)
          if (!(base && metaFile && metaFile.marker)) {
            log(stateDir, '[ctx] skip', 'sid=' + sid, 'base-or-meta-invalid')
            return fail('base 或 meta 缺失/损坏，无法替换（base 文件或 meta.marker 读不到）')
          }
          const meta = { baseKey: String(metaFile.updatedAt || '') }
          const gs = loadGlobalSettingsText(cfg)
          if (gs.errors.length) log(stateDir, '[ctx] global-settings', gs.errors.join('; '))
          const marker = metaFile.marker
          let tagState = loadTagState(stateDir, sid)
          // 已分配的稳定标签（不改状态）构造搜索视图，再回退原始消息；都不中时按内容签名重新对齐 tags
          const found = resolveMarker(body.messages, marker, tagState)
          let hit = found.hit
          if (found.realigned) {
            tagState = found.state
            log(stateDir, '[ctx] realign', 'sid=' + sid, 'matched=' + found.matched, 'hit=' + hit)
          }
          if (hit < 0) {
            log(stateDir, '[ctx] skip', 'sid=' + sid, 'anchor-not-found')
            return fail('marker 找不到（上下文里没有 meta.marker 对应的标签，可能 base 被改过或 marker 与当前上下文对不上）')
          }
          const now = new Date()
          const { tagged, order } = tagMessages(body.messages, tagState, { alloc: true, start: hit, now })
          for (const k of Object.keys(tagState.entries)) {
            const i = Number(k)
            if (!(i >= hit && i < body.messages.length)) delete tagState.entries[k]
          }
          tagState.order = order
          saveTagState(stateDir, sid, tagState)
          const latestTag = latestTagOf(tagState, order)
          const r = replaceMessages({ messages: tagged, marker, base, globalSettings: gs.text, hitIndex: hit })
          if (!r.changed) {
            log(stateDir, '[ctx] skip', 'sid=' + sid, r.reason)
            return { meta }
          }
          body.messages = r.messages
          const growth = growthOf(stateDir, sid)
          const d = decideNudge({ config: cfg, stateDir, sid, files, growth, messages: body.messages })
          if (d.nudge) {
            body.messages = [...body.messages, { role: 'user', content: [{ type: 'text', text: d.text + tagHint(marker, latestTag, d.mode) }] }]
            markNudged(stateDir, sid, d.fp)
          }
          const nt = takeNotice(stateDir, sid)
          if (nt) {
            body.messages = [...body.messages, { role: 'user', content: [{ type: 'text', text: '[dsh-context-replace] ' + nt + '\n（这是插件提示：请在本轮回复里向用户说明这件事。）' }] }]
            log(stateDir, '[ctx] notice', 'sid=' + sid)
          }
          log(stateDir, '[ctx] applied', 'sid=' + sid, 'n=' + (body.messages.length - r.hitIndex), 'growth=' + growth, 'tags=' + order.length, d.nudge ? 'nudge=' + d.mode : 'nudge=no(' + d.reason + ')')
          return { changed: true, meta }
        }
        if (files.isFirst) {
          const tagState = loadTagState(stateDir, sid)
          const { tagged, order } = tagMessages(body.messages, tagState, { alloc: true, start: 0, now: new Date() })
          for (const k of Object.keys(tagState.entries)) {
            if (Number(k) >= body.messages.length) delete tagState.entries[k]
          }
          tagState.order = order
          saveTagState(stateDir, sid, tagState)
          const latestTag = latestTagOf(tagState, order)
          body.messages = tagged
          const d = decideNudge({ config: cfg, stateDir, sid, files, growth: growthOf(stateDir, sid), messages: body.messages })
          if (d.nudge) {
            body.messages = [...body.messages, { role: 'user', content: [{ type: 'text', text: d.text + tagHint('', latestTag, d.mode) }] }]
            markNudged(stateDir, sid, d.fp)
            log(stateDir, '[ctx] first-nudge', 'sid=' + sid)
          }
          const ntFirst = takeNotice(stateDir, sid)
          if (ntFirst) {
            body.messages = [...body.messages, { role: 'user', content: [{ type: 'text', text: '[dsh-context-replace] ' + ntFirst + '\n（这是插件提示：请在本轮回复里向用户说明这件事。）' }] }]
            log(stateDir, '[ctx] notice', 'sid=' + sid)
          }
          return { changed: true }
        }
        return {}
      } catch (e) {
        log(stateDir, '[ctx] error', String((e && e.message) || e))
        return fail('替换处理出错（' + String((e && e.message) || e) + '）')
      }
    },

    onResponse({ sid, usage, meta }) {
      try {
        const cfg = readCfg()
        const stateDir = cfg.stateDir
        if (!sid || !usage || !(Number(usage.input) > 0)) return
        const r = recordUsage(stateDir, sid, Number(usage.input), { baseKey: (meta && meta.baseKey) || '' })
        if (r) log(stateDir, '[usage] sid=' + sid, 'input=' + usage.input, 'growth=' + r.growth, 'baseline=' + r.baselineTokens, 'reset=' + r.reset)
      } catch (e) { log('', '[usage] parse-error', String((e && e.message) || e)) }
    },
  }
}

export default { create }
