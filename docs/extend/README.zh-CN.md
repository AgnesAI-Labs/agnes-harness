# 插件作者工具包

[English](README.md) | 简体中文

[文档](../README.zh-CN.md) · [按角色选择类型](choose-a-plugin-type.zh-CN.md) · [五步工具教程](quickstart.zh-CN.md) · [测试你的插件](testing.zh-CN.md) · [导入选择图](imports.zh-CN.md)

插件是完全受信任的代码，以用户权限运行。能力声明用于准入审核，不限制任意 JavaScript，也不强制 hook 白名单。`ctx.hooks.register` 接受受支持的 observe、transform、intercept hooks，不按声明的 `hooks` 列表限制注册。只授权你愿意执行的代码。

[插件托管会话](managed-sessions.zh-CN.md) · [后台模型调用](background-models.zh-CN.md) · [在工具和钩子里调用模型](tool-models.zh-CN.md) · [让插件服务接收渠道私聊](channel-targets.zh-CN.md) · [工具运行时与权限策略](tool-runtime.zh-CN.md) · [循环事件](loop-events.zh-CN.md) · [业务工作流](workflow-loops.zh-CN.md)

选择负责目标行为的最小模板。六个[模板](../../templates/)（`tool`、`tool-with-panel`、`mcp-skills`、`model-adapter`、`loop`、`channel`）都是独立包，提供构建与测试脚本，只通过公开包出口导入。SDK 目前仍为源码预览；入门指南提供正式包发布前的本地 SDK 连接方式。

| 类型 | 模板 | 提供的能力 |
| --- | --- | --- |
| 工具 | [tool](../../templates/tool/) | TypeBox 输入和结果 schema、取消信号、卸载清理 |
| 工具与面板 | [tool-with-panel](../../templates/tool-with-panel/) | 共享存储的待办工具、profile 服务与可交互 React 页面 |
| MCP 与 Skills | [mcp-skills](../../templates/mcp-skills/) | MCP 定义与通过 Skills 服务注册的包内 Skill |
| 模型适配器 | [model-adapter](../../templates/model-adapter/) | 通过 `ctx.providers.register` 注册的结构化适配器 |
| 循环 | [loop](../../templates/loop/) | 官方分阶段业务工作流、确认与 checkpoint 恢复 |
| 渠道 | [channel](../../templates/channel/) | 带清单、一致性测试与 `registerChannel` 桥接的 IM 渠道适配器 |
| 压缩引擎 | [sliding-window](../../examples/compaction/sliding-window/) | 通过 `ctx.providers.register` 替换上下文；参阅[压缩引擎](compaction-engines.zh-CN.md) |
| Seam 提供方 | [Seam](seams.zh-CN.md) | 通过 `ctx.providers.register` 提供审批、身份、计费、检查点、产物、验证器和修复策略 |
| 子代理 | [ACP 子代理](../../examples/child-agents/acp/) | 通过 `providers`（`ctx.providers.register(childAgentKind, provider)`）注册可继续的子代理；参阅[子代理提供者](child-agents.zh-CN.md) |
| 持久化 | [JSONL](../../examples/persistence/) | 无 SQL 的完整 Host 持久化；参见[持久化提供器](persistence.zh-CN.md) |

工具为已有循环增加操作。循环通过 [LoopContext](../../packages/extension-api/src/loop.ts) 端口负责调度与状态。适配器把线协议转换为[模型适配器合同](../../packages/extension-api/src/model-adapter.ts)的事件。前端面板有独立浏览器生命周期，通过客户端描述文件声明插槽。

MCP 包不会自动启动、安装或信任外部服务器。修改定义、启动目标服务器，再按 [MCP 管理](../guide/mcp.zh-CN.md)操作。Skills 提供方法说明而非工具实现，参阅 [Skills](../guide/skills.zh-CN.md)。适配器模板只产生确定性的开发回复，真实推理前必须替换实现。

[渠道桥接入开发手册](channel-bridge-integration.zh-CN.md)：独立 IM 插件的公开合同、配置、消息与附件、绑定和验收。

## Hook 失败

会话 context adapter 将 `context` 贡献视为可选指导。贡献者超时、抛出异常或返回非法数据时，本次请求丢弃它的贡献，并通过 `x/core/hook-failed` 记录来源和失败类别。其他贡献者继续执行；下次刷新 context 时重试失败的注册项，同时丢弃该贡献者之前的旧指导。分发表仍拒绝非法变换，降级由会话 adapter 负责。受信任的内置 prompt adapter 明确给出的 block 仍保持阻断。

授权指令（`before_step`、`tool_call`、`approval_request`）失败时仍关闭。`before_request` 的补丁可能约束输出花费和部署元数据，因此仍关闭；`before_compact` 的计划决定替换哪些历史，也保持关闭。观察 hook 及可选的 `tool_result` 变换保留原有开放行为。

## 公开 helper

从 `@agnes/plugin-runtime` 导入：

- `defineAgnesPlugin(plugin)` 保留 Cordis 函数、构造器或对象插件。
- `defineTool(def)` 支持输入 schema 形式，也支持 `result: TypeBoxSchema`，推导并校验成功结果的 `structured`。
- `toolError(message)` 表达预期业务失败；错误可省略 `structured`。
- `toolCancelled(signal)` 抛出取消原因。取消和意外故障仍通过异常表达。
- `defineWorkflowLoop(options)` 负责分阶段业务工作流恢复；从[完整示例](workflow-loops.zh-CN.md)开始。
- `defineLoop(factory)` 和 `defineModelAdapter(adapter)` 保留符合公开合同的声明。

