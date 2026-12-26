# 扩展如何使用运行时能力

<!-- Handwritten contract reference; not managed by gen-docs. -->

插件可以提供运行时能力，也可以在执行工具、钩子或服务时使用宿主授予的能力。这两种操作的入口和授权范围不同。提供者的公开类型见 [`@agnes/extension-api/seams`](../src/seams.ts)，注册示例见[运行时能力提供方](../../../docs/extend/seams.zh-CN.md)。

## 提供与选择

在清单的 `agnes.plugins[]` 条目中声明 `inject: ["providers"]`，通过 `ctx.providers.register(kind, provider)` 注册实现。Profile 在 `providers.<kind>` 中按 `provider` 和可选的 `version` 选择实现。注册实现不会给插件的工具或服务增加调用权限。

| 类型 | 内核调用的合同 | 会话固定选择 | 普通扩展如何使用 |
| --- | --- | --- | --- |
| `approval` | `ApprovalSeam` | 是 | 工具用 `meta.requiresApproval` 声明审批要求。宿主负责发起请求和处理答复。 |
| `principals` | `PrincipalsSeam` | 是 | 工具和服务用 `ctx.authorize(action, target)` 查询授权决定。调用者身份由宿主解析。 |
| `billing` | `BillingSeam` | 是 | 由内核估算和记录费用。插件只能通过获准的模型接口发起请求。 |
| `checkpoint` | `CheckpointSeam` | 是 | 通过宿主提供的文件接口写入。快照与撤销由宿主管理。 |
| `artifacts` | `ArtifactsSeam` | 是 | 工具和服务通过 `ctx.artifacts` 读写产物或提交、查询和取消作业。实际操作受当前上下文授权约束。 |
| `verifier` | `VerifierSeam` | 否 | 内核在执行边界调用验证器。工具不能自行判定回合通过验证。 |
| `repair` | `RepairSeam` | 否 | 内核结合验证结果、历史和可用的计划快照决定后续操作。 |

上述类型以 `SEAM_KINDS` 为准。会话固定范围见 `PINNED_SEAM_KINDS`。读取扩展自己的投影可使用 `ctx.projections.readOwn`。需要向会话账本追加扩展事件时，声明 `eventLog` 并使用 `ctx.eventLog.append`，事件写入插件自己的命名空间。账本和工作流改进工具都不属于这七个类型。

## 不同上下文的调用范围

- [插件上下文](../src/plugin-context.ts)的 `apply` 阶段用于注册能力。通过 `ctx.self.platform` 读取装配时的平台快照。钩子的 `platform` 也是只读的 `PlatformFacts`，终端宽度等信息可能已经变化。
- [工具](../src/tool.ts)与[服务](../src/services.ts)的 `platform` 是 `PlatformView`，支持 `capability(id)` 探测。平台实现由宿主选择，配置 `providers.platform` 会被拒绝。
- `sandbox` 是单独的提供者类型。工具可以用 `ctx.sandbox.enforcement()` 查看当前隔离状态，用 `ctx.sandbox.confine(argv)` 获取受约束的参数。宿主负责选择策略。可选的 `openProcess` 取决于宿主和授权。服务只有在获准且由日志记录的副作用调用中才可能取得该端口，查询服务不能启动进程。
- 使用 `ctx.exec` 时遵守当前调用的 `timeoutMs` 和 `signal`。`ExecResult.timedOut` 为真表示执行器因超时停止了命令。字段缺失时不能据此推断命令是否超时。
- 模型访问需要单独声明和授权。参阅[工具和钩子的模型调用](../../../docs/extend/tool-models.zh-CN.md)和[后台模型调用](../../../docs/extend/background-models.zh-CN.md)。

## 版本兼容

在每个 `agnes.plugins[]` 条目中填写经过验证的 `apiRange`。例如，只依赖 5.0.0 已有接口并支持后续 5.x 的插件可以声明 `"^5.0.0"`。依赖后续新增能力时，应将下限提高到实际需要的版本，并检查可选端口是否存在。当前版本见 [API_VERSION](../src/version.ts)，各版本的行为变化见[变更记录](CHANGELOG.md)。
