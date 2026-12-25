# 协议分层

[English](protocol-tiers.md) | 简体中文

协议的 RPC 方法分为两层。分层定义在 `packages/protocol/src/method-tiers.ts`（`METHOD_TIERS`）；测试要求每个方法都已分类并列在本页。

## 客户端契约

第三方客户端依赖的方法：会话、提交、决策与事件。承诺保持稳定，变更以新增为主或经版本化迁移。

### 连接与会话生命周期

- `initialize`
- `authenticate`
- `_agnes/v1/auth.claim`
- `_agnes/v1/agents.resolve`
- `session/new`
- `_agnes/v1/session.open`
- `session/load`
- `_agnes/v1/session.promptWithPermission`
- `_agnes/v1/session.resumePermission`
- `_agnes/v1/session.share.audit`
- `_agnes/v1/session.share.create`
- `_agnes/v1/session.share.open`
- `_agnes/v1/session.share.revoke`
- `_agnes/v1/session.treeUsage`
- `session/set_mode`
- `_agnes/v1/session.attach`
- `_agnes/v1/session.detach`
- `_agnes/v1/session.list`
- `_agnes/v1/session.groups`
- `_agnes/v1/session.activity`
- `_agnes/v1/session.fork`
- `_agnes/session/btw`
- `_agnes/v1/session.btw`
- `_agnes/v1/session.refine`
- `_agnes/v1/session.refine.rollback`
- `_agnes/v1/session.refine.save`
- `_agnes/v1/session.voice.transcribe`
- `_agnes/v1/session.voice.speak`
- `_agnes/v1/voice.status`
- `_agnes/v1/session.rename`
- `_agnes/v1/session.archive`
- `_agnes/v1/session.pin`
- `_agnes/v1/session.revealWorkspace`
- `_agnes/v1/session.bookmarks.set`
- `_agnes/v1/session.control`
- `_agnes/v1/session.controls`
- `_agnes/v1/session.budget`
- `_agnes/v1/session.setPreset`
- `_agnes/v1/session.setModel`
- `_agnes/v1/session.setYolo`
- `_agnes/v1/session.setToolFilter`
- `_agnes/v1/participant.join`
- `_agnes/v1/participant.leave`
- `_agnes/v1/participant.list`
- `_agnes/v1/workspace.list`
- `_agnes/v1/workspace.add`
- `_agnes/v1/workspace.ensure`
- `_agnes/v1/workspace.reveal`
- `_agnes/v1/workspace.remove`

`workspace.reveal` 接受 `path` 或 `workspaceId` 中的一个，只打开列表中经过重新校验的规范工作区。
与 `session.revealWorkspace` 相同，它要求本地桌面所有者和可用的交互桌面，拒绝任意路径及远程凭据。

`workspace.remove` 接受 `workspaceId` 和可选的 `expectedRevision`，要求本地所有者身份。
它归档项目的所有会话并移除项目列表项，绝不删除磁盘文件。`WORKSPACE_RUNNING` 表示须先停止运行中的会话；
`WORKSPACE_STALE` 表示须刷新版本。这些拒绝不会修改列表或归档会话。重复移除返回 `removed: false`；
重新添加文件夹会恢复项目列表项，会话仍保持归档。已有会话绑定保留，支持从「已归档」恢复。

`session.voice.transcribe` 把一段录音（base64 WAV，16 kHz 单声道，最长 20 秒）转成文字；
`session.voice.speak` 把最多 120 个 UTF-16 码元的文本（基本多文种平面之外的字符，如表情符号，计为 2）朗读成 base64 mp3。两者都只对会话所有者开放，并使用语音设置所指定的辅助模型账号。
`voice.status` 报告每项功能是否可用及不可用的原因（没有账号、没有对应角色的模型、凭据缺失、账号不唯一）以及已保存的设置。
`voice.settings.get` 与 `voice.settings.save`（管理层，按版本比较并交换）读取和写入这些设置。

本地会话所有者可通过 `session.share.create` 为已加载的会话创建不可变脱敏快照。返回结果包含预览、SHA-256 摘要、过期时间和访问令牌。已认证的读取者使用分享 ID 和令牌调用 `session.share.open`。所有者可以撤销分享或查看审计记录。默认有效期为一小时，最长七天。单份快照上限为 10 MiB，每个 daemon 配置最多保存 100 份，总计 256 MiB。

常规 UI 投影显示会话自身用量。用会话 ID 显式请求 `session.treeUsage` 可以取得全树用量、计费完整性和各子会话的最新结算明细。

### 提交与回合控制

- `_agnes/v1/submit`
- `_agnes/v1/submit.ack`

