import fs from 'node:fs'

const RULES_APPLY_NOTE = `> **注意（重点）**：从 \`inject\` 改为 \`once\` 时，已经产生的 base 需要主动把处理规则内容（下面这一节）补进去；否则后续不再注入规则、base 里也没有规则。`

const HOW_TO = `### 怎么做

1. 调工具 ctx_process：一次拿到 mode（first = 初次全量 / incr = 增量）、oldMarker、newMarker、basePath、metaPath 和本规则。不要自己找 marker，也不要读 meta 取旧 marker。
2. mode=incr（增量）：读 basePath 的现有 base（用脚本读和追加即可，不必把整份 base 输出出来）；旧 marker 那条消息本身还不在 base 里，要一起折入；把旧 marker 那条到新 marker 那条之前（不含新 marker 那条）的内容按下面「内容规则」整理写回 base。base 里的旧段能不能改，按「内容规则」的档位来：激进、中立按各自的内容规则处理（中立只保护原话和回复正文），保守档只追加新段、不改已处理过的旧段。新增的段放末尾；按内容规则需要合并或清理旧段时就地改。段头写成 --- [n] role (时间) ---，n 用消息序号。无论哪档都不许把 base 整份重写、不许按主题重新分段：旧段只做三种动作——段内按内容规则改（只按本档允许的删改，不换主题、不重写整段）、把一段并进另一段（并入目标段、删源段）、整段删（仅当该段内容全在本档可删范围）。
3. mode=first（初次全量）：还没有 base。把当前上下文在新 marker 那条消息之前的内容按内容规则整理成 base，开头写一句「本文件是上下文替换用的整理稿」和本规则，并写清这套替换是什么、开关文件路径（config.json 的 replace.enabled / proxy.enabled）和验证方式（ctx_check），免得换语境要翻仓库。全局设置文件由代理每轮自动放在 base 前面，base 里不用再放完整副本（旧副本可清）。
4. 写回：先把整理结果写进 base 文件（编辑工具或脚本），再调 ctx_incr（增量）或 ctx_init（初次全量）提交，marker 填 ctx_process 返回的 newMarker（原样含尖括号）；也可以把完整 base 文本直接传给它们的 baseText 参数。提交会自动校验并重置提醒状态和 token 基线，不要手改 meta。
5. 校验：ctx_incr / ctx_init 提交时内部会自动跑一次 ctx_check，返回里的 check.ok 为 true（problems 为空）就算完，不用再单独调 ctx_check（只有想手动复查时才调）。ctx_check 只查格式、字节和 marker，不查内容；处理完自己再核一遍：逐个段头对原消息——这个段头（编号 + role）能在原消息里找到对应内容吗？找不到就是没按格式来（不能只核「段头没动」）；删掉的段都说得出去向（段号→它是什么→去向）。
6. 处理时只靠工具和 base 文件就够：不需要去读 state 下的 tags 文件或 proxy.log 核对标签和替换是否生效。这两样只在排障或验证时才看（怀疑没替换、刚改过插件、查提醒为什么没触发等）。
7. 处理就当场做完，不要回「下次请求再处理」。增量/全量是顺便的活：处理完不用向用户专门汇报（出错才说）；同一轮还有用户问的问题、别人的回执等要回的事，就回那件事，别让增量汇报把它冲掉。mode=closed 或 base 文件带 _disable 后缀（旧格式 .disabled- / .off- 也算）时不要重建，先问主人。

### 总则

- 删什么、留什么由模型看上下文判断；脚本只做切段、拼装、落盘，脚本里不许写「按内容匹配删除 / 关键词过滤」这类规则。
- base 是整理稿，不是原文镜像：不能拿「base 里搜不到某条原话」判断丢了内容；校验靠 ctx_check（格式、字节、marker；ctx_incr / ctx_init 提交时会自动跑一次并把结果放在返回的 check 里）。
- 非保护内容任何档都能删改：系统注入（Auto schedule、Current runtime context、You have written about、think-guard 的「你刚才在重复同一段推理…」等）；四类记忆预激活注入（【我记下的 · 不是原话，是当时特意记的】、【手上的线头 · 我的推理，不是原话】、【忽然浮起来 · 还不算想起来】、【可能相关的记忆，仅供参考】）可整块删；空消息、思考（thinking）、工具调用、工具输出——包括一次性验证的中间输出、已写进结论的原始日志、旧 base 的回显——按有用程度删改，只留结论、路径、数字、时间戳。这是「可删」的许可不是要求：可删可留，由你判断；本轮命中注入、这一步还在用的文档（场景注入、指定读取的文档）判断有用就留，整理 base 时把它写进对应段（正文或路径加关键内容），不要因为是注入就删。
- 注入不是独立消息，要按块过滤：这些注入以多个 text 块混在同一条 user 消息的 content 数组里，逐块判断——块开头命中注入标记就整块删，装原话的块原样保留，最后把保留的块拼回去。不要拼成一整段再按行切。
- marker / base 看着不对，默认是上次处理结果的延续（自己上次处理或主人手动改过），先按流程走，别第一反应当事故追查；除非确实记得上次处理出过错。
- 提醒（nudge）只是触发提示；状态以 ctx_process 返回为准（mode、是否 closed 等），两边不一致时按工具返回走。提醒里给的规则是按当前档位现取的。
- 会变的值（pid、端口、字节、版本号、marker、阈值、开关等）以处理内容里时间上最后出现的那条为准（末端）：留最后那条，或并成一条并注明修改日期、「以修改后为准」；被取代的旧值按所在档位规则处理（能删就删，不能删就在新段写清以最后为准）；状态类值不写具体值、指到可查处（如 state\proxy.json、config.json、meta）。
- 清理旧段逐段过：动旧段前，读过该段的全文（不是摘要），对每个要整段删或大改的段能说出「它是什么、为什么删」；处理完拿旧 base 对一遍每个被删段的去向（段号→是什么→去向），说不清就留。
- 不要为新会话关全局开关，只确认「本会话没有 base」。
- 需要备份 base/meta 时，备份到 base 所在目录（baseDir，即 dsh-context-replace_memory 这个目录）里，命名规范：原文件名.md → 原文件名_<YYYYMMDD-HHMM>.md，原文件名.meta.json → 原文件名_<YYYYMMDD-HHMM>.meta.json（例如 会话_20261219-1200.md）；不要备份到别的路径。禁用时的命名：原文件名_disable.md 和 原文件名_disable.meta.json。ctx_process 返回和增量提醒里会给出目录。
- 用户对处理不满意、要求恢复 base 时：可以恢复 base 内容，但 marker 必须用当前上下文里还能命中的（保持当前生效的 marker，或 ctx_process 给的新 marker），不许把 marker 退回到已被顶掉的旧标签（旧标签搜不到会让代理 anchor-not-found、整份历史原样发上游超窗口）。

### 格式

- 一段一条消息：原话和回复正文天然一条消息一段，段头就是那条消息的编号（seq）+ role + 时间，例如 --- [seq309] user (2026-12-19 20:41:09) ---；编号不重排，缺号正常。不存在按主题分段的整理段；只有规则类收口合成的规则段可以不挂单条消息（段号用折入的那条）。
- 段号只是顺序标识，只用来知道谁在前谁在后，不用来定位（定位靠 marker）；这一段不做校验。旧段号不动、不重排、不补号；新折入的段用它自己的编号。
- 段头编号和 role 必须与它原来对应的那条消息一致：合并不动目标段头，不许改了段头还换内容；新段用自己折入消息的序号。
- 旧 base 里段头与内容对不上的段（主题整理稿）属于旧格式遗留：不能当原话段用，也不合规；按原消息 seq 拆回，或经主人授权重建。
- 不要把代理注入的 <ctxmark …> 标签抄进 base；不要保留 [tool_use …] / [tool_result …] 这种结构字样，要写就改成纯文本叙述；marker 不能出现在 base 里；也不要保留 acp 头。
- 处理时的思考（thinking）必须用简体中文。base 里要明文写「thinking 必须用简体中文」（这条同时写在 AGENTS.md 硬规则里，别只靠 base）。
- 禁止跨度段头（例如 --- [40]-[59] ---）：合并时就地并进目标段、一段只留一个段号；内容删光的消息整段删掉（含段头），不留空壳。
- 注入要按块判断：同一条 user 消息的 content 可能混着系统注入块和用户原话块，只删注入块，不删同条里的原话块；不要拼成一整段再按行切。`

