# 配置层（config）

配置默认值与加载（热读）：改配置文件后下一次请求按新配置走；只有 `proxy.enabled` 需要重启代理 / DSH。
字段示例见 `config/config.example.json`。

## 开关

- `proxy.enabled`（默认 `true`）：全项目加载开关。关闭时不拉起代理进程，上下文替换不生效；改它要改 profile 配置并重启 DSH（或重启代理）。
- `replace.enabled`（默认 `true`）：上下文替换功能启用开关（热改）。`false` 时代理常驻、纯透传，不改写请求。
- `proxy.port`（默认 `18900`）：优先端口；被占先健康检查，是本代理就复用，不是就换空闲端口并写 state 与日志。
- `proxy.upstream`（默认 `https://api.deepseek.com/anthropic`）：上游地址。
- `tokenMonitor`（默认 `true`）：关闭后不监控增量 token，增量提醒不会触发；重新开启时从重开后第一次请求的 usage 重新起算。
- `nudge`（默认 `true`）：增量提醒开关（暂停用）；监控开着时重新开启会继续提醒。
- `rulesFile`（默认空）：为空用内置规则；配置后用用户规则文件（内容三节：marker 介绍、marker 如何选取、处理规则）。
- `rulesApplyMode`（默认 `inject`）：处理规则生效方式。
  - `inject`：每次增量提醒都注入完整规则。
  - `once`：只随初次全量写入 base，后续不注入。
  - **注意（重点）：从 `inject` 改成 `once` 时，已经产生的 base 需要主动把规则内容补进去（三节全补）；不补的话后续提醒不再带规则，base 里也没有规则。没打算改规则的会话建议用 `inject`。**
- `processRule`（默认 `neutral`）：处理规则档位（`aggressive` / `neutral` / `conservative`）。

## 其它字段

- `baseDir`（默认空）：base/meta 存放目录；为空用会话工作空间下 `dsh-context-replace_memory`。
- `filenameWithSessionName`（默认 `true`）：base 文件名带会话名（方便找到文件）；经常改标题或标题不稳定可改 `false`，代价是文件名只剩 sid。
- `extendMatch`（默认 `false`）：扩展匹配（按 sid 后缀找回旧文件）；找到会提示改名，修完由用户决定是否改回。
- `globalSettingsFiles`（默认 `["$DSH_HOME/AGENTS.md"]`）：全局设置文件路径数组；按顺序读取全文，都放在 base 前面。支持 `$DSH_HOME`、`$DSH_AGENTS_HOME`、`~` 展开；用户自己加的全局配置就加进这个数组；默认值就是 DSH 的全局设置 `$DSH_HOME/AGENTS.md`。
- `nudgeGrowthThreshold`（默认 `50000`）：增量 token 提醒阈值（按数字配，不按窗口比例；换模型想调整自己改）。
- `nudgeCooldownMin`（默认 `30`）：处理后多少分钟内不再提醒。
- `nudgeText` / `nudgeTextNoBase`（默认空）：自定义提醒文案，空则用内置文案。
- `sessionsRoot`（默认空）：DSH 会话日志根目录；空时用 `DSH_HOME/sessions`。
- `stateDir`（默认空）：state 目录；空时用配置文件同目录的 `state`。

## watchdog

- `watchdog.enabled`（默认 true）：DSH 启动时随插件拉起的代理守护进程（src/proxy/watchdog.mjs），代理健康检查失败超过阈值会重新拉起代理。
- `watchdog.intervalMs`（默认 3000）：检查间隔毫秒。
- `watchdog.failThreshold`（默认 2）：连续失败多少次才重启代理。
