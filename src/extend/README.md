# 拓展层（extend）

存放与上下文替换相关的拓展功能：

文件：`move.mjs`（会话搬家 ctx_move）、`thin.mjs`（zstd 会话日志瘦身 ctx_thin）、`inspect.mjs`（排障读取 ctx_inspect：读目标会话 marker 之后的原始日志内容）、`search.mjs`（原文搜索 ctx_search：按关键词查过去的消息）、`thin-on-exit.mjs`（DSH 退出后瘦身指定会话的一次性脚本，见下文「DSH 退出后瘦身指定会话」）。

## 会话搬家（move.mjs，2026-12-19 已做）

工具 `ctx_move(sourceSid, targetSid)`，只做场景 1（原会话搬到目标会话）：

- 把原会话已处理好的 base 原样复制给目标会话，meta 换成目标的 sid / 会话标题 / 目标会话最新标签；原会话的文件与 tags 不动。
- 目标原有 base/meta 先备份到目标 base 目录（与 base 同目录，按命名规范 `原文件名_YYYYMMDD-HHMM.md` / `.meta.json`，如 `目标会话_session-tgt_20261219-1200.md` 和 `目标会话_session-tgt_20261219-1200.meta.json`），再覆盖；覆盖后目标提醒状态与 token 基线重置。`ctx_move` 返回 `backupDir`（该目录）和 `backupFiles`（两个备份文件路径）。
- 校验与报错：原会话没 base/meta → 「原会话尚未进行初次全量上下文处理，无法进行搬家」；目标会话安装插件后没发过消息（没有标签）→ 「目标会话在安装 dsh-context-replace 插件后未发送过最新消息，请发送消息后重试」；同 sid、原会话或目标 base 已停用、任一方拿不到工作目录也报错。
- 返回里带 warning：原会话 meta.marker 之后出现了新的文本用户消息标签（tool_result 消息的标签不算，工具调用轮不是未处理消息），建议先让原会话增量再搬。
- 使用流程（场景 1）：原会话 1) 主动增量一次 2) 调 ctx_move 3) 可选：通知目标会话核对搬家结果。
- 搬家后目标会话旧上下文被原会话已处理进 base 的内容覆盖；原会话 marker 那条消息本身不在 base 里（按增量约定留在原会话保留区）。不加「尽量在目标空闲时搬」的特别处理。

## zstd 会话日志瘦身（thin.mjs，2026-12-19 已做）

工具 `ctx_thin(sid)`：**仅供已有 base 的会话使用**。清理目标会话 zstd 会话日志「开头到该会话 base marker 之间」已经被 base 覆盖的旧内容，保留包含 marker 的那一轮 turn 及之后全部日志。参数 `sid` 是目标会话的完整 sid（可以不是当前会话）。

### 背景

- 上下文替换只在请求时把旧段换成 base，**会话日志 zstd 本身照样只增不减**；瘦身只裁剪「本来就会被替换掉的那段」，请求层替换照旧。被清理的内容在日志里永久消失，只能从备份找回。
- DSH 会话日志格式（0.3.0-rc.2，v4）：`sessions\<project>\<sid>\session.v4.jsonl.zstd`，多帧独立 zstd 带校验和拼接；第 0 帧只有一行 header（`type=session, version=4, id, cwd, isSeeded, delegationDepth...`），之后每帧若干行事件 JSON；事件 `seq` 从 0 连续，turn 号从 1 连续，关系校验（surface 替换、tool 生命周期、title/headerSeq 等引用）在打开时强制执行。

### 做法

