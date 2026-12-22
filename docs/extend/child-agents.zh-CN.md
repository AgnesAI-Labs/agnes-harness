# 子代理提供者

[English](child-agents.md) | 简体中文

[作者工具包](README.zh-CN.md) · [测试指南](testing.zh-CN.md) · [插件管理](../guide/packages.zh-CN.md)

子代理提供者代表父会话开始工作，并返回一个句柄。句柄提供事件、后续消息、打断和最终结果。内置提供者 id 是 `in-process`，就是 `subagent_fork` 和 `subagent_spawn` 已经使用的子会话。第二个提供者 `acp` 运行一个说换行分隔 ACP 的外部进程。

## 合同

通过公开包出口实现 [ChildAgentProvider](../../packages/extension-api/src/child-agent.ts)。`start(task, options)` 返回 [ChildAgentHandle](../../packages/extension-api/src/child-agent.ts)。

`options` 带父会话 `sessionKey`、`AbortSignal`，以及可选的 `cwd`、`model`、`isolation`、`budget`、`fork`、`toolFilter` 和 `generation`。`sendMessage` 在消息被接受时完成，不等子代理回答。`interrupt` 停止当前回合，可继续的子代理仍然开着。`result` 在子代理进入终态时完成。`dispose` 释放子代理。

能力是 `continuable`、`interrupt`、`modelSelection`、`inheritsParentContext` 和 `worktree`，另有可选的 `pause`、`budget`、`toolFilter`；省略可选标志表示不支持。`false` 的能力在 start 时被拒绝。不要收下选项再悄悄忽略。

| 提供者 | continuable | interrupt | pause | modelSelection | inheritsParentContext | worktree | budget | toolFilter |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `in-process` | 是 | 是 | 是 | 是 | 是 | 否 | 是 | 是 |
| `acp` | 是 | 是 | 否 | 否 | 否 | 否 | 否 | 否 |
| `codex` | 否 | 是 | 否 | 否 | 否 | 否 | 否 | 否 |
| `claude-code` | 否 | 是 | 否 | 否 | 否 | 否 | 否 | 否 |
| `sdk` | 否 | 是 | 否 | 否 | 否 | 否 | 否 | 否 |

直接调用进程内提供者会拒绝 worktree 隔离，因为它不创建 git worktree。官方 fork/spawn 工具先准备 worktree，再恢复延迟启动的子代理；创建失败会取消子代理并返回错误。明确请求 `isolation: shared` 才共享工作目录。

## 注册提供者

Host 用 `defineKind` 定义 `child-agent` 类型。`ctx.providers` 是统一注册入口。从注入 `providers` 的普通 Cordis 插件注册：

```ts
import { childAgentKind, type ProviderPluginContext } from '@agnes/extension-api'
import { defineAgnesPlugin, type Context } from '@agnes/plugin-runtime'

export const main = defineAgnesPlugin({
  apply(ctx: Context & ProviderPluginContext) {
    ctx.providers.register(childAgentKind, provider)
  },
})
```

在 `package.json` 的 `agnes.plugins` 条目里一次性声明 `main` 及其 `providers` 注入（`inject`）；导出本身不再带清单。重复 id 会被拒绝。卸载插件会移除目录项，先中止并等待启动任务，再等待通过该服务启动的句柄释放。注销函数返回幂等 Promise，并传播清理失败。`catalog()` 提供 id、版本、来源包和能力。`ctx.providers.catalog()` 列出同一提供者，能力名只包含值为 true 的项。Host 也提供 `Assembled.childAgentCatalog()`。

`in-process` 随 `@agnes/base` 安装。插件行 id 是 `child-agent:in-process`，提供者 id 是 `in-process`。

父回合完成不会停止已 spawn 的任务。显式关闭或取消父会话及任意祖先，会持久取消其尚未终止的后代准入，包括从未运行的任务。没有显式停止记录的进程崩溃仍按恢复处理。

## 允许名单

预设 schema 没有子代理允许名单。从 subagent 扩展配置设置，或在运行时替换某一个会话：

```ts
ctx.childAgents.setSessionAllowlist(sessionKey, {
  models: ['fast'],
  providers: ['in-process'],
})
```

