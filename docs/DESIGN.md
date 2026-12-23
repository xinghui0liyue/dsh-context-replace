# dsh-context-replace 设计（v0.2，2026-12-18 第一轮意见已并）

> 状态：按 2026-12-18 13:03 主人第一轮意见修订。标「待确认」的还没拍。
> 依据：桌面《上下文替换插件功能开发》要求（见 `docs/REQUIREMENTS.md`）。
> 不在本设计内的：改 DSH 源码。

## 0. 总体结构与数据流

```
DSH 进程
  └─ dsh-context-replace 插件（loader）
       ├─ 启动 / 看护 本地代理进程；让 llm-deepseek 的 baseURL 指向它
       └─ 写会话附属信息（sid → 会话名、工作空间）到 state 文件
              │
              ▼
本地代理（proxy，独立 node 进程，127.0.0.1 可配）
  POST /anthropic/v1/messages ──► session 判断（读请求头 sid）
        │
        ├─ files 查 base/meta（按 sid，是否扩展匹配，是否初次）
        ├─ replace 改写 messages（marker 切点；保留 system/全局设置；换成 base 消息）
        ├─ notify 判断要不要追一条临时提醒（单轮最多一次）
        ├─ 转发上游 + 流式透传响应
        └─ token-monitor 从响应 usage 记增量、维护会话基线
  其它路径（/models、/files 等）──► 原样透传上游
```

不碰会话日志；替换只发生在「发给上游的那份请求体」里。

## 1. 代理加载（loader）

- 由 dsh-context-replace 插件（cordis 风格，挂在 profile）在 DSH 启动时拉起代理进程（`spawn`、detached + windowsHide，日志写 `logs/proxy.log`）。
- 只绑 `127.0.0.1`；拒绝非本地连接。健康检查：`GET /__dsh-ctx/health` → `{ ok:true, version, instance }`。
- 拉起后轮询 health 到就绪；超时记错误，不卡死 DSH。
- **两个开关（2026-12-18 定）**：
  - `proxy.enabled`（代理是否加载，彻底停用）：false 时不启动代理，且 `llm-deepseek` 的 baseURL 不指向代理（走直连）。改它要写 profile 配置并**重启 DSH** 才生效。
  - `replace.enabled`（上下文替换功能是否启用，暂时停用）：热开关，代理照常运行，false 时**纯透传**（不替换、不提醒、不监控）。不用重启，改配置文件下一轮即生效。
  - 默认两者都 true。
- 会话只认 `x-deepseek-harness-session-id` 头，不依赖「工具清单是否就绪」这类标志；代理就绪问题不静默。

## 2. 代理本体（proxy）

- 无第三方依赖，node 原生 http。
- `POST /anthropic/v1/messages`（也兼容 `/v1/messages`）：
  1. 读原始 body 与请求头；
  2. `replace.enabled=false` 或 session/compact 不满足 → 原样转发；
  3. 改写后的 body 转发上游（默认 `https://api.deepseek.com/anthropic`，可配）；
  4. 请求头透传（`x-api-key`、`anthropic-version`、`content-type` 等）；
  5. 响应流式原样 pipe 回 DSH（SSE 不改内容），旁路解析 SSE 里的 usage，喂给 token-monitor；
  6. 上游错误原样回传并记日志；替换自身异常 → 回滚原 body 再转发（fail-open）。
- 其它路径（`/models`、`/files` 等）：透传。
- 日志：时间、sid、动作（applied/skip/no-base/anchor-not-found/self-check-failed）、n、reason。

## 3. 会话判断（session）

- 有 `x-deepseek-harness-session-id` → 会话 id；缺失 → 匿名，直通（不替换）。
- `x-deepseek-harness-compact`（压缩请求）→ 跳过替换与提醒。
- DSH 生成/更新会话标题的内部请求（带同一个 session id、messages 只有一条 user、文本以 `Generate the session title from this JSON array` 或 `Update the session title from this JSON object` 开头）→ 原样透传：不替换、不打标签、不提醒、不记 usage（2026-12-19 修）。
- 返回 `{ sid, isCompact }`。

## 4. 替换文件管理（files）

`resolveFiles(sid, { forNudge })` → `{ basePath, metaPath, exists, isFirst, needRename, matchedBy, closed }`。

### 目录与工作空间（2026-12-18 定）

- `baseDir` 空 → 会话工作空间下的 `<插件名>_memory`；非空用它。
- 工作空间从哪来：**插件层**把 `sid → { title, cwd }` 写进 state 映射（`state/sessions.json`），代理只读映射。
  已查实兜底来源：会话日志第一帧 `session` 事件带 `cwd`（实测会话日志第一行是 `{"type":"session",...,"cwd":"<工作目录>",...}`，日志在 sessions 根目录下按工作目录编码的文件夹里）。
  代理拿不到映射时：按 sid 找到会话日志读第一帧 `session` 的 `cwd`；再不行从日志目录编码名反推；都没有则用配置的 `baseDir`，再没有就跳过替换并记日志。

### 会话名来源（2026-12-18 定 A 方式）

- 插件层读 DSH 标题：`ctx.sessionTitle.get(session)`；服务不在时退 `session.header.title || session.header.name`（dsh-talk `titleOf` 同款）。

**A 方式拿不到会话名的情况：**

1. 新会话/从没设过标题：标题为空或还没生成。
2. 标题服务没装或调用异常：`sessionTitle.get` 不存在，退到 header 也空。
3. 会话不在当前 `ctx.agents` 列表（如已归档/已关闭）：插件层拿不到它的 session 对象。
4. 映射没来得及写（刚启动、新会话第一次请求）：代理读不到 state。
5. 标题含文件名非法字符（`\ / : * ? " < > |`）：需净化后才能进文件名。
6. 用户改了标题：映射要刷新（按轮次/事件更新），代理按文件 mtime 热读。

