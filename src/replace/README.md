# 替换层（replace）

五个文件：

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
- marker：代理每轮注入的 `<ctxmark …>` 标签原文（见 tags.mjs），在带标签的消息文本开头 260 字符内查找，取第一条命中；找不到返回 `anchor-not-found`（本模块不做透传决策，由代理层按配置 `replace.passThroughOnError` 决定报错还是静默透传；默认报错）。下标的对齐校验与漂移重排在代理层的 `resolveMarker`（见 proxy.mjs）。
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

## tags.mjs（marker 标签）

给 user 消息注入稳定的 marker 标签（逐轮即时注入，不写会话日志）：

- `formatTag(timeIso, n)`：生成 `<ctxmark p="dsh-context-replace" t="HH:MM:SS">NNNN</ctxmark>`（序号 4 位递增）。
- `tagMessages(messages, tagState, { alloc, start, now })`：只给 `role === 'user'` 的消息打标签（assistant 不加，防止模型把标签抄进回复）。`alloc=true` 时给 `start` 起没标签的消息分配时间+序号；`alloc=false` 只注入已有标签（搜索 marker 用，不改状态）。返回 `{ tagged, order }`。
- `injectTag(message, tag)`：把标签前置到消息文本最前面（字符串 content 直接前置；块数组前置到第一个 text 块；含 tool_result 但没有文本块的 user 消息在末尾补一个 text 块放标签）；不修改原消息对象。
- 标签状态：`state/tags/<sid>.json`（`next`、`entries`、`order`），由 `loadTagState` / `saveTagState` 读写（`tagStatePath` 定义路径）。同一条消息每轮注入同一串标签，所以选它当 marker 下一轮仍然命中。
- `latestTagOf(state, order)` / `newestTag(stateDir, sid)`：取最新标签，供 ctx_process（newMarker）、ctx_append、ctx_move 使用；优先取文本类用户消息的标签（`kind !== 'tool_result'`）——工具轮里 tool_result 消息的标签不是新消息、不能当 marker；只有全是 tool_result 标签时才退回取任意最新。
- 调用点：`src/proxy/proxy.mjs`——先 `alloc:false` 注入已有标签找旧 marker（L125）；命中后从命中位置 `start=hit` 给保留区消息分配标签（L130）；没有 base（初次）时给全部 user 消息分配标签（L160）。被 base 覆盖掉的旧消息不再带标签。
- 内容签名与漂移对齐（2026-12-20 加）：每条 entry 带 `sig`——`contentSig(message)`：去 ctxmark 标签后正文的 sha1 前 16 位（`tx:…`）；只有 tool_result 的消息用 `tr:<tool_use_id 列表>`；空消息不参与。`realignTagState(messages, tagState)` 在「消息在请求里的下标变了」（热重载、前面多了系统消息等）时，把旧 entries 按旧 order 和新 user 消息按签名逐条贪心顺序匹配、沿用原 tag 换成新下标，返回 `{ changed, state, matched }`；旧数据没有 sig 时 `changed=false` 不误伤。对齐判定 `tagsAligned` 与查找入口 `resolveMarker` 在 `src/proxy/proxy.mjs`。

## title-fallback.mjs（会话标题取不到时的回退）

`fixMissingTitleExtendMatch({ configPath, stateDir, sid, titleReason, hasNamedBase, extendMatch, filenameWithSessionName, log })`：

- 条件：`filenameWithSessionName=true`、`extendMatch` 还不是 true、且该会话目录里有带会话名的旧 base（`*_<sid>.md` + meta，`hasNamedBase=true`），并且会话标题取不到（`title-empty` / `title-invalid-chars`）。
- 配置文件存在：把 `extendMatch` 设为 `true`（读原 JSON、只改这一项、保留其它字段，UTF-8 无 BOM 原子写回），并 `writeNotice` 写一条提示（模型会在下一轮请求末尾看到，用来向用户说明「这是临时打开的；彻底解决要么把 `filenameWithSessionName` 改 false，要么排查 DSH 标题为什么取不到」）。
- 配置文件不存在：**不自动创建配置**，只写异常 notice 并记日志，让用户/DSH 排查标题原因。
- 调用点：`lib/index.js` 的 `refresh()`（每 5 秒）：对标题为空的活跃会话调用，同一会话只提示一次。
