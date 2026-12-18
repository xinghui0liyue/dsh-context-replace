# 代理本体（proxy）

本地 HTTP 代理，接在 DSH 的 `baseURL` 后面：

- 接收 `POST /anthropic/v1/messages`（DSH 的 Anthropic Messages 请求）。
- 读取请求头：`x-deepseek-harness-session-id`（会话判断）、`x-deepseek-harness-compact`（压缩请求跳过替换）。
- 调 session → files → replace 改写 messages，再转发到上游并流式回传。
- `/models`、`/anthropic/v1/files` 等其它路径原样透传到真实上游。
- 不改会话日志。

相关事实（2026-12-15 查实，来源 bili插件研究.md §六）：
- `llm-deepseek` 的 `baseURL` 是公开配置项。
- DSH 发请求时写 `x-deepseek-harness-session-id` 头。
- 不能和 bili 同时开：bili 的 fetch 拦截会先吸走请求。
