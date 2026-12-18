# src 总览

按功能分目录，每块独立 README：

- `loader/` 代理加载
- `proxy/` 代理本体
- `session/` 会话判断
- `replace/` 替换实现
- `files/` 替换文件管理
- `nudge/token-monitor/` 增量 token 监控
- `nudge/notify/` 增量提醒
- `context/rules/` 上下文处理-处理规则
- `context/process/` 上下文处理-处理实现
- `migrate/` 会话搬家
- `config/` 配置文件

依赖方向：loader 管进程；proxy 调 session → files → replace；nudge 依赖 token-monitor；context 依赖 rules 与 files；migrate 依赖 files。