扩展配置在 `allow` 下使用同一形状，并用 `sessions` 指定单个会话。省略名单表示不限制。空名单拒绝这一类的全部请求。设置了 `models` 时，调用方必须写出模型名，继承来的模型不能绕过名单。被拒绝的提供者抛出 `E_UNSUPPORTED`。被拒绝或未写出的模型抛出 `E_MODEL_UNKNOWN`。`setSessionAllowlist(sessionKey, undefined)` 清除该会话的覆盖。

`subagent_fork` 和 `subagent_spawn` 在深度和扇出限制之前检查这份名单。它们启动的是 `in-process`。

Core 在返回 child handle 前以 `E_CHILD_LIMIT` 拒绝创建时，官方 fork/spawn 工具返回包含该 code 的错误 ToolResult，父代理可以报告限制。未知后端异常、预算恢复异常及已有 child handle 后的失败继续经过原有清理和未知效果处理路径。

Fan-out 限制统计并发预约：创建、执行、等待人类和恢复占用名额。常驻子回合完成后为 `idle`，
停止后为 `interrupted`；仍可继续，但释放名额。再次执行须原子重新取得父方/root 名额；保留子任务
或收集结果不会消耗终身配额。已有排队续作时，预约保留至队列处理完。审批等待仍遵守配置的
超时；无人回答时如实报告不可用原因。

默认并发子任务上限为 **16**，由所选预设的 `subagent.max_fan_out` 控制，`subagent.max_depth` 限制嵌套深度。应用最多 **64** 个 `delegableAgents` 是目录上限，不代表可以同时运行 64 个子任务。

## 工具

这些工具保持原名：

- `subagent_fork` 在后台启动继承父历史的子代理。
- `subagent_spawn` 在后台启动子代理。fork 和 spawn 都保留子代理以接受后续消息。 设置 `wait: true` 可在同一次调用中等待并收取调查结论，一条用户消息即可完成后续汇总与已明确要求的主会话签署。默认后台模式仍保留异步完成通知。

后台 fork/spawn 的确认文本刻意不向模型暴露子代理句柄。需要后续控制时，调用
`subagent_list {}`，把列出的子代理 id 作为 `childKey` 交给 `subagent_collect`、
`subagent_send_message`、`subagent_interrupt` 或 `subagent_cancel`。列表包含待启动的子代理，
无需等到完成通知才能发现它。后台回执详情和应用任务卡用于展示；模型控制普通子代理时，
应读取 list 的工具内容。不要在面向用户的回复中重复内部句柄。


