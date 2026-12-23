# dsh-request-gateway

DeepSeek Harness（DSH）出站模型请求的**本地网关（中间层）**：DSH → `http://127.0.0.1:18900` → 上游模型接口。
每轮请求先过处理器钩子（可改写 `messages` / `tools` / `system`），再按路由转发到上游；响应（含 SSE）原样透传，顺手把 usage 交给处理器。

代理是独立子进程（由 DSH 插件拉起，watchdog 守护）。网关只认识「请求 / 响应 / 路由 / 钩子」，不认识上下文、base 这些业务。
**本网关不带业务处理器**：请求改写由别的插件以处理器模块（node 模块）提供，例如 `dsh-context-replace`。

```
DSH ──► dsh-request-gateway（独立子进程，127.0.0.1:18900）
            │  1) 处理器钩子 onRequest（可选，由其它插件提供）
            │  2) 按路径找上游：/r/<id>/... 或旧式 /anthropic/...
            ▼
        对应上游
            │
            └─ SSE 透传 + usage → 处理器 onResponse
```

## 安装

```bash
dsh plugin --profile web add github:xinghui0liyue/dsh-request-gateway
```

装完重启 DSH。插件会在宿主里拉起网关、把 llm provider 的运行时 `baseURL` 指向网关实际端口，并起 watchdog。

端口：默认 `18900`（被占用会往后找空闲端口并同步 baseURL；与 `dsh-context-replace` 自带的代理默认端口相同，**不要同时启用两份**，见下文「和 dsh-context-replace 的关系」）。

## 配置

文件：`$DSH_HOME/request-gateway/config.json`（UTF-8，支持 `//` 和 `/* */` 注释；可用 `DSH_REQUEST_GATEWAY_CONFIG` 或插件配置 `configPath` 覆盖）。
完整示例见 `config/config.example.json`，只写要改的字段即可。改完热读（下一轮请求生效），只有 `gateway.enabled` 改了要重启 DSH。

| 字段 | 默认 | 说明 |
|---|---|---|
| `gateway.enabled` | `true` | 网关开关；false 时插件不拉起网关（要重启 DSH） |
| `gateway.port` | `18900` | 监听端口（仅 127.0.0.1）；被占会往后找，并把 provider 的运行时 baseURL 跟过去 |
| `gateway.syncProviders` | `true` | 启动时扫 DSH 里所有 `llm-*` provider 的 baseURL 并指到网关（外部地址登记成 `/r/<id>` 路由） |
| `gateway.upstream` | `https://api.deepseek.com/anthropic` | 旧式入口 `/anthropic/...` 的上游（兼容把 baseURL 写成 `http://127.0.0.1:18900/anthropic` 的配置） |
| `gateway.routes` | `{}` | 手写路由 `{ "<id>": "https://…" }`；请求 `/r/<id>/...` 转发到该上游，与同步登记的路由同名时以这里为准 |
| `stateDir` | 配置文件同目录 `state/` | 网关自己的状态（`proxy.json`、`proxy.log`、`routes.json`、`watchdog.json`、`watchdog.log`） |
| `watchdog.enabled` / `intervalMs` / `failThreshold` | `true` / `3000` / `2` | 守护进程：连续失败 N 次就重拉代理 |
| `hooks.processors` | `[]` | 处理器型钩子列表（由其它插件提供 module） |

## 多上游路由

网关不写死上游。默认 `syncProviders=true`，插件启动时扫 DSH 里所有 `llm-*` provider 条目的 `baseURL`：

- **外部地址**（任一厂商 / 中转站，如 `https://api.deepseek.com/anthropic`、`https://api.openai.com/v1`）→ 用 host + 短哈希生成路由 id（如 `api-deepseek-com-1a2b3c4d`），写进 `state/routes.json`，并把该 provider 的运行时 baseURL 改成 `http://127.0.0.1:<port>/r/<id>`。请求 `/r/<id>/...` 转发到原上游，原 baseURL 的路径作为前缀保留（`/r/<id>/v1/messages` → `https://api.deepseek.com/anthropic/v1/messages`）。
- **本机回环地址**（旧式入口，如 `http://127.0.0.1:18900/anthropic`）→ 只把端口跟到实际端口，保留 pathname；这类请求走上表的 `gateway.upstream`。