1. 用目标会话 base/meta 里的 `meta.marker`：若它是 ctxmark 标签，在 `state\tags\<sid>.json` 找该标签的分配时间（找不到 entry 就按标签里的时分秒 + 日志末尾时间推日期），在日志里找该时间 120 秒内的真实用户类 user/message（`source.kind` 为 user / plugin:dsh-talk / plugin:dsh-onebot；`tool_result` 标签找 tool/result 事件）作为 marker 消息；若它不是标签（瘦身后重写成的原文片段），直接在 user/message 文本里按原文找它所在的消息（优先真实用户类）。
2. 切点取包含 marker 消息的那个 turn 的 `turn/start`，并把 `turn/start` 之前紧邻的 `agent/inbox/spliced`（该轮收件箱插入 splice）一起保留（整轮保留，避免半截 turn/step/tool 对破坏关系校验；只留 turn/start 之后的移除 splice 会让 DSH 重放报 invalid persisted inbox splice）；切点之前只保留会话设置事件（`permission/preset`、`sandbox/mode`、`approval/policy`）放新日志最前面。
3. 保留区重编号：seq 从 0 连续、turn 号从 1 连续（step 不变），同步重映射引用（surfaceOp 的 startSeq/endSeq、sourceEventSeqs、messageSeqs、shadowedSeqs/shadowedRange、headerSeq、sourceEventSeq、throughSeq、data.turn）。任何引用指回被清理前缀 → 报错不写文件。
   - 表面合法性：裁剪后原 system prompt 头已被删；保留区首个表面事件不是 system/message 时，从被清理前缀复制最后一条 system/message 作为受保护 system 头，插到保留区第一个 step 开头（返回 `carriedSystemHead`，保留区的系统提示更新不再被删）；前缀里一条 system/message 都没有时才把保留区的 system/message 删掉（`droppedSystemMessages`）；被引用时报错不写。不带头的话，瘦身后 DSH 再写一条 system/message 就会校验失败、会话打不开（2026-12-19 20:27 主会话实测）。已缺头的旧日志用导出的 `insertProtectedHead({ logPath, donorLogPath })` 现场补头（donor 传瘦身前 `_zstd_` 备份）。
   - 会话标题：DSH 取最后一条 `session/title` 当标题。若最后一条标题在被清理前缀里、且保留区没有更新的标题，把它复制到新日志开头（会话设置之后、turn 之前），`messageSeqs` 清空，返回 `keptTitle`；保留区已有更新的标题则不动。
4. 写回前做轻量关系校验；事件每帧 128 条重新压成带校验和的 zstd 帧，header 行原样；原日志先备份到该会话 baseDir 同目录 `<base 文件名去 .md>_zstd_<YYYYMMDD-HHMM>.zstd`；写后回读校验，失败用备份恢复。base 不动。
5. 瘦身后状态同步（2026-12-19 主会话实测后补）：tags 分配表按「消息在请求里的下标」存标签，瘦身重编号后旧下标全对不上，旧 ctxmark 标签不再被注入 → 代理 anchor-not-found。所以成功后清空该会话 tags 的 entries/order（`next` 保留），并把 meta.marker 换成保留区第一条真实用户消息的原文片段（`pickOriginalMarker`：20–60 字、原文连续子串、保留区 user/assistant 文本里只出现一次、不在 base 里）。返回 `previousMarker` / `newMarker` / `markerReset`，找不到则不动 meta/tags 并返回 `warning`。

### 限制与报错

- 没有 base 的会话 → 「该会话还没有 base：瘦身仅供已有 base 的会话使用」；base 被停用不瘦身。
- 目标会话当前正在运行/已加载（活跃会话，`ctx.agents.list()` 里有它）→ 拒绝「该会话当前正在运行或已加载（活跃会话），不能瘦身：请等该会话休眠或关闭后再试」（活跃会话在 DSH 里有写句柄，直接改磁盘日志会与追加冲突）。
- 只支持 v4 日志、非 seeded 会话（`header.isSeeded=false`）；seeded 报暂不支持。
- 定位不到 marker 对应消息、保留区有跨切点引用、关系校验未通过、日志尾部有未完整帧 → 报错不写文件。
- 开头事件（compaction 记录、`session/end-seed` 等）会随前缀删除；`session/title` 按上面规则保留最后一条；历史展示以目标会话实际打开验证为准。
- 测试：`node test/run.mjs`（需要带内置 zstd 的 Node 24，DSH 的运行时即可；旧 Node 会跳过该节）。

