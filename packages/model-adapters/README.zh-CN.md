# 模型 adapter

[English](README.md) | 简体中文

可选 adapter 通过 `modelAdaptersPlugin` 注册（`inject: ["modelAdapters"]`）。`scripted` 与 `replay` 不需要网络或凭证。

- `scriptedAdapter.create(config)` 读取 `route.compat.file` 指定的绝对路径。文件格式：`{ "schemaVersion": 1, "replies": [[{ "type": "text_delta", "delta": "Hello" }, { "type": "usage", "tokens": { "input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0 }, "creditSource": "estimated" }, { "type": "done", "reason": "stop" }]] }`。
- `recordModelResponses(instance, absoluteFile)` 包装任意模型 adapter 实例，以独占方式创建权限为 0600 的 v1 回复 JSONL 文件。请求含提示词，不含 adapter 凭证；请妥善保存。销毁 wrapper 会关闭文件和上游实例。
- `replayAdapter.create(config)` 读取 `route.compat.file`。默认 `match: "strict"` 比较 kind、slot、system、messages、tools、sampling，忽略路由、会话 ID 和派生 hash。显式 `match: "sequence"` 为不同 loop/compaction 提示词提供相同回复。耗尽或不完整记录直接失败，不会回退到付费模型。

每个新会话有独立回复游标。一份 transcript 只能包含一个模型路由。文件包含多个录制会话时，用 `compat.recordedSession` 指定来源。同一会话路由内的并发调用会被拒绝。回复必须以单个 `done` 或 `error` 结束。分派后再取消会消耗该条回复。不模拟原始耗时。保留 token 与工具调用事件。

对于需要发送授权的 `scripted` 调用，适配器根据路由内所有回复计算用量上限，在推进游标前检查授权。拒绝后该条回复仍可使用。含显式积分金额或网关费用的脚本无法提供这种按 token 计算的报价。

这些 adapter 可用于 profile 的 package row 和 registry catalog，使用公开的 `defineModelAdapter`。路由和模型选择由 Host profile composition 管理。

`localOpenAIAdapter` 将推理交给 pi-ai；`discoverLocalModels({ baseUrl, credential?, signal? })` 读取本地 `/v1/models`。见[本地模型配置](../../docs/guide/local-model.zh-CN.md)和[headless JSONL schema](../../docs/guide/headless.zh-CN.md)。

脚本路由可用 `compat.replies` 内联回复，替代 `compat.file`。显式 `compat.repeatLast: true` 在耗尽后重复最后一条回复，适用于免密钥教学／演示；默认仍拒绝耗尽。文件与内联回复不可同时指定。

无密钥 Demo 模型遵循显式用户指令；附加的运行时说明与不可信引用围栏保持上下文身份，不能替换该指令。

全新调度会话没有人工消息时，可在完整且字节数正确的外部输入封装中携带单条显式 `call <tool> {...}` 命令。Demo 适配器可产生该调用意图；Core 仍保留来源污点，照常执行授权与审批。已有人工指令后的引用仍不能替换指令。
