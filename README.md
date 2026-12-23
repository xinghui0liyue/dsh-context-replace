# dsh-context-replace

DeepSeek Harness 的上下文整片替换插件。

把会话最早的一段历史换成一个独立的 base 文件（整理稿），每轮只发 base + 最近消息；会话日志不动。
替换时保留顶层 system；每轮从配置的全局设置文件列表（默认 `$DSH_HOME/AGENTS.md`）读全文，和 base 一起放在 marker 之前；marker 之前的内容（含原请求里的全局设置块与各种注入）全部交给 base。

## 功能说明与理念

本功能直接舍弃过去无用的上下文信息，只留下有用的信息。就像人不会记起几天前具体几点几分具体在干什么，base 里只留该留的东西：规则、结论、路径、命令、数字、承诺、踩过的坑。

本功能没有像其它上下文压缩那样留下可以查看当时具体信息的口子。理论上通过解析会话的 zstd 日志文件仍然能够找到当时的详细信息，但这只能通过脚本逐帧匹配来找，代价较高。

此外，本功能理论上和其它上下文压缩功能、或其它运行时修改上下文内容的功能互斥，不推荐同时使用。想同时使用时需自行调整上下文处理规则：如果某功能会在上下文中留下标记 / 索引等信息，在规则中要求处理时保留这些标记 / 索引，就会有一定的兼容性；但如果想确保兼容，最好删去所有处理规则，自己一点点详细设置哪些能处理、哪些怎么处理。

## 各层作用

| 层 | 目录 | 作用 |
| --- | --- | --- |
| 代理层 | `src/proxy/` | 在 DSH 启动时加载代理，使后续替换层可以正常生效 |
| 替换层 | `src/replace/` | DSH 请求时通过代理拦截，替换掉请求中需要替换的内容 |
| 提醒层 | `src/reminder/` | 负责监控上次处理后新增了多少 token，达到设定的提醒阈值后发出增量上下文处理提醒 |
| 上下文处理层 | `src/context/` | 将当前上下文交给模型判断哪些内容可以合并 / 修改 / 删除，处理后的内容存放到 base 中；代理层替换上下文内容时会使用 base 替换掉原来的内容 |
| 拓展层 | `src/extend/` | 存放与上下文替换相关的拓展功能（会话搬家 ctx_move、zstd 会话日志瘦身、用户拓展使用技巧） |
| 配置层 | `src/config/` | 存放配置信息 |
| 工具层 | `src/tools/` | 提供给 DSH 的工具清单与统一入口（`src/tools/README.md`） |

## 状态（2026-12-19）

核心模块已接入 DSH 运行；安装方式见下方「安装与使用」。自测跑 node test/run.mjs（211 项，含假上游端到端；zstd 瘦身/排障读取测试需要 Node 24 的内置 zstd，旧的 Node 会跳过）。

## 目录

