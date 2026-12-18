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
- 无 base 且无 `*.disabled-*`/`*.off-*` → `exists:false, isFirst:true`（初次全量）。
- 无 base 但有 disabled/off 改名文件 → `closed:true`（不提醒、不替换）。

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

- 触发：`nudge` 且 `tokenMonitor` 且 增长 ≥ 阈值；files 三态允许；距 base mtime ≥ 冷却（`cooldownMin=30`）。
- 注入：临时在发给上游的 messages 末尾追加一条 user 提醒（不写回会话日志）；按三态选 `nudgeText` / `nudgeTextNoBase`；提醒正文带旧 marker、新 marker 和规则；**注入提醒本身不重置基线**，下一轮 usage 继续累计、仍会提醒；只有 ctx_incr / ctx_init 落盘后（重置监控状态，或 meta.updatedAt 变化触发 baseKey 重置）才以新的 usage 作基线。
- **单轮最多提醒一次，怎么判（2026-12-18 定，取最简单的）**：代理记「本轮最后一条不是 tool_result 的 user 消息」的文本指纹；同一指纹只提醒一次。同轮后续步请求的最后一条 user 消息是 tool_result，不视为新一轮、不重复提醒；新轮用户发新消息 → 指纹变 → 可再提醒。不依赖 DSH 内部机制。

## 8. 上下文处理：规则（context/rules）

三档 `processRule`（`rulesFile` 为空时生效）：

| 档位 | 含义 |
| --- | --- |
| `aggressive` 激进 | 允许对用户原话及 DSH 正文回复进行合并/修改/删除 |
| `neutral` 中立 | 不允许对用户原话及 DSH 正文回复做合并/修改/删除（只可删改思考/工具调用/工具输出） |
| `conservative` 保守 | 在 neutral 基础上，增量时不允许修改 base 里已处理过的内容（保缓存，但不修正过期内容） |

- **`rulesFile`（2026-12-18 定）**：默认空 → 用内置规则；非空 → 用用户自己的规则文件。**`rulesFile` 非空时 `processRule` 无效**，以用户自己定的规则为准（写进配置说明）。
- **`rulesApplyMode`（2026-12-18 定）**：默认 `inject`——每次增量提醒都注入完整规则。提醒与文档里要写：「如果没有修改处理规则的打算，建议改成 `once`；`inject` 改成 `once` 时，已经产生的 base 需要主动修改、把处理规则内容补进去。」`once` = 初次全量时把规则整理进 base 开头，之后不再注入；`custom` = 自行决定加载方式。
- **规则内容（2026-12-18 晚更新）**：内置规则 = 「怎么做（流程）+ 格式 + 内容规则（三档）」。marker 由代理每轮注入标签、由 `ctx_process` 返回，不再由模型挑选，规则里不再有 marker 介绍 / 选取两节。`rulesFile` 非空时整份用用户自己的文件。处理过程只用工具和 base 文件（增量含旧 marker 那条、不含新 marker 那条）；读 state 下的 tags 文件或 proxy.log 核对标签和替换是否生效属于排障/验证，不进每次处理的步骤。

## 9. 上下文处理：实现（context/process）+ 工具

判断在模型、脚本只落盘（不写按内容匹配的删除规则）。工具清单（2026-12-18 已确认，6 号待看）：

0. `ctx_process`（2026-12-18 晚新增，提供给 DSH）：主动增量/全量处理前调，一次返回模式（first/incr/closed）、旧 marker、新 marker、规则、base/meta 路径与状态。原 `ctx_marker` 不再提供给 DSH，新旧 marker 由 `ctx_process` 一起返回。
1. `ctx_status`：看当前会话 base/meta/marker、监控与提醒状态、文件名是否需校正。
2. `ctx_check`：体检 base/meta（BOM、UTF-8、marker 长度与命中、baseBytes 一致）。
3. `ctx_init`：初次全量落盘（base 文本/文件 + marker；后缀命名则改名并回报）。
4. `ctx_incr`：增量落盘（更新后的 base 文本/文件 + 新 marker）。
   - **3、4 落盘成功后内部自动重置该会话的监控基线/提醒状态，不需要调用 6。**
