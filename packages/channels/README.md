# External channel infrastructure / 外部渠道基础设施

This package contains the channel adapter contract, manifest validation and generic SDK-backed runner. It does not bundle an IM vendor adapter or expose an `agnes-channel` executable.

本包保留渠道适配器契约、清单校验与基于 SDK 的通用 Runner，不内置 IM 平台适配器，也不提供 `agnes-channel` 命令。

The runner counts `limits.textChars` in UTF-16 code units across each part’s text blocks, excluding titles of non-text blocks. If only one unit remains, a surrogate pair starts the next part. If the effective limit is one unit (including after applying the approval card budget) and a text block contains a surrogate pair, the runner rejects the entire message before sending any part. Single-unit characters still fit. Raise the effective limit to at least two and retry the original message.

Rendered text replaces each isolated UTF-16 surrogate with the visible replacement character `�`. It occupies one code unit and encodes to three UTF-8 bytes. The original session text is retained.

通用 Runner 按 UTF-16 码元累计每片所有文本块的长度，非文本块的标题不计入 `limits.textChars`。当前片只剩一个码元时，代理对会完整移到下一片。若有效上限只有一个码元（包括审批卡片预算导致的限制），且文本块含有代理对，Runner 会在发送任何分片前拒绝整条消息。单码元字符仍可发送。将有效上限调至至少两个码元后，可用原文重试。

Cancelling a send while it waits for a rate limit takes effect immediately, even behind another send. The cancelled wait consumes no token, and the remaining sends keep their order.

发送在排队或等待限流令牌时，取消会立即生效，无需等前面的发送完成。已取消的等待不消耗令牌，其余发送仍按原顺序进行。

DingTalk is supplied by an independently installed AGH plugin. Review its artifact, then install it with `agh plugins add <plugin.tgz>`. Follow that plugin's configuration and deployment instructions. It must declare its capabilities and use the supported plugin lifecycle; installing the Harness alone does not start an IM connection.

钉钉通过独立 AGH 插件提供。审核插件安装包后，用 `agh plugins add <plugin.tgz>` 安装，按插件说明配置和运行。插件须声明能力并使用标准生命周期；仅安装 Harness 不会启动 IM 连接。

The backend-owned bridge is exported at `@agnes/channels/bridge`. Plugin authors use
`@agnes/plugin-runtime/channel-contract` and `ctx.profileRuntime.registerChannel`; see the
[channel plugin contract](../../docs/develop/channel-plugins.md). Daemon discovery lives in the
daemon package so this package remains a lower-layer, platform-independent forwarding engine.

迁移前先停止旧渠道进程或服务并备份状态；新插件使用 AGH 凭据引用和实例配置，不自动导入旧 YAML
或旧消息回执库。不要让新旧实现同时连接一个机器人。旧会话和文件仍保留，不会因移除适配器而删除。