**拿不到时（2026-12-18 定）**：文件名用 `<sid>.md`（不带会话名），不阻塞功能；同时必须在日志/回执里**检查并说明本次为什么没取到会话名**（原因枚举：标题为空/未设标题、标题服务不可用、会话不在 agents 列表、state 映射缺失、标题含非法字符、会话改名后映射未刷新），并按原因给建议：
- 之前有过带会话名的旧 base → 建议打开 `extendMatch`，用 sid 后缀把旧文件找回来并改名；
- 原因跟文件名带不带会话名无关（标题空、服务异常等）→ 建议把 `filenameWithSessionName` 改成 false，用 `<sid>.md` 命名，或补上/修好标题；
- 标题非法字符 → 可以清洗后用，或同上改配置。
标题有了、再次处理上下文时，可通过扩展匹配把旧文件改成规范名（见下）。

### 文件名（2026-12-18 定）

- `filenameWithSessionName=true`（默认）：`<会话名>_<sid>.md` + 同名 `.meta.json`；
- false：`<sid>.md` + 同名 `.meta.json`。
- **作用说明**：开启主要是帮用户更快找到目标的 base 文件位置（文件名里带会话名，不像纯 sid 那样难认）。选中后不建议再改。**经常改会话名或标题不稳定时**（改标题、标题被清空、标题服务异常、映射还没刷新那一下都可能短暂取不到会话名）可以改成 false；改之后 base 文件名只剩 sid，不能一眼看出哪个 base 对应哪个会话。

### meta 文件（JSON）

```json
{
  "version": 1,
  "sid": "session-xxxx",
  "sessionName": "会话名（可选）",
  "marker": "一条真实消息里的连续原文（20–60 字）",
  "baseBytes": 123456,
  "updatedAt": "2026-12-18T04:00:00.000Z",
  "settings": { "filenameWithSessionName": true }
}
```

marker 选取沿用现行：连续原文 20–60 字，落在消息开头 260 字符内，不落在 tool_use/tool_result 中间；代理取第一条命中，找不到整轮不动。

### 扩展匹配（extendMatch，默认 false）

- 规范名找不到时，扫目录按 sid 后缀找（`*_<sid>.md`、`<sid>.md`）。
- 找到 → `matchedBy:"suffix"`、`needRename:true`；提醒里提示需校正。
- 上下文处理落盘时把 base/meta 改为当前规范名，回执里提醒用户；**不自动改回配置**，由用户决定是否关闭 extendMatch。

### 三态

- 有 base + meta → `exists:true, isFirst:false`（增量）。
- 无 base 且无 `*_disable.md`（或旧格式 `*.disabled-*`/`*.off-*`）→ `exists:false, isFirst:true`（初次全量）。
- 无 base 但有 `_disable`（或旧格式 disabled/off）改名文件 → `closed:true`（不提醒、不替换）。
- 文件命名规范（2026-12-19 主人定）：生效 `原文件名.md` + `原文件名.meta.json`；备份 `原文件名_YYYYMMDD-HHMM.md` + `原文件名_YYYYMMDD-HHMM.meta.json`（时间在扩展名前，如 `会话_20261219-1200.md`）；禁用 `原文件名_disable.md` + `原文件名_disable.meta.json`。

## 5. 替换实现（replace）

在 Anthropic Messages 格式上做（顶层 `system`，`messages` 里 user/assistant）。

```
原来： system + [全局设置, 内容1, 内容2, marker, 内容3]
      → system + [base(含当时全局设置), marker, 内容3]

现在（2026-12-18 晚主人定）：全局设置不从请求里匹配，每轮直接从全局设置文件读取
      system + [全局设置块, 内容1, 内容2, marker, 内容3]
      → system + [全局设置文件内容, base, marker, 内容3]
```

替换区间 = messages 开头 → marker 之前；这一段全部交给 base 整理。全局设置文件内容不进 base，放在 base 前面（同一条 `role:"user"` 消息的两个 text 块：全局设置块 + base 块）。

### 全局设置（2026-12-18 晚定：直接读文件，不匹配）

- 配置项 `globalSettingsFiles`（默认 `["$DSH_HOME/AGENTS.md"]`）：全局设置文件路径数组，用户可配多个文件（文件1、文件2、文件3），按顺序读取全文，都放在 base 前面。支持 `$DSH_HOME`、`$DSH_AGENTS_HOME`、`~` 展开。
- 每个文件按 DSH 的模板包装成块：`<system-reminder>` + `The following workspace instructions may be relevant to your work. ...` + `Instructions from: <路径>` + 文件全文 + `</system-reminder>`。
- 读文件失败/文件不存在：跳过该文件并记日志（其余文件照用）。
- 不再从请求里匹配全局设置块，也不做上下文/文件特征比对。请求里 marker 之前的原全局设置块、Auto map、runtime-context、skills、time-context 等随旧内容一起被替换掉。
- 2026-12-18 新会话实测（session-65c0849b，测试全局设置与会话边界）：原始请求 messages 只有 1 条 role=user，content 是 6 个 text 块——用户消息、Auto map、agent-instructions 全局设置（agent-instructions 基线在 b2，10711 字）、runtime-context、skill-catalog、time-context。即 `内容1 → 全局设置 → 内容2 → marker`，所以不必区分内容与全局设置的边界；把全局设置文件直接读出来放 base 前即可。

