import { ctxInit, ctxIncr, ctxCheck, ctxStatus, ctxProcess } from '../context/process.mjs'

// 提供给 DSH 的上下文处理工具清单（统一入口）。
// 每个 fn 的入参都是 { config, stateDir, sid, ... }；接入 DSH 插件层时按此表包装成 DSH 工具。
// 原来的 ctx_marker 不再对外提供：新旧 marker 由 ctx_process 一起返回。
export const CONTEXT_TOOLS = [
  { name: 'ctx_process', fn: ctxProcess, description: '主动增量/全量处理上下文前调它：返回 mode（first/incr/closed）、旧 marker、新 marker、处理规则、base/meta 路径与状态' },
  { name: 'ctx_status', fn: ctxStatus, description: '查看会话的 base/meta 状态（是否存在、marker、字节数、扩展匹配/改名标记）' },
  { name: 'ctx_check', fn: ctxCheck, description: '校验 base 与 meta（BOM、字段、marker 长度、baseBytes、结构字样）' },
  { name: 'ctx_init', fn: ctxInit, description: '初次全量：写入 base 与 marker，成功后重置提醒状态与 token 基线' },
  { name: 'ctx_incr', fn: ctxIncr, description: '增量：校验后更新 base 与 marker，成功后重置提醒状态与 token 基线' },
]

export function findTool(name) {
  return CONTEXT_TOOLS.find((t) => t.name === name) || null
}
