# dsh-context-replace 设计（v0.1，待确认）

> 状态：骨架已建，这是第一版整体设计。各模块的具体设计在这里一起过一遍，逐块确认后再实现。
> 依据：桌面《上下文替换插件功能开发》要求 + `bili插件研究.md` §六（2026-12-15 查实）。
> 不在本设计内的：改造现有 bili（不碰）、改 DSH 源码（不碰）。

## 0. 总体结构与数据流

```
DSH 进程
  └─ dsh-context-replace 插件（loader）
       ├─ 启动 / 看护 本地代理进程；把 llm-deepseek 的 baseURL 指向它
       └─ 写会话附属信息（sid → 会话名、工作空间）到 state 文件
              │
              ▼
本地代理（proxy，独立 node 进程，固定端口，127.0.0.1 可配）
  POST /anthropic/v1/messages ──► session 判断（读请求头 sid）
        │
        ├─ files 查 base/meta（按 sid，是否扩展匹配，是否初次）
        ├─ replace 改写 messages（marker 切点；保留 system/全局设置；换成 base 消息）
        ├─ notify 判断要不要追一条临时提醒（单轮最多一次）
        ├─ 转发上游 + 流式透传响应
        └─ token-monitor 从响应 usage 记增量、维护会话基线
  其它路径（/models、/files 等）──► 原样透传上游

模块目录：
  src/loader    代理加载
  src/proxy     代理本体
  src/session   会话判断
  src/replace   替换实现
  src/files     替换文件管理
  src/nudge/token-monitor   增量 token 监控
  src/nudge/notify          增量提醒
  src/context/rules         处理规则
  src/context/process       处理实现
  src/migrate   会话搬家
  src/config    配置
```

不碰会话日志；替换只发生在「发给上游的那份请求体」里。

## 1. 代理加载（loader）

- 由 dsh-context-replace 插件（cordis 风格，挂在 profile）在 DSH 启动时拉起代理进程（`child_process.spawn`，detached + windowsHide，日志写到 `logs/proxy.log`）。
- 固定端口（如 18900，配置可改），只绑 `127.0.0.1`；拒绝非本地连接。
- 健康检查：`GET /__dsh-ctx/health` → `{ ok:true, version }`。插件在拉起后轮询到就绪；超时记错误，不卡死 DSH。
- 把 DSH 的 `llm-deepseek` baseURL 指向 `http://127.0.0.1:<port>/anthropic`（写进 profile 的 cordis.patch.yml 的配置项；若升级后被重置，loader 启动时能检测并重写/提示）。
- DSH 退出时杀掉代理进程。
- **enabled=false 时怎么办（待拍板）**：推荐代理常驻、只做纯透传（不替换、不提醒、不监控）——baseURL 静态指向代理，代理不在时请求会 ECONNREFUSED；另一种做法是关闭时插件让 baseURL 不生效（要动 profile 配置或重启 DSH）。我倾向前者。
- 防 bili 的三个坑（写进实现要求）：
  1. 会话只认 `x-deepseek-harness-session-id` 头，不依赖任何「工具清单是否就绪」标志；
  2. 代理就绪检查在 DSH 发出第一个模型请求之前完成（插件加载时同步等 health）；
  3. 上游失败/代理错误一律有明确日志，不静默吞。

## 2. 代理本体（proxy）

- 无第三方依赖，node 原生 http。
- `POST /anthropic/v1/messages`（也兼容 `/v1/messages`）：
  1. 读原始 body（JSON）与请求头；
  2. session 判断 + 是否压缩请求；不满足替换条件就原样转发；
  3. 替换/提醒改写后的 body 转发到上游 `https://api.deepseek.com/anthropic/v1/messages`（默认可配）；
  4. 请求头透传（`x-api-key`、`anthropic-version`、`content-type` 等），不把 `x-deepseek-harness-*` 之外的私有头乱加；
  5. 响应流式原样 pipe 回 DSH（SSE 不动内容），顺带旁路解析 SSE 里的 usage，交给 token-monitor；
  6. 转发失败/上游 4xx/5xx：原样回传并记日志；替换过程自身异常 → 回滚原 body 再转发（fail-open，绝不因替换坏请求）。