const NEUTRAL_RULES = `### 内容规则（中立）

- 用户消息和 DSH 回复正文一个字不改：不合并、不删除、不修改。
- 定义：
  - DSH 回复 = 模型直接发给用户看的那段回复正文（结论、说明、表格都算）；思考（thinking）、工具调用、工具输出不在保护范围——可以删，也可以压成摘要。
  - 合并 = 两条消息并成一段、把一段内容并进另一段、同一件事的多条消息合成一条；
  - 删除 = 整段删、删其中一部分、以及「这条信息已经写进结论了」就省掉原话；
  - 修改 = 改写措辞、把原话转成转述、补上原话里没有的因果或评价。
- 必须留：主人每条原话、我给的结论与承诺、当前生效的规则、文件路径与命令、数字与时间戳、承诺、事件、踩过的坑和原因、本轮命中注入且还在用的文档（正文或路径与关键内容）。拿不准就当不能动、就留。
- 废弃任务和过时状态：「废弃」只指被主人取消、推翻、被替代的任务；能清的只是非保护内容（注入、思考、工具输出等）；原话和回复正文里的内容不删，只在后续新段写清它已废弃。「已完成」不等于「废弃」：已完成的任务只删过程（试了几次、日志、回执、一次性验证输出），产出的事实（文件路径、功能、决定、发布号、坑的原因）照留。过时状态只删被新值取代的旧值（旧 pid、旧端口、旧版本号、旧开关），不留副本，指到可查处。任务还在做的只改细节和结论，不整段删（只动非保护内容）。
- 旧段结论：只改「被新事实弄错了」的（只改非保护内容里的），并在同条写清新事实；主人原话、承诺、已发生的事实不能悄悄改。`