### 改写步骤

1. 遍历 messages 提文本（string 或 block 数组），在开头 260 字符内 `indexOf(marker)`，取**第一条**命中 `hitIndex`。
2. 没找到 → 不替换，日志 `anchor-not-found`。
3. hitIndex 那条是 tool_result → 跳过（不切 tool 对中间）。
4. 开头消息 = `{role:"user", content:[{type:"text", text: 全局设置文本}(有才放), {type:"text", text: base}]}`；新 messages = `[开头消息, ...messages.slice(hitIndex)]`。
5. 孤儿 tool_result 前补空 tool_use。
6. 自检：序列化后必须能搜到 base 前 N 字符（如 40 字）；找不到 → 回滚原 messages，日志 `self-check-failed`。
7. `system`、`tools` 等字段原样；不写回会话日志。

返回 `{ changed, messages, replacedCount, hitIndex, reason }`。

## 6. 增量 token 监控（token-monitor）

- 数据源：上游响应 usage；代理旁路解析。
- 按 session 存状态（内存 + `state/token-<sid>.json`）：`{ baselineTokens, lastInputTokens, lastUpdatedAt }`。
- 阈值：`growthThreshold=50000`（可配）。
- 替换成功后 baseline 重置为「替换后请求」的 usage。
- `tokenMonitor=false`：彻底关增量监控。
- **关闭后重新开启怎么算（2026-12-18 答，按清零写）**：
  - 例子：关闭前基线 1K；关闭期间上下文走到 2K；重新开启。
  - 建议做法 = **清零重算**：关闭期间的 1K 增量不补算，也不拿 2K 立刻提醒；重开后第一次请求返回的 usage（假设 2K+X）成为新基线，之后从它开始累计到阈值再提醒。
  - 另一种做法 = 沿用旧基线 1K：重开时立刻看到 1K 增量、可能马上提醒（如果超过阈值）。我倾向前者；要沿用旧账就说。
- 与 `nudge` 的区别：`nudge` 关只是暂停提醒，监控照常累计；重开 nudge 若早超阈值会立刻提醒。

## 7. 增量提醒（notify）

- 触发：`nudge` 且 `tokenMonitor` 且 增长 ≥ 阈值；files 三态允许；距 base mtime ≥ 冷却（`cooldownMin=30`）。**初次全量提醒同样要等增长 ≥ 阈值才发（2026-12-19 主人定：新会话一开始不该收到提醒，到阈值才收到第一次全量提醒）**；无 base 时没有 base mtime，冷却不拦。
- 注入：临时在发给上游的 messages 末尾追加一条 user 提醒（不写回会话日志）；按三态选 `nudgeText` / `nudgeTextNoBase`；提醒正文带旧 marker、新 marker 和规则，并在末尾带备份目录说明（`需要备份 base/meta 时，请备份到目录：<baseDir>（与生效文件同一目录；命名规范：原文件名.md → 原文件名_<YYYYMMDD-HHMM>.md ...；禁用：原文件名_disable.md ...）`）；**注入提醒本身不重置基线**，下一轮 usage 继续累计、仍会提醒；只有 ctx_incr / ctx_init 落盘后（重置监控状态，或 meta.updatedAt 变化触发 baseKey 重置）才以新的 usage 作基线。
- **单轮最多提醒一次，怎么判（2026-12-18 定，取最简单的）**：代理记「本轮最后一条不是 tool_result 的 user 消息」的文本指纹；同一指纹只提醒一次。同轮后续步请求的最后一条 user 消息是 tool_result，不视为新一轮、不重复提醒；新轮用户发新消息 → 指纹变 → 可再提醒。不依赖 DSH 内部机制。

## 8. 上下文处理：规则（context/rules）

三档 `processRule`（`rulesFile` 为空时生效）：

| 档位 | 含义 |
| --- | --- |
| `aggressive` 激进 | 中立（旧规则基线）+ 对用户消息及 DSH 回复正文按判断删改的许可：这条信息已经没用了才合并/修改/删除（是许可不是要求，拿不准就留） |
| `neutral` 中立 | 旧文档正常规则：用户消息和 DSH 回复正文一个字不改（只可删改系统注入、空消息、思考、工具调用、工具输出等） |
| `conservative` 保守 | 中立 + 增量时不允许修改 base 里已处理过的内容（只追加新段，不修正过期内容） |