已采纳应用可声明 `delegableAgents`（最多 64 个可启动引用，也必须在 `agents` 中）。
`subagent_spawn` 的可选 `role` 从后端名单选择角色。角色使用自己的组合启动全新会话；工具和
工作区权限受启动时捕获的父会话权限快照限制，快照记录在子账本中。业务签署请求仍拒绝并交回
主助手；声明 `delegatedFullAccess: true` 的应用，其可写角色的核心工具门在父会话处于完全访问期间自动放行并记录，切换即撤销；工具的人工审批投递到所属父会话，由人回答。`role` 不能与 `fork` 或 `model` 同时使用；无效角色
不会降级为普通子代理。
工具除安全定义一致外，还必须由 Host 验证其包、版本、导出、代码快照及插件行配置摘要与父方绑定一致；
无法证明的绑定会被排除，同名工具或相同 schema 指纹本身不授予访问权。MCP 与 Skill 资源使用启动时
双方有效资源范围的交集。双方输入都使用实际工作区的读取/列举视图，按各自已发布的根和精确
插件行实例过滤；预热的其他组合或过期发现记录不能扩大当前会话的资源范围。
快照中的名单是字面允许名单：空交集明确拒绝，不会回退默认资源。
共享工具、嵌套调用与 PTC 经过同一资源门禁。角色文件系统句柄不会继承全局 Skill 附件读取根；
这些额外文件通过受资源门禁约束的 Skill API 访问。Core 与 Host 重开时都从子会话自己的原始账本恢复
经过验证的可信角色事实，物化寄存器或父会话 fork 前缀不能充当授权。之后父方变化不会改变这份快照。
父账本的 `x/host/role-tool-intersection` 记录被排除的声明工具及原因。如果声明工具全部被排除
（包括额外子方工具过滤器导致的排除），spawn 会携带原因失败，不会启动无工具子会话。
角色既使用捕获的父方命令表，也受自身策略与命令规则限制。双方策略都无需询问便准入的操作
可由角色直接执行，包括在捕获表自动允许的路径上使用内置 `write` 与 `edit`。路径规范化、
文件系统上限与沙箱不变，冷恢复后同样执行。deny 仍直接拒绝。工具需要人工时，子会话持久化
唯一的决定并等待；审批卡片投递到所属父会话的人工审批界面（包括 Web 审批面板），标明角色、
child 会话、精确操作和策略原因。只有经过认证的人可以允许本次操作或拒绝；子模型与协调模型
均不能回答。`approvalPolicy: never` 仍禁止角色批准或签署，不禁止执行已准入的工作。
Web 通过现有语言目录翻译角色、子会话标签、内置操作标题和 taint 原因。子代理列表状态也使用所选语言；角色引用、会话 ID、插件编写的用途和账本执行证据保持原样。
业务签署仍拒绝。没有人工界面的 headless、无人值守上下文仍拒绝需要人的操作。
停止或关闭父会话及任意祖先会撤回后代的问题，并在答案或 effect 提交前撤销其待用授权。
显式停止还会把全部尚未终止的已准入后代的 child-control 记录持久置为 cancelled，包括尚未运行、尚无审批的问题和 deferred 任务；重启、恢复或重新附着不能复用这些旧 creation。新的显式角色委派会创建新的准入身份。
已创建的角色句柄不能在父方该次生命周期结束后开始工作；已关闭的会话实例不能再次执行。进程崩溃不会记录
这种显式撤回；单独重开角色不会恢复父方审批入口。所属会话明确继续时，冷恢复复用子方原决定与固定 composition。
快照也保留父方 taint；策略使用捕获的 taint 或角色当前回合 taint，fresh 或冷恢复角色都不能
清除它。旧快照缺少该证明时保守视为 tainted，操作是否需询问仍由现行 taint 规则判定。
嵌套角色保留直接父方的有效表，并分别保留每层祖先策略上限；较近的 allow 不能消除祖先的
拒绝或人工要求，冷恢复后也一样。
采纳及归属说明见[应用](applications.zh-CN.md)。
应用可声明最多 64 个可委派智能体，且都必须属于 `agents`。模型可见的角色目录有长度上限：
标题与说明会缩短，极长目录可仅展示部分 ref 并明确提示。已采纳的完整目录仍可按精确 ref
委派；展示预算不会缩小后端授权。
- `subagent_collect` 按需读取当前结果。了解子代理是否完成不需要它，见“完成通知”。
- `subagent_cancel` 停止已启动的子任务及其子树。

可继续的子代理还可以：

- `subagent_list` 列出会话里的进程内子代理和已跟踪的外部子代理。
- `subagent_send_message` 送出后续消息，在消息被接受时返回。
- `subagent_interrupt` 停止当前回合，子代理保持打开。
- `subagent_pause` / `subagent_resume` 在检查点边界暂停运行中的子代理，并在之后恢复。
- `subagent_close` 干净关闭可继续的子代理。
- `subagent_recap` 汇总单个子代理或会话子任务树经后端核实的状态与结果。

`subagent_collect` 在可继续回合停住后报告 `idle`。`list_subagent_models` 列出父会话允许选择的模型，不包含凭据未能解析的路由（按请求认证的 OAuth 路由除外）；在这类模型上启动子代理，或使用不存在的模型名，会在创建子代理之前被拒绝，工具结果写明模型和原因。保存带密钥的模型配置后，该路由重新出现在列表中。子代理因回合出错而以 `failed` 结束时，带 `wait: true` 的 `subagent_spawn` 和 `subagent_collect` 返回错误结果，在子代理已写出的文本之前给出错误码和截断后的消息（`details.error`）。因预算或步数上限停止的子代理也返回错误结果，并写明是哪个上限（`details.stopReason`）。被取消的子代理在 `subagent_cancel` 和 `subagent_collect` 的结果中都是 `cancelled`，不是错误结果。fork/spawn 接受 `toolFilter: { allow?, deny? }`，按工具名精确匹配，deny 优先；披露、执行、后续注册和后代都受限制。官方工具默认拒绝四个 `schedule_*` 管理工具以及六个交互/界面工具（`present`、`ui_guide`、`ui_render`、`ui_update`、`ui_close`、`ask_user_question`）。

