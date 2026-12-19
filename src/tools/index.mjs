import { ctxInit, ctxIncr, ctxCheck, ctxStatus, ctxProcess } from '../context/process.mjs'
import { ctxMove } from '../extend/move.mjs'
import { ctxThin } from '../extend/thin.mjs'

// 提供给 DSH 的上下文处理工具清单（统一入口）。
// 每个 fn 的入参都是 { config, stateDir, sid, ... }；接入 DSH 插件层时按此表包装成 DSH 工具。
// 原来的 ctx_marker 不再对外提供：新旧 marker 由 ctx_process 一起返回。
export const CONTEXT_TOOLS = [
  { name: 'ctx_process', fn: ctxProcess, description: '主动增量/全量处理上下文前调它：返回 mode（first/incr/closed）、旧 marker、新 marker、处理规则、base/meta 路径与状态，以及 baseDir 和 backupHint。需要备份 base/meta 时按 backupHint 备份到 baseDir（配置的目录；为空时默认是工作空间下 dsh-context-replace_memory）同目录，命名规范 原文件名_<YYYYMMDD-HHMM>.md（meta 同名 .meta.json）。可选参数 processRule 传档位：aggressive（激进）/ neutral（中立）/ conservative（保守），传了就返回该档位的规则；用户要求主动增量但没有特别指定档位时该参数传空（返回配置的规则），用户明确要求某档位时按用户要求的传' },
  { name: 'ctx_status', fn: ctxStatus, description: '查看会话的 base/meta 状态（是否存在、marker、字节数、扩展匹配/改名标记）' },
  { name: 'ctx_check', fn: ctxCheck, description: '校验 base 与 meta（BOM、字段、marker 长度、baseBytes、结构字样）' },
  { name: 'ctx_init', fn: ctxInit, description: '初次全量：写入 base 与 marker，成功后重置提醒状态与 token 基线' },
  { name: 'ctx_incr', fn: ctxIncr, description: '增量：校验后更新 base 与 marker，成功后重置提醒状态与 token 基线' },
  { name: 'ctx_move', fn: ctxMove, description: '会话搬家（场景 1）：把原会话已处理好的 base/meta 复制给目标会话，marker 换成目标会话最新标签；目标旧上下文被覆盖（覆盖前先备份到目标 base 目录同目录，命名规范 原文件名_<YYYYMMDD-HHMM>.md）。流程：原会话先主动增量一次 → 调 ctx_move(sourceSid, targetSid) → 可选通知目标会话核对' },
  { name: 'ctx_thin', fn: ctxThin, description: 'zstd 会话日志瘦身（仅供已有 base 的会话使用）：清理目标会话 zstd 会话日志开头到该会话 base marker 之间已被 base 覆盖的旧内容，保留包含 marker 的那一轮 turn 及之后全部日志；参数 sid 是目标会话的完整 sid（可以不是当前会话）。前提：已有 base/meta、会话当前未运行、日志为 v4 且非 seeded。逐帧解压重写并重编号 seq/turn、重映射引用；原日志先备份到 baseDir 同目录（<base 文件名>_zstd_<YYYYMMDD-HHMM>.zstd）；不动 base/meta' },
]

export function findTool(name) {
  return CONTEXT_TOOLS.find((t) => t.name === name) || null
}
