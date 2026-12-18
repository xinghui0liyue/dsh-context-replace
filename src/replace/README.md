# 替换实现（replace）

在 Anthropic Messages 格式上重写：

- 保留顶层 `system`（模型的系统提示）。
- 全局设置（AGENTS 基线注入，以 user 消息形式出现在 messages 里）不再折进 base：
  替换后 = `SYSTEM` + `全局设置` + base 消息 + marker 及其后原样。
- marker：一条真实消息里的连续原文，在消息开头 260 字符内查找，取第一条命中；找不到就整轮不动（不报错、不替换）。
- marker 之前、全局设置之后的内容替换成一条 `role:"user"` 的 base 消息。
- 兼容 message.content 为字符串或 block 数组。
- 修补孤儿 tool_result、保证首条非 system 消息为 user。
- 自检：替换后能确认 base 已进入请求；失败则回滚原 messages。
- 不修改会话历史/日志。