- 其它路径（`/models`、`/anthropic/v1/files` 等）：直接透传上游，不解析。
- 日志：单文件 JSON 行或可读行（时间、sid、动作 applied/skip/no-base/anchor-not-found/self-check-failed、n、reason），滚动上限待定。

## 3. 会话判断（session）

- 输入：请求头。
- 有 `x-deepseek-harness-session-id` → 取值为会话 id；缺失 → 视为匿名，直接透传（不替换）。
- `x-deepseek-harness-compact`（压缩请求）→ 跳过替换与提醒（原样转发）。
- 不做任何与 DSH 的内部协调、不调 DSH API。会话名/工作空间这类附属信息由插件层预先写到 state 文件（见 §4），代理只读文件。
- 返回：`{ sid, isCompact }`。

## 4. 替换文件管理（files）

查找入口：`resolveFiles(sid, { forNudge })` → 返回
`{ basePath, metaPath, exists, isFirst, needRename, matchedBy, closed }`。

### 文件名与目录

- 目录：`baseDir` 为空 → 会话工作空间下的 `<插件名>_memory`（如 `.dsh-context-replace_memory/`）；非空用配置值。
  - 工作空间从哪来（待确认）：插件层知道会话的 cwd，按 sid 写进 state 映射文件（sid → cwd、会话名）；代理读映射。若映射缺失，按 DSH 会话存储目录里该 sid 的目录名反查 cwd。不靠请求猜。
- 文件名：
  - 带会话名（`filenameWithSessionName=true`）：`<会话名>_<sid>.md` + 同名 `.meta.json`；
  - 不带：`<sid>.md` + 同名 `.meta.json`。
  - 该选项选中后不建议再改（改配置后已有 base 会靠「扩展匹配」找回，见下）。
- 获取会话名的代价（待确认）：两种来源，选一种——
  A. 插件层从 DSH 会话元数据（标题）读，每次会话状态变化时写 state 映射（推荐）；
  B. 代理侧读会话日志/数据库，代价大、版本耦合重。
  若拿不到会话名：退回不带会话名的命名（`<sid>.md`），或按配置回退。

### meta 文件（JSON）

```json
{
  "version": 1,
  "sid": "session-xxxx",
  "sessionName": "会话名（可选）",
  "marker": "一条真实消息里的连续原文（20–60 字）",
  "baseBytes": 123456,
  "updatedAt": "2026-12-18T04:00:00.000Z",
  "settings": {
    "filenameWithSessionName": true,
    "globalSettingsHash": "可选：全局设置块指纹"
  }
}
```

`marker` 选取规则沿用现行：一条真实消息里的连续原文 20–60 字，落在消息开头 260 字符内，不允许落在 tool_use/tool_result 中间；代理取第一条命中，找不到就整轮不动。

### 扩展匹配（extendMatch，默认 false）

- 按规范名找不到时，扫目录用 sid 后缀匹配（如 `*_<sid>.md`、`<sid>.md`）。
- 找到后：`matchedBy:"suffix"`、`needRename:true`。增量提醒/工具里提示「文件名是旧命名，需校正」。
- 上下文处理（process）时：如果是由后缀匹配找到的，把 base/meta 改名为当前规范名，并在回执里提醒用户。
- 改名后**不自动改回配置**：告知用户，由用户决定是否关闭 extendMatch（因为可能有其它会话还需要匹配一次）。
- 用途写明：只用于「以前文件名带会话名、后来改配置不带」或频繁改会话名的过渡场景；正常不要开。

### 三态判断

- 有 base + meta → `exists:true, isFirst:false`（增量）。
- 无 base，且目录里没有 `*.disabled-*`/`*.off-*` 改名文件 → `exists:false, isFirst:true`（初次全量）。
- 无 base 但有 disabled/off 改名文件 → `closed:true`（不提醒、不替换）。