- **`rulesFile`（2026-12-18 定）**：默认空 → 用内置规则；非空 → 用用户自己的规则文件。**`rulesFile` 非空时 `processRule` 无效**，以用户自己定的规则为准（写进配置说明）。
- **`rulesApplyMode`（2026-12-18 定；2026-12-23 删 `custom`、补 `ctx_process` 的规则返回规则）**：默认 `inject`——每次增量提醒都注入完整规则。提醒与文档里要写：「如果没有修改处理规则的打算，建议改成 `once`；`inject` 改成 `once` 时，已经产生的 base 需要主动修改、把处理规则内容补进去。」`once` = 初次全量时把规则整理进 base 开头，之后不再注入；增量时 `ctx_process` 也不返回规则全文（自定义规则一律不返回；档位规则仅显式传了 `processRule` 时返回，否则 `rulesOmitted: true`），初次全量总是返回。`custom` 已删除（当时没留任何加载入口，2026-12-23 主人定）。同时新增 `processExtra` 配置（`command` / `args` / `timeoutMs`，`args` 支持 `{basePath}` 等占位符）：`ctx_process` 时顺带跑一条自定义命令，stdout 接在返回末尾 `extra:` 段（2026-12-23 主人定，本机用来数 base 的 `<!-- ctx-incr -->` 标记）。
- **规则内容（2026-12-18 晚更新，2026-12-19 补总则与三档边界）**：内置规则 = 「怎么做（流程）+ 总则 + 格式 + 内容规则（三档）」。marker 由代理每轮注入标签、由 `ctx_process` 返回，不再由模型挑选，规则里不再有 marker 介绍 / 选取两节。`rulesFile` 非空时整份用用户自己的文件。处理过程只用工具和 base 文件（增量含旧 marker 那条、不含新 marker 那条）；读 state 下的 tags 文件或 proxy.log 核对标签和替换是否生效属于排障/验证，不进每次处理的步骤。自定义规则参考模板见 `docs/RULES-REFERENCE.md`（2026-12-19 补）。增量里旧段能不能改按档位走（激进、中立按内容规则；保守只追加）；「判断在模型、脚本只落盘」「base 是整理稿不是原文镜像」「marker/base 异常先按流程走」「nudge 只是触发提示、状态以工具返回为准」写进总则；「任务还在做只改细节结论」「不要回下次请求再处理」写进对应条目。
- **2026-12-19 追加补充（激进档实测跑偏后补）**：① 任何档位都不许把 base 整份重写或按主题重新分段，旧段只做三种动作（段内改（限于本档允许的删改，不换主题不重写整段）/ 并入目标段 / 整段删（仅当该段全在本档可删范围）），段头编号/role 与原消息保持一致；② 区分「废弃」（取消/推翻/替代，整份清）和「已完成」（只删过程，产出事实照留），过时状态只删被新值取代的旧值；③ 清理自检：动旧段前读全文并说出每段是什么、为什么删，处理完对旧 base 核每个被删段的去向；④ 会变的值以时间上最后出现的那条为准（末端），或指到可查处；⑤ first 全量要写机制、开关文件路径和验证方式；⑥ 一段一条消息（段头 = 该消息 seq + role + 时间），不存在主题整理段，旧的主题段属旧格式遗留要拆回或重建。同步进 `src/context/rules.mjs` 和 `docs/RULES-REFERENCE.md`。
- **2026-12-19 15:20 规则基线重构（主人定：三档关系）**：旧文档 §5.2 的正常规则就是中立档；保守 = 中立 + 增量时不修改已处理内容；激进 = 中立 + 对用户消息和 DSH 回复正文按判断删改的许可。三档共享完整基线：非保护内容清单（任何档都能删改：系统注入/四类记忆注入/空消息/思考/工具调用/工具输出/旧 base 回显）、按块过滤、合并/删除/修改定义、必须留、废弃任务与过时状态、旧段结论、思考语言。旧文档里不再适用的条目改为新插件机制：AGENTS 全文不放 base（代理每轮注入）、marker 由 ctx_process 返回、校验走 ctx_check、`_ctx-apply` 换成 ctx_incr/ctx_init。同步进 `src/context/rules.mjs`、`docs/RULES-REFERENCE.md`、`src/context/README.md`。
- **2026-12-19 22:05 规则澄清（主人定，针对「激进 = 随便删」的误读）**：「允许修改合并删除」是许可不是要求：判断这条信息已经没用了才可以删/合并/改写（被后文推翻、作废、更新的；例行无信息量的；重复的；已写进结论的）；不是「什么都能删」，拿不准就留。非保护内容三档都能删；激进多出来的说明只针对原话和回复正文。原话与回复正文天然一条消息一段（段头 = 该消息 seq + role + 时间），不存在主题段落。会变的值以时间上最后出现的那条为准（末端）：留最后那条，或并一条注明修改日期、以修改后为准。
- **2026-12-19 15:55 备份统一 + 恢复 base 的 marker 规则（主人定）**：不新增备份目录配置，备份统一放 baseDir（配置的目录；为空时默认是会话工作空间下的 `dsh-context-replace_memory`）同目录；手动备份、ctx_move 覆盖前备份都走这里。`ctx_process` 返回加 `baseDir`/`backupHint`；nudge 文案末尾追加同样说明（自定义 `nudgeText` 也带）。总则新增：用户要求恢复 base 时，marker 只能用当前上下文还能命中的（保持当前生效 marker 或 ctx_process 的新 marker），不许退回到已被顶掉的旧标签（否则 anchor-not-found、整份历史发上游超窗口）。
- **2026-12-19 16:29 备份/禁用文件命名规范（主人定）**：原文件名.md 的备份为 原文件名_YYYYMMDD-HHMM.md（时间在扩展名前，如 原文件名_20261219-1200.md），meta 为 原文件名_YYYYMMDD-HHMM.meta.json；禁用为 原文件名_disable.md 和 原文件名_disable.meta.json（旧格式 .disabled- / .off- 仍识别）。`files.mjs` 提供 `stampLocal` / `backupFilename` / `disabledFilename` / `backupPaths` / `isDisabledFilename` / `backupGuidance`；ctx_move 备份改用该规范，ctx_process / nudge 的 backupHint 同步写明规范。

## 9. 上下文处理：实现（context/process）+ 工具

判断在模型、脚本只落盘（不写按内容匹配的删除规则）。工具清单（2026-12-18 已确认，6 号待看）：