### 使用场景 / 范例

- **会话日志大 → 打开会话慢**：主会话日志 78.9MB 时（其它会话 4–9MB），DSH 自带投影插件 dsh-context 每轮报 `worker fold ... failed; folding on the host thread instead (DataCloneError: () => current could not be cloned.)`，worker 重算失败改在主线程做投影回填，`Host ready → projection rows backfilled` 要 17–28 秒（2026-12-19 17:30 那次约 28 秒、18:02 那次约 17 秒），重启后打开主会话明显变慢。这是投影插件在重算整份历史，不是上下文替换本身的开销；瘦身把已被 base 覆盖的前缀裁掉后日志小很多（例：测试鱼会话 928616B → 205255B、事件 478 → 162），投影回填也会变快。可以作为「日志太大、打开变慢」时用 ctx_thin 的典型场景。
- **一直在运行的会话（如主会话）怎么瘦身**：`ctx_thin` 对活跃会话（`ctx.agents.list()` 里有它）会拒绝。前提是让该会话不在 `agents.list()` 里。除了界面自动打开，**绑定了该会话的插件也会在 DSH 启动时把它加载进来**，2026-12-19 实测踩到的两处：
  - `dsh-onebot-qq`：私聊/群聊映射文件 `$DSH_HOME\media\onebot\chat-sessions.json` 里的每个 chat 在插件启动时都会 `resumeChat` 恢复 agent（`registry.js` 的 `startupResumeEnabled` 默认 true），哪怕没在界面点过它。想瘦身绑定的会话，要临时在该插件配置里加 `startupResumeEnabled: false`（`cordis.patch.yml` 的 `dsh-onebot` 段 config 下），重启后才不会恢复；瘦完删掉这项再重启。
  - `dsh-bili-whale`：「自主生物钟」的目标会话写死在 `$DSH_HOME\whale-session-target.json`，插件内每 60 秒 tick 一次，到点会往这个会话发消息（`sessionController.prompt`），同样会让它进入内存。它不在 DSH 的 schedule 列表里。想瘦身绑定的会话，要临时停掉它或把目标改到别的会话。
  - `dsh-talk` 的 resume 纸条：启动约 60 秒后投给主会话并唤醒——要么重启时不写 `resume.md`，要么在 60 秒内做完。
  - 界面：关 DSH 前先切到别的会话，重启后自动打开的就是它，主会话不被自动打开。期间别切到它、也别用 `session_talk` 投它。
  - 确认 `session_list` 里没有它后，在别的会话里调 `ctx_thin(目标 sid)`，做完把临时改的插件配置改回、再重启一次。
  - 不重启、退出 DSH 应用后，用外部 node 脚本直接 import `src/extend/thin.mjs` 的 `ctxThin({ config, stateDir, sessionsRoot, sid, activeSids: [] })` 对主会话 sid 瘦身，完成后再启动 DSH。要等 DSH 真的关掉再跑（运行中持有日志写句柄，会和追加冲突）；node 用带内置 zstd 的 Node 24（DSH 运行时那个）。
  - 对活跃会话最省事的是下面的一次性脚本 `thin-on-exit.mjs`：调用后脚本延迟关闭 DSH、等 DSH 退出后只对指定 sid 瘦身，第二个参数决定是否顺手重新拉起 DSH。
  - 或者等该会话真正休眠（不在 `agents.list()` 里）后再在 DSH 里调工具。

## DSH 退出后瘦身指定会话（thin-on-exit.mjs，一次性脚本，2026-12-19）

`ctx_thin` 对活跃会话（如主会话）拒绝，因为 DSH 运行中持有日志写句柄。`thin-on-exit.mjs` 是一个**非常驻、无配置项**的一次性命令，只接受两个参数：