## 5. 替换实现（replace）

在 Anthropic Messages 格式上做（顶层 `system`，`messages` 里是 user/assistant）：

输入：`messages`（数组）、`system`、`marker`、`base` 文本。

### 全局设置不再进 base（本次调整的核心）

目标形态：

```
原来： system + [全局设置, 内容1, 内容2, marker, 内容3]
      → system + [base(含当时全局设置), marker, 内容3]

现在： system + [全局设置, 内容1, 内容2, marker, 内容3]
      → system + [全局设置, base, marker, 内容3]
```

即替换区间 = 「全局设置之后」到「marker 之前」，全局设置消息原样留在前面。

如何判断全局设置到哪（待和真实请求核对，设计给三层）：
1. 内容特征：messages 开头连续的 user 消息里，text 块以 `# 用户全局偏好` 开头或含 `Instructions from:` + `AGENTS.md`（DSH agent-instructions 基线注入的样式），识别为全局设置消息。
2. 可配置补充：`globalSettingsMarkers` 配置里可加更多匹配前缀/文件路径。
3. 兜底：如果第一条消息既不是全局设置也不像对话内容，宁可不替换（记日志 skip），不乱删。
   - 若全局设置和用户原话混在同一条消息（多块 content）里：按块保留全局设置块、只替换后面的块？——需要真实请求核对，先按「独立消息」设计。
- 保留的全局设置消息原样不动，**不进 base、不动内容**。

### 改写步骤

1. 遍历 messages，对每条提取可见文本（string 或 block 数组的 text/tool_result 文本），在开头 260 字符内 `indexOf(marker)`；取**第一条**命中（`hitIndex`）。
2. 没找到 → 不替换，返回原 messages，日志 `anchor-not-found`。
3. 检查 hitIndex 那条的 content：属于 tool_result 的 → 跳过（不切在 tool 对中间）。
4. 确定 `keepStart`（全局设置的结束位置 + 1）；若 `keepStart > hitIndex`（整个 marker 都在全局设置里，异常）→ 不替换。
5. 新 messages = `[...messages[0..keepStart-1]（全局设置）]` + `[{ role:"user", content:[{ type:"text", text: base }] }]` + `[...messages.slice(hitIndex)]`。
6. 修补：
   - 找孤儿 `tool_result`（前面没有对应 tool_use）→ 前补一条空 tool_use；
   - 若首条非 system 消息不是 user → 前面补 `(context starts here)` user 消息。
7. 自检：把新 messages 序列化，必须能找到 base 前 N 个字符（如 40 字）；找不到 → 回滚原 messages，日志 `self-check-failed`。
8. `system` 顶层字段、`tools`、其它字段原样。
9. 不写回会话日志。

### 返回

`{ changed:true, messages: newMessages, replacedCount, hitIndex, reason:'applied' }` 或 `{ changed:false, reason }`。

## 6. 增量 token 监控（token-monitor）

- 数据源：上游响应 usage（`input_tokens`、`cache_read_input_tokens`/cached 等）。代理旁路解析，不破坏流。
- 按 session 维护状态（内存 + 落盘 `state/token-<sid>.json`，重启保留）：
  `{ baselineTokens, lastInputTokens, lastUpdatedAt }`。
- 增长：`current − baseline`（`current` = 本次请求的 billed input）。阈值先定：`growthThreshold = 50000`（可配）；水位可选 `contextLimit * 75%`（等有模型窗口信息再接）。
- 替换成功后：baseline 重置为「替换后请求（base + 保留消息）」的 usage——下一轮响应回来后自动重算。
- `tokenMonitor=false`（默认 true）：彻底关掉增量监控，不读不记不触发。
- 关闭后重新开启怎么算（**待拍板**）：我建议「重新开启时清掉旧基线，用之后第一次请求的 usage 作为新基线」，不会因关闭期的累计而一开就提醒；若想沿用旧基线，就在关闭期间仍保留数值、开启后接着比。
- 与 `nudge` 开关的区别：`nudge` 只是暂停提醒（监控照常累计，重新开启后如果早超阈值会立刻提醒）；`tokenMonitor` 是彻底不用。

