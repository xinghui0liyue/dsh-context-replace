# 配置层（config）

本文件是配置字段的唯一说明处（其它文档只指到这里）。

## 文件在哪

- 默认：`$DSH_HOME\context-replace\config.json`（`DSH_HOME` 未设时为 `~/.dsh\context-replace\config.json`）。
- 可以用环境变量 `DSH_CONTEXT_REPLACE_CONFIG` 覆盖配置路径。
- **不自动生成**：文件不存在时全部使用内置默认值，插件照常运行。要改配置时自己建这份文件（可以复制 `config/config.example.json` 改——示例带逐字段注释），只写想改的字段即可，缺的字段自动补默认值。
- 格式：UTF-8 JSON（BOM 可有可无）。支持 `//` 行注释和 `/* */` 块注释——`loadConfig` 会先剥注释和 BOM 再解析（字符串里的 `//` 不受影响），所以字段说明可以直接写在 config.json 里。JSON 写坏时解析失败会回退成全部默认值，但**不静默**：记一条 `[config] error` 日志（`state/proxy.log`），并在增量提醒和 `ctx_process` 返回里带 `[配置警告]`/`configError` 提示。改完验证：`node --input-type=module -e "import {loadConfig} from './src/config/index.mjs'; console.log(loadConfig('路径').configError || 'ok')"`。
- 生效：代理每个请求都从磁盘重新读（热读），改完下一轮请求生效；只有 `proxy.enabled` 改了要重启 DSH。
- `stateDir` 为空时，state 放在配置文件同目录的 `state/` 下。

## 开关

- `proxy.enabled`（默认 `true`）：全项目加载开关（彻底停用）。`false` 时不拉起代理进程，上下文替换不生效；改它要重启 DSH。
- `replace.enabled`（默认 `true`）：上下文替换功能启用开关（热改）。`false` 时代理常驻、纯透传，不替换、不提醒、不监控。
- `replace.passThroughOnError`（默认 `false`）：有 base 但替换失败（找不到 marker、base/meta 损坏、替换出错）时怎么办。`false`（默认）：本轮直接返回错误（提示「本会话上下文替换功能异常：…请交由其它会话排查处理，或禁用本会话的上下文替换」），不把整份未处理历史发给上游。`true`（静默透传）：照旧把请求原样转发——**风险**：上下文替换突然失效时会传递全量未处理的上下文，可能上下文爆掉、触发很长时间的压缩且可能丢失一些信息。非排障需要不建议打开。
- `autoBackup`（默认 `true`）：`ctx_init` / `ctx_incr` 提交前自动把旧的 base 与 meta 备份到 baseDir 同目录（命名 `原文件名_YYYYMMDD-HHMM.md` / `.meta.json`，同一分钟重复提交加 `-2`、`-3` 后缀）；返回里带 `backup` 路径。设 `false` 关闭。
- `autoBackupKeep`（默认 `3`）：每次提交备份后，按会话只保留最新 N 份备份（`.md` 与 `.meta.json` 成对删除），超出的最早那份被清掉；`0` 表示不自动删。按每个会话自己的 base 文件名计，不同会话互不影响；只清自动备份命名（`原文件名_YYYYMMDD-HHMM(-k)`）的文件，不碰 `_disable`、`_zstd_` 和其它会话。
- `tokenMonitor`（默认 `true`）：关闭后不监控增量 token，增量提醒不会触发；重新开启时从重开后第一次请求的 usage 重新起算（清零）。
- `nudge`（默认 `true`）：增量提醒开关（暂停用）；监控开着时重新开启会继续提醒。

## 代理

- `proxy.port`（默认 `18900`）：优先端口；被别的程序占用时先健康检查（是本代理就复用），不是就换空闲端口启动、写 `state/proxy.json` 并记日志，插件会把 llm-deepseek 的运行时 baseURL 跟到实际端口（只改运行期，不写盘）。
- `proxy.upstream`（默认 `https://api.deepseek.com/anthropic`）：上游地址。
- `proxy.providerLoadMode`（默认 `llm-deepseek`）：加载方式——端口变化后要同步运行时 baseURL 的 llm provider。`llm-deepseek`：找 llm-deepseek 条目；`auto`：扫描所有 `llm-*` 插件条目；也可写具体条目 id 或包名（如 `llm-pi-ai`、`@deepseek-ai/dsh-llm-pi-ai`）。只改 config 里指向本机回环的 `baseURL`（含嵌套 `providers.<id>.baseURL`），外部地址不动。
- `proxy.providerFallback`（默认 `false`）：配置的加载方式失败/找不到时，是否依次尝试其它 `llm-*` 链路；`true` 时换成另一条并在日志写 warn（说明哪条失败、原因、改用了哪条）。

## 文件与命名

