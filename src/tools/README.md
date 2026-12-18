# 工具层（tools）

提供给 DSH 的工具清单与统一入口。

- 统一入口：`src/tools/index.mjs`，导出 `CONTEXT_TOOLS`（工具名 + 函数 + 说明）和 `findTool(name)`。
- 工具实现：都在 `src/context/process.mjs`，入参统一是 `{ config, stateDir, sid, ... }`；插件层 `lib/index.js` 按 agent 包装成 DSH 工具（`ctx_process`、`ctx_init`、`ctx_incr`、`ctx_check`）。
- 原来的 `ctx_marker` 不再提供给 DSH：新旧 marker 由 `ctx_process` 一次返回（内部函数 newestTag 仍供 nudge 与代理使用）。

| 工具名 | 函数 | 作用 | 入参 | 返回 |
| --- | --- | --- | --- | --- |
| `ctx_process` | `ctxProcess` | 主动增量/全量处理前调：一次返回模式、旧 marker、新 marker、规则和路径状态 | `{config, stateDir, sid}` | `{ok, mode, sid, oldMarker, newMarker, rules, basePath, metaPath, baseBytes, baseExists, titleReason, hint}` |
| `ctx_status` | `ctxStatus` | 查看会话的 base/meta 状态（未挂成 DSH 工具，信息已并入 `ctx_process`） | `{config, stateDir, sid}` | `{sid, dir, canonical, exists, isFirst, closed, needRename, matchedBy, titleReason, marker, baseBytes, updatedAt}` |
| `ctx_check` | `ctxCheck` | 校验 base 与 meta | `{config, stateDir, sid}` | `{ok, problems, basePath, metaPath, bytes, needRename}` |
| `ctx_init` | `ctxInit` | 初次全量：写 base 与 marker | `{config, stateDir, sid, baseText, marker, now?}` | `{ok, basePath, metaPath, bytes, marker, renamed}` |
| `ctx_incr` | `ctxIncr` | 增量：更新 base 与 marker | 同 `ctx_init`（`baseText` 是处理后的完整 base） | 同上 |

说明：

- 不单独挂「重置提醒状态 / 基线」工具：`ctx_init` / `ctx_incr` 落盘后自动重置（内部保留函数）。
- DSH 插件层里 `ctx_init` / `ctx_incr` 的 `baseText` 可以省略：省略时读 `basePath` 当前已编辑好的文件内容，只传 `marker`。
- `ctx_process` 的 `mode`：`first`（无 base，初次全量）/ `incr`（有 base，增量）/ `closed`（base 被停用，不要重建）。
- `ctx_move`（会话搬家）后续在 `src/extend/` 实现，届时再加进清单。
