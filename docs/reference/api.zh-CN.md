# API 与 Schema 参考

[English](api.md) | 简体中文

[文档导航](../README.zh-CN.md) · [插件边界](../develop/plugins.zh-CN.md)
[App Server v1](app-server.zh-CN.md) · JSONL、生成的 Schema、认证和错误 envelope。
[协议分层](protocol-tiers.zh-CN.md) · 哪些方法属于稳定的客户端契约，哪些属于可演进的管理契约。

为自己的应用接入 AGH 时，先选择与你的运行环境对应的入口，再查方法和 Schema。这里只列可追溯的接口合同；开发第一个插件可以先看[教程](../develop/plugins.zh-CN.md)。

API 随源码演进，`@agnes/*` 目前通过仓库 workspace 解析。使用与源码版本匹配的接口和示例。

校验错误通过 `data.code`、`data.key` 和 `data.path` 定位拒绝的字段。
Union 诊断使用兼容分支的字段错误，或所有兼容分支共有的约束；字面量判别字段不匹配的分支
不能提供其他形状的字段提示。形状仍有歧义时保留 `ENUM`。缺失字段报告父路径和缺失键。
这些诊断细化错误位置，不改变载荷是否通过校验，描述也不会回显拒绝值。

## 选择正确入口

| 使用方 | 入口 | 典型操作 |
| --- | --- | --- |
| Node 客户端 | `@agnes/sdk` 的 Node 条件出口 | createClient、session、config、packages、resources、skills、mcp |
| 浏览器宿主 | `@agnes/sdk/browser` | 会话与浏览器允许的协议，未提供 Node 管理能力 |
| 浏览器插件 | 宿主传入的 ClientContext | slots、session、theme、locale、commands、agnes.services |
| 后端 Cordis 插件行 | `@agnes/plugin-runtime` / Cordis Context | Config、inject/provide、effect，以及 `tools`/`hooks`/`projections`/`services`/`slots`/`resources`/`eventLog`/`providers`/`profileRuntime`/`sessionWork`/`self` facet（含仅声明的 `sideCall`） |
| 插件 context facet | `@agnes/extension-api` 的 `PluginContextFacets` | 工具、hooks（17 类全部）、投影、服务、槽位、资源、账本事件（`eventLog`）、providers、`profileRuntime`、`sessionWork`、插件自身身份（`self`）与仅声明的 `sideCall` |

清单行的 `inject` 还可请求宿主提供的 Cordis 服务，例如注册技能的 `skills` 和订阅循环事件的 `loopEvents`。请分别声明实际使用的服务。`PluginContextFacets` 列出的是通用上下文接口，其他服务还取决于宿主装配。

SDK 的现行 Node 出口：[index.node.ts](../../packages/sdk/src/index.node.ts)；浏览器出口：[index.browser.ts](../../packages/sdk/src/index.browser.ts)。应用只能使用各包 exports 暴露的入口；源码深链接用于解释，不是鼓励消费者深导入。

## SDK 调用顺序

已经获得可信连接配置的 Node 客户端可按以下顺序操作。下例接收部署层提供的 `options`；连接地址与认证方式由该部署确定：

```ts
import { createClient, type CreateClientOptions } from '@agnes/sdk'

async function listSessions(options: CreateClientOptions) {
  const client = createClient(options)
  try {
    await client.initialize()
    return await client.session.list({})
  } finally {
    await client.close()
  }
}
```

新会话为 `client.session.new({ cwd, preset?, sessionKey? })`，恢复用 `client.session.load(id, { cwd? })`；执行是 `session.prompt(text)`，取消是 `session.cancel()`。`session.prompt(input, { creditLimit?, maxSteps?, timeLimitMs? })` 可调低这一轮的额度上限和模型步数上限，并设置服务端跟踪的截止时间，服务端可在到期时中断执行；每一项都需要服务端声明对应能力，否则被拒绝（见[应用服务器](app-server.zh-CN.md)）。业务使用前按当前服务端要求登记工作区、处理权限请求。关闭 client 是连接清理，不等价于取消后台任务。

同一 SDK `Session` 上的其他视图需要使用事件订阅时，可调用 `await session.joinEventStream()`。该方法无参数，返回 `Promise<void>`。它复用已生效的订阅，或与待完成的附加调用共享成功或失败结果。如果两者都没有，它使用默认过滤器及 journal 中保存的游标（如有）发起附加。如果 `events(options)` 在 SDK 确定起始位置时开始迭代，可以由它指定首订的游标和过滤器。需要选择游标或过滤器的调用方仍使用 `attach(options)` 或 `events(options)`。

加入订阅沿用常规附加 RPC 和授权检查，不会创建事件迭代器或提交写命令。结束迭代器或移除通知监听器后，其他视图仍可使用共享订阅。兼容旧 SDK 时，先检查 `joinEventStream` 方法是否存在。如果方法存在但调用被拒绝，应处理该错误，避免回退到 `attach()`。等待同一次附加的调用方共享该请求的拒绝、超时或过载错误。

如果 SDK 已观察到更新的会话代次，发送前会以 `GENERATION_STALE` 拒绝携带较早代次游标的附加请求。较早代次的附加回复会在更新订阅状态前以 SDK 错误类型 `protocol-violation` 拒绝。与回复属于同一代次的回放可以先于回复到达，附加仍可完成。

从 UI 投影的 `pendingInputs` 读取待执行消息；投递时带了 `commandId` 的消息会附带该值。`session.removeQueued(itemId, { commandId? })` 通过 `_agnes/v1/submit` 的 `removeQueued` 类型删除一条待执行消息，返回已提交的事件序号；`session.sendNow(itemId, { commandId? })` 停止当前轮并优先执行该条排队消息。两者都校验会话所有权；消息已开始执行或已不存在时返回 `QUEUED_INPUT_GONE`。删除保留其他消息，不会启动或停止执行。结果未知时，重试应复用同一个 command ID。

传输支持 Node 的 unix/stdio/ws 等入口，生产连接的认证、命名管道进程身份、TLS/Origin 由部署合同决定。建议用户先从 CLI/Web 入口走自动发现；嵌入者不能跳过握手和服务端身份校验。可运行的连接与包管理示例见[文档 smoke](../../tools/public-docs/smoke.mjs)，其凭据与模型由本地夹具产生。另有[共享本地验收](../../tools/acceptance/shared-local-delivery.e2e.test.ts)覆盖分发迁移等流程。复现步骤与检查范围见[验证记录](../maintainers/verification.zh-CN.md)。

进程内 Core/Host 会话还提供只读的 `isRunning`，表示当前正在执行 run、step 或 resume；只有等待恢复的持久轮次不算运行。daemon 据此拒绝移除有活动会话的工作区。

## 协议方法分组

`client.session.open(id, { cwd?, signal?, onPermissionRequest?, onProgress? })` 执行会话准入，不重放 ACP 历史。当 `initialize.agentCapabilities._meta["ai.agnes.harness"].sessionOpen` 为 `true` 时，SDK 使用 `_agnes/v1/session.open`（`sessionId`、可选工作区提示 `cwd`、唯一 `requestId`）；旧 daemon 使用 `session/load`。准入拒绝不会触发回退。工作区、所有权、插件恢复和完整历史校验与 `session/load` 相同；普通 ACP load 仍完整重放转录。SDK 恢复记住该 handle 的打开方式。

ACP 回放根据历史 `turn/start` 的序号推导 `_meta["ai.agnes.harness"].promptTurnId`，跨回放分页保留正确的轮次归属。每次 load 独立重建元数据，与实时 feed 隔离；后续实时更新仍归属于实时轮次。

Web 创建 SDK 连接时设置 `sessionRestoreHistory: 'none'`，使保留了工作区提示的新建、分叉或直接附加句柄在 worker 回收后也只做准入恢复。其他 SDK 客户端默认 `'full'`；显式 `session.load` 仍为该句柄保留完整重放，即使连接的恢复默认值不同。

