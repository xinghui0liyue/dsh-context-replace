# dsh-context-replace

DeepSeek Harness 的上下文整片替换（自建）。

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

核心模块已接入 DSH 本地运行（插件在 profile 里 link: 到本项目，代理 127.0.0.1:18900）。自测跑 node test/run.mjs（135 项，含假上游端到端；zstd 瘦身测试需要 Node 24 的内置 zstd，旧的 Node 会跳过）。

## 目录

| 路径 | 作用 |
| --- | --- |
| `src/proxy/loader.mjs` | 拉起 / 复用 / 停掉代理（供 DSH 插件层调用） |
| `src/proxy/proxy.mjs` | 本地代理：health、替换、提醒、转发上游、流式透传、SSE usage 解析、动态端口 |
| `src/proxy/endpoint.mjs` | 端口动态切换后把 llm-deepseek 的运行时 baseURL 跟到实际代理端口（改 volatile 值，不写盘） |
| `src/replace/session.mjs` | 读请求头判断会话 sid / 是否压缩请求 |
| `src/replace/replace.mjs` | 全局设置文件读取、marker 切点、整片替换、孤儿 tool_result 修补、自检 |
| `src/replace/files.mjs` | base/meta 查找三态、文件名净化、extendMatch、sessions 映射 |
| `src/reminder/monitor.mjs` | usage 记增量、基线管理、关后重开清零 |
| `src/reminder/notify.mjs` | 提醒判定（阈值/冷却/单轮一次/初次）与文案 |
| `src/context/rules.mjs` | 三档处理规则文本（怎么做 + 总则 + 格式 + 内容规则） |
| `src/context/process.mjs` | ctx_process / ctx_init / ctx_incr / ctx_check / ctx_status（只落盘与返回状态，不判断内容） |
| `src/extend/move.mjs` | 会话搬家 ctx_move：把原会话已处理的 base/meta 复制给目标会话并换 marker（覆盖前先备份） |
| `src/extend/thin.mjs` | zstd 会话日志瘦身 ctx_thin：清理目标会话日志开头到其 base marker 之间已被覆盖的内容（逐帧解压、重编号后写回，先备份） |
| `src/extend/README.md` | 拓展层：会话搬家、zstd 会话日志瘦身、用户拓展使用技巧 |
| `src/extend/USER-TIPS.md` | 用户可主动利用本功能做什么的技巧与经验 |
| `src/config/index.mjs` | 配置默认值与加载（热读） |
| `src/tools/index.mjs` | 提供给 DSH 的工具清单与统一入口 |
| `docs/DESIGN.md` | 设计 v0.3（各模块设计 + 决议记录） |
| `docs/REQUIREMENTS.md` | 需求整理 |
| `docs/RULES-REFERENCE.md` | 自定义处理规则参考模板（`rulesFile` 用） |
| `test/run.mjs` | 自测（node test/run.mjs） |

## 跑起来

```powershell
node test/run.mjs
# 手动起代理（默认读 config/config.json；从 config.example.json 复制一份）
node src/proxy/proxy.mjs --config config/config.json
```

配置字段见 `docs/DESIGN.md` §11 与 `config/config.example.json`。

## 还没做

- 无（zstd 会话日志瘦身已实现，见 `src/extend/README.md`；限制见 README 与 DESIGN）。