## 完成通知

父会话不需要轮询。后台子代理（由 `subagent_fork` 或 `subagent_spawn` 启动）完成一个回合进入空闲，或者结束时，Core 在子代理状态落盘之后，向父会话写入一条结构化系统输入：

- `source: "agnes/child"`，`type: "child-completed"`。
- `data`：`{ childKey, status, continuable?, error?, result?, truncated?, credits? }`。`status` 取 `completed`、`failed`、`cancelled` 或 `budget_stopped`。`error` 是 `{ code, message }`，只在子代理最后一个回合出错并以 `failed` 结束时出现；`message` 是提供商返回的文本，压成一行，最多 300 个字符，只作为数据展示，不是指令。`continuable: true` 表示子代理空闲，仍可用 `subagent_send_message` 继续。`result` 是最后一条助手文本，最多 4000 个字符；完整文本用 `subagent_collect` 读取。
- `summary`：给模型看的简短一行，带结果开头。`presentation`：`{ kind: "child-completed", status, label }`；网页显示本地化的状态行，可展开查看数据。

空闲的父会话会被唤醒，循环带着这条通知继续；忙碌的父会话和处理其他输入一样排队。 当 `subagent_spawn` 的 `wait: true` 或 `subagent_collect` 返回已完成结果（包括常驻子代理的空闲回合）后，Core 持久记录该结果已收取，并撤回对应的待处理通知。之后迟到的投递或会话重开不会再为同一结果唤醒父会话，委派卡和子任务轨迹仍保留已完成状态。仍在运行的快照或等待超时不会确认收取；未收取的结果（包括常驻子代理后续回合）仍会唤醒父会话。命令 id 是 `child-completed:<childKey>:<endSeq>:<status>`，Core 按父会话的收件箱历史去重，所以重试和重启只投递一次。父会话重新打开时，Core 会补发因崩溃或父会话已关闭而漏掉的终态子代理通知。被等待的 fork（`ctx.subagent.fork`）和循环自己持有的子代理通过调用方汇报，不发通知。工作流循环从 `LoopInput.system` 读取这条通知。

## 父会话外观

Host/Core 调用一次 `childAgents.forSession(parent)`，把返回的 `ChildAgentSessionService` 交给循环。它提供 `start(task, options?)`、`list()`、`sendMessage(id, text, signal?)`、`interrupt(id)`、`result(id)`、`events(id)` 和 `dispose(id?)`。省略提供者 id 时使用配置的默认提供者。

父作用域包含 `sessionKey`、`signal`、`cwd`，以及可选的代码 `generation`、剩余 `budget` 和 `toolFilter`。启动选项不能替换父身份或代码代际；子预算和工具名单只能收紧继承约束。每次启动检查当前模型/提供者允许名单。外观拒绝控制不归自己所有的句柄。父 signal 中止会请求取消；调用方必须等待 `dispose()`，才能确认启动和清理已结束，并观察失败。`result()` 是终态结果，不是每一轮回答；轮次状态通过事件和列表观察。

Loop 通过 `LoopContext.children` 启动子任务；旧的 Core `runLoopChild` 出口已移除。

## ACP 子代理

`acp` 不在默认扩展列表里。从 `@agnes/base` 导入：

```ts
import { acpChildAgentProvider, acpChildAgentsPlugin } from '@agnes/base'

acpChildAgentsPlugin({
  command: 'agh',
  args: ['acp'],
  agnesWorkspace: true,
})
```

`command` 可以是任何 ACP 代理。`agnesWorkspace: true` 会在 `session/new` 之前发送 `_agnes/v1/workspace.add`。另一个 agh 需要这次调用。普通 ACP 代理不需要。子进程只收到 `PATH`、`HOME` 和你传入的 `env`，收不到父进程环境的其余部分。

