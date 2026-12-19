# 拓展层（extend）

存放与上下文替换相关的拓展功能：

文件：`move.mjs`（会话搬家 ctx_move）、`thin.mjs`（zstd 会话日志瘦身 ctx_thin）、`auto-thin.mjs`（关 DSH 时自动瘦身钩子，见下文「关 DSH 时自动瘦身」）。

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

1. 用目标会话 base/meta 里的 `meta.marker`：在 `state\tags\<sid>.json` 找该标签的分配时间（找不到 entry 就按标签里的时分秒 + 日志末尾时间推日期），在日志里找该时间 5 秒内的真实用户类 user/message（`source.kind` 为 user / plugin:dsh-talk / plugin:dsh-onebot；`tool_result` 标签找 tool/result 事件）作为 marker 消息。
2. 切点取包含 marker 消息的那个 turn 的 `turn/start`，并把 `turn/start` 之前紧邻的 `agent/inbox/spliced`（该轮收件箱插入 splice）一起保留（整轮保留，避免半截 turn/step/tool 对破坏关系校验；只留 turn/start 之后的移除 splice 会让 DSH 重放报 invalid persisted inbox splice）；切点之前只保留会话设置事件（`permission/preset`、`sandbox/mode`、`approval/policy`）放新日志最前面。
3. 保留区重编号：seq 从 0 连续、turn 号从 1 连续（step 不变），同步重映射引用（surfaceOp 的 startSeq/endSeq、sourceEventSeqs、messageSeqs、shadowedSeqs/shadowedRange、headerSeq、sourceEventSeq、throughSeq、data.turn）。任何引用指回被清理前缀 → 报错不写文件。
   - 表面合法性：裁剪后原 system prompt 头已被删；保留区首个表面事件不是 system/message 时，保留区里的 system/message（系统提示更新）会因缺受保护头被 DSH 拒载，所以要删掉（`droppedSystemMessages`）；被引用时报错不写。
   - 会话标题：DSH 取最后一条 `session/title` 当标题。若最后一条标题在被清理前缀里、且保留区没有更新的标题，把它复制到新日志开头（会话设置之后、turn 之前），`messageSeqs` 清空，返回 `keptTitle`；保留区已有更新的标题则不动。
4. 写回前做轻量关系校验；事件每帧 128 条重新压成带校验和的 zstd 帧，header 行原样；原日志先备份到该会话 baseDir 同目录 `<base 文件名去 .md>_zstd_<YYYYMMDD-HHMM>.zstd`；写后回读校验，失败用备份恢复。不动 base/meta。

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
  - 最省事的是下面「关 DSH 时自动瘦身」钩子：正常关闭 DSH（不是强杀）后脚本会自动对日志达到阈值的会话瘦身。
  - 或者等该会话真正休眠（不在 `agents.list()` 里）后再在 DSH 里调工具。

## 关 DSH 时自动瘦身（auto-thin.mjs，2026-12-19 已做）

`ctx_thin` 对活跃会话拒绝，所以主会话这种一直在运行的会话平时瘦不了。`auto-thin.mjs` 是「关 DSH 时自动瘦身」的脚本钩子：

- **触发**：DSH 正常关闭/退出时，插件在 `ctx.effect` 的 disposer 和 `process` 的 `exit`/`beforeExit` 里拉起 detached 脚本 `auto-thin.mjs --config <配置> --parent <DSH pid>`（`lib/index.js`）。脚本先等 DSH 进程退出（轮询 500ms，最长 180s，超时记日志放弃），再停 1.5s 让文件句柄释放。
- **动作**：候选会话 = `autoThin.sids` 非空时就是它列出的 sid，否则扫描 `sessionsRoot` 下所有会话目录（目录名即 sid）；对日志体积 ≥ `autoThin.minBytes`（默认 1048576 = 1MB）的会话逐个调 `ctxThin({ config, stateDir, sessionsRoot, sid, activeSids: [] })`（已有 base 的才会瘦；没 base/报错的记日志继续下一个）。
- **记录**：`state/auto-thin.log`（启动、每个会话的结果/错误、`done: thinned=N failed=N total=N` 汇总）；`state/auto-thin.lock` 防重复等待（已有活着的等待实例时直接退出，结束后清理）。
- **配置**：`autoThin.enabled`（默认 `true`，设 `false` 关闭）、`autoThin.minBytes`（默认 `1048576`）、`autoThin.sids`（默认 `[]`＝全部会话；非空＝只对列出的完整 sid 处理，主会话只想瘦某一个时填它即可）。
- **限制**：
  - 只在**正常关闭/退出** DSH 时触发；被强杀（taskkill /F、Stop-Process -Force、`_restart-dsh.ps1 -Force`、崩溃）不触发。
  - 关 DSH 后脚本要跑一阵（解压、重压日志；主会话 80MB 级需要几秒到几十秒）。**等 `state/auto-thin.log` 出现 `done:` 行再重新打开 DSH**，避免脚本正在改日志时 DSH 又打开了该会话。
  - 瘦身前的 `_zstd_<YYYYMMDD-HHMM>.zstd` 备份留在 baseDir 同目录，不自动清理（需要时手动删）。
  - 瘦身后的会话第一次打开前，建议留意 DSH 能正常打开该会话（日志关系校验已在写入前做，失败不写）。

## 用户拓展使用技巧

见同目录 `USER-TIPS.md`：列用户可主动利用本功能做什么（处理上下文污染、清掉过期规则 / 经验 / 结论等）。