| 路径 | 作用 |
| --- | --- |
| `src/proxy/loader.mjs` | 拉起 / 复用 / 停掉代理（供 DSH 插件层调用） |
| `src/proxy/proxy.mjs` | 本地代理：health、替换、提醒、转发上游、流式透传、SSE usage 解析、动态端口 |
| `src/proxy/endpoint.mjs` | 端口动态切换后把 llm provider 的运行时 baseURL 跟到实际代理端口（加载方式 `proxy.providerLoadMode`，默认 `llm-deepseek`；失败可换其它链路；改 volatile 值，不写盘） |
| `src/proxy/watchdog.mjs` | 代理守护：定时健康检查，连续失败超过阈值就重新拉起代理；DSH 退出时自己退出 |
| `src/replace/session.mjs` | 读请求头判断会话 sid / 是否压缩请求 |
| `src/replace/replace.mjs` | 全局设置文件读取、marker 切点、整片替换、孤儿 tool_result 修补、自检 |
| `src/replace/files.mjs` | base/meta 查找三态、文件名净化、extendMatch、sessions 映射 |
| `src/replace/tags.mjs` | marker 标签：生成 `<ctxmark …>`、给 user 消息文本最前面注入标签、标签状态存 `state/tags/<sid>.json` |
| `src/replace/title-fallback.mjs` | 会话标题取不到时的回退：有带会话名的旧 base 且配置文件存在时临时把 `extendMatch` 设为 true，写 notice 提示模型向用户说明；配置文件不存在时不自动创建，只写异常提示 |
| `src/reminder/monitor.mjs` | usage 记增量、基线管理、关后重开清零 |
| `src/reminder/notify.mjs` | 提醒判定（阈值/冷却/单轮一次/初次）与文案 |
| `src/context/rules.mjs` | 三档处理规则文本（怎么做 + 总则 + 格式 + 内容规则） |
| `src/context/process.mjs` | ctx_process / ctx_init / ctx_incr / ctx_check / ctx_status / ctx_toggle（只落盘与返回状态，不判断内容；ctx_init/ctx_incr 提交前自动备份旧 base/meta，提交后自动跑一次 ctx_check 并把结果放在返回的 check 里） |
| `src/context/append.mjs` | ctx_append：按 marker 区间从会话日志取原文按段头追加进 base（清标签、跳过注入与工具输出，不改 meta/marker；只是自动抄原话与回复正文，判断要留的注入文档或结论由模型自己写进 base） |
| `src/extend/move.mjs` | 会话搬家 ctx_move：把原会话已处理的 base/meta 复制给目标会话并换 marker（覆盖前先备份） |
| `src/extend/thin.mjs` | zstd 会话日志瘦身 ctx_thin：清理目标会话日志开头到其 base marker 之间已被覆盖的内容（逐帧解压、重编号后写回，先备份） |
| `src/extend/inspect.mjs` | 排障读取 ctx_inspect：只读目标会话「base marker 之后」的原始日志内容（原话/回复/工具调用/工具输出），可选 includeBase 一并返回 base 全文 |
| `src/extend/search.mjs` | 原文搜索 ctx_search：只读在目标会话 zstd 原始日志里按关键词查过去的消息，取最近 N 条（默认 8）每条截短（默认 200 字）；不建索引、不走向量；可选 includeTools 搜工具调用与工具输出 |
| `src/extend/thin-on-exit.mjs` | 一次性脚本：`node thin-on-exit.mjs <sid> <是否拉起DSH：true\|false>`——延迟 15 秒关闭 DSH、等它退出后只对指定 sid 调 ctxThin（先备份原日志），第二个参数为 true 时重新拉起 DSH；非常驻、无配置项，日志写 `state/thin-on-exit.log` |
| `src/extend/README.md` | 拓展层：会话搬家、zstd 会话日志瘦身、DSH 退出后瘦身指定会话（thin-on-exit）、用户拓展使用技巧 |
| `src/extend/USER-TIPS.md` | 用户可主动利用本功能做什么的技巧与经验 |
| `src/config/index.mjs` | 配置默认值与加载（热读） |
| `src/config/README.md` | 配置字段说明（唯一说明处） |
| `src/tools/index.mjs` | 提供给 DSH 的工具清单与统一入口 |
| `docs/DESIGN.md` | 设计 v0.3（各模块设计 + 决议记录） |
| `docs/REQUIREMENTS.md` | 需求整理 |
| `docs/RULES-REFERENCE.md` | 自定义处理规则参考模板（`rulesFile` 用） |
| `test/run.mjs` | 自测（node test/run.mjs） |

## 安装与使用

### 安装（作为 DSH 插件）

1. 把插件加进 DSH profile：profile 的 `package.json` 里 `dependencies` 加 `dsh-context-replace`（本地开发用 `link:` 指到本项目，或装包名），`dsh.profile.bundles` 加 `dsh-context-replace`。插件自带 `cordis.patch.yml`，会插入 `context-replace` 条目。
2. 让 DSH 的模型请求走代理：profile 的 `cordis.patch.yml` 里给 `llm-deepseek` 配 `config.baseURL: http://127.0.0.1:18900/anthropic`（端口和配置里 `proxy.port` 一致）。
   注意 baseURL 必须指向本机回环地址（127.0.0.1 / localhost）；插件只会把这种地址的运行时 baseURL 跟到实际端口，外部地址不动。用别的 provider（如 `llm-pi-ai`）时，把它的 baseURL 同样指向代理，并在配置里把 `proxy.providerLoadMode` 设成该条目 id（或 `auto`）。
