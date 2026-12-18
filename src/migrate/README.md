# 拓展功能：会话搬家（migrate）

把旧会话的上下文记忆（base/meta）迁到新会话：

- 同一份 base 复制/改名到新会话；
- meta 与 marker 按新会话重新确定；不丢已压缩的历史。