所以你在 DSH 里加了别的 provider（比如 `llm-pi-ai` 的 `providers`），它也会自动经网关走到自己的上游，不用改网关配置。
`state/routes.json` 由插件同步时写，**每次 DSH 启动 / 代理端口变化后重算**；也可在 `config.gateway.routes` 手写。

注意协议：处理器钩子只对 **Anthropic Messages 形状**的请求生效（路径 `/v1/messages`、`/anthropic/v1/messages`、`/r/<id>/v1/messages`）；其它形状（如 OpenAI Chat Completions）只透传转发，不经过处理器。

## 钩子：处理器型（唯一形态）

配置 `hooks.processors` 每项 `{ id?, module, enabled?, config? }`；`module` 是处理器模块路径（相对配置文件目录或绝对路径，网关子进程同进程 `import`）。

模块导出 `create({ id, config, stateDir, gatewayConfig, log })`，返回：

```js
{
  async onRequest(ctx) {
    // ctx: { sid, isCompact, body, headers, config, log }
    // body 是已解析的请求 JSON（{ model, system?, messages, tools?, ... }），可就地改写
    // 返回：
    //   { changed: true, meta?: {...} }          → 请求体会重新序列化后发上游；meta 会传给 onResponse
    //   { respond: { status, body } }            → 不转发，直接以该响应返回（如 400 错误）
    //   { skipUsage: true }                      → 本轮不记 usage
    //   或 {} / { changed: false }               → 原样
  },
  onResponse({ sid, usage, status, meta, config, log }) {
    // usage: { input, output }（input 含 cache_read / cache_creation）
  },
}
```

最小例子（把每条 user 消息尾部加一行）：

```js
// my-hook/index.mjs
export function create({ config }) {
  return {
    onRequest({ body }) {
      const last = body.messages && body.messages[body.messages.length - 1]
      if (!last || last.role !== 'user') return {}
      if (typeof last.content === 'string') last.content += '\n' + (config.suffix || '')
      return { changed: true }
    },
  }
}
```

```json
"hooks": { "processors": [{ "id": "my-hook", "module": "E:/path/to/my-hook/index.mjs", "config": { "suffix": "hi" } }] }
```

处理器出错只记日志，不影响网关转发（除非它自己 `respond`）。

## 和 dsh-context-replace 的关系

- `dsh-context-replace` 目前自带代理代码，**可独立使用**（默认模式，不依赖本网关）。
- 后续 `dsh-context-replace` 会加「关联 dsh-request-gateway」的配置：设为 `true` 时它不再起自己的代理，而是把它的处理器模块交给本网关（`hooks.processors` 里配 `module`），`ctx_*` 工具和状态仍在 `dsh-context-replace` 插件里。
  - 关联时把处理器 `config.stateDir` 指到 `$DSH_HOME/context-replace/state`（与 `ctx_*` 工具共用 tags/tokens/nudge 等状态），`baseDir` / `globalSettingsFiles` / `rulesFile` 等对齐同一份。
  - 两者默认端口都是 18900，别同时开（一个关了另一个才起得来）。
- 本仓库不内置任何上下文替换（或别的业务）代码。

## 目录结构

```
lib/index.js                插件入口（拉起网关、同步 provider baseURL、起 watchdog）
src/proxy/proxy.mjs         代理核心（会话解析、钩子调度、转发、usage 解析）
src/proxy/routes.mjs        路由表与入口路径解析（/r/<id>/...、/anthropic/...）
src/proxy/endpoint.mjs      provider baseURL 同步（外部地址登记成 /r/<id> 路由）
src/proxy/loader.mjs        网关子进程拉起/复用
src/proxy/watchdog.mjs      守护进程
src/proxy/session.mjs       从请求头取会话 id / compact 标记
src/hooks/processors.mjs    处理器钩子加载
src/config/index.mjs        配置读取（支持注释）
config/config.example.json  配置示例
test/run.mjs                自测：node test/run.mjs
```
