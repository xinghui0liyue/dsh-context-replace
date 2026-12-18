# 会话判断（session）

从请求头判断请求属于哪个会话：

- 直接使用 `x-deepseek-harness-session-id` 作为会话标识，不和 DSH 做额外协调、不依赖 DSH 内部注册表。
- 识别压缩请求（`x-deepseek-harness-compact`）等应跳过替换的请求。
- 读取压缩/子代理等附带头信息。

不负责查找 base 文件（那是 files 的事）。