## 7. 增量提醒（notify）

- 触发条件：`nudge=true` 且 `tokenMonitor=true` 且 `growth ≥ 阈值`；并且 files 状态允许（有 base 且距 base mtime ≥ 冷却，或无 base 且 isFirst 非 closed）。
- 注入方式：**临时**在发给上游的 messages 末尾追加一条 user 提醒（不写回会话日志）；按三态选文案（`nudgeText` 增量 / `nudgeTextNoBase` 初次）；提醒注入后，同轮的下一轮响应 usage 成为新基线。
- **单轮会话最多提醒一次**（待确认「一轮」怎么判）：代理侧记录 `nudgedTurnKey`。判定方式候选：
  - A. 看请求里本次最后一条非工具结果的 user 消息（用户真实输入）的指纹；同一指纹内不再提醒（推荐，简单且不依赖 DSH 内部）；
  - B. 按会话连续请求 + 工具调用链推断轮次（复杂易错）。
- 冷却：用 base 文件 mtime + `nudgeCooldownMin`（默认 30 分钟）。
- 关闭 `nudge`：不注入任何提醒，监控继续。

## 8. 上下文处理：规则（context/rules）

三档处理规则（`processRule`）：

| 档位 | 含义 |
| --- | --- |
| `aggressive` 激进 | 允许对用户原话及 DSH 正文回复进行合并/修改/删除 |
| `neutral` 中立 | 不允许对用户原话及 DSH 正文回复做任何合并/修改/删除（可删改思考/工具调用/工具输出） |
| `conservative` 保守 | 在 neutral 基础上，增量时不允许修改 base 里已处理过的内容（保缓存，但不修正过期内容） |

- 规则文件位置 `rulesFile`：默认空 → 用插件内置的规则文本；配置后用用户自己的规则文件（说明写进配置/README：规则内置时用户改规则就等于改插件，所以有这个配置）。
- 生效方式 `rulesApplyMode`（**默认待拍板**）：
  1. `inject`：每次增量提醒都注入完整规则（不会丢，代价是每次增量未命中输入变大）；
  2. `once`：初次全量时整理进 base 开头，之后不注入（规则变动需主动改 base，改动处后缓存失效）；
  3. `custom`：用户自行决定怎么加载（例如要求每次增量前读规则文件；缺点：上下文处理后可能被丢掉）。
  我倾向前期默认 `inject`（规则还在变，稳定后再建议切 `once`）；由你定。

## 9. 上下文处理：实现（context/process）+ 工具

判断在模型、脚本只落盘（沿用现行做法：不写按内容匹配的删除规则）。工具（**待你过目，数量可增删**）：

1. `ctx_status`：看当前会话的 base/meta/marker、监控与提醒状态、文件名是否需要校正。
2. `ctx_check`：体检 base/meta（BOM、UTF-8、marker 长度与命中、baseBytes 一致）。
3. `ctx_init`：初次全量落盘（入参：base 文本/文件路径 + 新 marker；若匹配到的是后缀命名，同时改名并回报）。
4. `ctx_incr`：增量落盘（入参：更新后的 base 文本/文件路径 + 新 marker）。
5. `ctx_move`：会话搬家（见 §10）。
6. `ctx_reset_nudge`：手动重置某会话的提醒基线/状态（可选）。

落盘实现要点：
- base 与 meta 同一次写入（先临时文件再改名，防半截）；UTF-8 无 BOM；写完回读校验、返回字节数与差异摘要。
- 增量时 marker 必须在旧 marker 之后；旧的保留到新 marker 之间折进 base。
- 匹配到 base 是后缀匹配（needRename）时：落盘时一并改名，提醒用户，保留 extendMatch 配置原样。

## 10. 会话搬家（migrate）