3. 避免和 DSH 原生压缩冲突：profile 的 `cordis.patch.yml` 里加 `compaction-basic` 的 `config.auto: false` 与 `command-compact` 的 `disabled: true`（插件启动时也会用 internal/config hook 自动禁用这两个插件）。
4. 重启 DSH。日志里出现 `[context-replace] loaded`、`proxy ready port=...`、`watchdog started`、`Host ready` 就是装好了。

### 使用

装好后不用做别的：正常在 DSH 里对话，代理每个请求自动做替换、给 user 消息打 marker 标签、增量提醒和 token 监控。模型可以调用 `ctx_process`、`ctx_status`、`ctx_init`、`ctx_incr`、`ctx_check`、`ctx_move`、`ctx_thin`、`ctx_inspect`、`ctx_search`、`ctx_toggle`、`ctx_append` 这些工具。处理规则、工具说明和流程见 `docs/DESIGN.md` 以及对应功能文档。

替换失败（有 base 但找不到 marker、base/meta 损坏或替换出错）时默认**不静默透传**：本轮直接返回错误提示「本会话上下文替换功能异常…请交由其它会话排查处理，或禁用本会话的上下文替换」。只有把配置 `replace.passThroughOnError` 设为 `true` 才恢复旧行为（原样转发全量上下文，可能上下文爆掉/长时间压缩/丢信息）。单会话禁用/启用可用 `ctx_toggle`。

### 配置在哪

- 配置文件：`$DSH_HOME\context-replace\config.json`（`DSH_HOME` 未设时为 `~/.dsh\context-replace\config.json`；可用环境变量 `DSH_CONTEXT_REPLACE_CONFIG` 覆盖路径）。
- 不会自动生成：没有这个文件就全部用默认值，插件照常运行。要改配置时自己建这份文件（可以复制 `config\config.example.json` 改——示例带逐字段注释，直接改值即可），只写想改的字段，缺字段自动补默认；UTF-8，支持 `//` 与 `/* */` 注释（BOM 可忽略）。写坏时回退默认并在 `proxy.log` 记 `[config] error`，同时增量提醒和 `ctx_process` 返回里会带 `[配置警告]`/`configError`。
- 改完热读，下一轮请求生效；只有 `proxy.enabled` 改了要重启 DSH。
- **字段说明看 `src\config\README.md`**（唯一说明处）。

### 关联 dsh-request-gateway（可选）

默认 `gateway.enabled: false`：独立使用，自带代理（`src\proxy\proxy.mjs`）起在本机 18900。

装了这个机子上另外那个 `dsh-request-gateway`（通用的本机请求网关）时，建议改成 `gateway.enabled: true` 与它关联：

- 改了要**重启 DSH**。关联后本插件不再起自带代理和 watchdog，也不会再同步 provider 的运行时 baseURL（那件事由网关做）。
- 请求处理改由网关加载本插件的处理器模块 `src\processor\index.mjs`（网关 `$DSH_HOME\request-gateway\config.json` 的 `hooks.processors` 里配 `module` 指向这个文件，`config.configPath` 可指向本插件的 config.json，不填按默认路径找）。处理逻辑与自带代理那份一致，`ctx_*` 工具、`state/`（tags、token 监控、提醒状态）、`baseDir` 等都还是本插件的。
- 两者默认都用 18900：关联后只有网关起代理，别让自带代理还占着这个端口。
- 网关的处理器接口：`create({ id, config, stateDir, gatewayConfig, log })` 返回 `{ onRequest(ctx), onResponse(res) }`；详见 dsh-request-gateway 的 README。

### gateway/ 目录（存档，不再维护）

