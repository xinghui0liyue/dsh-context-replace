# 上下文处理层（context）

两个文件：

## rules.mjs（处理规则）

内置规则分两部分：

- **怎么做 + 格式**（三档共用）：调 `ctx_process` 拿新旧 marker 和规则 → 按量整理 → 写回 base 再调 `ctx_incr` / `ctx_init` 提交 → `ctx_check` 校验；段头格式、不抄 `<ctxmark …>` 标签、不留结构字样、marker 不进 base。增量要含旧 marker 那条（它还不在 base 里），不含新 marker 那条。过程不读 state 下的 tags 文件或 proxy.log——那是排障/验证才用的。
- **内容规则**（三档）：
  1. 激进：中立 + 本次增量允许对用户消息及 DSH 回复正文做修改 / 合并 / 删除（限纯规则类收口，含事实的按事实类原话保留）。
  2. 中立（旧文档正常规则）：用户消息和 DSH 回复正文一个字不改（只可删改系统注入、空消息、思考、工具调用、工具输出等）；定义、按块过滤、必须留、废弃任务、旧段结论、思考语言都照旧规则。
  3. 保守：中立 + 增量时不允许修改 base 里已处理过的内容（只追加新段，不修正过期内容）。

marker 由代理每轮注入标签、`ctx_process` 返回，不再由模型挑选，所以规则里没有 marker 介绍 / 选取两节。自定义规则文件是一份完整文本，整份替换内置规则（`rulesFile` 非空时 `processRule` 无效）。

自定义规则参考模板在 `docs/RULES-REFERENCE.md`：复制改完填进配置 `rulesFile` 即可用（文件里三节都可以改）。

- 生效方式 `rulesApplyMode`：`inject`（每次增量提醒注入完整规则，默认）/ `once`（不注入，规则由初次全量时写进 base）。
  - **注意（重点）：从 `inject` 改成 `once` 时，已经产生的 base 需要主动把规则内容补进去；不补的话后续提醒不再带规则，base 里也没有规则。**

## process.mjs（处理实现）

按选定规则处理上下文，生成 / 更新 base 与 meta：

- 判断哪些内容可删改由模型做，本文件只做校验和落盘。
- `ctxProcess`：主动增量/全量处理前调，返回 `mode`（first / incr / closed）、`oldMarker`、`newMarker`、规则、base/meta 路径与字节数。
- `ctxProcess` 可选 `processRule`（aggressive / neutral / conservative）：传了返回该档位规则；不传用配置 `processRule`；`rulesFile` 非空时始终返回自定义规则（`processRule: 'file'`、`ruleSource: 'file'`）。未知档位抛错。
- 初次全量：生成 base + meta（marker）。
- 增量：把旧 marker 到新 marker 之间的内容折进 base，再更新 marker；全局设置不进 base（由代理每轮放在 base 前）。
- 校验：base 非空、无 BOM、不含 marker、不含行首 `[tool_use` / `[tool_result` 结构字样（行内规则讨论文字不算）；marker 长度 20–60 字；新 marker 与旧 marker 不同。
- 与 files 联动：若 base 是通过扩展匹配（sid 后缀）找到的，提醒并把文件名校正为规范名。
- 落盘后回读校验，并自动重置提醒状态与 token 基线。
- 对外工具：`ctx_process`、`ctx_status`、`ctx_init`、`ctx_incr`、`ctx_check`（清单见 `src/tools/README.md`；原 `ctx_marker` 不再对外提供，新旧 marker 由 `ctx_process` 一起返回）。