0. `ctx_process`（2026-12-18 晚新增，提供给 DSH）：主动增量/全量处理前调，一次返回模式（first/incr/closed）、旧 marker、新 marker、规则、base/meta 路径与状态。原 `ctx_marker` 不再提供给 DSH，新旧 marker 由 `ctx_process` 一起返回。2026-12-19 加可选参数 `processRule`（aggressive / neutral / conservative）：传了就返回对应档位规则并用于本次增量（返回带 `processRule`、`ruleSource`）；不传用配置的 `rulesFile` / `processRule`；`rulesFile` 非空时始终返回自定义规则（`processRule: 'file'`）。工具说明里写明：用户要求主动增量、没有特别指定档位时参数传空；用户明确要求某档位时按用户要求传。
1. `ctx_status`：看当前会话 base/meta/marker、是否存在、字节数与文件名是否需校正。
2. `ctx_check`：体检 base/meta（BOM、UTF-8、marker 长度与命中、baseBytes 一致）。
3. `ctx_init`：初次全量落盘（base 文本/文件 + marker；后缀命名则改名并回报）。
4. `ctx_incr`：增量落盘（更新后的 base 文本/文件 + 新 marker）。
   - **3、4 落盘成功后内部自动重置该会话的监控基线/提醒状态，不需要调用 6。**
5. `ctx_move`：会话搬家（后面单独对）。
6. 重置提醒基线/状态（原 `ctx_reset_nudge`，2026-12-18 定）：**不挂工具**，函数在插件内部保留，供 3、4 落盘后调用；需要手动重置时走内部逻辑/命令行，不给模型工具。
7. `ctx_thin`（2026-12-19 新增）：zstd 会话日志瘦身，仅供已有 base 的会话；见 §10.1。

落盘要点：base 与 meta 同一次写入（临时文件 + 改名）；UTF-8 无 BOM；写完回读校验、返回字节数；增量时新 marker 必须在旧 marker 之后；后缀匹配改名时一并改名并在回执提醒用户。

## 10. 会话搬家（migrate）

2026-12-19 定：只做场景 1（原会话搬到目标会话），舍弃场景 2（目标会话拉取原会话后补数据）；不加「尽量在目标空闲时搬」的特别处理。实现 `src/extend/move.mjs` → `ctxMove`；工具 `ctx_move(sourceSid, targetSid)`。

- 参数：原会话完整 sid、目标会话完整 sid（都必填；sid 可在 state 下 `sessions.json` 按标题查）。
- 校验与报错：原会话没有 base/meta → 「原会话尚未进行初次全量上下文处理，无法进行搬家」；目标会话安装插件后没发过消息（没有标签）→ 「目标会话在安装 dsh-context-replace 插件后未发送过最新消息，请发送消息后重试」；同 sid、原会话或目标 base 已停用（`_disable` 或旧格式 `.disabled-` / `.off-`）、任一方拿不到工作目录也报错。
- 动作：原会话当前 base 原样复制给目标会话；meta 换成目标的 sid / 会话标题 / 目标最新标签；原会话文件与 tags 不动；目标原有 base/meta 先备份到目标 base 目录同目录（`原文件名_YYYYMMDD-HHMM.md` / `.meta.json`）再覆盖；成功后重置目标提醒状态与 token 基线。
- 返回：`marker`（目标新 marker）、`sourceMarker`、`bytes`、`basePath`/`metaPath`、`backupDir`（目标 base 目录）、`backupFiles`（两个备份文件路径）、`warning`（原会话 meta.marker 之后出现了新的文本用户消息标签 = 原会话还有未处理消息，建议先增量再搬；tool_result 消息的标签不算，标签条目在 tags state 里记 `kind: text / tool_result`）、`hint`（目标旧上下文被已处理的 base 覆盖；原会话 marker 那条本身不在 base 里）。
- 使用流程（场景 1）：原会话 1) 主动增量一次，防止丢失未处理消息 2) 调 ctx_move 3) 可选：通知目标会话核对搬家结果。
- 场景 2 舍弃原因：会带出「ctx_incr 同 marker 改 base」「补数据范围含原会话最新那条」「ctx_move 返回原会话新旧 marker / ctx_status 可选 sid」等额外改动，场景 1 已够用。

### 10.1 zstd 会话日志瘦身（ctx_thin，2026-12-19）

实现 `src/extend/thin.mjs` → `ctxThin`；工具 `ctx_thin(sid)`，仅供已有 base 的会话使用，sid 是目标会话的完整 sid（可以不是当前会话）。