仓库里的 `gateway/` 是 dsh-request-gateway 在 2026-12-23（commit 4a99de1，0.2.0）的一份副本，只作存档与参考，**此后不再更新维护**——它的后续改动只进 dsh-request-gateway 自己的仓库。除非遇到阻断性 bug，才在处理 gateway 时把相关修复迁移（部分内容）到这里。详见 `gateway/ARCHIVE.md`。实际使用以上游仓库/市场条目为准（该目录不在 npm 包的 files 白名单里）。

### 自定义规则

- 处理规则可以整份替换：`rulesFile` 填自己的规则文件路径（非空时 `processRule` 失效，整份按这个文件来）。参考模板在 `docs/RULES-REFERENCE.md`，末尾附了一份「保守常态 + 每 20 次一次激进」的范例（`<!-- ctx-incr -->` 标记计数、数标记命令、两种模式的步骤），想用可以照抄再改。
- `rulesApplyMode` 用 `once` 时，规则会写进每个 base 开头（之后不再自动注入）；如果不想每次改规则都去维护 base 里那份副本，可以把同一个规则文件也加进 `globalSettingsFiles`（如 `["$DSH_HOME/AGENTS.md", "$DSH_HOME/context-replace/rules-local.md"]`）：代理每轮把它和全局设置一起放在 base 前面，base 里就不用再放规则副本，改规则也不用动 base。注意两点：① `rulesApplyMode` 是 `inject`（默认）时不要这样加，否则规则会有两份（每轮提醒/工具一份、全局设置一份）；② 规则还不稳定、经常要改的不建议这样做，建议 `rulesApplyMode` 不要用 `once`，改用 `inject`（每轮带规则）。
- `rulesApplyMode: once` 时 `ctx_process` 在增量时也不再返回规则全文（自定义规则一律不返回；档位规则仅显式传 `processRule` 时返回），返回里带 `rulesOmitted: true` 的说明；初次全量总是返回。
- `processExtra`：让 `ctx_process` 每次执行时顺带跑一条自定义命令（比如数 base 里的 `<!-- ctx-incr -->` 标记），stdout 接在返回末尾 `extra:` 段；字段与占位符见 `src\config\README.md`。

### 开发与测试

```powershell
node test/run.mjs
# 手动起代理（默认读 config/config.json；从 config.example.json 复制一份；仅开发/调试用，装成插件后实际读的是上面的 config.json）
node src/proxy/proxy.mjs --config config/config.json
```

## 兼容性说明（DSH 升级后怎么判断要不要更新）

插件靠下面几处和 DSH 对接。升级 DSH 后看这些点还在不在，基本就能判断会不会失效：

