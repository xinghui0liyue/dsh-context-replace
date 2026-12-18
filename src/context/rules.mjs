import fs from 'node:fs'

const RULES_APPLY_NOTE = `> **注意（重点）**：从 \`inject\` 改为 \`once\` 时，已经产生的 base 需要主动把处理规则内容（下面这一节）补进去；否则后续不再注入规则、base 里也没有规则。`

const HOW_TO = `### 怎么做

1. 调工具 ctx_process：一次拿到 mode（first = 初次全量 / incr = 增量）、oldMarker、newMarker、basePath、metaPath 和本规则。不要自己找 marker，也不要读 meta 取旧 marker。
2. mode=incr（增量）：读 basePath 的现有 base（用脚本读和追加即可，不必把整份 base 输出出来）；旧 marker 那条消息本身还不在 base 里，要一起折入；把旧 marker 那条到新 marker 那条之前（不含新 marker 那条）的内容按下面「内容规则」整理，追加到 base 末尾。旧段保留不动。段头写成 --- [n] role (时间) ---，n 用消息序号。
3. mode=first（初次全量）：还没有 base。把当前上下文在新 marker 那条消息之前的内容按内容规则整理成 base，开头写一句「本文件是上下文替换用的整理稿」和本规则。全局设置文件由代理每轮自动放在 base 前面，base 里不用再放完整副本（旧副本可清）。
4. 写回：先把整理结果写进 base 文件（编辑工具或脚本），再调 ctx_incr（增量）或 ctx_init（初次全量）提交，marker 填 ctx_process 返回的 newMarker（原样含尖括号）；也可以把完整 base 文本直接传给它们的 baseText 参数。提交会自动校验并重置提醒状态和 token 基线，不要手改 meta。
5. 校验：调 ctx_check，通过才算完。
6. 处理时只靠工具和 base 文件就够：不需要去读 state 下的 tags 文件或 proxy.log 核对标签和替换是否生效。这两样只在排障或验证时才看（怀疑没替换、刚改过插件、查提醒为什么没触发等）。
7. 处理完不用专门汇报，出错才说。mode=closed 或 base 文件带 .disabled- / .off- 后缀时不要重建，先问主人。

### 格式

- 一段一条消息，段头 --- [n] role --- 或 --- [seq…] role (时间) ---；编号不重排，缺号正常。
- 不要把代理注入的 <ctxmark …> 标签抄进 base；不要保留 [tool_use …] / [tool_result …] 这种结构字样，要写就改成纯文本叙述；marker 不能出现在 base 里。
- 处理时的思考（thinking）必须用简体中文。`

const SECTION3 = {
  aggressive: `### 内容规则（激进）

- 允许对用户原话和回复正文做合并、修改、删除。
- 规则类指令收成一条最终规则（写清当前生效状态和日期、来源），旧规则指令可以整段删掉。
- 必须保留：当前生效的规则、文件路径、命令、数字与时间戳、承诺、事件、踩过的坑和原因。
- 废弃的任务和过时的状态整份清掉（不只清任务那段，复述、讨论它的地方也清）。`,
  neutral: `### 内容规则（中立）

- 用户原话和 DSH 回复正文一个字不改：不合并、不删除、不修改。
- 可以删改的只有：系统注入（时间、记忆提醒、Auto schedule、nudge 等）、空消息、思考（thinking）、工具调用、工具输出。
- 必须保留：文件路径、命令、数字与时间戳、承诺、踩过的坑和原因。拿不准就留。
- 废弃任务整份清掉；被新事实改错的旧结论改掉并写清新事实。`,
  conservative: `### 内容规则（保守）

- 同中立档：用户原话和回复正文一个字不改，只可删改思考/工具调用/工具输出/系统注入。
- 增量时不允许修改 base 里已经处理过的内容（只追加新段，不修正过期内容）。`,
}

export function getRulesText(config) {
  if (config && config.rulesFile) {
    try { return fs.readFileSync(config.rulesFile, 'utf8') } catch (e) { return '[dsh-context-replace] rulesFile 读取失败：' + (e && e.message ? e.message : String(e)) }
  }
  const key = config && ['aggressive', 'neutral', 'conservative'].includes(config.processRule) ? config.processRule : 'neutral'
  const label = key === 'aggressive' ? '激进' : key === 'conservative' ? '保守' : '中立'
  return [RULES_APPLY_NOTE, '## 处理规则（' + label + '）\n\n' + HOW_TO + '\n\n' + SECTION3[key]].join('\n\n')
}