- 会话日志：`sessionsRoot\<project>\<sid>\session.v4.jsonl.zstd`，多帧独立 zstd 拼接（第 0 帧只有一行 header，其余每行一个事件；seq 从 0 连续、turn 号从 1 连续；DSH 打开时强制原生 V4 关系校验）。
- 切点：按 base meta.marker 在 `state\tags\<sid>.json` 找标签分配时间（缺 entry 时用标签时分秒 + 日志末尾时间推日期），在日志里找 120 秒内的真实用户类 user/message（`source.kind` user / plugin:dsh-talk / plugin:dsh-onebot；tool_result 标签找 tool/result 事件）当 marker 消息；meta.marker 不是 ctxmark 标签时（瘦身后重写成原文片段）直接在 user/message 文本里按原文找（优先真实用户类）；取其所在 turn 的 `turn/start`，并把 `turn/start` 之前紧邻的 `agent/inbox/spliced`（该轮收件箱插入 splice）一起纳入 cut，整轮保留（防止半截 turn/step/tool 对破坏关系校验；只保留 turn/start 之后的「移除 splice」会让 DSH 重放报 invalid persisted inbox splice，2026-12-19 测试鱼02 实测）。cut 之前只保留设置类事件（`permission/preset`、`sandbox/mode`、`approval/policy`）和 `session/title`（carriedTitle 带过去），其余才算「没有可清理的内容」（already-thin）。放新日志开头。
- 重写：保留区 seq 从 0 重编号、turn 号从 1 重编号（step 不变），重映射引用字段（surfaceOp 的 startSeq/endSeq、sourceEventSeqs、messageSeqs、shadowedSeqs/shadowedRange、headerSeq、sourceEventSeq、throughSeq、data.turn）；任何引用指回被删前缀 → 报错不写。写前跑轻量关系校验（turn/step、surface 替换、tool 生命周期、title/headerSeq 等引用），事件每 128 条压成一帧（带校验和），header 行原样。
- 表面合法性（2026-12-19 测试鱼02 实测后补，20:54 再修）：裁剪后原 system prompt 头（开头 system/message）被删。若保留区首个表面事件不是 system/message，就从被清理前缀复制最后一条 system/message（当时的 system prompt 快照/更新）作为受保护头，插到保留区第一个 step 开头（data.turn/step 对齐，surfaceOp=append，返回 `carriedSystemHead`）；有头之后保留区的 system/message 合法、不再删。前缀里一条 system/message 都没有时才退回删掉保留区 system/message（dropSeqs，返回 `droppedSystemMessages`）；引用断开 → 报错不写。**为什么必须带头**：瘦身后 DSH 只要再写一条 system/message（重启、system prompt 更新）就校验失败「system/message requires a protected first surface head」，会话打不开（2026-12-19 20:27 主会话实测事故）。已缺头的旧日志用 `insertProtectedHead`（donor 传瘦身前 `_zstd_` 备份）现场补头。
- 标题保留（2026-12-19 测试鱼02 实测后补）：DSH 取日志里最后一条 `session/title` 当标题；若它落在被清理前缀里、且保留区没有更新的标题，复制到新日志开头（设置之后、turn 之前），`messageSeqs` 清空，返回 `keptTitle`；否则侧栏变「未命名」。
- 备份：原日志先复制到该会话 baseDir 同目录 `<base 文件名去 .md>_zstd_<YYYYMMDD-HHMM>.zstd`；写后回读校验，失败用备份恢复。base 不动。
- 瘦身后状态同步（2026-12-19 主会话实测后补）：tags 分配表按「消息在请求 messages 里的下标」存标签，瘦身重编号后旧下标全对不上、旧 ctxmark 标签不再被注入 → anchor-not-found；所以成功后清空该会话 tags 的 entries/order（`next` 保留），并把 meta.marker 换成保留区第一条真实用户消息的原文片段（`pickOriginalMarker`：20–60 字、原文连续子串、保留区 user/assistant 文本里只出现一次、不在 base 里；开头 40 字，冲突试 60 字或下一条）。返回 `previousMarker` / `newMarker` / `markerReset`，找不到可用片段则不动 meta/tags 并返回 `warning`；meta.updatedAt 一起更新（token 基线按新 baseKey 重算）。
- 限制：没有 base → 报错「该会话还没有 base：瘦身仅供已有 base 的会话使用」；活跃会话（插件层把 `ctx.agents.list()` 的 sid 传给 activeSids）拒绝「该会话当前正在运行或已加载（活跃会话），不能瘦身」；只支持 v4 非 seeded；定位失败 / 跨切点引用 / 关系校验未通过 / 日志尾部有未完整帧 → 报错不写；compaction、end-seed 等开头事件随前缀删除，标题按标题保留规则处理，历史展示以目标会话实际打开验证为准；再次调用（cut 前只有设置事件）返回 changed:false。
- DSH 退出后瘦身指定会话（2026-12-19 加，`src/extend/thin-on-exit.mjs`，一次性脚本，非常驻、无配置项）：用法 `node thin-on-exit.mjs <sid> <是否拉起DSH：true|false>`。主进程解析两个参数后用 CIM（`Win32_Process.Create`）创建独立 worker 并立即返回（worker 父进程是 WmiPrvSE、不在 DSH 的进程树/job 里；2026-12-19 实测用 detached spawn 时 DSH 被杀会连带带走 worker，导致瘦身和拉起都没发生；DSH_HOME 随 worker 命令行参数传入，因为 CIM 子进程不继承用户级环境变量）；worker 等 15 秒（留时间给调用方说完话）→ 找 DSH 主进程（`Get-CimInstance Win32_Process` 过滤 `DSH NEXT.exe` 主进程，与 `_restart-dsh.ps1` 同口径）并强杀所有 `DSH NEXT` 进程 → 等进程全部退出（最多 30 秒）→ 对 sid 调 `ctxThin({config, stateDir, sessionsRoot, sid, activeSids: []})`（只处理该 sid，不动其它会话）→ 第二个参数为 true 时用原 DSH 可执行文件 `Start-Process` 重新拉起 DSH。结果写 `state/thin-on-exit.log`；worker 自动换成 DSH 运行时里的 node24（需要 zstd）。

## 11. 配置文件（config）

- 文件：默认 `$DSH_HOME/context-replace/config.json`（UTF-8 无 BOM）；也可用环境变量 `DSH_CONTEXT_REPLACE_CONFIG` 覆盖路径。**不自动生成**：文件不存在时全部用内置默认值，插件照常运行。
- 生效：缺字段补默认；代理每轮热读，改完下一轮请求生效；只有 `proxy.enabled` 改了要重启 DSH。JSON 写坏或带 BOM 会静默回退成默认值。
- `stateDir` 为空时取配置同目录的 `state/`。
- **字段说明统一见 `src/config/README.md`**（唯一说明处）；默认值示例见 `config/config.example.json`。新增或改动字段时，同步更新 `src/config/README.md` 和 `config/config.example.json`。