1. **会话识别**：代理读请求头 `x-deepseek-harness-session-id`（会话 id）和 `x-deepseek-harness-compact`（1 表示压缩请求，不处理），见 `src\replace\session.mjs`。不依赖工具清单或工具注册。头名或含义变了 → 认不出会话，不替换、不打标签；升级后看 `state\proxy.log` 还有没有 `applied sid=...`。
2. **请求走代理的方式**：靠 `llm-deepseek` 的 `baseURL` 指向本机回环代理（`/anthropic` 前缀会被剥掉再转发上游）；替换依赖 `/v1/messages` 请求体里的 `messages` 与 text / tool_result 内容块结构；token 监控依赖流式响应里的 `usage`。DSH 换模型链路（不再走 `llm-deepseek` 的 baseURL）、或改请求/响应格式 → 代理收不到请求或解析失败。升级后看日志 `applied`、`usage` 的 growth 是否照常累计。
3. **代理的加载与端口同步**：插件加载时用 DSH 的 node 自己拉起 `src\proxy\proxy.mjs` 并等 health，再拉起 `src\proxy\watchdog.mjs`；端口被占时换空闲端口，并通过 `ctx.get('loader')` 的 `loader.entries()` 按 `proxy.providerLoadMode`（默认 `llm-deepseek`，可 `auto` 或具体条目 id/包名如 `llm-pi-ai`）找 llm provider 条目、`entry.update({ config })` 改运行时 baseURL（`src\proxy\endpoint.mjs`），只改指向本机回环的地址（含嵌套 `providers.<id>.baseURL`）。`proxy.providerFallback` 为 true 时配置的链路失败会依次换其它 `llm-*` 链路并在日志写 warn。DSH 改 loader entries / entry.update 的 API → 端口切换同步失效（正常端口下仍能跑，只是日志没有运行时 baseURL 那行）。
4. **工具挂载 API**：`defineTool`（参数是字段名到 schema 的映射，不是 JSON Schema）、`agent.ctx.tools.register`、`ctx.agents.list()`、`ctx.get('sessionTitle').get()`（返回对象取 `.title`）。这些变了 → 工具挂不上或标题取不到；升级后看日志有没有「挂上下文处理工具失败」、文件名是否退回 `<sid>.md`。标题取不到只是命名变差，替换本身不受影响。
5. **原生压缩**：要求 `compaction-basic` 的 `config.auto: false` 与 `command-compact` 的 `disabled: true`（插件启动时用 internal/config hook 自动禁用）。DSH 改这两个插件名/配置项，或新增别的压缩 → 可能两边都动上下文，需要重新关掉新的压缩。
6. **全局设置**：代理每轮自己从磁盘读 `globalSettingsFiles`（默认 `$DSH_HOME\AGENTS.md`）并包成 system-reminder 放在 base 前面，不依赖 DSH 怎么注入全局设置。只要文件路径和 `DSH_HOME` 不变就不受影响。
7. **会话日志格式（只有 `ctx_thin`、`ctx_inspect`、`ctx_search` 和 `thin-on-exit.mjs` 脚本依赖）**：v4 的 `session.v4.jsonl.zstd`、逐帧 zstd、事件类型与打开时关系校验规则（`user/message`、`assistant/message`、`tool/result`、`turn/start`、`agent/inbox/spliced`、`session/title`、会话设置事件等）。DSH 换日志版本或改校验规则 → `ctx_thin` 会报「只支持 v4 / 校验未通过」拒绝写、`ctx_inspect` 会读不了；其它功能不受影响。升级后先拿一个副本干跑或等真机验证。
8. **Node zstd**：`ctx_thin`、`ctx_inspect`、`ctx_search` 和 `thin-on-exit.mjs` 脚本需要带内置 zstd 的 Node 24（DSH 运行时那个）。运行环境换成没有 zstd 的 Node → 只有这两个工具不可用（`thin-on-exit.mjs` 的 worker 会自动换成 DSH 运行时里的 node24）。
9. **DSH 内部标题请求的排除**：按固定文本前缀（`Generate the session title from this JSON array` / `Update the session title from this JSON object`）跳过，见 `src\proxy\proxy.mjs` 的 `isSessionTitleRequest`。DSH 改这段文案 → 标题请求会被当普通请求打标签、记 usage（不致命，但会多出提醒和用量）。

一句话：头不变、模型请求仍走（`proxy.providerLoadMode` 指定的）llm provider 的 baseURL、工具 API 不变，替换、提醒、token 监控就基本照常；日志格式只影响 `ctx_thin` 和 `thin-on-exit.mjs` 脚本，标题 API 只影响会话名。


## 后续可添加功能

> 本节列出的是后续可能做的功能，不一定做在这个插件上（也可能另起项目）；只是记录，不代表已实现，不需要时忽略本节即可。2026-12-20 决定：以下条目统一归到这里，做到本插件里还是新起 git 项目以后再定。1–3 从 Pi Agent 压缩机制对比（BV1AgUaziEhr）记入，4–7 来自内部待办与讨论。

