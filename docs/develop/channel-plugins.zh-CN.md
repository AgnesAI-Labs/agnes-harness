# 渠道插件

[English](channel-plugins.md) | 简体中文

统一渠道桥接由后端持有。每个平台通过公开的 `@agnes/plugin-runtime/channel-contract`
提供一个可独立安装的适配器，不复制通用 runner，不自行发现 daemon，也不读取凭据文件。
Harness 不内置任何 IM 平台适配器。

底座复用现有渠道 runner 和 daemon 当前 profile 的受管资源。
`profileRuntime.registerChannel` 同时登记 `channelKind` 提供者和名为 `channel` 的受管资源。
标准 profile 服务 `channel.configuration/configure/status/check/retry/reconcile`
保留原生效果审批、包信任、激活检查和关闭确认。daemon 负责装配桥接工厂；未提供工厂的嵌入式 Host
会拒绝登记渠道，插件不能自行指定另一条后端连接。

配置中的 `instances` 为实例数组。每个实例有唯一 ID、绝对工作区路径、智能体引用及凭据引用。
凭据只接受 `secret://` 引用，由后端连接时解析，同时受插件声明的 `secrets` 授权范围限制。
适配器额外配置须为非敏感数据。每个实例独立持有 SDK 日志和出站回执；实例 ID 参与会话命名空间，
因此同平台的不同企业不会混用会话。既有会话授权、参与者绑定和审批防重放仍由 runner 与 daemon 持有。

该可选作者 API 随 Extension API 5.11.0 增加，既有插件和通用 runner 保持兼容。
旧钉钉 YAML 不自动导入：管理员须创建 AGH 凭据并配置引用；升级不删除旧文件或会话数据。

首版复用 daemon 内的 profile 受管资源生命周期，不新增系统服务或另一套进程监督器。
将来可在同一合同后替换为进程隔离实现。无状态的适配器工厂按 generation 发布，支持插件启停和更新；
运行中的连接始终由当前 profile 资源持有，不属于某个会话或其旧代码快照。

Profile 激活发布位于 `assemble/profile-publication.ts`；将这一既有归属操作抽出可使 runtime-target 装配器保持在阶段预算之内。架构守卫记录确切迁移的 `RuntimeTarget` 引用，而不放宽任何体积上限。

Extension API 5.11.0 增加统一的“插件 → 渠道”配置及连接管理页。
配置通过原生 `channel.configure` 审批保存。提供者可声明非敏感 `configSchema`，凭据仍只使用引用。
插件额外声明 `channelServiceCapabilities()` 后，Host 注册当前会话的查询、绑定、解绑服务。
绑定只能选择本实例已接收过消息的聊天目标，且实例工作区必须与后端授权会话相同。
未绑定的聊天不会自动创建会话。绑定只从当前投影序号之后转发，不导出历史。重启时，活跃绑定在工作区仍获准、已确认的聊天或话题目标仍与保存的账号和路由一致时自动恢复。临时或未确认的目标需要重新确认。
每实例每会话最多一个目标，每目标最多一个会话。解绑先暂停并排空转发；不确定的切换持久化为待核对状态，不能自动恢复。
原生审批仍在 AGH 界面处理；绑定不会把既有审批转发到聊天。更多 IM 适配器可以复用相同界面和桥接。

归档会话会等待已受理的渠道绑定变更完成，再解绑。归档后仍可查看或解除绑定。要添加或更新绑定，请先恢复会话。

每个账号只有一个已验证私聊的提供者可以声明 `auth.sessionBinding`，实现二维码授权以及用于匹配已有连接的 `credentialAccountKey`。发起会话的原生审批通过后，Host 根据扫码结果新建限于该工作区的共享连接，或复用已验证的已有连接。适配器通过 `listChats` 提供确认过的私聊，使用原始聊天 ID 发送消息，并可提供与入站一致的 `routeId`。渠道桥以已有会话的消息水位建立独占绑定。

工作台绑定机器人时，Host 先验证私聊路由，再由 daemon 在受管「聊天」工作区创建空会话。
Host 激活独占路由后返回会话 ID。提供者可以通过 `ChannelAuthStep.completed.firstMessage` 交接已核验身份的首条私聊消息。
Host 核对原始聊天 ID 与已验证路由，把消息和激活绑定一起持久化，收到会话命令回执后清理。
首条消息只在 Host 内处理，遵循现有的单条元数据 64 KiB 上限。
飞书扫码绑定在确认机器人已发布、且用户身份已验证后，可通过 `beginPrivateMessageWait` 开启一次五分钟的私聊等待。
回调返回 Host 截止时间的 Unix 毫秒时间戳。续授权时核验原用户、私聊路由与会话，同一身份沿用原会话。

同源渠道 BFF 提供目录和连接状态、扫码绑定、重新授权及经审批的解绑。
后端核对会话归属、工作区、原生回执与绑定版本。总览只展示当前调用者可读取的会话链接。
移除实例会清理路由元数据并保留会话历史。

绑定会话支持双向文本同步：AGH 用户提交的新消息会以“来自 AGH 的用户消息”发送到聊天目标，智能体回复继续走同一出站队列。渠道入站使用 `channel:<sha256>` 命令关联编号；编号由原生 inbox 保留到 `user/message.commandId` 和用户投影节点，统一出站据此抑制所有渠道输入，避免回环。该编号只用于展示关联与去重，不参与授权。只导出绑定基线后的消息；升级前没有关联编号的旧用户节点不补发。系统输入和引用材料不导出；用户附件只显示“在 AGH 中查看”的提示。旧日志无须迁移，适配器接口及插件权限保持不变。

