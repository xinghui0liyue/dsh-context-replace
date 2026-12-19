# src 总览

按层分目录，每层有独立 README：

- `proxy/` 代理层：`loader.mjs`（加载代理）+ `proxy.mjs`（代理本体）+ `endpoint.mjs`（端口变化后同步运行时 baseURL）+ `watchdog.mjs`（代理守护）
- `replace/` 替换层：`session.mjs`（会话判断）+ `replace.mjs`（替换实现）+ `files.mjs`（替换文件管理）+ `tags.mjs`（marker 标签注入）
- `reminder/` 提醒层：`monitor.mjs`（增量 token 监控）+ `notify.mjs`（增量提醒）
- `context/` 上下文处理层：`rules.mjs`（处理规则）+ `process.mjs`（处理实现）
- `extend/` 拓展层：会话搬家、zstd 会话日志瘦身、用户拓展使用技巧
- `config/` 配置层：配置默认值与加载
- `tools/` 工具层：提供给 DSH 的工具清单与统一入口

依赖方向：loader 管进程；proxy 调 replace（session / files / replace / tags）→ reminder（monitor / notify）→ context；context 依赖 replace/files 与 reminder；extend 依赖 replace/files 与 tags；tools 导出 context/process 的五个工具（ctx_process / ctx_status / ctx_check / ctx_init / ctx_incr）以及 extend 的 ctx_move / ctx_thin。