1. **轮内切分（split turn）兜底**：单个 turn（一次用户输入 + 连续工具调用）本身就撑爆上下文预算时，允许在 assistant 消息边界把这一轮切开，前半折进 base、后半保留原文。现状：marker 只能落消息边界、要求成对工具调用不拆，没有轮内切分这条兜底。
2. **保留最近原文的硬保障**：现在每次增量把 marker 之前整段交给模型按档位整理，最近原文只靠规则保护（激进档可动刚发生不久的原话）。可借鉴 Pi：处理时强制原样保留最近 N token 的原文（按窗口比例或可配固定值），不交给模型整理。
3. **代码扫描生成文件台账**：处理时用脚本扫本区间内的读写 / 编辑工具调用（含脚本里的嵌套调用），跨轮累加生成「只读文件 / 修改过的文件」清单贴进 base，防多轮整理后文件信息失真。现在 base 里的路径靠模型按规则自己记。
4. **无反馈子代理功能开发及子代理使用须知**（2026-12-14 决定）：开发一个不走 DSH 内置 subagent 结算通知的子代理功能（脚本或插件直调模型 API，自带 system 和工具循环，可配置是否返回信息）；固定的开发步骤交给它，结果落文件、不往父会话发通知，父节点要验再自己去读那一小段。使用须知：父节点上下文大、这一步要背多次全上下文请求或有长中间输出、且任务能靠一段描述完成时才用子代理；需要中途判断/追问或结果必须回父节点参与下一步决策用内置 subagent；步骤固定、结果可落文件验、不需要即时进父节点上下文用无反馈子代理；另记异常处理（发现异常时要补什么信息、是否不再适合用无反馈子代理）。

5. **新 read 工具：上限可选、默认全量**（2026-12-20 决定，原先的 page 分页 / token 上限方案作废）：新做一个 read 工具（不直接改自带 read，升级会冲）。参数 file_path、offset（1 起，默认 1）、limit（最多行数，默认空 = 不限）、outputMaxChars（单次输出字符上限，默认空 = 不限）、lineMaxChars（单行字符上限，默认空 = 不限）。截断只有三种、全由这三个参数决定，没有自带 read 的硬上限（2000 行 / 50KB / 单行 2000 字符）：① limit 到 → 尾部拼一行「还剩 N 行未展示，用 offset=X 继续」；② 输出上限到 → 尾部拼一行「已到输出上限，还有 N 行未展示」；③ 单行上限到 → 该行截到上限，行尾拼「该行内容被截断，还有 N 字符未展示」。limit 和两个上限都传空 → 读全文不截断。单位一律字符。自带 read 现状（@deepseek-ai/dsh-tool-fs，12-20 查）：READ_LIMIT=2000 行（也是最大值）、READ_MAX_BYTES=50KB、READ_MAX_LINE_LENGTH=2000 字符/行，截断 footer 提示 offset=endLine+1 续读。
6. **交付前统一验收（gate）**（2026-12-20 提出「可以考虑」；来自 flash-presets 规则 4 与 delivery-gate）：规则侧——交付前做一次合并验收：任务有隐藏测试/评审/硬限制（时间、内存、输出量）时一次测完所有标准并引用实测量，硬限制用评审同款命令、超限算失败；没有时每件交付一次检查就够，不逐条验、不重跑已过的、写明没验什么；过了就停，不再加随机/压力测试。机制侧——delivery-gate：工作区有 verify 脚本时回合收尾自动跑，失败清单交回模型（默认关）。和待办「验收命令化」对接。待讨论：要不要进 AGENTS 硬规则、要不要做机制。
7. **请求级固定内容清理（runtime-context 去重与固定段剔除）**（2026-12-21 决定，做在本插件代理层，届时再开发）：DSH 内置 runtime-context 快照（cwd、sandbox/approval policy、harness checkout、Web GUI URL、subagent 身份）与每条 user 消息末尾的 cwd / checkout / GUI URL 三行固定内容，每轮都随快照重发。代理在替换 base 之后、发上游之前按结构化规则处理（不做 from→to 字面规则）：① 历史里多条 "It replaces earlier versions of this context" 的 runtime-context 快照只保留最新一条，旧的整条删；② 快照里按行前缀删 harness:source、app:web-surface、subagent 身份这些固定行，以及每条 user 消息末尾的三行固定内容；保留 sandbox:policy 与 approval:policy 两段（删了模型不知道 danger-full-access、审批被禁，会发起无效提权或误判受限）。只改请求副本，日志与原件不动；配开关可关。不放在 dsh-memory-index（它管决定注入什么，请求清理属代理层）。
