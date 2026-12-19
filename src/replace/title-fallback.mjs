import fs from 'node:fs'
import { writeNotice } from '../reminder/notify.mjs'

// 会话标题取不到时（filenameWithSessionName=true 时 base 只能退回 <sid>.md，已有的带会话名 base 匹配不上）：
// 如果配置文件存在，临时把 extendMatch 设为 true 让复制的后缀匹配把旧 base 找回来，并写一条 notice 让模型向用户说明；
// 如果配置文件不存在就不改（不自动创建配置），也写 notice 说明需要用户/DSh 排查。
export function fixMissingTitleExtendMatch({ configPath, stateDir, sid, titleReason, hasNamedBase, extendMatch, filenameWithSessionName, log }) {
  if (!hasNamedBase || filenameWithSessionName === false || extendMatch === true) return { ok: true, changed: false, reason: 'not-needed' }
  const reasonText = titleReason || 'title-empty'
  if (!fs.existsSync(configPath)) {
    writeNotice(stateDir, sid, '这个会话的标题暂时取不到（原因：' + reasonText + '），要靠带会话名的 base 匹配就需要打开配置 extendMatch；但配置文件不存在（' + configPath + '），插件不能自动创建配置，所以没有处理。请告诉用户需要排查 DSH 为什么取不到会话标题（或自己建配置把 extendMatch 设为 true）。')
    if (log) log('warn', '[context-replace] 会话标题取不到且配置文件不存在：' + configPath + '（sid=' + sid + '），未自动打开 extendMatch')
    return { ok: false, changed: false, reason: 'no-config' }
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('配置文件顶层不是对象')
    if (raw.extendMatch === true) return { ok: true, changed: false, reason: 'already-true' }
    raw.extendMatch = true
    const tmp = configPath + '.tmp-' + process.pid
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, configPath)
    if (log) log('info', '[context-replace] 会话标题取不到（' + reasonText + '，sid=' + sid + '）：已临时把配置 extendMatch 设为 true（' + configPath + '），按 sid 后缀匹配已有带会话名 base')
    writeNotice(stateDir, sid, '会话标题暂时取不到（原因：' + reasonText + '），为了能匹配已有的带会话名 base，已临时把配置 extendMatch 设为 true（配置文件：' + configPath + '）。请在回复里告诉用户：这是临时打开的；想彻底解决，要么把 filenameWithSessionName 改成 false（base 文件名不再带会话名），要么让 DSH 排查标题为什么取不到。')
    return { ok: true, changed: true, reason: 'enabled' }
  } catch (e) {
    writeNotice(stateDir, sid, '会话标题取不到，且自动修改配置打开 extendMatch 失败（' + configPath + '：' + ((e && e.message) || e) + '）。请告诉用户需要排查：配置文件是否写坏，或 DSH 为什么取不到标题。')
    if (log) log('warn', '[context-replace] 自动打开 extendMatch 失败: ' + ((e && e.message) || e))
    return { ok: false, changed: false, reason: 'error', error: String((e && e.message) || e) }
  }
}