`submit` 的 `kind: control, payload.action: promote` 将现有队列项（`itemId`）原子转换为
`next-step` 指导（`kind: steer`），保留条目身份、内容、附件与来源，要求当前轮仍在运行且固定 Loop 支持 steer。
队列修改与控制回执同时提交；条目过期或拒绝时不改变原项。重放沿用原命令 ID，从回执恢复，
不会新增消息。旧服务端可拒绝这个新增动作；客户端不得用删除后重发来模拟。

- `session/prompt`
- `session/cancel`

### 决策与审批

- `_agnes/v1/approval.decide`
- `_agnes/v1/approval.withdraw`
- `_agnes/v1/decision.list`
- `session/request_permission`
- `_agnes/v1/ext.ui.response`

### 事件与通知

- `session/update`
- `_agnes/v1/session.event`
- `_agnes/v1/session.loading`
- `_agnes/v1/session.loadingCancel`
- `_agnes/v1/session.preview`
- `_agnes/v1/daemon.notice`

### 会话内容、工作区与界面

以下三种工作区读取需要分别协商。客户端可在 `initialize` 中取得能力，在支持首次附加协商的连接上也可使用当前 `session.attach` 返回的 `workspaceReadOnAttach` 授权。未取得对应能力时使用普通读取。

- `workspaceReadIfChanged` 支持 `_agnes/v1/session.workspace.readIfChanged`，可按文件版本判断内容是否变化。
- `workspaceChangeSummary` 支持 `_agnes/v1/session.workspace.changeSummary`。参见[工作区变更摘要契约](api.zh-CN.md#工作区变更摘要契约)。
- `workspaceListBatch` 支持 `_agnes/v1/session.workspace.listBatch`。参见[工作区目录批量列表契约](api.zh-CN.md#工作区目录批量列表契约)。

工作台使用 `@agnes/sdk/workspace-read-scope` 中的 `workspaceReadScope(session)` 获取当前读取范围标识，用 `subscribeWorkspaceReadScope` 监听失效。调用 `workspaceListBatch` 时传入同一会话的有效标识。标识改变后丢弃旧结果，重新读取。标识仅用于本地比对，不能作为访问凭据。

- `_agnes/v1/session.runtime`
- `_agnes/v1/session.tools`
- `_agnes/v1/session.integrity`
- `_agnes/v1/session.readToolDetail`
- `_agnes/v1/session.deliverables`
- `_agnes/v1/session.navigationCards`
- `_agnes/v1/session.jobs.read`
- `_agnes/v1/session.jobs.readIfChanged`
- `_agnes/v1/session.jobs.control`
- `_agnes/v1/session.workspace.list`
- `_agnes/v1/session.workspace.listBatch`
- `_agnes/v1/session.workspace.browse`
- `_agnes/v1/session.workspace.read`
- `_agnes/v1/session.workspace.readIfChanged`
- `_agnes/v1/session.workspace.changes`
- `_agnes/v1/session.workspace.changeSummary`
- `_agnes/v1/session.read.cancel`
- `_agnes/v1/session.undo.preview`
- `_agnes/v1/session.undo`
- `_agnes/v1/session.references.search`
- `_agnes/v1/session.references.searchCancelable`
- `_agnes/v1/session.references.cancel`
- `_agnes/v1/session.fileUpload`
- `_agnes/v1/session.projectUI`
- `_agnes/v1/session.projectUIPatch`
- `_agnes/v1/session.view`
- `_agnes/v1/session.projectUIOpening`
- `_agnes/v1/session.projectUIHistory`
- `_agnes/v1/ui.action`
- `_agnes/v1/ui.read`
- `_agnes/v1/ui.refresh`
- `_agnes/v1/artifact.read`
- `_agnes/v1/artifact.job.status`

### Profile 操作与绑定通知

- `_agnes/v1/extension.callScoped`
- `_agnes/v1/extension.readOperation`
- `_agnes/v1/extension.wakes.enqueue`
- `_agnes/v1/extension.wakes.read`
- `_agnes/v1/profile.decisions.list`
- `_agnes/v1/profile.decisions.answer`

## 管理契约

包管理、资源控制、配置、调度、诊断与计算机使用。这些方法可能随版本演进；请通过 SDK 使用，而不是依赖其线上结构。

### 诊断

- `_agnes/v1/admin.feedback`
- `_agnes/v1/doctor.run`
- `_agnes/v1/admin.observability`
- `_agnes/v1/admin.telemetry`
- `_agnes/v1/trace.clear`
- `_agnes/v1/session.factChain`
- `_agnes/v1/trace.request`
- `_agnes/v1/diagnostics.export`
- `_agnes/v1/diagnostics.collect`
- `_agnes/v1/diagnostics.events`

### 凭据

- `_agnes/v1/admin.cloud.authorize`
- `_agnes/v1/admin.credentials.list`
- `_agnes/v1/admin.credentials.create`
- `_agnes/v1/admin.credentials.set`
- `_agnes/v1/admin.credentials.rename`
- `_agnes/v1/admin.credentials.delete`

### 其他管理

- `_agnes/v1/superagent.sessions.upgrade`
- `_agnes/v1/admin.bundles.get`
- `_agnes/v1/admin.bundles.save`
- `_agnes/v1/admin.composition.get`
- `_agnes/v1/admin.search.get`
- `_agnes/v1/admin.search.save`
- `_agnes/v1/admin.search.test`
- `_agnes/v1/admin.context`
- `_agnes/v1/admin.history.search`
- `_agnes/v1/admin.history.searchCancelable`
- `_agnes/v1/admin.history.cancel`
- `_agnes/v1/admin.plan`
- `_agnes/v1/admin.mcp.oauth.get`
- `_agnes/v1/admin.mcp.oauth.complete`
- `_agnes/v1/admin.mcp.oauth.refresh`
- `_agnes/v1/admin.mcp.oauth.logout`
- `_agnes/v1/admin.memory`
- `_agnes/v1/admin.triggers`
- `_agnes/v1/admin.managedWorkspaces.list`
- `_agnes/v1/admin.managedWorkspaces.grant`
- `_agnes/v1/admin.managedWorkspaces.revoke`
- `_agnes/v1/sessions.migrate`
- `_agnes/v1/managedInput.list`
- `_agnes/v1/managedInput.count`
- `_agnes/v1/managedInput.get`
- `_agnes/v1/managedInput.decide`

`managedInput.*` 方法仅供通过认证的所有者本地 Web 页面使用。计数请求需要当前连接声明该能力。参见[所有者 Web 输入计数](api.zh-CN.md#所有者-web-输入计数)。

### 插件树、配置与候选

- `_agnes/v1/plugins.candidates.list`
- `_agnes/v1/plugins.candidates.show`
- `_agnes/v1/plugins.candidates.create`
- `_agnes/v1/plugins.candidates.write`
- `_agnes/v1/plugins.candidates.test`
- `_agnes/v1/plugins.candidates.submit`
- `_agnes/v1/plugins.candidates.approve`
- `_agnes/v1/plugins.candidates.reject`
- `_agnes/v1/plugins.tree.get`
- `_agnes/v1/plugins.publicationStatus`
- `_agnes/v1/plugins.generations`
- `_agnes/v1/plugins.tree.list`
- `_agnes/v1/plugins.tree.apply`
- `_agnes/v1/plugins.tree.rollback`
- `_agnes/v1/plugins.config.get`
- `_agnes/v1/plugins.config.validate`
- `_agnes/v1/plugins.config.save`

### 包管理

- `_agnes/v1/packages.catalog.list`
- `_agnes/v1/packages.catalog.refresh`
- `_agnes/v1/packages.catalog.get`
- `_agnes/v1/packages.provenance`
- `_agnes/v1/packages.modelUsage`
- `_agnes/v1/packages.docs.get`
- `_agnes/v1/packages.sourcePolicy`
- `_agnes/v1/packages.skillImport`
- `_agnes/v1/applications.get`
- `_agnes/v1/applications.preview`
- `_agnes/v1/applications.adopt`
- `_agnes/v1/applications.clear`
- `_agnes/v1/additiveUi.preview`
- `_agnes/v1/additiveUi.confirm`
- `_agnes/v1/additiveUi.approve`
- `_agnes/v1/additiveUi.list`
- `_agnes/v1/additiveUi.revoke`
- `_agnes/v1/packages.list`
- `_agnes/v1/packages.inspect`
- `_agnes/v1/packages.install`
- `_agnes/v1/packages.trust`
- `_agnes/v1/packages.untrust`
- `_agnes/v1/packages.enable`
- `_agnes/v1/packages.disable`
- `_agnes/v1/packages.update`
- `_agnes/v1/packages.rollback`
- `_agnes/v1/packages.remove`
- `_agnes/v1/packages.operation.get`
- `_agnes/v1/packages.operation.cancel`
- `_agnes/v1/packages.pins.inspect`
- `_agnes/v1/packages.pins.release`
- `_agnes/v1/packages.trustWorkspace`

追加界面的批准方法要求受信的管理通道。浏览器客户端模块连接不能更改批准。

### 客户端模块与皮肤

- `_agnes/v1/skins.list`
- `_agnes/v1/skins.read`
- `_agnes/v1/skins.select`
- `_agnes/v1/clientModules.list`
- `_agnes/v1/clientModules.listAdditive`
- `_agnes/v1/clientModules.read`
- `_agnes/v1/clientModules.uiEntries`
- `_agnes/v1/clientModules.frontendPublication`
- `_agnes/v1/clientModules.callService`
- `_agnes/v1/clientModules.callEffect`
- `_agnes/v1/clientModules.handoff`

### 资源控制

- `_agnes/v1/resources.list`
- `_agnes/v1/resources.get`
- `_agnes/v1/resources.desired.set`
- `_agnes/v1/resources.operation.get`
- `_agnes/v1/resources.operation.cancel`

### 技能

- `_agnes/v1/skills.refresh`
- `_agnes/v1/skills.remove`
- `_agnes/v1/skills.priority.set`
- `_agnes/v1/skills.trust.set`

### MCP 服务器

- `_agnes/v1/mcp.servers.list`
- `_agnes/v1/mcp.servers.get`
- `_agnes/v1/mcp.servers.status`
- `_agnes/v1/mcp.servers.tools.list`
- `_agnes/v1/mcp.servers.create`
- `_agnes/v1/mcp.servers.update`
- `_agnes/v1/mcp.servers.remove`
- `_agnes/v1/mcp.servers.trust.set`
- `_agnes/v1/mcp.servers.test`
- `_agnes/v1/mcp.servers.enable`
- `_agnes/v1/mcp.servers.disable`
- `_agnes/v1/mcp.servers.reconnect`
- `_agnes/v1/mcp.servers.oauth.status`
- `_agnes/v1/mcp.servers.oauth.status.set`
- `_agnes/v1/mcp.servers.oauth.signOut`

### 扩展调用与界面

- `_agnes/v1/extension.ack`
- `_agnes/v1/extension.call`
- `_agnes/v1/channels.catalog`
- `_agnes/v1/channels.pairing`
- `_agnes/v1/channels.auth.start`
- `_agnes/v1/channels.auth.poll`
- `_agnes/v1/channels.auth.submitCode`
- `_agnes/v1/channels.auth.cancel`
- `_agnes/v1/session.channels.list`
- `_agnes/v1/session.channels.bind`
- `_agnes/v1/session.channels.update`
- `_agnes/v1/session.channels.unbind`
- `_agnes/v1/directory.upsert`
- `_agnes/v1/apis.list`
- `_agnes/v1/pluginRuntime.status`
- `_agnes/v1/pluginStreams.endpoint`
- `_agnes/v1/surfaces.mounts`

### 会话默认值与选择

- `_agnes/v1/sessionSelection.loops`
- `_agnes/v1/sessionSelection.runtime`
- `_agnes/v1/sessionSelection.reloadLocal`
- `_agnes/v1/sessionSelection.modelAdapters`
- `_agnes/v1/sessionSelection.defaults.get`
- `_agnes/v1/sessionSelection.defaults.save`
- `_agnes/v1/autoReview.get`
- `_agnes/v1/autoReview.save`
- `_agnes/v1/systemPrompt.get`
- `_agnes/v1/systemPrompt.save`
- `_agnes/v1/voice.settings.get`
- `_agnes/v1/voice.settings.save`
- `_agnes/v1/refinement.get`
- `_agnes/v1/refinement.models`
- `_agnes/v1/refinement.save`
- `_agnes/v1/refinement.skills`

### 配置

- `_agnes/v1/config.get`
- `_agnes/v1/config.oauth`
- `_agnes/v1/config.providers`
- `_agnes/v1/config.test`
- `_agnes/v1/config.save`
- `_agnes/v1/config.account`
- `_agnes/v1/config.childEngines.get`
- `_agnes/v1/config.childEngines.save`
- `_agnes/v1/config.modelSlots.get`
- `_agnes/v1/config.modelSlots.save`

### 计算机使用

- `_agnes/v1/computerUse.status`
- `_agnes/v1/computerUse.permissions.status`
- `_agnes/v1/computerUse.permissions.grant`
- `_agnes/v1/computerUse.doctor`
- `_agnes/v1/computerUse.operation.start`
- `_agnes/v1/computerUse.operation.status`
- `_agnes/v1/computerUse.operation.cancel`

### 审批授权

- `_agnes/v1/approvalGrants.list`
- `_agnes/v1/approvalGrants.revoke`
- `_agnes/v1/approvalGrants.forSession`
- `_agnes/v1/approvalGrants.revokeForSession`

### 调度与任务

- `_agnes/v1/jobs.enqueue`
- `_agnes/v1/jobs.poll`
- `_agnes/v1/jobs.cancel`
- `_agnes/v1/schedules.list`
- `_agnes/v1/schedules.receipt`
- `_agnes/v1/schedules.upsert`
- `_agnes/v1/schedules.archive`
- `_agnes/v1/schedules.control`
- `_agnes/v1/schedules.history`

运行版本检查（admin；仅允许经过认证的本机 Unix 管理请求）：

- `_agnes/v1/runtime.version.get`
- `_agnes/v1/runtime.update.check`

两个方法均只接受空对象。本机后端匿名比较运行构建内嵌提交与固定官方仓库的 `main` 引用，不调用 GitHub REST API、不使用凭据，也不要求安装 Git。没有更新说明或安装方法。