`defineTool` 仅从 `@agnes/plugin-runtime` 导入，同时支持仅输入 schema 和可选结果 schema。

工具插件注入 `tools`，循环和适配器插件注入 `providers`。这些 Cordis 回调使用 `@agnes/plugin-runtime` 的 `Context`，其中已包含 provider 服务合同。单独的 `ProviderPluginContext` 只描述该服务，不包含 Cordis context。类型声明不会安装服务。

注册项和长期资源应绑定插件 fiber 生命周期。每次调用的 I/O 使用取消信号，并在 `finally` 释放资源。工具 metadata 应准确描述副作用、审批与重放行为。插件工具不写 `replay` 时按 `never` 处理，崩溃后不会重跑；`replay: 'safe'` 只接受只读工具，可以容忍重跑的写操作应声明 `idempotent`。

后端插件代码运行在 AGH 的 Node 进程内。这些进程以 Node 参数 `--max-semi-space-size=2` 启动，所以 `process.execArgv` 中含有它。不要把 `process.execArgv` 传给 `new Worker()`：Node 会以 `ERR_WORKER_INVALID_EXEC_ARGV` 拒绝其中的 V8 参数。不设置 `execArgv` 即可，线程沿用进程的设置。`child_process.fork()` 默认把 `process.execArgv` 传给子进程；若子进程不应带这个参数，请显式指定 `execArgv`。

## 运行时采用

Host 必须提供对应注册服务，循环或适配器插件才能加载。安装包与为会话选择循环或适配器是不同操作；已有会话及重启要求遵循 Host 集成与代际支持。

通过[插件管理](../guide/packages.zh-CN.md)检查、安装、信任和启用构建后的包。作者测试使用确定性端口，不能证明真实模型行为、远程 MCP 连通性或浏览器渲染。

## 社区示例

[社区示例](../../examples/community/)是独立包，在仓库外安装预览 tarball 后可独立构建并运行测试，使用隔离 HOME 且无工作区链接。可从 [tool-panel](../../examples/community/tool-panel/) 入手了解 schema、配置与工具结果客户端插槽，或参考 [mcp-skills](../../examples/community/mcp-skills/) 了解本地 stdio MCP 服务器、资源与打包 Skill。[dag-loop-adapter](../../examples/community/dag-loop-adapter/) 结合了带检查点的 DAG 驱动与确定性模型适配器，并记录了匹配的新会话 Loop 与模型选择。各示例的 README 覆盖安装、启用、新会话验证与清理。

在仓库根目录运行 `pnpm release:external-examples --keep`，打包公开作者 API、测试工具依赖和 Harness，并在仓库外验证作者路径。`--author-only` 跳过 Harness 构建，适合轻量检查。该脚本与 `pnpm release:npx-smoke` 均使用锁定的 tsx。

## 本地创作

将源码放入[本地插件目录](local-plugins.zh-CN.md)，或[让 Agent 创建插件](agent-built-plugins.zh-CN.md)。两条路径复用包状态和不可变源码快照。
[组合包与配置](bundles-and-profiles.zh-CN.md)介绍可复用的配置补丁、preset 和选择来源。

[热重载开发指南](hot-reload.zh-CN.md)说明手动重载、会话固定与重启要求。

[Schema 驱动配置界面](configuration-ui.zh-CN.md) · 共享设置表单、校验与受控操作。

[会话工作台面板](workbench-panels.zh-CN.md)介绍右侧和底部停靠面板的注册方式。

[记忆 providers](memory.zh-CN.md) · 单选记忆与多个知识源共存。

## 更多集成方式

[展示插件](presentations.zh-CN.md) · [输入框引用](references.zh-CN.md) · [消息渠道](channel-plugins.zh-CN.md) · [渠道桥接示例](channel-bridge-integration.zh-CN.md)


[用途元数据](plugin-metadata.zh-CN.md)定义可选的插件用途双语文案。

[UI 作者短指南](../develop/ui-author-guide.zh-CN.md)：共享按钮、工作台显示条件、设置分组、界面摘要与 token 规则。

工具、Skill 和 provider 分别使用 `ctx.tools.register(tool)`、`ctx.skills.register(skill)`、`ctx.providers.register(kind, provider)`；声明对应注入，平台自动清理注册，作者无需额外 `ctx.effect`。自建连接和订阅仍需生命周期清理。

`ToolMeta` 的 `costHint`、`deferLoading`、`requiresApproval` 可省略：默认无成本估计、立即发现，审批依据 `isDestructive` 推导。`readOnlyTool` / `writeTool` 是 plugin-runtime 的元数据预设，直接写 `meta: readOnlyTool` 或展开后覆盖字段。`modelVisible: false` 保留内部调用并从模型发现/schema 隐藏；`requiresImageInput: true` 仅允许原生图像输入模型发现和执行。

[插件流与受管理服务](transports.zh-CN.md)

[四步 Loop 教程](first-loop.zh-CN.md) · [应用合同](applications.zh-CN.md) · [Acme 参考应用](../../examples/acme/README.zh-CN.md)