`client.session.fork(parentId, at, { cwd? })` 可为子句柄保留父会话已知的工作区提示。Web 的 turn 和侧栏分叉都会传递它。该提示仅留在客户端；后端从父绑定派生子会话权限，恢复时仍会重新核对提示。`session.fork(parentId, at, { additionalDirectories })`（线上是 `_agnes/v1/session.fork` 和 `fork` 提交的负载）让子会话拥有父会话的额外目录再加上所列目录，父会话不变。daemon 对合并后的列表按 `session/new` 的规则准入（绝对路径、已登记、不受保护、合计最多 8 个，超出则拒绝而不截断）。SDK 只在 `initialize.agentCapabilities._meta["ai.agnes.harness"].forkAdditionalDirectories: true` 时才发送，否则抛出 `unsupported`，也不会 fork。

`client.session.btw(sessionId, question)` 基于当前对话回答一个旁问（1 至 4000 字符），不进 transcript：账本里只多一条 `side-call` 的费用行，模型不能调用工具；回合进行中只看到该回合之前已完成的部分。同一会话同时只能有一个旁问（`SESSION_BUSY`）；单次请求或树预算不足是 `SEMANTIC_REJECTED`（`reason: 'BUDGET'`），60 秒超时是 `REQUEST_TIMEOUT`。模型一旦被调用，超时或失败也会写入 `side-call` 费用行（标记为中断）。

使用 ACP 时，先检查 `initialize` 返回的 `agentCapabilities._meta["ai.agnes.harness"].sessionBtw`。值为 `true` 时，可通过 `_agnes/session/btw` 发送 `{ sessionId, question }`，接收 `{ text, model, credits? }`。该请求和 SDK 共用会话归属校验、并发限制与预算。服务端不支持旁问时，请停用入口，避免把问题发到主对话。

