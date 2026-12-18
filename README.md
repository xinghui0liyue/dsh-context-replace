# dsh-context-replace

DeepSeek Harness 的上下文整片替换插件（自建，用来替代 billion-context + 本地补丁链）。

把会话最早的一段历史换成一份独立的 base 文件（整理稿），每轮只发 base + 最近消息；会话日志不动。

## 为什么自建

- bili（billion-context）要靠改它打包后的 dist/index.js 才能做替换，升级即失效，自动更新会把补丁埋掉。
- DSH 有公开的 `baseURL` 配置和 `x-deepseek-harness-session-id` 请求头：本地代理按头里的 session id 就能找到 base，不用 hook fetch。
- 不再依赖第三方插件的内部结构。

## 模块（每块一个目录，各自 README 写明代码作用）

| 模块 | 目录 | 作用 |
| --- | --- | --- |
| 代理加载 | `src/loader/` | 随 DSH 拉起/停掉自建代理，健康检查、失败回退 |
| 代理本体 | `src/proxy/` | 本地 Anthropic 代理：收请求、改 messages、透传上游与流式响应、其它路径直通 |
| 会话判断 | `src/session/` | 从请求头 session id 判断会话，识别压缩请求 |
| 替换实现 | `src/replace/` | 按 marker 找切点、整片替换、保留顶层 system 与全局设置、修补 tool 配对 |
| 替换文件管理 | `src/files/` | 按 sid 找 base/meta、文件名是否含会话名、扩展匹配范围、校正文件名 |
| 增量 token 监控 | `src/nudge/token-monitor/` | 从响应 usage 量增量 |
| 增量提醒 | `src/nudge/notify/` | 单轮最多一次提醒，初次/增量文案 |
| 上下文处理-处理规则 | `src/context/rules/` | 三档处理规则、规则文件位置、生效方式 |
| 上下文处理-处理实现 | `src/context/process/` | 按规则生成/更新 base 与 meta |
| 会话搬家 | `src/migrate/` | 把 base 迁到新会话 |
| 配置文件 | `src/config/` | 配置加载与关闭行为说明 |

## 状态

骨架阶段。各模块具体设计先与主人逐块确认，再写实现。
