# 配置文件（config）

配置加载与默认值。字段见 `config/config.example.json`，每个开关关闭后的表现：

- `enabled`：默认 `true`。关闭时不再加载代理与上下文替换功能。
- `baseDir`：默认空。为空时使用会话工作空间下的「插件名_memory」目录。
- `filenameWithSessionName`：文件名是否包含会话名；选中后不建议再改。
- `extendMatch`：默认 `false`。扩展匹配范围（配置说明里写明用途、建议不要使用、修正后由用户决定是否改回）。
- `tokenMonitor`：默认 `true`。关闭后不监控增量 token（彻底不用提醒）。
- `nudge`：默认 `true`。关闭后不发送增量提醒（暂停用；监控开着时重新开启会继续提醒）。
- `rulesFile`：默认空。为空用插件内置规则；配置后用用户规则文件。
- `rulesApplyMode`：处理规则生效方式（inject / once / custom；默认待定）。
- `processRule`：处理规则档位（aggressive / neutral / conservative）。