5. `ctx_move`：会话搬家（后面单独对）。
6. 重置提醒基线/状态（原 `ctx_reset_nudge`，2026-12-18 定）：**不挂工具**，函数在插件内部保留，供 3、4 落盘后调用；需要手动重置时走内部逻辑/命令行，不给模型工具。

落盘要点：base 与 meta 同一次写入（临时文件 + 改名）；UTF-8 无 BOM；写完回读校验、返回字节数；增量时新 marker 必须在旧 marker 之后；后缀匹配改名时一并改名并在回执提醒用户。

## 10. 会话搬家（migrate）

后面单独对。

## 11. 配置文件（config）

一份配置（路径待定，如 `<插件数据目录>/config.json`，UTF-8 无 BOM），缺字段补默认，代理每轮热读。

| 字段 | 默认 | 说明 / 关闭后表现 |
| --- | --- | --- |
| `proxy.enabled` | true | **代理是否加载（彻底停用）**。false：不启动代理、baseURL 不指向代理（直连）；改它要重启 DSH |
| `replace.enabled` | true | **上下文替换功能是否启用（暂时停用）**。false：代理纯透传（不替换/不提醒/不监控），热改不用重启 |
| `baseDir` | "" | 空：会话工作空间下 `<插件名>_memory/`；非空：指定目录 |
| `filenameWithSessionName` | true | 文件名是否带会话名（帮用户更快找到 base 文件位置；选中后不建议再改） |
| `extendMatch` | false | 扩展匹配（默认关；仅过渡用） |
| `tokenMonitor` | true | 关：彻底不用增量监控/提醒；重开后清零重算 |
| `nudge` | true | 关：暂停提醒（监控照常累计） |
| `rulesFile` | "" | 空：内置规则；非空：用户规则文件（此时 `processRule` 无效） |
| `rulesApplyMode` | `inject` | inject / once / custom（见 §8） |
| `processRule` | `neutral` | aggressive / neutral / conservative（规则档位） |
| `proxy.port` | 18900 | 优先端口（见 §12 动态端口） |
| `proxy.upstream` | `https://api.deepseek.com/anthropic` | 上游地址 |
| `nudge.growthThreshold` | 50000 | 增量 token 阈值 |
| `nudge.cooldownMin` | 30 | 冷却（按 base mtime） |
| `nudge.text` / `nudge.textNoBase` | 内置 | 两种提醒文案 |
| `globalSettingsFiles` | `["$DSH_HOME/AGENTS.md"]` | 全局设置文件路径数组；按顺序读取全文放在 base 前面（支持多个文件，支持 `$DSH_HOME` / `$DSH_AGENTS_HOME` / `~` 展开） |

## 12. 错误处理与降级：代理就绪与端口

- 代理未就绪/启动失败：loader 轮询 health 到就绪；超时记错误。
- **端口策略（2026-12-18 定）**：
  1. 优先用配置端口 `proxy.port`；
  2. 端口被占 → HTTP GET `http://127.0.0.1:<port>/__dsh-ctx/health` 判断是不是本项目已启动的代理：是 → 复用（不重复起）；
  3. 不是（别的程序占了）→ **自动换一个空闲端口**启动代理，把实际端口写进 `state/proxy.json`，日志写清「<port> 被占用、是谁占的、改用 <新端口>」；
  4. 同时要保证 DSH 请求能过去：DSH 的 baseURL 是 llm-deepseek 的 endpoint 配置。需要让 DSH 跟着换端口——**实现前先验证 DSH 0.3 的 endpoint 能否运行期修改/热读**（设置页里能改 llm-deepseek 端点，说明有配置通道）。若支持：loader 把 baseURL 指到实际端口（换端口后也热改；彻底失败就把 baseURL 指回上游直连，让请求能过去）。若不支持运行期改：退路写进实现说明（配置端口 + 冲突时报错并提示改端口重启；或尝试把 baseURL 切直连同样需要重启——到时再定）。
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
