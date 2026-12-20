# 代理层（proxy）

四个文件：

- `loader.mjs`：负责自建代理进程的生命周期。随 DSH 启动时拉起代理进程，DSH 退出时结束它；复用已在运行的健康代理；启动失败返回原因（由上层决定回退直连上游）。
- `proxy.mjs`：本地 HTTP 代理本体，接在 DSH 的 `baseURL` 后面：
  - 接收 `POST /anthropic/v1/messages`（DSH 的 Anthropic Messages 请求）。
  - 读取请求头： `x-deepseek-harness-session-id`（会话判断）、`x-deepseek-harness-compact`（压缩请求跳过替换）。
  - 调 replace / reminder 改写 messages，再转发到上游并流式回传。
  - `/models`、`/anthropic/v1/files` 等其它路径原样透传。
  - 动态端口：优先配置端口；被占先健康检查，是本代理就复用，不是就换空闲端口并写 state 与日志。
  - 调 `replace/tags.mjs` 的 `tagMessages` 给 user 消息注入 marker 标签（先 `alloc:false` 搜旧 marker；命中后从命中位置起给保留区分配标签；无 base 时给全部 user 消息分配）。
  - marker 查找入口 `resolveMarker(messages, marker, tagState)`（2026-12-20 加）：先 `tagsAligned` 校验 tags 下标还对得上 → 对齐就按标签注入找 + 原文回退；不对齐（热重载后消息序列变了）→ `realignTagState` 按内容签名重新对齐再找（日志 `[ctx] realign`）→ 最后原文回退。返回 `{ hit, state, realigned, matched }`，对齐后的 state 由调用方保存。
- `endpoint.mjs`：换端口后把 DSH 里 llm provider 的运行时 baseURL 跟到实际代理端口。按 `proxy.providerLoadMode` 选条目（默认 id=`llm-deepseek` 或 name 含 `dsh-llm-deepseek-api-key`；`auto` 扫所有 `llm-*` 条目；也可写具体 id/包名），递归找 config 里所有叫 `baseURL` 的字符串（含 pi-ai 的 `providers.<id>.baseURL`），调 `entry.update({ config })`（baseURL 是 volatile，只提交 volatile 值，不重载插件）；只换指向本机回环的地址、保留 pathname；不改磁盘的 cordis.patch.yml（重启后再同步）。`proxy.providerFallback` 为 true 时主链路失败会依次试其它 `llm-*` 链路，返回 `fallbackUsed`/`tried`，日志写 warn 提示。entry 未挂好时重试 5 次（每 2 秒）。
- `watchdog.mjs`：代理守护进程，随 DSH 宿主进程存活，定时健康检查、连续失败超过阈值就重新拉起代理（详见下面 §watchdog.mjs）。
- 不改会话日志。
- 提醒注入不重置 token 基线；ctx_incr / ctx_init 落盘后才重置基线。

相关事实（已查实）：
- `llm-deepseek` 的 `baseURL` 是公开配置项。
- DSH 发请求时写 `x-deepseek-harness-session-id` 头。
- 同一时间只需一个拦截请求的代理；若 DSH 还会把请求交给别的中间代理（其它上下文替换 / 压缩插件），要确认请求仍会先经过本代理。

## watchdog.mjs（代理守护，2026-12-18 加）

- 由 DSH 插件在代理就绪后 spawn，随 DSH 宿主进程存活；宿主不在就退出。
- 每 intervalMs（默认 3000ms）healthCheck 一次代理端口；连续 failThreshold（默认 2）次失败就重新 spawn proxy.mjs。
- 配置：config.watchdog = { enabled, intervalMs, failThreshold }；日志写 state/watchdog.log。
- 用法：node watchdog.mjs --config <configPath> --parent <DSH宿主pid>。
- 不叠加（2026-12-20 加）：插件 spawn 后写 `state/watchdog.json`（pid/parent/startedAt）；插件重新 apply 前若发现 parent 等于当前 host pid 的旧 watchdog 先 kill；插件卸载（ctx.effect disposer）时 kill 自己起的 watchdog 并删状态文件。
