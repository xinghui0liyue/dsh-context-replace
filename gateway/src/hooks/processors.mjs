// 处理器型钩子：有状态的请求处理插件（同进程加载 node 模块）。
//
// 配置里 hooks.processors 每项：{ id?, module?, enabled?, config? }
//   - module 必有：处理器模块路径（相对配置文件目录或绝对路径）
// 处理器模块导出 create({ id, config, stateDir, gatewayConfig, log }) → 返回实例对象：
//   - onRequest({ sid, isCompact, body, headers, config, log }) →
//       { changed?: true, meta?: {}, skipUsage?: true, respond?: { status, body } }
//   - onResponse({ sid, usage, status, meta, config, log }) → void
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export async function loadProcessors({ cfg, configPath, log }) {
  const list = (cfg.hooks && Array.isArray(cfg.hooks.processors)) ? cfg.hooks.processors : []
  const out = []
  for (const item of list) {
    if (!item || item.enabled === false) continue
    const id = String(item.id || '')
    try {
      let modPath
      if (!item.module) { log('[hooks] processor 缺少 module（' + (id || '未给 id') + '），跳过'); continue }
      modPath = path.isAbsolute(item.module) ? item.module : path.resolve(path.dirname(configPath), item.module)
      if (!fs.existsSync(modPath)) { log('[hooks] processor 模块不存在: ' + modPath); continue }
      const mod = await import(pathToFileURL(modPath).href)
      const factory = mod.create || mod.default
      if (typeof factory !== 'function') { log('[hooks] processor 没有导出 create(): ' + modPath); continue }
      const instance = await factory({ id: id || path.basename(path.dirname(modPath)), config: item.config || {}, stateDir: cfg.stateDir, gatewayConfig: cfg, log })
      if (instance && typeof instance.onRequest === 'function') out.push(instance)
      else log('[hooks] processor 实例没有 onRequest(): ' + modPath)
    } catch (e) {
      log('[hooks] processor 加载失败 ' + (id || item.module || '?') + ': ' + String((e && e.message) || e))
    }
  }
  return out
}
