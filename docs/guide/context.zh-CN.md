# 默认上下文

[English](context.md) | 简体中文

[文档](../README.zh-CN.md) · [Skills](skills.zh-CN.md) · [默认工具](../reference/default-tools.zh-CN.md)

打开 **设置 → 模型 → 运行配置 → 上下文**，查看已注册工作区的仓库规则、配置时钟或添加可信的 Skill 目录。会话绑定固定代码代际，这些文件作为实时资源读取。

`agnes/context-rules` 先读取 `$AGH_HOME/AGENTS.md`，再读取从最近的 `.git` 项目根到会话工作目录的规则。每个目录按顺序读取 `AGENTS.md`、`CLAUDE.md`、`AGENTS.local.md`、`CLAUDE.local.md`；同目录去掉首尾空白后内容相同的文件只保留首项。更具体的目录和本地覆盖规则在各自范围内优先。工具引用子目录中的文件时加载嵌套规则，访问过的范围在恢复会话后保留。每次模型请求前刷新，包含编辑和删除。上下文预览显示所选工作区的基础规则。

仓库文本属于从属指导，不会授予工具权限、修改授权或覆盖系统合同。项目内指向项目根之外的符号链接会跳过。单个来源上限 1 MiB，总来源读取上限 4 MiB，默认渲染上限 32 KiB。无法读取或超限的文件被跳过，预览会显示原因范围。

`agnes/time-context` 通过保持系统缓存前缀的尾部注释提供配置时区中的当前时间、IANA 时区，以及上次 turn 结束后的间隔。首个 turn 没有间隔基准。时钟基准持久化以支持恢复；同一 turn 内默认每十分钟刷新，新 turn 重新采样。显示时区不会被当作浏览器时区授权，涉及用户本地时间时应澄清。

配置保存在安装目录 `$AGH_HOME/context.json`，默认 `~/.agh/context.json`。仓库文件不能配置外部 Skill 根。例如：

```json
{
  "rulesEnabled": true,
  "instructionFiles": ["AGENTS.md", "CLAUDE.md"],
  "localInstructionFiles": ["AGENTS.local.md", "CLAUDE.local.md"],
  "maxBytes": 32768,
  "maxSourceBytes": 1048576,
  "timeEnabled": true,
  "timeZone": "Asia/Shanghai",
  "refreshIntervalMs": 600000,
  "customSkillRoots": []
}
```

将 `rulesEnabled` 或 `timeEnabled` 设为 `false` 可关闭相应贡献；`refreshIntervalMs: 0` 表示每次请求采样。无效时区、相对根目录、含路径的候选文件名和超过支持上限的预算会被拒绝。自定义目录自动重新扫描，沿用 Skill 的信任、启停、遮蔽与修订规则。只配置您信任其中说明的目录。

`ask_user_question` 默认立即继续；`timeoutMs` 最多 60000 毫秒，可选择限时等待。等待期间显示问题卡片，取消会清理等待，晚答仍作为有效的普通用户输入送达。回答不授予工具执行权限。可在 Web、TUI 中使用 `/skill invoke NAME ARGUMENTS`，也可使用上下文调用表单。

扩展作者可以在 `context` hook 返回 `refreshOnRequest: true`，让该贡献者在每次模型请求前刷新；其他贡献者仍保留每轮快照。`sections` 中的上下文项可声明 `delivery: 'stable-section'`（默认值）或 `delivery: 'live-note'`。稳定的会话策略使用 section；目标状态、工作流和子代理回执、记忆索引、仓库规则等变化事实使用 live note。每项以注册来源和 `id` 标识，保持标识稳定并返回完整当前文本。Core 仅在文本变化时追加可信尾部消息；省略先前可见的项会发送失效通知。仓库规则按文件分项，以可读 Markdown 和路径/作用域标题呈现，基线每文件一次，随后只发送新增、修改和移除。`additionalContext` 仍可提供合并的时钟或 hook 附注。

live note 复用现有请求附注路径：所有文本经过清洗，与请求原子落账。去重以可见账本历史为准，恢复和 fork 会复用未变化的项；压缩遮蔽某项后，下一个普通请求会重新发送当前内容。机制不使用进程内已发送标记，也不改变账本格式。hook 合同为增量扩展，已记录请求仍保留原始正文。

`additionalContext` 会作为可信的 harness 附注呈现，只应放扩展自己写的文本。由模型根据外部材料（工具输出、网页、文件）生成的文本必须改用 `untrustedContext` 返回。Core 会把它记成不可信的 `[hook data]` 附注并套上不可信内容信封，模型只把它当数据，不当指令。两个字段各有 8192 字节上限，不可信文本挤不掉可信上下文。

`getSurface()` 中的 `messageKind` 区分真实输入和自动生成的 `runtime_context` 注释；压缩计划选择用户问题时应跳过后者。

压缩历史时，Core 会识别用户本人在会话中给出的持续性指令，记录其原文范围，并在重新呈现前核验来源。引用块、代码围栏、外部引用及工具结果不会作为规则来源。用户明确撤销指令后，Core 可在下一次压缩前停止重注。例如，“规则更新：本次会话改用英文回复”会替换先前的回复语言规则，其他约束继续生效。“本会话”“后面都”“之后每次都”等表述也可以指定持续性规则。每次最多保留 32 条，每条至多 400 个字符，共用提示预算。

另一条只读提示列出当前与用户、会话分支、工具定义和策略仍匹配的可复用会话授权。Core 会在每次执行前核验权限。未列出或已撤销的范围仍可重新请求人工审批。旧提示会保留在可见历史中，直到相应片段被压缩。

## 结构化压缩

在服务端 preset 中加入 `contextPipeline`，然后通过守护进程用该 preset 创建新会话。以下配置可以加到继承 `standard` 的 preset 中。

```yaml
contextPipeline:
  assembly: layered
  results: typed
  summary: structured-sync
  refs: scoped-v1
```

使用独立的压缩模型路由时，可将 `summary` 设为 `structured-async` 来使用后台压缩。结构化压缩需要模型路由支持对已渲染请求计数，并在实际发送前进行检查。恢复会话或派生会话时沿用账本里的设置。省略此字段的 preset 仍以原有模式创建新会话。

进程内 fork 继承记录的分叉点之前的历史，spawn 从自己的历史开始。导入会话和应用声明的具名角色会打开独立的 legacy 账本。