## 12. 错误处理与降级：代理就绪与端口

- 代理未就绪/启动失败：loader 轮询 health 到就绪；超时记错误。
- **端口策略（2026-12-18 定）**：
  1. 优先用配置端口 `proxy.port`；
  2. 端口被占 → HTTP GET `http://127.0.0.1:<port>/__dsh-ctx/health` 判断是不是本项目已启动的代理：是 → 复用（不重复起）；
  3. 不是（别的程序占了）→ **自动换一个空闲端口**启动代理，把实际端口写进 `state/proxy.json`，日志写清「<port> 被占用、是谁占的、改用 <新端口>」；
  4. 让 DSH 的 baseURL 跟着换端口（2026-12-19 实现，`src/proxy/endpoint.mjs`）：已查实 DSH 0.3.0-rc.2 里 llm-deepseek 的 `baseURL` 是 volatile 字段，adapter 每次请求用 `plainOptions(config)` 现读当前值；`cordis-plugin-loader` 的 `entry.update({ config })` 在除 volatile 外没变时只走 `_commitVolatile()`（`updateVolatile` 更新引用并发 `loader/volatile-update`，不重载插件）。插件在代理就绪后从 `ctx.get('loader')` 的 entries 找到 id=`llm-deepseek`（或 name 含 `dsh-llm-deepseek-api-key`）的条目，调用 `entry.update({ config: { ...cfg, baseURL: 'http://127.0.0.1:<实际端口><原pathname>' } })`。只改运行期、不写 cordis.patch.yml（`loader.update` 才会持久化写盘，不用它）；重启后按配置端口重新分配、插件再同步一次。只换指向本机回环（127.0.0.1 / localhost）的地址，外部 baseURL 不动；entry 还没挂好时每 2 秒重试，最多 5 次；失败且实际端口与配置端口不一致时打 warn 日志，提示释放端口或改配置后重启。**实机实测（2026-12-19 16:55）**：config proxy.port 临时改 18901 重启（cordis.patch.yml 仍写 18900）→ `proxy ready port=18901 pid=8028`、日志 `llm-deepseek 运行时 baseURL 改到 http://127.0.0.1:18901/anthropic（entry llm-deepseek…只改运行期，未写盘）`、proxy.log applied、18900 无监听仍正常对话；测后改回 18900。
- 上游错误原样回传；不因代理层重试放大请求。
- 日志目录 `logs/`；状态目录 `state/`。

## 13. 决议记录（2026-12-18 主人第一轮意见）

1. `enabled=false`：按建议（代理常驻纯透传）；另拆两开关：`proxy.enabled`（彻底停用，要重启）与 `replace.enabled`（暂时停用，热开关）。
2. 会话名：用 A 方式（插件层读 DSH 标题）；拿不到的情况与回退见 §4（回退 `<sid>.md`）。
3. 工作空间：插件层写映射；已查实日志第一帧 session 事件有 cwd，可兜底；拿不到回退见 §4。
4. tokenMonitor 关后再开：按清零重算（回答见 §6）；如要沿用旧基线再说。
5. 「一轮」定义（原第 5 条）：取最简单——最后一条非 tool_result 的 user 消息指纹。
6. rulesApplyMode 默认 `inject`，并提醒「没打算改规则建议 once；inject 改 once 时已产生的 base 需主动补规则内容」。
7. 工具 3、4 内部自动重置提醒状态，无需调 6；6 标非常用（待确认是否保留）。
8. 全局设置：2026-12-18 晚改为直接读 `globalSettingsFiles`（默认 `$DSH_HOME/AGENTS.md`）列出的文件放 base 前，不做匹配（见 §5）。
9. 配置字段名：见 §11（已按意见补说明）。
10. 会话搬家：后面对。

### 2026-12-18 第二轮（主人定）
- 规则文件：自定义规则文件包含三节全部内容，用户想改 marker 选取的内容也能改（整份可改）。
- 工具 6：不挂工具，内部留着。
- 全局设置：2026-12-18 晚改定，去掉匹配，直接读 `globalSettingsFiles` 列出的文件（默认 `$DSH_HOME/AGENTS.md`），全部放在 base 前面。
- 会话名拿不到时：回退 `<sid>.md` 并写明本次原因，按原因建议开 extendMatch 还是改 `filenameWithSessionName`。

仍待：§12 端口动态的 DSH baseURL 运行期修改可行性（实现前验证）。

## 14. 2026-12-19 晚改动（主人 19:25 定）