```
node E:\rpg\dsh\publish\dsh-context-replace\src\extend\thin-on-exit.mjs <sid> <是否拉起DSH：true|false>
```

- 第一个参数 `<sid>`：要瘦身的会话完整 sid（必填，必须形如 `session-xxxx`）。
- 第二个参数 `<是否拉起DSH>`：`true` 或 `false`（缺省按 `false`）。`true` = 瘦身完成后用关闭前记录下的 DSH 可执行文件重新拉起 DSH；`false` = 瘦完不拉起，等用户自己再开。
- **流程**：主进程解析参数后用 CIM（`Win32_Process.Create`）创建独立 worker 并立即返回 → worker 等 15 秒（留时间给调用方把话说完）→ 找到 DSH 主进程（与 `_restart-dsh.ps1` 同口径）并强杀所有 `DSH NEXT` 进程 → 等 DSH 进程全部退出（最多 30 秒）→ 对指定 sid 调 `ctxThin({ ..., activeSids: [] })`（先备份原日志到 baseDir 同目录，只处理这一个 sid，别的会话不动）→ 第二个参数为 true 时用原 DSH exe 路径 `Start-Process` 拉起 DSH → 退出。
  - worker 必须用 CIM 创建（父进程 WmiPrvSE），不能用 detached spawn：2026-12-19 实测 detached worker 是 DSH 进程树/job 的成员，DSH 被强杀时 worker 被连带杀掉，瘦身和拉起都没发生（日志只到 `DSH pid=...` 一行）。DSH_HOME 随 worker 命令行参数传入，因为 CIM 子进程不继承用户级环境变量（`loadConfig` 靠它算默认 sessionsRoot）。
- **记录**：结果写 `state/thin-on-exit.log`（start、DSH pid/exe、杀掉/退出、`thinned sid before -> after bytes, backup=...`、`DSH 已拉起`、`done ok=... startedDsh=...`）。
- **谁来找 DSH 进程/可执行文件**：worker 用 PowerShell `Get-CimInstance Win32_Process` 找 `DSH NEXT.exe` 主进程（命令行带引号且只带 `--next-*` 开关，排除子进程），记下它的 `ExecutablePath`，再 `Stop-Process -Force` 杀掉所有 `DSH NEXT` 进程；DSH 未运行时跳过杀进程直接瘦身。没有找到可执行文件路径时 `pullUp=true` 只记日志不拉起（可用环境变量 `DSH_NEXT_EXE` 兜底）。
- **Node 版本**：worker 自动换成 DSH 运行时里的 node24（带内置 zstd，路径 `DSH_HOME\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe`，可用 `DSH_CONTEXT_REPLACE_NODE` 覆盖）；主进程只用参数解析和 spawn，任何 node 都能跑。
- **限制**：
  - 强杀关闭 DSH，不做正常退出；正在运行的回合会被直接打断（调用前先把该说的话说完）。
  - 15 秒延迟写死（`EXIT_DELAY_MS`）；瘦身前脚本要跑一阵（解压、重压日志，主会话 80MB 级几秒到几十秒），**等 `state/thin-on-exit.log` 出现 `done ` 行（或 `pullUp=true` 时看日志里 `DSH 已拉起`）再继续操作**，避免 DSH 打开时脚本还在改日志。
  - 瘦身前的 `_zstd_<YYYYMMDD-HHMM>.zstd` 备份留在 baseDir 同目录，不自动清理（需要时手动删）。
  - 瘦身后的会话第一次打开前，建议留意 DSH 能正常打开该会话（日志关系校验已在写入前做，失败不写）。

## 用户拓展使用技巧

见同目录 `USER-TIPS.md`：列用户可主动利用本功能做什么（处理上下文污染、清掉过期规则 / 经验 / 结论等）。

## 排障读取：marker 之后的内容（inspect.mjs，2026-12-20 已做）