const SECTION3 = {
  aggressive: `### 内容规则（激进）

- 在非保护内容之外（非保护内容任何档都能删改，见总则），对用户消息和 DSH 回复正文也有「按判断删改」的许可：这条信息已经没用了，就可以合并、修改、删除。这是许可不是要求——「可以删」不是「必须删」，更不是「什么都能删」；说不出为什么没用的、拿不准的一律留。
- 什么算没用：被后续消息推翻、作废、更新的（改了规则、改了阈值、撤回了要求）；例行且无信息量的确认或汇报；同一件事重复说的；已经写进结论的细节。例：
  - 「以后按 AB 来」、「也要执行一下 C」、「不用执行 B 了」→ 三条并成一条「以后按 AC 来」，另外两条整段删掉（并到哪一条里都行，段头用被并入那条的编号）。
  - 「token 大于 20% 提醒我」→「30%」→「10%」→ 只留最后一条「token 大于 10% 提醒我」（或并一条写明修改日期、「以修改后为准」）。
- 规则类消息（只表达「要求我做到什么」的指令，以及我据此整理的规则段）按主题合并：把旧规则和后来覆盖、修改、补充它的指令收成一条最终规则（写清当前生效状态 + 日期/来源），原指令消息和旧规则段整段删掉（不留「已作废」标注、不留空壳）。合并时就地并进同主题的目标段（目标段编号不动、被并入的段整段删掉）；没有同主题目标段就新开一段（用折入消息的段号）。一条消息里既有规则又有事实的按事实类处理（原话保留，只可截掉与事实无关的纯规则部分）。
- 定义：
  - DSH 回复 = 模型直接发给用户看的那段回复正文（结论、说明、表格都算）；思考（thinking）、工具调用、工具输出不在保护范围——可以删，也可以压成摘要。
  - 合并 = 两条消息并成一段、把一段内容并进另一段、同一件事的多条消息合成一条；
  - 删除 = 整段删、删其中一部分、以及「这条信息已经写进结论了」就省掉原话；
  - 修改 = 改写措辞、把原话转成转述、补上原话里没有的因果或评价。
- 必须留（即使在原话里）：承诺、当前生效的规则、文件路径与命令、数字与时间戳、事件、踩过的坑和原因、本轮命中注入且还在用的文档（正文或路径与关键内容）。拿不准就当不能动、就留。
- 废弃任务和过时状态：「废弃」只指被主人取消、推翻、被替代的任务；它们的残留整份清掉（不只任务那段，复述、讨论它的地方也清），清理时里面仍有效的承诺、踩过的坑和原因、被引用的事实（路径、命令、数字、时间戳）留成一条简短记录，其余整份删掉。「已完成」不等于「废弃」：已完成的任务只删过程（试了几次、日志、回执、一次性验证输出这类没信息量的），产出的事实（文件路径、功能、决定、发布号、坑的原因）照留。过时状态只删被新值取代的旧值（旧 pid、旧端口、旧版本号、旧开关），不留副本，指到可查处。任务还在做的只改细节和结论，不整段删。
- 旧段结论：只改被新事实弄错了的，并在同条写清新事实；主人原话、承诺、已发生的事实不能悄悄改（规则类原话按上面收口规则处理）。`,
  neutral: NEUTRAL_RULES,
  conservative: NEUTRAL_RULES.replace('### 内容规则（中立）', '### 内容规则（保守）') + `\n- 增量时不允许修改 base 里已经处理过的内容（只追加新段，不修正过期内容）；新折入的段按中立档处理。拿不准就当不能动、就留。`,
}