`_agnes/v1/session.voice.transcribe`（`sessionId`、`audio`，可选 `language`）把一段录音转成文字，`_agnes/v1/session.voice.speak`（`sessionId`、`text`，可选 `voice` 和 `speed`）返回 base64 的 `audio/mpeg`。两者都只对会话所有者开放，使用语音设置所选的语音账户；`language`、`voice` 和 `speed` 缺省时取已保存的设置。`_agnes/v1/voice.status` 不需要会话，返回 `transcribe` 和 `speech` 两项功能的状态（`available`、`unconfigured`、`no-model`、`credential-missing` 或 `ambiguous`）、所选的 `account`、没有可用账户时的 `reason`，以及已保存的 `settings`；`voice.settings.get` 和 `voice.settings.save` 读写这些设置，只接受本地所有者。见[和智能体说话](../guide/voice.zh-CN.md#费用与限制)。

- **输入限制**：`audio` 是 base64 的 PCM WAV，16 kHz 单声道 16 位，长度 64 至 900,000 个 base64 字符；`text` 为 1 至 120 个 UTF-16 码元（表情符号计为 2）。超出这些 schema 边界的值是普通的 `INVALID_PARAMS`，带 `code`、`key` 和 `path`，没有 `reason`。通过 schema 之后，host 会把格式不对的 WAV 拒绝为 `INVALID_PARAMS`（`reason: 'VOICE_AUDIO_FORMAT'`），把超过 20 秒（容差半秒）的录音拒绝为 `INVALID_PARAMS`（`reason: 'VOICE_TOO_LARGE'`）。
- **错误**：没有可用账户是 `SEMANTIC_REJECTED`（`reason: 'VOICE_UNAVAILABLE'`，并带说明原因的 `state`）。服务商拒绝或失败是 `SEMANTIC_REJECTED`（`reason: 'VOICE_PROVIDER'`，附 `code`、`retryable`，已知时还有 `retryAfterMs`）。单次请求或树预算不足是 `SEMANTIC_REJECTED`（`reason: 'BUDGET'`）。30 秒期限是 `REQUEST_TIMEOUT`。
- **频率**：每个会话同时只能有一次识别和两次朗读在进行（`SESSION_BUSY`，`reason` 为 `'voice.transcribe'` 或 `'voice.speak'`），一分钟内受理的调用超过 30 次是 `OVERLOADED`（`reason: 'VOICE_RATE'`，附 `retryAfterMs`）。
- **费用**：到达服务商的调用会写入一条 `side-call` 费用行，标签为 `voice.transcribe`（音频秒数，向上取整）或 `voice.speak`（文字的 UTF-8 字节数）；在此之前被拒绝的调用不写任何行。会话里还没有回合时，调用不做树预算预留。

准入后读取有界的 `projectUIOpening`，从该 opening 的 generation 和排他 `upto` cut 订阅；open 响应不是投影游标。权限处理器必须在打开前注册。中止 SDK 调用会发送带相同请求 ID 的 `session.loadingCancel`，只释放该连接上的本次等待，不停止运行中的 turn。省略 ID 保留旧的连接/会话级加载取消行为。历史预览和本地草稿都不能授权发送或回答审批。

| 方法族 | 作用 |
| --- | --- |
| `initialize`、`session/new`、`session/load`、`session/prompt`、`session/cancel` | 握手与基础会话 |
| `session/update`、`session/request_permission` | 服务端通知与审批请求 |
| `_agnes/v1/session.*` | 附加、列表、分叉、投影、模型/预设、控制等扩展 |
| `_agnes/v1/submit`、`_agnes/v1/submit.ack` | 持久命令，包括指引、follow-up 和排队消息修改；重试复用 commandId |
| `_agnes/v1/config.*` | 配置摘要、测试、保存、账号；敏感输入不可当普通日志 |
| `_agnes/v1/packages.*` | 包检查、安装、治理、更新与操作查询 |
| resource/skill/MCP 管理方法 | 独立控制面权限和 revision 检查，见资源 method table |
| `_agnes/v1/clientModules.*` | 名册与受限 client relay；不是任意 browser RPC |
| `_agnes/v1/extension.call` | 受授权的扩展服务调用 |

具体方法拼写、方向、params/result、管理权限以[method table](../../packages/protocol/src/methods.ts)、[包管理表](../../packages/protocol/src/package-admin.ts)、[资源管理表](../../packages/protocol/src/resource-control.ts)为准。字段不要从本表简写推导。

`_agnes/v1/session.runtime`（SDK `client.session.runtime(id)`）说明会话实际运行在什么上面：代码代次（以及是否有更新的代次）、组合、Loop、每类 provider 的当前选择及其 `pending` 变更、seam 绑定、资源版本（Skills、MCP 服务器、模型路由指纹）、生效的审批模式、工具策略与沙箱，以及需要重启的输入。`pending.effect` 为 `new-sessions` 表示之后新开的会话生效，`restart-required` 表示需要重启 daemon。管理端 `plugins.generations` 的代次列表也会列出每个代次所绑定的会话。

读取完整工具记录时，使用 `_agnes/v1/session.readToolDetail` 按需读取工具调用及其匹配的结果。传入 `sessionId`，并把工具节点的 `seq` 作为 `callSeq`；有 `resultSeq` 时一并传入。可选的 `offset` 和 `maxBytes` 按 UTF-8 字节分页，单次响应最多 262,144 字节。响应包含 base64 编码的 `data`、`totalBytes` 和 `nextOffset`（最后一块为 `null`）。先解码并拼接各块，再解析 `{call, result?}` JSON。daemon 读取事件前会校验会话访问权限。RPC 和 SDK 的 `Session.readToolDetail(callSeq, resultSeq?)` 都将完整序列化记录限制在 64 MiB；分页不能读取更大的记录。超限时 RPC 返回 `INVALID_PARAMS`，原因是 `detail-too-large`。常规 UI 投影仍使用长度受限的预览，工具节点新增可选 `resultSeq`。

读取会话交付物时，使用 `_agnes/v1/session.deliverables` 获取交付物视图所需的来源，而不必拉取完整 UI 投影：即已有结果的 `present`、`generate_image` 和 `generate_video` 工具调用。传入 `sessionId`、不含边界的 `afterSeq`（默认 0）和 `limit`（1–200，默认 100）。每一项包含 `callSeq`、`resultSeq`、`toolUseId`、序号范围包含该调用的投影回合 `turnId`（有时才返回），以及 `structured`，即结果中按原样记录的结构化数据（结果没有时省略）；请像校验 `readToolDetail` 的结果一样校验它。调用与结果的配对方式与 UI 投影在会话主 lane 上配对工具节点完全一致，包括续写回合和分叉继承的回合；daemon 只读取工具行和回合行来查找它们。各项按 `resultSeq` 升序排列，`upto` 是本页覆盖到的账本序号。 被截断的页在结果边界停止，配对、结果替换和回合归属均截至该页的 `upto`；同一调用在后页出现新结果时会再次返回。重复结果也计入单页读取预算，因此一页可能少于 `limit` 项。单页最多 `limit` 项、JSON 不超过 262,144 字节；还有剩余时返回 `nextAfterSeq`（等于 `upto`），作为下一页的起点。要获取之后的新结果，把上一页的 `upto` 作为 `afterSeq` 传入：结果被替换的调用会带着新结果再次返回，因此请按 `callSeq` 保存各项。daemon 读取前会校验会话所有者。`afterSeq` 超过会话最后序号时返回 `INVALID_PARAMS`，原因是 `after-seq-out-of-range`；单项超过一页时原因是 `deliverable-too-large`，这类结果请改用 `readToolDetail` 读取。SDK 方法是 `Session.deliverables({ afterSeq?, limit? })`。

读取会话导航卡片时，使用 `_agnes/v1/session.navigationCards` 按页获取不含边界的 `afterSeq`（默认 0）之后记录的只读内联导航卡片（内置 `detail-card` 或已声明的只读自定义 Intelligent UI 组件），单页最多 `limit`（1–100，默认 100）项。每项包含 `seq`、`completedSeq`、`turnId`、`packageId`、`source`（`tool` 或 `wake`）、`surface` 和 `navigation`（`label`、`pageId`、可选 `selection`），按序号升序返回，并附带 `upto` 以及仍有剩余时的 `nextAfterSeq`。

写操作通常通过 clientId/commandId、expected revision/integrity 返回持久化 operation receipt，再查询最终状态。不要收到 receipt 就记录效果成功；不要未知结果后换 commandId 重做外部效果。

## 所有者 Web 输入计数

`_agnes/v1/managedInput.count` 是所有者本地 Web 页面专用的私有管理请求。daemon 仅在已验证所有者身份且注册了计数处理器的本地 Web 连接上，通过 `initialize` 声明 `agentCapabilities._meta['ai.agnes.harness'].managedInputCount === true`。调用方使用当前连接的能力，由页面的私有调用入口发起请求。如果该连接初始化时没有声明能力，兼容路径每次读取计数时只调用一次普通的 `_agnes/v1/managedInput.list`。计数请求被拒绝、超时或结果不合法时，读取失败。明细页使用 `managedInput.list`。

请求接受 `{}`，响应固定为 `{ count }`，值为 0 到 512 的整数。daemon 先取前 256 条待处理输入，再逐项检查会话归属。停放回执按原顺序保留前 256 条，也包括列表中 `sessionId` 映射为 `null` 的回执。两种读取使用相同的授权、列表构造和完整列表校验。计数为该列表的 `inputs.length + parkedReceipts.length`。daemon 到 Web 的计数响应只传总数。daemon 通过现有请求从 Worker 读取停放回执。

## Skills 写接口

Node SDK 与服务端提供以下管理接口；调用者必须持有对应控制面权限。

| Node SDK / RPC | 输入与结果 |
| --- | --- |
| `client.skills.remove` / `_agnes/v1/skills.remove` | profile、clientId、commandId、resourceId、expectedRevision；返回 ResourceOperationReceipt |
| `client.skills.prioritySet` / `_agnes/v1/skills.priority.set` | 同上，加 expectedPriority 与 priority（50–500 整数或 null）；返回 ResourceOperationReceipt |

两项均要求 admin authority 和 `resources.skills.write`。`remove` 只接受可删除的 workspace/user 来源；`prioritySet` 拒绝 runtime 来源。Web BFF 分别映射为 `/admin/resources/api/skills/remove` 和 `/admin/resources/api/skills/priority`；这不增加浏览器 SDK 的直接资源管理权限。shell/TUI 也没有同名新增命令。

通过 `client.resources.operation.get({ profile, operationId })` 等待 succeeded/failed，记录错误并检查 actual；删除受理后不能取消。优先级保存不改变信任/启用；删除的目录范围、永久标记和同名接替见[Skills 指南](../guide/skills.zh-CN.md)。权威来源：[Schema](../../packages/protocol/schema/resource-control.json)、[方法/权限表](../../packages/resource-control-contracts/src/resource-control.ts)、[Node facade](../../packages/sdk/src/resource-control.node.ts)。

## Schema 导航

| 合同 | 手写源 |
| --- | --- |
| 核心协议/会话 | [agnes-v1](../../packages/protocol/schema/agnes-v1.json)、[session-v1](../../packages/protocol/schema/session-v1.json) |
| Profile/预设/模型 | [profile](../../packages/protocol/schema/profile.json)、[preset](../../packages/protocol/schema/preset.json)、[model](../../packages/protocol/schema/model.json) |
| 工具/扩展/hook | [tooldef](../../packages/protocol/schema/tooldef.json)、[extension-manifest](../../packages/protocol/schema/extension-manifest.json)、[hooks](../../packages/protocol/schema/hooks.json) |
| 扩展服务/投影 | [extension-service](../../packages/protocol/schema/extension-service.json)、[projection](../../packages/protocol/schema/projection.json) |
| 包/资源控制 | [package-admin](../../packages/protocol/schema/package-admin.json)、[resource-control](../../packages/protocol/schema/resource-control.json)、[lockfile](../../packages/protocol/schema/lockfile.json) |
| 身份/部署/Surface | [authz](../../packages/protocol/schema/authz.json)、[deploy-manifest](../../packages/protocol/schema/deploy-manifest.json)、[surface](../../packages/protocol/schema/surface.json)、[navigation-card](../../packages/protocol/schema/navigation-card.json) |
| ACP 差异与来源 | [UPSTREAM](../../packages/protocol/schema/acp/UPSTREAM.md)、[DEVIATIONS](../../packages/protocol/schema/acp/DEVIATIONS.md) |

生成类型在[gen/ts](../../packages/protocol/gen/ts)。Schema 通过只证明形状，跨对象关联、授权、事务和实际执行仍由相应实现验证。

模型记录可选的 `inputLimits` 透传 pi-ai 的 `maxRequestBytes` 和 `images` 限制（`maxPerMessage`、`maxPerRequest`、`resize`）。`resize.maxBytes` 以 Base64 编码字节计，`jpegQuality` 以 1–100 计；未声明的限制仍受产品上限约束。图片支持仍由 `input` 是否包含 `image` 决定。

`_agnes/v1/apis.list` 的 `profile.models` 条目包含 `input` 和可选的 `inputLimits`，客户端按已解析的模型能力判断。旧服务端可能不返回这两个字段，客户端不能根据模型名称猜测图片支持。

`ToolContext.session.readImages` 是 Core 提供的可选能力，由内置 `read` 工具使用。输入为 `{ path, offset?, limit? }`，返回 `ToolResult`。`session-image://list` 分页列出当前会话、当前 lane 的原图；`session-image://<消息序号>/<图片序号>` 读取一张，逗号分隔的引用可整批读取。分页偏移和图片序号从 1 开始；列表默认每页 20 项，最多 100 项。读取不能指定其他会话或 lane、看到读取开始后的记录，也不能绕过模型和运行环境的图片限制；工具取消会取消读图。旧运行环境不提供此能力，`read` 会明确返回不可用。

`ToolContext.fs.read` 使用从零开始的字节偏移，最大字节数由底层读取执行。Host 旧的行窗口适配器仍从第一行开始，只有选择 `unit: 'bytes'` 才使用字节窗口；不支持有界读取的 provider 会拒绝该模式，而不是读取全文。`ToolContext.net.fetch` 合并调用取消、可选的调用方 signal 和受调用期限及剩余 writer lease 约束的期限。省略 timeout 时使用调用的默认期限；显式 timeout 不能延长调用或 lease。调用已到期时，在建立连接前拒绝。Fetch provider 必须让连接和响应体（包括已锁定的 reader）遵守传入 signal；默认 provider 已实现。调用结束时也会取消尚未读取的响应体。

默认 Host 文件系统对 canonical 名称授权，再通过不跟随链接的目录或文件句柄执行读、写、元数据查询、列举、创建和删除。允许的符号链接在授权前解析；授权后被替换为链接的路径组件会被拒绝，没有按路径重新打开的后备实现。本地操作需要当前版本的 `@agnes/system-node` 原生产物。POSIX 原生入口和远端适配器对含有未配对 Unicode 代理码元的路径返回 `EINVAL`，避免 UTF-8 编码改变文件名。POSIX 远端适配器要求 Python 3 支持相对描述符的文件操作，通过 transport 的 `exec` 端口执行，包括用 stdin 传输二进制写入，不再调用基于路径的 upload/download。自定义文件系统 provider 负责同样的边界。递归删除拒绝硬拒绝路径的祖先目录，即使会话具有完全文件权限。此边界覆盖文件工具；命令和 MCP 进程仍遵循各自的沙箱合同。

## 会话的授权

`client.approval.sessionGrants(sessionId)`（`_agnes/v1/approvalGrants.forSession`）向会话所有者列出让该会话的工具不再询问的全部授权，不需要给出工具、范围或策略版本：

```json
{ "grants": [
  { "grantId": "dec-41", "lifetime": "session", "toolId": "shell", "scope": "tool:shell:execute", "createdAt": "2026-10-14T02:11:09.000Z", "issuer": { "id": "local", "org": "local", "role": "user", "deptPath": [], "attrs": {} } },
  { "grantId": "grant-9f2c", "lifetime": "always", "toolId": "write", "scope": "tool:write:execute", "policyVersion": "v1", "createdAt": "2026-10-12T08:00:00.000Z", "issuer": { "id": "local", "org": "local", "role": "user", "deptPath": [], "attrs": {} } }
] }
```

`session` 是仍然有效的「本会话允许」；`always` 属于该会话的操作者及其策略，对这个操作者的其他会话同样生效。`client.approval.revokeSessionGrant(sessionId, grantId)`（`_agnes/v1/approvalGrants.revokeForSession`）按列表里的 id 撤销任一种授权，返回带 `revokedAt` 的授权；不在列表里的 id 以 `APPROVAL_REJECTED` 拒绝。撤销是持久的，会话授权在会话重新打开后也不会恢复；它对之后的调用生效，工具会再次询问。已经掌握工具、范围和策略版本的调用方仍可使用完整绑定的 `approvalGrants.list` 与 `approvalGrants.revoke`。

## 会话列表分页

当 `session.list` 返回 `next` 时，将其原样作为 `cursor` 传入即可获取下一页。无论是否指定 `sidebar`，这两个字段的长度上限都是 4096 个字符。

只有当 `initialize` 返回 `agentCapabilities._meta['ai.agnes.harness'].sessionExactLookup === true` 时，才可用 `q.exactSessionId` 查询已知的会话 ID。若当前连接未协商此能力，SDK 的 `client.session.list()` 会在本地拒绝精确查询并抛出 `Unsupported`。守护进程按 UTF-16 码元校验 ID 字符串的长度，允许 1 到 512 个码元。请省略 `sidebar`、`cursor`、`q.cwd`、`q.prefix` 和 `q.text`，即使值为空也不能传入。仍可指定 `limit`（1 到 500）和 `includePromptTitles`。服务器最多返回一条与该 ID 匹配且当前登录账号可见的会话，不返回 `next` 游标。查到会话不代表有权执行该会话。

使用 `q.archivedOnly: true` 只分页查询已归档会话。只有当前连接的 `initialize` 返回 `agentCapabilities._meta['ai.agnes.harness'].sessionArchivedList === true` 时才可发送。此字段可与 `q.cwd`、`q.prefix`、`q.text`、`cursor`、`limit` 和 `includePromptTitles` 一起使用。与 `sidebar` 或 `q.exactSessionId` 同时传入，或该字段取值有别于 `true`，均返回 `INVALID_PARAMS`。

默认 SQLite 守护进程在列表、归属和偏好共用同一个数据库时宣告此能力。守护进程先按归属和归档偏好筛选，再分页。读取期间如果归属或归档状态变化，服务器会复核本页并查找替补会话。只有查到下一条符合条件的会话时，服务器才会按本页最后一条返回的会话生成后续游标。发送时如果本页会话或后续游标已失效，服务器返回 `CAPABILITY_DENIED`。调用方可以重新请求同一页以读取当前列表。

当前连接省略该能力时，请在发出请求前选择普通分页。识别该字段但不支持归档分页的守护进程会返回 `SEMANTIC_REJECTED`，`data.code` 为 `SESSION_ARCHIVED_LIST_UNAVAILABLE`。收到拒绝后直接向调用方报告。

对于普通平铺分页，服务器在分页前和返回前都会核实会话是否属于当前登录账号。如果读取期间账号失去了某个会话的访问权，服务器会根据本页是否有后续游标处理。没有后续游标时，服务器移除该会话。有后续游标时，服务器按当前归属重读同一页一次。若重读时归属再次变化，或发送前发现结果中有会话失去归属，则返回 `CAPABILITY_DENIED`，响应中不含会话或游标。调用方可重新请求同一页。若归属存储失败或当前账号的活跃归属记录损坏，两种平铺分页即使对空页也会拒绝请求。

## 引用搜索中的工作区目录

`_agnes/v1/session.references.search` 接收 `{ sessionId, query }`，`_agnes/v1/session.references.searchCancelable` 还要求 `requestId`。只有在当前连接的 `initialize` 返回 `agentCapabilities._meta['ai.agnes.harness'].sessionReferenceFolders === true` 时，才可在文件浏览查询中发送 `includeFolders: true`。普通搜索请省略此字段。两个方法对该字段的其他值，或启用目录结果时使用的非文件浏览查询，均返回 `INVALID_PARAMS`。

两个方法仍返回引用候选的 `items` 和 `truncated`。服务器支持该能力且请求显式启用时，文件浏览响应还会带上 `folders: { paths, truncated }`。没有匹配目录时，`paths` 为空数组。`paths` 最多包含 40 条相对于当前工作区的非空路径，使用 `/` 分隔路径段。守护进程按 UTF-16 码元计量，每条路径最多 4096 个码元。`folders.truncated` 单独标记目录结果是否被截断。`folders` 中两个字段都必填，且只接受这两个字段。

共享会话 Worker 就绪并声明支持时，守护进程才会在初始化响应中声明此能力。连接初始化时如果 Worker 尚未就绪，或当前 Worker 版本较旧，响应可能省略此能力。只有在发送搜索前已知当前连接缺少该能力时，才分别调用搜索和 `_agnes/v1/session.workspace.browse`。

处理合并请求时，守护进程分别核验搜索和工作区浏览的会话归属，并在返回前再次核验。响应绑定到该请求获准使用的会话和 Worker。缺少对应协商的请求可能以 `SEMANTIC_REJECTED` 被拒绝，`data.code` 为 `SESSION_REFERENCE_FOLDERS_UNAVAILABLE`。Worker 换代后，请建立新连接并初始化，重新协商此能力。响应缺少 `folders` 应视为协议错误。所选调用发生拒绝、取消或连接失败时，直接向调用方报告。

要取消 `session.references.searchCancelable` 请求，向 `_agnes/v1/session.references.cancel` 发送 `{ sessionId, requestId }`。守护进程核验取消请求的会话归属，并在同一连接和会话中匹配搜索。每次搜索使用新的 `requestId`。显式取消先于搜索结果时，搜索立即返回 `SEMANTIC_REJECTED`，`data.code` 为 `SESSION_READ_CANCELLED`，无需等待 Worker 结束。普通搜索与设置 `includeFolders: true` 的搜索均适用。取消调用本身返回 `{}`，没有匹配的进行中搜索时也一样。迟到的取消保留先前的结果、拒绝或故障。

## 附加会话时协商工作区读取能力

如果连接初始化时尚未准入共享业务 Worker，默认守护进程与 SDK 可在首次符合条件的事件附加中补协商工作区读取能力。SDK 在普通 `_agnes/v1/session.attach` 请求中明确选择补协商。请求沿用原有的授权、游标和重放规则，无需等待 Worker 准入。整个过程使用原连接，无需第二次握手。

守护进程仅在连接使用本地凭据认证、连接不属于捆绑应用、运行环境采用默认持久化和执行身份解析，且初始化时尚未准入共享业务 Worker 的情况下，在 `initialize` 中声明 `agentCapabilities._meta['ai.agnes.harness'].workspaceReadOnAttach === true`。SDK 仅在使用本地认证且记录了同一连接实际 `initialize` 响应中的该标记时，才会在 `SessionAttachParams` 中发送 `workspaceReadOnAttach: true`。缺少标记、初始化时已协商工作区读取或读取取消能力，或使用自定义会话对象或受限权限会话时，SDK 均省略该字段。旧版 SDK 省略该字段，照常发起普通附加。

每个连接可以在符合条件的附加中选择一次补协商。成功的 `SessionAttachResult` 照常返回 `generation`、`lastSeq` 和 `resolvedProfileHash`。若请求未选择补协商、连接不符合条件或已有协商后的读取绑定、会话处于受限权限回合，或没有可授予的能力，守护进程会省略 `workspaceReadOnAttach`。未获授权但附加成功时，普通订阅仍可用，客户端可使用普通读取。符合条件的尝试即使未获授权，也可能用掉本次机会。

| 字段 | 工作区读取 | 取消方法 |
| --- | --- | --- |
| `workspaceListBatch` | `_agnes/v1/session.workspace.listBatch` | `session.workspace.list` |
| `workspaceReadIfChanged` | `_agnes/v1/session.workspace.readIfChanged` | `session.workspace.read` |
| `workspaceChangeSummary` | `_agnes/v1/session.workspace.changeSummary` | `session.workspace.changes` |

响应中的 `workspaceReadOnAttach` 为非空封闭对象，只包含表中已准入的 Worker 与当前会话绑定均支持的条目，每个条目必须同时支持相应的取消方法。所有返回的字段值均为 `true`。该对象拒绝 `null`、`{}`、额外字段和单独的取消方法列表。在该次附加中，每个获授的取消方法均使用 `_agnes/v1/session.read.cancel`，也适用于对应的普通目录列表、文件或变更读取。工作区浏览、UI 投影和其他取消方法均不在授权范围内。

守护进程在发送响应前立即同步复核会话归属、当前会话及其代次、事件流与订阅选项、已准入的 Worker 及其读取绑定，以及原连接。响应成功交给传输层后，授权才生效。授权仅适用于该会话的该次附加。替换或解除订阅、事件流溢出导致订阅丢失、会话换代或 Worker 更换都会使绑定失效。在这条冷连接上，后续会话使用普通读取。要给其他会话启用批读，或与替代 Worker 重新协商，需在 Worker 已准入后初始化新连接。

SDK 拒绝未经请求或非法的授权，且仅在选择补协商的 Session 对象及其附加仍有效时使用授权。SDK 保留原 `InitializeInfo`，附加授权也不会改变守护进程的 `apis.list` 输出。授权前已发出的读取沿用原请求和取消行为。重连后，SDK 使用新连接的 `initialize` 结果，符合条件时可在普通重新附加中选择补协商。进行中的读取和迟到的响应都不能把授权或结果带到替代附加中，SDK 也不会重发这些读取。

## 工作区目录批量列表契约

`_agnes/v1/session.workspace.listBatch` 一次列出同一会话中的多个目录。普通 `initialize` 协商时，如果已准入的共享会话 Worker 支持目录批次和 `session.workspace.list` 取消方法，守护进程会声明 `agentCapabilities._meta['ai.agnes.harness'].workspaceListBatch === true`。该绑定仍有效时，守护进程在此连接的 `apis.list` 中列出批量方法。守护进程沿用普通列表的会话归属检查，然后以 `SEMANTIC_REJECTED` 拒绝缺少对应协商的合法批量请求，`data.code` 为 `SESSION_WORKSPACE_LIST_BATCH_UNAVAILABLE`。发送前已知缺少该能力时，使用普通 `_agnes/v1/session.workspace.list`。当前附加获得 `workspaceListBatch` 授权时，也可在该次附加中使用批量列表。任一路径协商成功后，Web 工作台都可在当前有效的 SDK 附加中合并目录请求。

`SessionWorkspaceListBatchParams` 只接受 `{ sessionId, items }`，会话 ID 长度为 1–512 个字符，`items` 包含一至四项。每项只接受且必须提供 `{ path, requestId }`。`path` 是相对于工作区的规范路径，使用 `/` 分隔，最长 4096 个字符。根目录使用 `''`。绝对路径、盘符前缀、反斜杠、NUL，以及空路径段、`.` 或 `..` 路径段均无效。`requestId` 沿用 `SessionReadCancelParams` 的规则，长度为 1–128 个字符。路径和请求 ID 在批次内分别唯一。JSON-RPC 请求信封带有 `_meta['ai.agnes.harness'].readRequestId` 时，请求无效。向 `_agnes/v1/session.read.cancel` 发送该项的 `sessionId` 和 `requestId`，可单独取消该项。取消在响应发出前生效时，该项返回 `SESSION_READ_CANCELLED`。需要 Git 状态时，Worker 在整个批次中共用一次 Git 状态读取。

`SessionWorkspaceListBatchResult` 只接受 `{ items }`，包含一至四项。每项为 `{ index, result }` 或 `{ index, error }`。`result` 沿用 `SessionWorkspaceListResult`，`error` 为 `WORKSPACE_PATH_DENIED`、`WORKSPACE_PATH_INVALID`、`WORKSPACE_PATH_NOT_FOUND` 或 `SESSION_READ_CANCELLED`。两种结构互斥，均拒绝额外字段。`index` 为 0 至 3 的整数。

运行时分别核验路径和请求 ID 的唯一性，并沿用普通列表的会话和工作区访问规则。响应按请求顺序逐项返回，条数与请求相同，每项 `index` 等于从零开始的位置，每个成功结果的 `path` 与请求路径一致。运行时最多同时执行四个目录列表操作，每批响应序列化后的 UTF-8 大小上限为 4 MiB（4,194,304 字节）。会话绑定、Worker 绑定或批次的整体授权发生变化时，运行时拒绝整批。如果已协商的批次收到 `SESSION_WORKSPACE_LIST_BATCH_UNAVAILABLE`，SDK 会将该会话的批读标为不支持，工作台可发起普通目录列表请求。其他拒绝、取消和连接失败直接向调用方报告。

## 按版本读取工作区文件

`_agnes/v1/session.workspace.readIfChanged` 只接受 `{ sessionId, path, revision }`。会话 ID 和文件路径沿用 `_agnes/v1/session.workspace.read` 的限制。版本必须是恰好 64 个小写十六进制字符编码的 SHA-256 摘要。

成功响应有两种形式。文件匹配该强版本时，返回 `{ unchanged: true, path, revision }`，其中版本使用同一摘要格式。否则返回 `{ unchanged: false, file }`，其中 `file` 沿用现有的 `SessionWorkspaceReadResult` 结构和版本规则。两种形式均要求各自的全部字段，且拒绝额外字段。

条件读取与普通读取要求相同的会话归属和工作区访问权限。客户端需要在 `initialize` 中获得 `agentCapabilities._meta['ai.agnes.harness'].workspaceReadIfChanged === true`，或在当前附加授权中获得 `workspaceReadIfChanged: true`。通过初始化协商时，若 `sessionReadCancellation` 包含 `session.workspace.read`，即可取消。该方法的附加授权直接包含对应的取消能力。两种路径都使用下文所述的请求标识元数据和取消 RPC。

`Session.workspaceReadIfChanged(path, revision, { signal })` 返回 `SessionWorkspaceReadIfChangedResult`。若初始化与当前附加均未授予条件读取能力，SDK 将普通文件读取结果封装为 `{ unchanged: false, file }`。如果已协商的请求收到 `SESSION_WORKSPACE_READ_IF_CHANGED_UNAVAILABLE`，SDK 也会在原连接和原会话上读取一次完整文件。其他拒绝、超时、连接断开和非法结果直接向调用方报告。

只有在同一权限对象下，仍持有上次读取返回的同一工作区相对路径、完整文本和强版本时，才使用条件读取。空字符串也是完整文本。对于二进制文件、截断结果、弱版本或缺少本地完整副本的情况，请使用 `Session.workspaceRead(path)`。版本命中时，守护进程向客户端返回的响应省略文件正文。支持紧凑读取的 Worker 也会在发给守护进程的响应中省略正文，并跳过 UTF-8 解码。新旧 Worker 都会从磁盘完整读取文件并复核访问权限。

## 按版本读取会话作业

客户端在 `initialize` 中通过 `clientCapabilities._meta['ai.agnes.harness'].jobsReadIfChanged: true` 选择启用条件读取。如果连接已认证，且守护进程提供会话归属解析和作业服务，守护进程会返回 `agentCapabilities._meta['ai.agnes.harness'].jobsReadIfChanged: true`。连接上的协商和凭据仍有效时，守护进程会在 `apis.list` 中列出 `_agnes/v1/session.jobs.readIfChanged`。直接调用同样需要协商。读取仍要求会话归属和作业服务准入。守护进程还会检查受限权限回合，并在发出任一种成功响应前复核凭据、归属和受限权限回合。

请求只接受 `{ sessionId, jobId?, ifVersion? }`。两个 ID 沿用普通读取的 1–512 字符限制。`ifVersion` 和响应中的 `version` 都是由恰好 64 个小写十六进制字符组成的不透明值。版本覆盖会话、可选作业筛选条件和完整公开快照，包括顺序变化和长度不变的内容变化。省略版本或版本不匹配时，返回 `{ changed: true, version, snapshot }`，其中 `snapshot` 为完整的 `SessionJobsReadResult`。版本匹配时返回 `{ changed: false, version }`，原样返回请求的版本。两种响应均要求各自列出的全部字段，且拒绝额外字段。

每个获准的条件读取都会调用扩展的普通读取并校验完整快照，版本匹配时也是如此。`ifVersion` 留在守护进程内，只有版本匹配时发给客户端的响应才省略快照。此方法不增加服务端缓存、轮询频率承诺或作业控制能力。普通 `_agnes/v1/session.jobs.read` 和 `Session.jobsRead(jobId?)` 照常返回 `jobs`、`completions` 和可选的 `job`，响应不含版本字段。旧客户端继续使用普通读取。旧守护进程未声明能力时，新客户端可在发请求前选择普通读取。

只有在响应版本与请求版本相等，且仍持有同一连接、授权绑定、会话和作业筛选条件下的完整基线时，才使用 `changed: false`。遇到断连、撤权、绑定失效或读取失败时丢弃基线。下次已协商的读取若没有有效基线，则省略 `ifVersion`。条件请求发出后，遇到拒绝、超时、断连或无效响应时直接报告，不重发普通读取。

SDK 的 Node 和浏览器入口均提供可选的 `createSessionJobsPoller(session)`，用于反复读取。每个轮询器绑定一个会话句柄。`read(jobId?)` 返回 `{ changed, snapshot }`，在有效的版本命中时复用只读的条件读取快照。轮询器采用实际握手获得的能力，仅保留当前目标的基线。重连、连接关闭、会话代次变化或读取失败都会清除基线。新读取会取代尚未完成的读取。调用方负责调度读取，停止使用时调用 `dispose()` 结束等待并丢弃迟到的响应。

对于使用原有 `jobsRead` 方法的原生 `Session`，若未协商该能力，轮询器通过受当前握手约束的 `client.request` 发送普通的 `_agnes/v1/session.jobs.read`。对于自定义会话句柄、覆写了 `jobsRead` 的句柄或单回合权限视图，轮询器调用该句柄自身的 `jobsRead`。两种普通读取路径都返回 `changed: true` 和快照。

Web 工作台内置终端通过私有工厂使用 SDK 轮询器。该工厂仅可通过 Host 为该面板会话视图建立的绑定使用。提供给插件的受限会话视图沿用现有权限，且不暴露该工厂。条件请求仍需通过 SDK 的能力协商和守护进程的授权检查。版本有效命中时，终端跳过更新。访问遭拒时，终端直接报告错误，不重试列表读取。

若终端在可见时收到条件详情读取的 `JOB_NOT_FOUND`，可单独读取列表。内置作业服务在找不到详情时可能在内部抛出 `JOB_NOT_FOUND`。若响应中的 `data.code` 为 `INTERNAL`，终端会先显示错误，并在有有效诊断 ID 时一并显示。下一次终端可见且作业和读取绑定均未改变时，终端会单独检查列表。若列表包含该作业或达到 128 条的上限，终端保留原错误。恢复成功时，返回的快照仅用于更新列表数据。

## 工作区变更摘要契约

`_agnes/v1/session.workspace.changeSummary` 读取整个会话的变更摘要。客户端可在 `initialize` 获得 `agentCapabilities._meta['ai.agnes.harness'].workspaceChangeSummary === true`，或在当前附加授权中获得 `workspaceChangeSummary: true` 后使用该方法。通过初始化协商时，若 `sessionReadCancellation` 包含 `session.workspace.changes`，即可取消。该方法的附加授权直接包含对应的取消能力。两种路径都使用 `_agnes/v1/session.read.cancel`。

`SessionWorkspaceChangeSummaryParams` 只接受 `{ sessionId, mode }`。`sessionId` 为长度 1–512 个字符的字符串，`mode` 为 `count` 或 `marks`。请求覆盖整个会话，拒绝 `scope`、`path` 和 `expectedRevision`。

`SessionWorkspaceChangeSummaryResult` 有两种封闭结构。`count` 模式返回 `{ mode: 'count', count, truncated, unrecorded }`。`marks` 模式返回相同字段，使用 `mode: 'marks'`，并要求提供最多包含 50 个条目的 `files` 数组。每个条目包含 `SessionWorkspaceChange` 的 `path` 和 `kind`，可选的 `added` 和 `removed` 行数均为非负整数。行数不可得时省略字段，行数为零时保留零值。两种模式均返回 0 到 50 之间的整数 `count` 和布尔值 `truncated`、`unrecorded`。`count` 为零时，`unrecorded` 仍可为 `true`。SDK 还会复核响应模式与请求一致，且 `marks` 模式下 `count === files.length`。

摘要以无筛选的 `session` 范围 `_agnes/v1/session.workspace.changes` 读取结果为基准，先按原规则授权、排序和截断，再生成摘要，并保留原有的不可读条目处理和两个覆盖标记。详情请求可将选中路径置顶，选中 diff 也可能使结果截去更多条目。请使用无筛选读取取得会话范围的计数。

摘要可缩减守护进程发给客户端的响应。守护进程在连接初始化或符合条件的附加中，根据当时的 Worker 绑定协商读取通路。支持紧凑摘要的 Worker 只向守护进程发送请求所需的摘要。旧版 Worker 必须支持原有的可取消工作区变更读取。走这条通路时，守护进程接收完整结果并生成摘要。守护进程拒绝绑定失效或读取失败的请求。两条通路上的 Worker 都仍需在原有读取预算内扫描并计算完整的无筛选结果。

仅显示计数时调用 `Session.workspaceChangeSummary('count', { signal })`。同时需要文件标记时调用 `Session.workspaceChangeSummary('marks', { signal })`。SDK 检查初始化时记录的能力和当前附加授权。若两者均未提供摘要能力，SDK 发送普通的 `{ sessionId, scope: 'session' }` 请求，校验完整响应后再生成摘要。如果已协商的请求收到 `SESSION_WORKSPACE_CHANGE_SUMMARY_UNAVAILABLE`，SDK 也会通过该普通路径读取一次。访问拒绝、取消、超时、连接断开或结果不合法时，SDK 直接报告失败。

在同一个已附加的 Session 对象、连接、权限绑定、代次和事件水位下，计数可共用正在执行的标记请求，两种摘要也都可共用正在执行的无筛选全量请求。中止共享读取中的一个调用只会结束该调用的等待。最后一个调用方离开时，SDK 才会请求取消带标识的 RPC。无标识的共享 RPC 会持续到结算。无标识的独立 RPC 一旦发出，会继续等待实际响应、超时或连接故障。

## 取消会话读取

`initialize` 可返回 `agentCapabilities._meta['ai.agnes.harness'].sessionReadCancellation`。数组从 `session.workspace.browse`、`session.workspace.list`、`session.workspace.read`、`session.workspace.changes`、`session.projectUIOpening`、`session.projectUIHistory` 和 `session.projectUIPatch` 中列出当前连接的已准入共享会话 Worker 支持取消的方法。已准入的 Worker 代次仍支持数组中任一方法时，守护进程在 `apis.list` 中列出 `_agnes/v1/session.read.cancel`。

当前连接的数组包含所调用的方法，或当前会话附加授予对应的取消方法时，客户端可在 JSON-RPC 请求顶层设置 `_meta['ai.agnes.harness'].readRequestId`。各方法沿用原有 `params` 和结果结构。每次读取都应使用新的请求标识。这些方法在同一连接和会话内共用活动标识，重复使用时返回 `INVALID_PARAMS`。该方法不可取消或无需取消时，省略此元数据。普通 RPC 请求即使参数相同，仍各自独立执行。每条带标识的 RPC 可以单独取消。

取消时，向 `_agnes/v1/session.read.cancel` 发送且只发送 `{ sessionId, requestId }`，两个字符串的长度分别为 1–512 和 1–128 个字符。守护进程独立核验两次请求的会话归属，读取工作区时也会核验工作区访问权限。取消只针对同一连接、会话实例和 Worker 上匹配的读取。守护进程发送读取结果前会再次核验会话归属、会话实例和 Worker 绑定。成功的取消请求返回 `Empty`（`{}`），重复或迟到的取消也返回该结果。被显式取消的读取返回 `SEMANTIC_REJECTED`，`data.code` 为 `SESSION_READ_CANCELLED`。引用搜索使用 `_agnes/v1/session.references.cancel`。

带 `readRequestId` 的读取要求当前连接的协商结果、已准入的 Worker 代次以及绑定到该 Worker 的会话都支持所调用的方法。守护进程受理带标识的读取或取消请求时，若所需协商缺失或失效，将返回 `SEMANTIC_REJECTED`，`data.code` 为 `SESSION_READ_CANCELLATION_UNAVAILABLE`。发送结果前复核失败时返回 `CAPABILITY_DENIED`。Worker 更换后，可在新连接上初始化并重新协商。连接关闭时，守护进程取消该连接上仍在处理的带标识读取。在普通会话中，若已协商的读取收到此特定协商拒绝，且原连接、会话和读取范围仍有效，SDK 可以用普通形式重读一次，并在原连接或附加上记录该会话已失效的方法。受限权限的会话视图和回合直接报告协商拒绝。工作区目录、浏览、文件、变更及 UI 首屏、历史和补丁的普通读取省略请求标识。守护进程独立校验新请求的权限。访问拒绝、显式取消、超时和连接失败直接报告。

### 在 SDK 中取消工作区读取

`Session.workspaceList(path, { signal })`、`Session.workspaceRead(path, { signal })` 和 `Session.workspaceReadIfChanged(path, revision, { signal })` 都可在最后一个参数中传入 `AbortController` 提供的 `{ signal }`。`workspaceList` 列出单个目录，并在可用时返回 Git 状态。省略 `path` 或传入 `''` 可列出工作区根目录。`workspaceRead` 接收文件路径。`Session.workspaceBrowse(path, { signal })` 列出单个目录，采用更严格的忽略规则检查，并跳过 Git 状态查询。

使用 `Session.workspaceChanges({}, { signal })` 读取已记录的工作区变更并启用取消。第一个参数可省略，也可传入 `scope`、`path` 和 `expectedRevision`。信号通过第二个参数传入。

这些方法遵循同一发出前规则。如果信号已中止，或在等待初始化时中止，调用会以 `signal.reason` 拒绝，工作区请求不会发出。若当前连接已为所调用的方法协商取消能力，SDK 可以标记请求，以便在同一连接上取消读取。独立的带标识读取发出后，若中止先于调用完成，SDK 会以 `signal.reason` 拒绝调用并请求取消，无需等待取消确认。

并发的 SDK `workspaceChanges` 调用在连接、已附加会话、代次、事件水位和合法参数均相同时可共享一次读取。每个调用方收到各自的结果副本。中止一个调用只结束该调用方的等待。最后一个调用方离开时，SDK 才会请求取消带标识的 RPC。仍有调用方未传信号时，共享读取继续处理。若读取发出时使用普通 RPC，之后带信号的调用加入时仍沿用该普通请求。

如果当前连接未为对应方法协商取消能力，例如连接了旧版服务端或 Worker，SDK 会发出选定的 RPC，省略取消元数据。`workspaceList`、`workspaceRead`、`workspaceReadIfChanged` 和 `workspaceChanges` 的独立调用发出后，即使信号中止，也会继续等待实际应答、请求超时或连接故障。共享的 `workspaceChanges` 读取也会持续到 RPC 结算，即使已有调用方结束自己的等待。`workspaceBrowse` 在信号中止时仍会以 `signal.reason` 结束本地等待，服务端可以继续处理请求。未传信号的独立调用与无标识的 RPC 采用相同的完成行为。

Web 工作台的文件面板最多并行列出四个目录。未协商取消的目录列表请求一旦发出，会占用一个并发槽位，直到该 RPC 结束。

### 在 SDK 中取消 UI 首屏读取

向 `Session.projectUIOpening(opts, { signal })` 传入 `AbortSignal`，可以结束对有界 UI 首屏的等待。第一个参数传 `{}` 时使用默认边界。发出前中止会以 `signal.reason` 拒绝，且不会发出首屏请求。发出后中止也会以 `signal.reason` 拒绝。如果当前连接已协商 `session.projectUIOpening`，SDK 还会请求服务端取消。每次首屏调用各发一条请求。省略信号时沿用普通请求帧。

缺少此方法的取消能力时，SDK 同样使用普通请求帧，并保留该连接上同一会话的首屏槽位，直到原请求应答、超时或连接断开。调用方停止等待后，服务端可能继续处理普通请求。应使用成功返回的首屏 cut 作为实时补丁的基线。服务端支持取消此方法时，已取消、已过期或失去授权的首屏不能建立或覆盖基线。

### 在 SDK 中取消 UI 历史页读取

向 `Session.projectUIHistory(cursor, opts, { signal })` 传入 `AbortSignal`，可以结束对更早一页历史的等待。游标取自成功返回的首屏或历史页。`opts` 传 `{}` 时使用默认分页限额。发出前中止会以 `signal.reason` 拒绝，且不会发出历史页请求。发出后中止也会以 `signal.reason` 拒绝。如果当前连接已协商 `session.projectUIHistory`，SDK 还会请求取消该次读取。

省略信号或当前连接缺少此方法的取消能力时，SDK 使用普通请求帧。调用方停止等待后，旧版服务端可能继续处理普通请求。原 RPC 在收到应答、请求超时或连接断开时结算。取消后，调用方可以用同一游标重新读取。SDK 直接报告访问拒绝、超时和游标错误。

### 在 SDK 中取消 UI 补丁读取

调用 `Session.projectUIPatch(after, upto, opts, { signal })` 时，可以传入可选的第四个参数。将 `upto` 设为 `undefined` 可读取到当前最新位置，将 `opts` 设为 `{}` 可使用默认投影选项。发出前中止会以 `signal.reason` 拒绝，且不会发出补丁请求。发出后中止也会以 `signal.reason` 拒绝。只有当前连接已协商 `session.projectUIPatch` 的取消能力时，SDK 才会请求服务端取消本次读取。

省略信号或当前连接缺少此方法的取消能力时，SDK 会发出普通请求。调用方停止等待后，旧版服务端可能继续处理请求。原 RPC 在收到应答、请求超时或连接断开时结算。SDK 会向调用方报告访问拒绝、超时、断线或 `UI_PROJECTION_RESYNC_REQUIRED`。投影同步器收到重新同步信号时可重新读取首屏。遇到临时读取错误，从 500 毫秒开始逐次延长重试间隔，最长 8 秒。权限拒绝、显式取消或取消绑定被拒后，停止定时重试，等待刷新、新事件或重连。

## 会话书签

会话把书签过的用户提问和其他展示偏好存在一起，所以各台设备看到同一份列表。`client.session.setBookmarks(sessionId, bookmarks)`（`_agnes/v1/session.bookmarks.set`，参数 `{ sessionId, bookmarks: string[] }`）整体替换列表，返回 `SessionPreferences`：

```json
{ "title": "季度复盘", "archived": false, "bookmarks": ["01JABCDEFGHJKMNPQRSTVWXYZ0", "01JABCDEFGHJKMNPQRSTVWXYZ7"] }
```

每个 id 是会话 UI 投影（`session.projectUI` / `session.view` 的 `nodes`）里 `kind: "user"` 节点的 `id`，即 `user/message` 事件的账本 id：26 位 ULID，刷新、daemon 重启和分叉后都不变。列表保持给定顺序，重复的 id 只保留第一次出现的位置，最多 200 个，每个 1–128 个字符且不含控制字符；空列表即清空；没有书签时不返回 `bookmarks` 字段。id 不与对话记录核对，对应提问不在界面上时这个书签只是匹配不到。调用是幂等的，所有者与本地凭据检查和 `session.rename` 相同；未知会话以 `SESSION_NOT_FOUND` 拒绝。

`session.list` 的行（`SessionMeta`）在 `title`、`archived` 旁带同样的 `bookmarks` 字段。分叉会按原顺序复制提问位于继承历史内（分叉边界及之前）的书签，父会话的列表不变。目前没有删除会话的接口；归档的会话保留书签。`session.list` 的行在会话有额外目录时还带 `additionalDirectories`（按绑定顺序排列，是 daemon 所在机器上的路径），没有则不出现该字段。

## 置顶会话

`client.session.pin(sessionId, pinned)`（`_agnes/v1/session.pin`，参数 `{ sessionId, pinned: boolean }`）把会话置顶到侧边栏最上面，返回带 `pinnedAt` 的 `SessionPreferences`。对已置顶的会话再次置顶保留原来的时间；`pinned: false` 取消置顶。已归档的会话以 `SESSION_ARCHIVED` 拒绝；归档会话（包括通过 `workspace.remove`）会取消置顶。所有者与本地凭据检查和 `session.rename` 相同。`session.groups` 把 `pinned` 组排在最前；`session.list` 带 `sidebar: { groupId: "pinned" }` 按置顶时间从新到旧分页，工作区组不再列出已置顶的会话。`SessionMeta` 行带 `pinnedAt`。

## 辅助模型默认值

本地 Node SDK 提供 `client.config.modelSlots.get()` 与 `client.config.modelSlots.save({ revision, slots })`，均返回 `{ revision, slots, auto? }`。`slots` 仅接受 `fast` 和 `verifier`，值为显式 `{ route, model }` 或 `null`（不使用）；省略 `verifier` 时保留预设定义行为。保存会替换辅助模型默认值映射，检查共享配置 revision，并按 Host 实时目录校验完整路由／模型组合；模型不可用或 revision 冲突时拒绝。

省略 `fast` 槽位时，它跟随默认账户。此时结果带有 `auto: { fast: { accountId, route, model } }`，新会话的快速模型使用该模型：

```json
{ "revision": 4, "slots": { "verifier": null }, "auto": { "fast": { "accountId": "account-1f0c", "route": "agnes-ai", "model": "agnes-2.5-flash" } } }
```

模型从默认账户自己的模型里按保存顺序选出：服务商公布价格时取输入加输出价格最低的；没有价格时取 ID 带轻量档标记（`flash`、`mini`、`lite`、`haiku`、`nano`、`fast`、`small`）的第一个。槽位已设置或为 `null`、没有已启用的默认账户、或两条规则都选不出模型时，结果不含 `auto.fast`，此时沿用预设自己的快速模型；Host 没有提供所选模型时也是如此。`auto` 只读：保存时接受并忽略它。验证模型从不自动选择。

这两个方法属于部署本地管理权限，浏览器 SDK 禁止调用。Web 通过同源 `/admin/api/model-slots` GET/POST 管理桥接，沿用读取／激活权限和恢复只读检查。两个响应均只含 `{ revision, slots, auto?, canSave }`。可选模型通过 `/admin/api/model-adapters` 独立读取（读取权限），目录缓慢或不可用不阻塞已保存槽位的展示和清除。保存仍按实时目录校验所选目标一次，不会为了响应再次读取目录。默认值写入新会话初始选择；已有会话通过 `Session.setModel({ slot, route, model })` 显式覆盖。参见[审查模型配置](../guide/security.zh-CN.md)。

## 智能体解析与启动

SDK 支持 `client.session.new({ cwd, agent: '@acme/kit#review' })`，调用方无需了解 Bundle 组合。`client.agents.resolve(ref)`（RPC `_agnes/v1/agents.resolve`）返回精确选择、模型、权限摘要、来源身份和最终有效配置摘要；审阅过的调用可传 `agentDigest`，发生漂移即拒绝。不能同时传入 `loop`、`bundles` 或 `preset`。会话/工作区授权仍走普通创建链路；普通会话保留已有模型 fallback。

`session/new` 接受 `_meta['ai.agnes.harness'].systemPromptAppend`（SDK：`client.session.new({ cwd, systemPromptAppend })`），即只给这一个新会话的系统提示词追加所有者文本。长度 1 到 8192 个字符，不能含 NUL，只追加不替换：它被并入收尾指令 `personaSuffix`（原有内容、一个空行、再接追加内容），因此出现在 `session/start` 行的 `systemPrompt.config` 与 hash 中，随 resume 和 fork 保留，不新增 ledger 事件。以下情况会拒绝（`SEMANTIC_REJECTED`，不创建会话）：与 `agent` 同用、会话已存在、包管理控制面报告配置只读（`E_ADMIN_READ_ONLY`，与 `systemPrompt.save` 同一检查；内嵌 endpoint 没有可锁定的控制面）、部署使用 `fullOverride`、合并后的 `personaSuffix` 超过 8192 个字符。不认识该字段的旧 daemon 会静默忽略，所以需要这段文本的客户端应在发第一条提示前，用新的 `sessionId` 读 `_agnes/v1/systemPrompt.get` 并检查各段。

`session/new`、`session/load` 和 `_agnes/v1/session.open` 还接受 `_meta['ai.agnes.harness'].environment`（SDK：`client.session.new` 与 `client.session.load` 的 `environment`），即会话自己的环境：最多 8 个放在 `PATH` 最前面的绝对目录（`pathPrepend`）、最多 32 个要设置的变量（`set`）和 32 个要去掉的变量（`unset`）。它随会话保存在 profile 里，在平台把 daemon 的环境缩减到基础变量之后，作用于会话运行的每条命令、每个作业和进程；会话重新加载、daemon 重启后仍然有效。只有随包应用自己的客户端能设置（这个客户端用 daemon 经 IPC 发给共享 worker 的密钥证明身份），而且只能为随包应用自己的会话（键以 `superagent:` 开头）设置；其他调用方，即 Web 页面、所有者自己的客户端、别的 SDK 使用者或插件，以及其他会话键，都会以 `CAPABILITY_DENIED`、`data.code` 为 `SESSION_ENVIRONMENT_DENIED` 被拒绝。`set` 只能写 `GIT_CONFIG_GLOBAL`、`GIT_CONFIG_NOSYSTEM`、`GIT_TERMINAL_PROMPT`、`GIT_ASKPASS`（只能为空）、`LANG` 和 `LC_*`；`unset` 不能写 `PATH`、`SystemRoot`、`ComSpec`、`PATHEXT`（不分大小写）、`AGNES_*` 或 `AGH_*`。其他名字、同一个名字同时出现在两个列表里，或超出上限，都会以 `SEMANTIC_REJECTED`、`SESSION_ENVIRONMENT_INVALID` 被拒绝。Windows 上环境变量名不分大小写：目录放到命令已有的 `Path` 最前面（只有一项，保留原来的写法），设置的变量替换该名字的所有写法，去掉的变量在启动的进程里不以任何写法出现。

宿主启动 facade 使用 prepare → review → start(ticket, operationId)。start 只返回会话 ID 和可选的已审阅草稿。草稿编辑后通过普通 submit、使用独立 commandId 提交；重试 start 不发送任何提示词。不确定或失败的 operation 不会重新派发。普通启动没有安装、信任或移除权限；示例管理仍受经依赖版本校验的 `exampleOf` 限制。

审阅同时绑定包身份和已发布的执行配置，原始 row 配置保留在后台；工具摘要来自实际准入能力。启动响应丢失后，Web 保留原 ticket 和 operationId，查询原操作回执。另建会话使用独立操作，并明确提醒可能重复创建。

创建自动化时，`schedules.upsert` 可在请求顶层传 `agent`，后端将其解析为原有 new-session target（loop、bundle refs、preset、model）。保存内容不包含 AgentRef 或 launch。后续运行不再读取 launch，每次按当前可信的 Bundle/Preset 和部署配置准入，再为该次会话 pin；旧 target 保持原样。
