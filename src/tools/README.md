# 工具层（tools）

提供给 DSH 的工具清单与统一入口。

- 统一入口：`src/tools/index.mjs`，导出 `CONTEXT_TOOLS`（工具名 + 函数 + 说明）和 `findTool(name)`。
- 工具实现：`ctx_move`（`src/extend/move.mjs`）、`ctx_thin`（`src/extend/thin.mjs`）、`ctx_inspect`（`src/extend/inspect.mjs`）、`ctx_search`（`src/extend/search.mjs`）在拓展层，`ctx_append` 在 `src/context/append.mjs`，其余都在 `src/context/process.mjs`，入参统一是 `{ config, stateDir, sid, ... }`；插件层 `lib/index.js` 按 agent 包装成 DSH 工具（`ctx_process`、`ctx_status`、`ctx_init`、`ctx_incr`、`ctx_check`、`ctx_move`、`ctx_thin`、`ctx_inspect`、`ctx_search`、`ctx_toggle`、`ctx_append`）。
- 原来的 `ctx_marker` 不再提供给 DSH：新旧 marker 由 `ctx_process` 一次返回（内部函数 newestTag 仍供 nudge 与代理使用）。

| 工具名 | 函数 | 作用 | 入参 | 返回 |
| --- | --- | --- | --- | --- |
| `ctx_process` | `ctxProcess` | 主动增量/全量处理前调：一次返回模式、旧 marker、新 marker、规则和路径状态。`processRule` 可选：传 `aggressive` / `neutral` / `conservative` 就返回对应档位的规则；不传用配置的 `rulesFile` / `processRule`；配置了 `rulesFile` 时始终返回自定义规则 | `{config, stateDir, sid, processRule?}` | `{ok, mode, sid, oldMarker, newMarker, rules, processRule, ruleSource, basePath, metaPath, baseDir, baseBytes, baseExists, disabledPath, backupHint, titleReason, hint}` |
| `ctx_status` | `ctxStatus` | 查看会话的 base/meta 状态（已挂成 DSH 工具） | `{config, stateDir, sid}` | `{sid, dir, canonical, exists, isFirst, closed, needRename, matchedBy, titleReason, marker, baseBytes, updatedAt}` |
| `ctx_check` | `ctxCheck` | 校验 base 与 meta（`ctx_init` / `ctx_incr` 提交时已自动跑一次并放在返回的 `check` 里；单独调用于手动复查） | `{config, stateDir, sid}` | `{ok, problems, basePath, metaPath, bytes, needRename}` |
| `ctx_init` | `ctxInit` | 初次全量：写 base 与 marker，提交后自动跑一次 `ctx_check` | `{config, stateDir, sid, baseText, marker, now?}` | `{ok, basePath, metaPath, bytes, marker, renamed, pruned, check}` |
| `ctx_incr` | `ctxIncr` | 增量：更新 base 与 marker | 同 `ctx_init`（`baseText` 是处理后的完整 base） | 同上 |
| `ctx_move` | `ctxMove` | 会话搬家（场景 1）：把原会话已处理好的 base/meta 复制给目标会话，marker 换成目标最新标签；目标旧 base/meta 先备份到目标 base 目录同目录（命名规范 `原文件名_YYYYMMDD-HHMM.md` / `.meta.json`）再覆盖；原会话文件不动 | `{config, stateDir, sourceSid, targetSid}` | `{ok, sourceSid, targetSid, basePath, metaPath, bytes, marker, sourceMarker, backupDir, backupFiles, warning, hint}` |
| `ctx_thin` | `ctxThin` | zstd 会话日志瘦身（仅供已有 base 的会话使用）：清理目标会话日志开头到其 base marker 之间已被覆盖的内容；保留包含 marker 的那一轮 turn 及之后全部日志；逐帧解压重写并重编号 seq/turn、重映射引用；保留区缺受保护 system 头时从被清理前缀复制最后一条 system/message 作为头（carriedSystemHead）；原日志先备份到该会话 baseDir 同目录（`<base 文件名去 .md>_zstd_<YYYYMMDD-HHMM>.zstd`）；base 不动，meta.marker 重写成保留区第一条真实用户消息的原文片段并重置该会话 tags 分配表 | `{config, stateDir, sid, sessionsRoot?, activeSids?}` | `{ok, changed, sid, logPath, backupPath, beforeBytes, afterBytes, framesBefore, framesAfter, beforeEvents, afterEvents, removedEvents, markerSeq, cutSeq, keptFromTurn, settingsKept, droppedSystemMessages, carriedSystemHead, keptTurns, previousMarker, newMarker, markerReset, warning?, hint}` |
| `ctx_toggle` | `ctxToggle` | 禁用/启用目标会话的上下文替换：disable 把该会话 base/meta 改名加 `_disable` 后缀（下一轮起只透传），enable 去掉后缀恢复；已禁用再禁用/已启用再启用给提示；没有 base 或旧格式停用命名给提示 | `{config, stateDir, sid, action}` | `{ok, action, sid, message, basePath?, metaPath?}` |
| `ctx_append` | `ctxAppend` | 按 marker 区间把会话日志里的原文追加进 base：旧 marker 那条（含）到新 marker 那条之前（不含）；只取用户原话与 assistant 回复正文，清标签，跳过注入/工具输出/空消息（这是自动抄写范围，不是 base 的内容边界：要留的注入文档或结论由模型自己写进 base）；不改 meta/marker，追加后由模型删改再 `ctx_incr` | `{config, stateDir, sid, sessionsRoot?, oldMarker?, newMarker?}` | `{ok, changed, sid, basePath, oldMarker, newMarker, oldSeq, newSeq, appended, baseBytesBefore, baseBytesAfter, addedBytes, items, hint}` |
| `ctx_inspect` | `ctxInspect` | 排障只读：读目标会话「base marker 之后」的原始会话日志内容（未折进 base 的现场）——用户原话、assistant 回复正文、工具调用（名字+参数）、工具输出（含报错，超长截断）；可选 includeBase=true 一并返回 base 全文；跳过 thinking 与系统事件，清 ctxmark 标签；日志尾部残帧忽略（目标会话可能正在写） | `{config, stateDir, sid, sessionsRoot?, includeBase?, limit?, maxChars?}` | `{ok, sid, title, logPath, basePath, metaPath, baseBytes, disabled, marker, markerSeq, locateKind, totalEvents, afterEvents, itemCount, shownCount, dropped, items, text}` |
| `ctx_search` | `ctxSearch` | 查过去的原话（只读）：在目标会话 zstd 原始会话日志里按关键词字面搜索（空格分隔多个词 = AND，大小写不敏感），取最近 N 条、每条截短返回；不建索引、不走向量；默认只搜用户原话与回复正文，includeTools=true 也搜工具调用参数与工具输出；不要求目标会话有 base；跳过 thinking 与系统注入块，清 ctxmark 标签；日志尾部残帧忽略 | `{config, stateDir, sid, sessionsRoot?, terms, limit?, chars?, includeTools?}` | `{ok, sid, title, logPath, frameCount, totalEvents, itemCount, terms, matchedCount, shownCount, dropped, items, text}` |

