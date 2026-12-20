import { ctxInit, ctxIncr, ctxCheck, ctxStatus, ctxProcess, ctxToggle } from '../context/process.mjs'
import { ctxAppend } from '../context/append.mjs'
import { ctxMove } from '../extend/move.mjs'
import { ctxThin } from '../extend/thin.mjs'
import { ctxInspect } from '../extend/inspect.mjs'
import { ctxSearch } from '../extend/search.mjs'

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
  { name: 'ctx_append', fn: ctxAppend, description: '从会话日志按 marker 区间（旧 marker 那条消息含 → 新 marker 那条消息不含）把原文追加进当前会话的 base：只取用户原话和 assistant 回复正文，清掉 ctxmark 标签，跳过工具输出/系统注入/空消息，按 --- [seqN] role (时间) --- 段头追加到末尾。不改 meta/marker；追加后按规则删改再调 ctx_incr。仅供已有 base 的会话使用' },
  { name: 'ctx_toggle', fn: ctxToggle, description: '禁用或启用目标会话的上下文替换功能：参数 sid（目标会话完整 sid）、action（disable 禁用 / enable 启用）。禁用把该会话的 base 与 meta 文件名加 _disable 后缀（下一轮请求起只透传不替换）；启用去掉后缀恢复。已禁用再禁用提示「目标会话已禁用上下文替换功能」，已启用再启用提示已启用' },
  { name: 'ctx_inspect', fn: ctxInspect, description: '排障用：只读目标会话「base marker 之后」的原始会话日志内容（未折进 base 的那段现场）——用户原话、assistant 回复正文、工具调用（名字+参数）、工具输出（含报错，超长截断）；可选 includeBase=true 时一并返回目标会话 base 全文。参数 sid 必填（目标会话完整 sid，可查 state 下 sessions.json）；includeBase 默认 false；limit 最多显示多少项（默认不限，超限保留最近）；maxChars 内容字符上限（默认 48000，超出保留最近并省略更早的项）。只读，不改任何文件' },
  { name: 'ctx_search', fn: ctxSearch, description: '查过去的原话（只读，不改任何文件）：在目标会话的 zstd 原始会话日志里按关键词搜索，取最近匹配的若干条、每条截短返回。和 ctx_inspect 互补（inspect 读 marker 之后的现场，ctx_search 读整份日志，含早已折进 base 的原文）；不建索引、不做向量，纯字面匹配（大小写不敏感）。参数：terms 必填（关键词，空格分隔多个词时全部命中才匹配）；sid 可选（默认当前会话）；limit 默认 8 条（取最近的）；chars 每条截短字数默认 200（以命中词为中心截取）；includeTools 默认 false 只搜用户原话与 assistant 回复正文，true 时也搜工具调用参数与工具输出。注意：做过 ctx_thin 的会话，marker 之前的旧日志已被清理，搜不到那段' },
]

export function findTool(name) {
  return CONTEXT_TOOLS.find((t) => t.name === name) || null
}
