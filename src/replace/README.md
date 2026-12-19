# 替换层（replace）

三个文件：

## session.mjs（会话判断）

从请求头判断请求属于哪个会话：

- 直接使用 `x-deepseek-harness-session-id` 作为会话标识，不和 DSH 做额外协调、不依赖 DSH 内部注册表。
- 识别压缩请求（`x-deepseek-harness-compact`）等应跳过替换的请求。
- 读取压缩 / 子代理等附带头信息。

不负责查找 base 文件（那是 files 的事）。

## replace.mjs（替换实现）

在 Anthropic Messages 格式上重写：

- 保留顶层 `system`（模型的系统提示）。
- 全局设置：每轮调 `loadGlobalSettingsText(config)`，从配置 `globalSettingsFiles` 列出的文件（默认 `$DSH_HOME/AGENTS.md`，支持多个，按顺序）读全文，按 DSH 的 `<system-reminder>` 模板包装（`Instructions from: <路径>` + 文件内容）。不再从请求里匹配全局设置块。
- 替换后 = `SYSTEM` + 一条 `role:"user"` 消息（content 里依次是全局设置块（配置了才有）+ base 块）+ marker 及其后原样。
- marker：一条真实消息里的连续原文，在消息开头 260 字符内查找，取第一条命中；找不到就整轮不动（不报错、不替换）。
- marker 之前的所有内容（含最早用户消息、Auto map、原全局设置块、runtime-context、skills、time-context 等）都会被替换掉，信息由上下文处理时整理进 base。
- 兼容 message.content 为字符串或 block 数组。
- 修补孤儿 tool_result、保证首条非 system 消息为 user。
- 自检：替换后能确认 base 已进入请求；失败则回滚原 messages。
- 不修改会话历史 / 日志。

## files.mjs（替换文件管理）

按 sid 查找 base 与 meta 文件（入参：sid、是否增量提醒）：

- 返回目标 base、meta 文件位置。
- 是否增量提醒时，额外返回是否需要校正文件名、是否初次增量。
- 文件名是否包含会话名的处理。

匹配规则：
- 默认按配置约定的文件名（`<会话名>_<sid>.md` 或 `<sid>.md`）找。
- 配置「扩展匹配范围」开启后，按约定名找不到时用 sid 后缀匹配查找（例如 `*_<sid>.md`）。
- 通过扩展匹配找到时：提醒修改文件名；下次增量处理时修正文件名（改为当前规范名）。
- 修正后暂不改回「扩展匹配」配置，告知用户、由用户决定是否改回；实现时记录该状态。
- 「文件名带会话名」可选，选中后不再建议更改。

文件默认存放目录：会话对应工作空间下的「插件名_memory」；可在配置中另行指定路径。

文件命名规范：
- 生效：`原文件名.md` + `原文件名.meta.json`。
- 备份：`原文件名_YYYYMMDD-HHMM.md` + `原文件名_YYYYMMDD-HHMM.meta.json`（时间在扩展名前，如 `会话_20261219-1200.md`），与生效文件放同一目录。
- 禁用：`原文件名_disable.md` + `原文件名_disable.meta.json`（识别为 closed；旧格式 `.disabled-` / `.off-` 仍兼容）。