渠道可展示待处理的审批。适配器支持编辑时，审批决定或过期会更新原审批卡片，保留已发出的计划正文。审批结果仍保留在会话历史中。点击已经关闭且能核对送达记录的旧卡片时，可在原卡片下收到通用提示，提示中不会包含审批结果。

向平台确认会话消息或推进读取检查点前，先等待 `ConnectOptions.onEvent(event)`。消息持久写入会话收件箱或按路由规则明确丢弃后，回调才成功返回。回调拒绝时应保留重投资格，重投沿用原事件和消息 ID。托管实例保留送达回执，会话忙闲变化也不影响原生命令日志识别重投。忽略回调返回值的适配器沿用原确认时机。

同一路由的普通入站事件按接收顺序处理。渠道消息插入当前轮次时，同一会话内先到的待处理渠道消息会按收件箱顺序一同进入当前检查点。达到容量上限时，符合权限和响应规则的消息可通过限速出站队列收到引用原消息的重试提示。每个事件最多提示一次，发送时路由仍须允许回复。飞书群问答遇到话题忙碌或提问过期时，也会向已验证的群提及消息回复提示。

适配器支持历史或话题读取时，按消息 ID 合并分页结果。使用 `channel_read_history` 继续读取时，随 `nextCursor` 传入结果返回的 `attachmentId`、`start` 和 `end`，保持时间范围一致。单个上游页超出返回额度时，结果会标记 `truncated`，此时可能没有续页游标。历史读取可以缩小时间范围后重试。

已绑定会话也会投递内置 `present`、`generate_image` 和 `generate_video` 工具登记的文件。runner 读取绑定基线之后成功的交付物记录，并通过已认证的会话产物读取器加载原始字节。声明支持附件的适配器可将这些字节作为原生媒体或文件发送。附件限制与“在 AGH 中查看”的回退提示同样适用于这些文件。草稿工作区路径、纯文本产物 URI 与用户上传不登记为出站交付物。

已激活的绑定每 5 秒通过权威会话投影补充核对，作为实时事件缺失时的恢复路径；每条路由最多保留一次待核对任务，解绑、退役和关闭时取消定时器。核对继续使用绑定基线和持久化出站回执，不重发已送达内容。

渠道退役须先确认外部清理再替换实例。严格关闭失败或超时时，保留失败实例并阻止自动替换和关闭完成确认；先检查并核对外部连接，再重启其所属运行环境。参与者登记使用解析后的 AGH 会话身份，渠道路由绑定已有 Web 会话时也遵循同一规则。

Extension API 5.12.0 新增渠道目标。声明 `channelTargets` 的托管服务收到 `init.channels`；由 Host 持有的 `ChannelTargets`（`host-extensions/profile/channel-targets.ts`）把配对和送达账本存放在 profile 元数据命名空间 `host:channel-targets`，每个渠道行通过按插件包和插件行区分的桥接口访问它。runner 在会话路由之前先把每个入站事件交给桥的目标路由器；配对码或已配对私聊在完成 runner 的去重认领后就此截停。生成配对码需要人工审批：`core/channel-pairing` 是 profile 决策日志里由 Host 持有的决策所有者，唯一的生成授权函数在 `createChannelPairingApprovals` 中。管理方法 `_agnes/v1/channels.pairing` 负责列出目标、生成和撤销。删除任一方插件包时，`clearChannelState` 释放其配对。

Extension API 5.13.0 在此基础上扩展。路由器把 `MessageEvent.quotedMessageId` 照抄到服务的消息事件。已配对私聊里的 `cardAction` 一律在路由器截停，不会进入会话的审批或 slot 处理；只有点击人是配对主人、在同一私聊，且桥的送达账本表明被点的消息由该配对的服务发出时，它才以 `action` 事件送达服务。服务带 `actions` 的发送组成一个 `card` 块，`Outbound.sendDirect` 让它经过 `degrade`，不支持卡片的渠道收到带编号的文字。只有适配器支持卡片时，桥才按 `cardBytes` 检查组好的卡片。

后续 Extension API 版本以可选增量方式继续扩展渠道合同：

- **5.15.0**：新增基于 `ChannelSurfaceBlock` 与 `onSurfaceAction` 的原生问题表单，以及受范围约束的子会话观察（`ManagedChannelTargets.watchSession`）与消息更新（`ManagedChannelTargets.update`）。
- **5.22.0**：新增 `Sender.kind`（`user` 或 `bot`）、`ChannelCapabilities.read`、五个可选的游标分页 `ChannelAdapter` 读取方法（`fetchMessages`、`listThread`、`listHistory`、`listChats`、`listMembers`），以及面向发布白名单随包插件的 `BundledAppGrant.channels`。
- **5.26.0**：新增解耦的 v2 `ChannelInstance` 字段（`label`、`mode`、`allowedWorkspaces`、`unboundPolicy` 及可选的 `workspace` 和 `agent`）、一级 `provides: ['channel']`、声明式交互认证（`startAuth`）、按实例隔离的有界 `checkpoint` 存储、实时 `onStateChange` 传输状态上报、出站附件上限（`maxAttachmentBytes`、`allowedAttachmentMimes`），以及 `channelConformance` testkit 校验器。
- **5.27.0**：新增 `ChannelAdapter.renderPassiveReply` 与 `canSendPassiveReply`，允许提供者仅对由单条入站私聊输入发起的已完成回合回复。
