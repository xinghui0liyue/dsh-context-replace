# 上下文处理层（context）

三个文件：

## rules.mjs（处理规则）

内置规则分两部分：

- **怎么做 + 格式**（三档共用）：调 `ctx_process` 拿新旧 marker 和规则 → 按量整理 → 写回 base 再调 `ctx_incr` / `ctx_init` 提交（提交时内部自动跑一次 `ctx_check`，结果在返回的 `check` 里，不用再单独调）；段头格式、不抄 `<ctxmark …>` 标签、不留结构字样、marker 不进 base。增量要含旧 marker 那条（它还不在 base 里），不含新 marker 那条。过程不读 state 下的 tags 文件或 proxy.log——那是排障/验证才用的。
- **内容规则**（三档）：
  1. 激进：中立 + 对用户消息及 DSH 回复正文按判断删改的许可——这条信息已经没用了才合并 / 修改 / 删除（是许可不是要求，拿不准就留）。
  2. 中立（旧文档正常规则）：用户消息和 DSH 回复正文一个字不改（非保护内容任何档都能删改：系统注入、空消息、思考、工具调用、工具输出等）；定义、按块过滤、必须留、废弃任务、旧段结论、思考语言都照旧规则。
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
- 自动备份：`ctx_init` / `ctx_incr` 提交前把旧 base/meta 备份到 baseDir 同目录（`config.autoBackup` 默认 `true`，可关）；返回带 `backup` 数组。`config.autoBackupKeep`（默认 3，0=不自动删）按会话只保留最新 N 份备份，超出删最早的，返回带 `pruned`。
- `ctxToggle`（`ctx_toggle` 工具）：`disable` 把会话的 base/meta 改成 `_disable` 后缀（下一轮起只透传），`enable` 去掉后缀恢复；已禁用再禁用/已启用再启用给相应提示；只认新命名 `_disable`（旧格式 `.disabled-`/`.off-` 提示手工改）。
- 对外工具：`ctx_process`、`ctx_status`、`ctx_init`、`ctx_incr`、`ctx_check`、`ctx_toggle`（清单见 `src/tools/README.md`；原 `ctx_marker` 不再对外提供，新旧 marker 由 `ctx_process` 一起返回）。

## append.mjs（ctx_append）

按 marker 区间从会话日志取原文，按段头直接追加进 base：旧 marker 那条消息（含）到新 marker 那条之前（不含）。只取 `user/message`（source.kind 为 user / plugin:dsh-talk / plugin:dsh-onebot）的 text 块和 `assistant/message` 的回复正文；按块跳过 `<system-reminder>` 注入；清掉 `<ctxmark …>` 标签；跳过工具输出、空消息。段头 `--- [seqN] role (时间) ---`。不改 meta/marker（追加后由模型删改判断，再调 `ctx_incr` 提交）。marker 定位复用 `src/extend/thin.mjs` 的 `locateMarker`（marker 是 ctxmark 标签时读 `state/tags/<sid>.json` 的分配时间，在日志里找 ±120 秒内的事件，找不到 entry 用标签的时分秒推日期；marker 是原文片段时按原文在 user/message 文本里找）。只支持已有 base 的会话、v4 会话日志（Node 24 内置 zstd）。

这只是 ctx_append 的自动追加范围，不是 base 的内容边界：判断要留的注入文档、工具输出里的结论，由模型自己写进 base。