1. **替换失败默认报错**：配置 `replace.passThroughOnError`（默认 `false`）。有 base 时找不到 marker、base/meta 损坏、替换处理出错 → 不转发上游，直接返回 HTTP 400 `{type:error, error:{type:'context_replace_error', message:'本会话上下文替换功能异常：…请交由其它会话排查处理，或禁用本会话的上下文替换'}}`，并记 `[ctx] fail … passThrough=…`；设为 `true` 才静默透传（风险：全量未处理上下文发上游，可能上下文爆掉/长时间压缩/丢信息）。
2. **禁用/启用工具 `ctx_toggle(sid, action)`**：`disable` 把该会话的 base/meta 改名加 `_disable` 后缀（从下一轮起只透传），`enable` 去掉后缀恢复；已禁用再禁用/已启用再启用/无 base/旧格式命名都有提示。实现在 `src/context/process.mjs` 的 `ctxToggle`。
3. **配置写坏不静默**：`loadConfig` 在 JSON 解析失败/读失败/顶层非对象时设 `cfg.configError`（文件不存在不算错），代理写 `[config] error` 日志（去重），`ctx_process` 返回并输出 `配置警告:` 行，增量提醒末尾附 `[配置警告]`。
4. **提交前自动备份**：`config.autoBackup`（默认 true）；`ctx_init` / `ctx_incr` 写盘前把旧 base/meta 备份到 baseDir 同目录（命名规范 `原文件名_YYYYMMDD-HHMM.md`，同分钟重复加 `-2` 等），返回 `backup` 文件列表。`config.autoBackupKeep`（默认 3）按会话只保留最新 N 份备份（超出删最早的 .md/.meta.json 对，0=不自动删），返回额外带 `pruned` 列表。
5. **`ctx_append` 工具**（`src/context/append.mjs`）：按 marker 区间（旧 marker 含 → 新 marker 不含）从会话日志取原文追加进 base：只取真实用户类消息的 text 块和 assistant 回复正文、按块跳过 `<system-reminder>`、清 `<ctxmark>` 标签、跳过工具输出与空消息，段头 `--- [seqN] role (时间) ---`；不改 meta/marker，追加后由模型删改再 `ctx_incr`。
6. **标题取不到回退**：`src/replace/title-fallback.mjs`。标题取不到且目录里有带会话名 base 时：配置文件存在则临时把 `extendMatch` 设为 true（保留其它字段）并写 notice；不存在则不自动建配置，只写异常 notice。notice 由代理附在该会话下一次请求末尾（临时 user 消息，取一次即删），让模型在回复里向用户说明。
7. **多 provider 链路**（2026-12-19 实现，`src/proxy/endpoint.mjs`）：`proxy.providerLoadMode` 选加载方式（默认 `llm-deepseek`；可 `auto` 扫所有 `llm-*` 条目，或写具体条目 id/包名如 `llm-pi-ai`），`proxy.providerFallback` 为 true 时配置的链路失败依次尝试其它 `llm-*` 条目并在日志写 warn；只改 config 里指向本机回环的 `baseURL`（含嵌套 `providers.<id>.baseURL`），外部地址不动。返回 `entryId`/`urls`/`fallbackUsed`/`tried`。
8. **DSH 退出后瘦身指定会话脚本**（2026-12-19 加，`src/extend/thin-on-exit.mjs`）：一次性命令 `node thin-on-exit.mjs <sid> <是否拉起DSH：true|false>`，非常驻、无配置项；延迟 15 秒后强杀关闭 DSH、等退出后只瘦该 sid，可按第二个参数重新拉起 DSH，详见 §10.1。

## 15. 2026-12-20 热重载后锚点丢失修复

背景：12:57 改 profile `cordis.patch.yml` 触发 DSH 热重载，context-replace 被重新 apply：代理被强制重启、tags 按消息下标存的标签对不上新请求序列，两个会话 `anchor-not-found`（报告 `public\2026-12-20-上下文替换热重载后锚点丢失-问题处理.md`）。修复：

1. **下标漂移自动对齐**（`src/replace/tags.mjs` + `src/proxy/proxy.mjs`，方案 B）：
   - 每条 tag entry 新增内容签名 `sig`：`contentSig(message)` = 去 ctxmark 标签后正文的 sha1 前 16 位（`tx:…`）；只有 tool_result 的消息用 `tr:<tool_use_id 列表>`；空消息不参与对齐。`tagMessages` 分配时写入，已有 entry 有内容时补上。
   - `tagsAligned(messages, tagState)`：逐条比 sig，判断下标键是否还对得上（没有 sig 的旧数据视为对得上）。
   - `resolveMarker(messages, marker, tagState)`：对齐 → 按下标注入找 + 原文回退；不对齐 → `realignTagState` 按签名逐条贪心顺序对齐（插入/删除/重复文本都能对上，沿用原 tag、换新下标）后重找；最后原文回退。命中返回对齐后的新 tagState 供分配/保存，日志 `[ctx] realign sid=… matched=N hit=K`。
   - 必须先验对齐再注入：漂移后按旧下标注入会把标签注到错的消息上（测试第 203 条），不只是找不到。
2. **热重载不再杀健康代理**（`lib/index.js`）：`shouldForceRestartProxy(stateDir)`——有 proxy.json 且 `newestSourceMtime(src/**/*.mjs) <= proxy.json.startedAt` 时 `forceRestart=false`（ensureProxy 健康就复用，挂了才新起）；源码比代理新才强杀重启。改 profile 配置仍会触发插件重载，但重载不再打断在跑的代理。
3. **watchdog 不叠加**：spawn 后写 `state/watchdog.json`（pid/parent/startedAt）；apply 前读它，parent 等于当前 host pid 的旧 watchdog 先 kill；`ctx.effect` disposer kill 自己的 watchdog 并删状态文件。
4. **工具重复注册**：`mountTools` 保存 `agent.ctx.tools.register` 返回的 disposer，挂在 agent 的 `Symbol.for('dsh-context-replace.mountedTools')`；重复 apply 先注销旧工具再注册；单个工具注册失败只 warn 不中断；所有 disposer 统一放 `ctx.effect`（卸载时注销工具 + 清 mountedAgents）。
5. 不变：`replace.passThroughOnError=false`（失败显式报错）；原文 marker（thin / 临时修复后的形态）继续直接命中，不依赖 tags。

回归测试：`test/run.mjs` 第 21 节（201–211）：签名、原下标命中、漂移复现、`resolveMarker` 对齐命中、`tagsAligned` 识别、删除中间消息、重复内容、`contentSig` 去标签、旧数据不参与、原文 marker 直命中。总数 211 ALL PASS。