- `baseDir`（默认空）：base/meta 存放目录；为空用会话工作空间下 `dsh-context-replace_memory/`，非空则所有会话共用该目录（备份、禁用文件也放这里）。
- `filenameWithSessionName`（默认 `true`）：base 文件名带会话名（方便找到对应会话的文件）；经常改标题或标题不稳定可改 `false`，代价是文件名只剩 sid。
- `extendMatch`（默认 `false`）：扩展匹配（按 sid 后缀找回旧名 base）；找到后落盘时改成规范名并提醒，不会自动关这个配置。会话标题暂时取不到、且该会话已有带会话名的 base 在目录里时（`filenameWithSessionName=true`），插件会在配置文件存在的前提下**临时自动把它设为 `true`**（改配置文件并保留其它字段），并写一条提示让模型在回复里告诉用户；配置文件不存在时不会自动创建，只写异常提示。想彻底解决：把 `filenameWithSessionName` 设为 `false`，或排查 DSH 标题取不到的原因。

## 规则

- `processRule`（默认 `neutral`）：默认处理档位，`aggressive` 激进 / `neutral` 中立 / `conservative` 保守。三类档位关系见 `docs/DESIGN.md` §8。
- `rulesFile`（默认空）：为空用内置规则；非空用自定义规则文件，**此时 `processRule` 无效**，整份按这个文件来。规则文件每轮读、热改生效；内容就是处理规则（怎么做 + 总则 + 格式 + 内容规则），模板见 `docs/RULES-REFERENCE.md`（按中立档写），复制改名后把路径填进 `rulesFile`。
- `rulesApplyMode`（默认 `inject`）：处理规则生效方式。
  - `inject`：每次增量提醒、`ctx_process` 都带完整规则。
  - `once`：规则只随初次全量写进 base 开头，后续提醒不再注入。`ctx_process` 在增量时也不返回规则全文：自定义规则（`rulesFile`）一律不返回；档位规则只在显式传了 `processRule` 时返回该档位规则，没传时不返回（规则已在上下文或 base 里）。初次全量（first）仍总是返回。
  - **注意（重点）：从 `inject` 改成 `once` 时，已经产生的 base 需要主动把规则内容补进去；不补的话后续提醒不再带规则，base 里也没有规则。没有修改规则打算的会话建议保持 `inject`。**
- `processExtra`（默认 `{ command: "", args: [], timeoutMs: 3000 }`）：让 `ctx_process` 每次执行时顺带跑一条自定义命令（例如统计 base 里的增量标记数，省掉单独一步）。`command` 为空不跑；`args` 支持占位符 `{basePath}` `{baseDir}` `{metaPath}` `{mode}` `{oldMarker}` `{newMarker}` `{sid}` `{stateDir}`；stdout（截断 4000 字）接在 `ctx_process` 返回末尾 `extra:` 一段；失败或超时只附一行说明，不影响 `ctx_process` 本身。`command` 写 `node` 时用 DSH 运行时那个 node。

## 全局设置

- `globalSettingsFiles`（默认 `["$DSH_HOME/AGENTS.md"]`）：全局设置文件路径数组；按顺序读全文，包成 system-reminder 块放在 base 前面。支持 `$DSH_HOME`、`$DSH_AGENTS_HOME`、`~` 展开；读不到的文件跳过并记日志。用户自己加的全局配置文件就加进这个数组。

## 提醒

- `nudgeGrowthThreshold`（默认 `50000`）：增量 token 提醒阈值（按数字配，不按窗口比例；换模型想调整自己改）。
- `nudgeCooldownMin`（默认 `30`）：处理后的冷却时间（按 base 修改时间算，分钟）。
- `nudgeText` / `nudgeTextNoBase`（默认空）：自定义增量提醒 / 初次全量提醒的文案，空则用内置文案（自定义文案末尾也会自动带上备份目录说明）。

## 路径与守护

- `sessionsRoot`（默认空）：DSH 会话日志根目录；空时用 `$DSH_HOME/sessions`。
- `stateDir`（默认空）：state 目录；空时用配置文件同目录的 `state/`（`sessions.json`、`tokens.json`、`proxy.json`、`proxy.log`、`watchdog.log`、`tags\`、`nudge-*.json`）。
- `watchdog.enabled`（默认 `true`）：DSH 启动时随插件拉起的代理守护进程（`src/proxy/watchdog.mjs`）。
- `watchdog.intervalMs`（默认 `3000`）：健康检查间隔（毫秒）。
- `watchdog.failThreshold`（默认 `2`）：连续失败多少次才重新拉起代理。

## 示例

带逐字段注释的默认值示例见 `config/config.example.json`（可直接复制成 config.json 改值）。设计决议（为什么这么定）见 `docs/DESIGN.md` §11、§13。