说明：

- 不单独挂「重置提醒状态 / 基线」工具：`ctx_init` / `ctx_incr` 落盘后自动重置（内部保留函数）。
- DSH 插件层里 `ctx_init` / `ctx_incr` 的 `baseText` 可以省略：省略时读 `basePath` 当前已编辑好的文件内容，只传 `marker`。
- `ctx_process` 的 `mode`：`first`（无 base，初次全量）/ `incr`（有 base，增量）/ `closed`（base 被停用，不要重建）。
- `ctx_process` 的档位 `processRule`（DSH 工具说明里同样写了）：用户要求主动增量、没有特别指定档位时**传空**（不传），返回配置的规则；用户明确要求按某档位处理时按用户要求的传（`aggressive` 激进 / `neutral` 中立 / `conservative` 保守）；传未知档位报错。`rulesFile` 非空时返回自定义规则，`processRule` 返回 `file`、`ruleSource` 为 `file`。
- `ctx_move` 的使用流程（场景 1）：原会话先调 `ctx_process` 做一次主动增量 → 调 `ctx_move(sourceSid, targetSid)` → 可选：用 `session_talk` 通知目标会话核对搬家结果。报错：原会话没有 base/meta（「原会话尚未进行初次全量上下文处理，无法进行搬家」）；目标会话安装插件后没发过消息（「目标会话在安装 dsh-context-replace 插件后未发送过最新消息，请发送消息后重试」）；同 sid、任一方 base 停用、拿不到工作目录。warning：原会话 meta.marker 之后出现了新的文本用户消息标签（tool_result 消息的标签不算），说明还有未处理消息，建议先增量再搬。
- `ctx_thin`（DSH 工具名同名，参数只有 `sid`）：插件层会从 `ctx.agents.list()` 收集活跃会话 sid 传给 `ctxThin.activeSids`；活跃会话拒绝。`sessionsRoot` 默认取配置或 `$DSH_HOME/sessions`。只支持 v4 且非 seeded 日志；切点取 marker 消息所在 turn 的 `turn/start`；跨切点引用报错不写文件；成功后再次调用返回 `changed:false`。成功后自动重置该会话 tags 分配表（entries/order 清空、next 保留）并把 meta.marker 换成保留区第一条真实用户消息的原文片段（不是 ctxmark 标签时不依赖 tags 下标，locateMarker 按原文找）；meta.updatedAt 也更新。
- `ctx_inspect`（只读，不改任何文件）：默认只读 marker 之后的内容（排障现场），`includeBase=true` 才带 base 全文（base 用久了可能很大）；`limit` 最多显示多少项（保留最近），`maxChars` 内容字符上限（默认 48000，超出保留最近并省略更早的项）。每条项目前截到 3000 字符，工具输出会带 `[isError]` 标注；目标会话的 base 停用（`_disable`）也能读。marker 之后没有可显示内容时给提示（现场可能已折进 base，可 `includeBase=true`）。
- `ctx_search`（只读，不改任何文件）：`terms` 必填（关键词，空格分隔多个词时全部命中才匹配，字面匹配、大小写不敏感）；`sid` 不传 = 当前会话；`limit` 默认 8（取最近匹配的，输出按 seq 升序）；`chars` 默认 200（超过时以第一个命中词为中心截取，前后加 `…`）；`includeTools` 默认 false 只搜用户原话与 assistant 回复正文，true 时也搜 assistant 的 tool-call（名字+参数）与 tool/result（带工具名、`[isError]` 标注）。不要求目标会话有 base/meta，直接读 zstd 日志（v4、非 seeded，需带内置 zstd 的 Node 24）；跳过 thinking 与系统注入块（system-reminder、记忆预激活等），清掉 ctxmark 标签。注意：做过 `ctx_thin` 的会话，marker 之前的旧日志已被清理，搜不到那段。