工具 `ctx_inspect(sid, includeBase?, limit?, maxChars?)`：**只读**，不改 base/meta/log/tags 任何文件。用途是「会话出问题/开发出问题」时的排障：读目标会话 **base marker 之后** 尚未折进 base 的原始会话日志（也就是出事时的现场，含工具调用参数与工具输出报错），可选把目标会话的 base 全文一起带回来（`includeBase=true`）。

- 起点：用目标会话 meta.marker 在日志里定位 marker 消息（ctxmark 标签按 tags 分配时间找，原文片段按原文找，复用 `thin.mjs` 的 `locateMarker`），从那条消息的 seq 读到日志末尾。
- 内容：`user/message` 文本（清 ctxmark 标签，带 `kind=…` 标注）、`assistant/message` 的 text 与 tool-call（名字+参数）、`tool/result`（带工具名，`isError` 标注 `[isError]`）；跳过 thinking/reasoning 与 turn/step 等系统事件。每项默认截到 3000 字符；整份默认最多 48000 字符、超限保留最近的项并说明省略了更早多少项；`limit` 控制最多显示几项（保留最近）。
- 边界：目标会话没有 base/meta → 报错「该会话还没有 base/meta…」；base 停用（`_disable`）也能读；目标会话正在运行写日志时尾部残帧忽略（`decompressLog(..., { allowTorn: true })`）；只支持 v4 日志和带内置 zstd 的 Node 24。marker 之后没有可显示内容时给提示（可能刚做过增量、现场已折进 base，可 `includeBase=true`）。
- 为什么只读 marker 之后：整理过的 base 是压缩后的结论、不含操作细节；marker 之后是尚未处理的原始事件，排障要的「那一步到底执行了什么、报错在哪一行」都在那里。和 `ctx_thin` 兼容——瘦身清掉的是 marker 之前，marker 之后完整保留。base 用久了可能很大（保守/中立档不动旧段），所以 base 内容做成可选参数而不是默认带。

## 原文搜索：按关键词查过去的消息（search.mjs，2026-12-20 已做）

工具 `ctx_search(terms, sid?, limit?, chars?, includeTools?)`：**只读**，不改任何文件。用途是「翻过去的事」——在目标会话的 zstd 原始会话日志里**按原话查找**，取最近匹配的若干条、每条截短返回。思路来自 BV17txd6QEK1「按原话查找」的结论：不建向量、不画关系图、不另建索引，直接在原文里找，只带回 8 条、每条 200 字左右。

- 和 `ctx_inspect` 互补：inspect 读 marker 之后的现场；search 读整份日志，早已折进 base 的原文也能搜到。和 recall / trace 的区别：它查 zstd 会话日志原文，不依赖记忆库是否收录。
- 匹配：`terms` 必填，空格分隔多个词时全部命中才匹配（AND），字面匹配、大小写不敏感。`limit` 默认 8（取最近匹配的，输出按 seq 升序排列）；`chars` 默认 200（超过时以第一个命中词为中心截取，前后加 …）；`includeTools=true` 时也搜 assistant 的 tool-call（名字+参数）与 tool/result（带工具名、`[isError]` 标注），默认只搜用户原话与 assistant 回复正文。
- 内容：跳过 thinking/reasoning 与 turn/step 等系统事件；跳过系统注入块（system-reminder、记忆预激活、念头注入等）；清掉 ctxmark 标签；user/message 带 `kind=…` 标注。不要求目标会话有 base/meta（直接 `findSessionLog` + `decompressLog({ allowTorn: true })`，正在写日志的会话尾部残帧忽略）。
- 边界：只支持 v4 日志、非 seeded 会话，需带内置 zstd 的 Node 24；**做过 `ctx_thin` 的会话，marker 之前的旧日志已被清理（只剩 `_zstd_` 备份），搜不到那段**（空命中时输出里也会提示）。
- 测试：`node test/run.mjs` 的 19c 节。