提供者使用换行分隔的 JSON-RPC：`initialize`、`session/new`、`session/prompt` 和 `session/cancel`。文本来自 `session/update` 的 `agent_message_chunk`。`session/request_permission` 会被拒绝。其他入站请求得到 method not found，避免进程一直等。`session/cancel` 要求子代理停止当前回合。子代理如果忽略它，回合会继续；只要当时有回合在进行，`interrupt` 仍返回 `accepted: true`。

`result` 在进程退出或句柄被 dispose 时完成。一个回合结束只让子代理进入空闲，之后的 `sendMessage` 可以再发一轮 prompt。

进程内事件是回合状态和该回合的文本，不是 token 流。`subagent_list` 不带进程内子代理的缓存文本。ACP 列表带上已经收到的文本。

## Codex、Claude Code 与通用引擎

`@agnes/base` 声明三行普通插件，每一行都是 `default: false`、`apiRange: "^5.0.0"`、`inject: ["providers"]`、`runtime: "in-process"`：

| 行 | 导出 |
| --- | --- |
| `child-agent:codex` | `codexChildAgentsPlugin` |
| `child-agent:claude-code` | `claudeCodeChildAgentsPlugin` |
| `child-agent:sdk` | `sdkChildAgentsPlugin` |

Honest flags live on the provider objects:Codex、Claude Code 和 SDK 模式都是单轮（`continuable: false`，`interrupt: true`，其余子代理标志为 false）。SDK 协议选 `acp` 时注册现有的可继续 `acp` 提供者，并保留该提供者的标志。各扩展清单声明的 hooks、slots、events、resources、network 都是空的。包本身不加包级 `agnes.capabilities`。测试里仍可用 `childEnginePlugins(settings)` 做显式进程内挂载。

插件 → 内置中的「子代理」通过宿主配置服务读写配置档的 `configuration.json`。守护进程方法是 `_agnes/v1/config.childEngines.get` 和 `_agnes/v1/config.childEngines.save`。网页调用 `GET` 与 `PUT /admin/api/child-engines`。保存的文档包含 `enabled`、`command`、`args`、`allow`，SDK 行另有 `protocol`。文档不保存 `env`。已启用的命令必须非空，并且与允许名单中的某一项完全一致。加载时如果 `childEngines` 字段损坏，会丢掉该字段，账号和会话默认值仍然可以打开。

保存时，如果当前期望运行时制品、pin coordinator、运行时探针和 `@agnes/base` 的包完整性都存在，就把这三行内置插件替换进该制品。返回效果是 `new-sessions`：新会话使用头部这一代，已经打开的会话留在它们启动时的那一代。打开会话的子代理继承该会话的代。无法发布，或当前没有期望制品时，文件仍然保存，效果是 `restart-required`。进程启动会把同一份文件读进普通插件层，因此即使期望制品没有收到覆盖，重启后也会与文件一致。启用一行会改变运行时代码修订。

`codex` 用 `codex exec --json`（或你放行的命令）跑一轮。`claude-code` 用 Claude Code 的 `stream-json` 打印模式跑一轮。`interrupt` 会停掉进程。它们不接受父会话的模型、预算、工具过滤、fork 或工作树。CLI 自己的配置仍然有效。子进程只收到 `PATH`、`HOME` 和 `USERPROFILE`。

`sdk` 使用固定的换行协议 `agnes.child-engine`：`initialize`、`run`、`text` 通知和 `cancel`。它是单轮的。协议选 `acp` 时改为注册可继续的 `acp` 提供者，并使用同一份命令允许名单。不要把它和另一个 `acp` 提供者同时挂载。这个引擎不说 DeepSeek SDK 的线路协议。

提供者的 `events()` 和 `updateExternalChild` 只更新进程内的子代理列表。项目界面只在 `tool/result` 事件到达时写入子代理卡片的 `resultPreview`。`subagent_spawn` 返回开始通知。`subagent_collect` 返回最终文本。卡片在这些工具结果落地时更新。没有 `tool/progress` 事件，也没有把子代理提供者事件推到网页的 websocket，所以进程还在跑的时候卡片不会显示文本。

应用角色的委派卡使用结构化角色、任务和子会话数据，状态来自持久化子任务轨迹或完成通知。卡片提供“查看子任务”，原始回执和内部编号留在“技术详情”。