export function getRulesText(config) {
  if (config && config.rulesFile) {
    try { return fs.readFileSync(config.rulesFile, 'utf8') } catch (e) { return '[dsh-context-replace] rulesFile 读取失败：' + (e && e.message ? e.message : String(e)) }
  }
  const key = config && ['aggressive', 'neutral', 'conservative'].includes(config.processRule) ? config.processRule : 'neutral'
  const label = key === 'aggressive' ? '激进' : key === 'conservative' ? '保守' : '中立'
  return [RULES_APPLY_NOTE, '## 处理规则（' + label + '）\n\n' + HOW_TO + '\n\n' + SECTION3[key]].join('\n\n')
}

// 处理档位：aggressive 激进 / neutral 中立 / conservative 保守。
// 工具传了档位就按传的档位返回规则；没传就用配置 processRule；配置了 rulesFile 则以自定义规则文件为准。
export const PROCESS_RULES = ['aggressive', 'neutral', 'conservative']

export function normalizeProcessRule(value) {
  if (value === undefined || value === null || value === '') return ''
  const v = String(value).trim().toLowerCase()
  if (!PROCESS_RULES.includes(v)) {
    throw new Error('未知档位「' + value + '」：可传 aggressive（激进）/ neutral（中立）/ conservative（保守），不传则用配置的规则')
  }
  return v
}

export function getRulesWithRule(config, overrideRule) {
  const ruleFile = !!(config && config.rulesFile)
  const override = normalizeProcessRule(overrideRule)
  const cfgKey = config && PROCESS_RULES.includes(config.processRule) ? config.processRule : 'neutral'
  const used = ruleFile ? 'file' : (override || cfgKey)
  const rules = ruleFile
    ? getRulesText(config)
    : getRulesText({ ...(config || {}), rulesFile: '', processRule: used })
  return { rules, processRule: used, requestedRule: override, ruleSource: ruleFile ? 'file' : 'tier' }
}

// ctx_process 是否返回规则全文（2026-12-23 主人定）：
// - 初次全量（first）或其它 mode：任何情况都返回。
// - 增量（incr）：rulesApplyMode=once 时——自定义规则（rulesFile）不返回；
//   档位规则仅在显式指定档位（processRule 有值）时返回，否则不返回（规则已在上下文或 base 里）；
//   rulesApplyMode=inject（默认）照常返回。
export function shouldReturnRules({ mode, ruleSource, requestedRule, rulesApplyMode }) {
  if (mode !== 'incr') return true
  if (rulesApplyMode !== 'once') return true
  if (ruleSource === 'file') return false
  return !!requestedRule
}