- `ctx_move`：把旧会话的 base/meta 迁到新会话（<新会话名>_<新sid>.md / <新sid>.md）。
- 同一份 base 内容复制过去；marker 由新会话重新选（或调用方传入）；旧会话文件保留不删。
- 新会话需要在其首个请求之前就绪，否则首轮不会命中替换（照旧会等下一轮）。
- 细节待单独确认。

## 11. 配置文件（config）

- 配置来源：插件/代理共用一份配置（路径待定，如 `<插件数据目录>/config.json`，UTF-8 无 BOM）；加载时给默认值、缺字段补默认。
- 修改后生效：代理每次请求热读（读文件 mtime 缓存），无需重启。

| 字段 | 默认 | 说明 / 关闭后表现 |
| --- | --- | --- |
| `enabled` | true | 关闭：不加载代理（或代理纯透传，见 §1 待拍板）、不做替换/提醒/监控 |
| `baseDir` | "" | 空：会话工作空间下 `<插件名>_memory/` 存 base/meta；非空：用指定目录 |
| `filenameWithSessionName` | true | 是否把会话名放进 base/meta 文件名；选中后不建议再改 |
| `extendMatch` | false | 扩展匹配范围（默认关；仅过渡用，见 §4） |
| `tokenMonitor` | true | 关：不再监控增量 token（彻底不用提醒）；与 nudge 的区别见 §6 |
| `nudge` | true | 关：不再发增量提醒（暂停用；监控仍累计） |
| `rulesFile` | "" | 空：用内置处理规则；非空：用该文件 |
| `rulesApplyMode` | `inject`（待定） | 处理规则生效方式：inject / once / custom |
| `processRule` | `neutral` | 处理规则档位：aggressive / neutral / conservative |
| `proxy.port` | 18900 | 本地代理端口 |
| `proxy.upstream` | `https://api.deepseek.com/anthropic` | 上游地址 |
| `nudge.growthThreshold` | 50000 | 增量 token 阈值 |
| `nudge.cooldownMin` | 30 | 冷却（按 base mtime） |
| `nudge.text` / `nudge.textNoBase` | 内置 | 两种提醒文案 |
| `globalSettingsMarkers` | 内置（`# 用户全局偏好`、`Instructions from:` + AGENTS.md） | 识别全局设置块的匹配特征 |

（配置字段名现在是设计名，实现时可调。）

## 12. 错误处理与降级

- 替换任何环节失败（找不到 marker、自检失败、解析异常）→ 一律回滚为原请求转发（fail-open），日志记原因，不向用户报错。
- 代理未就绪/端口占用：loader 启动重试 + 日志；不悄悄让 DSH 请求直连（直连会丢 base）。
- 上游错误：原样回传；不因代理层重试放大请求。
- 日志目录：`logs/`（proxy.log、loader.log）；状态目录：`state/`（token 监控、sid→cwd/会话名映射）。

## 13. 待拍板清单（逐条给结论即可）

1. **enabled=false 时**：代理常驻透传（推荐）还是停掉代理并让 baseURL 失效（要动 profile）？
2. **会话名来源**：插件层写映射（推荐）还是代理读会话存储？拿不到会话名时怎么命名？
3. **工作空间怎么确定**：插件层写 sid→cwd 映射（推荐）+ 日志目录反查兜底？
4. **tokenMonitor 关后再开**：基线清零重算（推荐）还是沿用旧基线？
5. **「一轮」定义**（单轮最多提醒一次）：按最后一条真实用户输入指纹（推荐）还是别的方式？
6. **处理规则生效方式默认**：`inject`（推荐，前期规则会变）还是 `once`？
7. **工具清单**：§9 的 6 个是否保留/增删？
8. **全局设置识别**：按内容前缀识别（§5）行不行？要不要先用真实请求 dump 核对一次再定？
9. **配置字段名**：§11 这套英文名用不用？要改告诉我。
10. **会话搬家**：细节现在定还是先留着后面单独对？
