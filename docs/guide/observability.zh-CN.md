# 可观测性与问题诊断

[English](observability.md) | 简体中文

AGH 在 `@agnes/base` 中提供官方 `observability:otel` 插件，由 `@agnes/observability` 实现为进程范围的 service kind。**默认关闭导出**；仅设置 collector 地址不会开启。Core 不依赖导出器。

## Observer 默认关闭

Observer 有三个通道：运维 OTLP 导出（通道 1）、用量记录（通道 2）和轨迹分享（通道 3）。在所有者至少开启其中一个之前，什么都不运行：daemon 不启动 Observer 定时器，不在 `AGH_HOME/observability/` 下写用量日志、控制、索引或投影文件，不读取会话源，新会话也不会写入 `x/observer/*` 事实。

在 Web 中打开 **设置 → 高级 → 运行诊断**，选择 **设置 Observer**（设置后所有通道仍为关闭），再在各通道卡片中只开启需要的通道（见 [Web 诊断](#web-诊断)）。客户端通过 `_agnes/v1/admin.observer.*` 下的所有者策略方法开启通道，调用时须带上预期的策略命名空间和修订号。用 `configure` 设置 `channel: "usage"`、`enabled: true` 即开启用量记录；不带 `destinationId` 时只在本机记录。把用量记录发送给接收方仍是单独的按会话授权（`activate`），并且需要已验证的接收方。运维导出通过下文的 OTLP 设置开启。轨迹分享需要已验证的接收服务和目的地（见[轨迹共享](#轨迹共享)）。没有环境变量或其他开关。

通道开启期间，此后新建的会话在创建时写入本机事实并被记录。所有通道都关闭时新建的会话不会被记录，只有所有者显式重建才会覆盖它们，且重建不授权上传。最后一个通道关闭后，新会话立即停止准入；后台工作只运行到已隔离的投递和源保留排空为止，然后停止。已写入的记录按常规保留规则留在磁盘上。`AGH_TELEMETRY_DISABLED=1` 或 `true` 会拒绝外发用量和轨迹分享，本机用量记录仍可开启。

## 开启 OTLP 导出

导出只经由 daemon 所有者运行。需要：已设置 Observer；在 OTLP 设置中开启导出（Web 中 **运维导出（OTLP）** 下的 **导出设置**，或 `_agnes/v1/admin.observability`），这会把 collector 记入所有者策略；并为每个会话授权（卡片中的 **授权**，或以 `channel: "otlp"` 调用 `_agnes/v1/admin.observer.activate`）。只导出授权后开始的轮次。请通过这些界面修改设置，不要手工编辑：导出只使用所有者策略中记录的设置。

设置保存在私有文件 `AGH_HOME/observability.json`（通常为 `~/.agh/observability.json`）中：

```json
{
  "enabled": true,
  "endpoint": "http://127.0.0.1:4318",
  "redaction": "metadata",
  "headers": { "authorization": { "secretRef": "env:AGH_COLLECTOR_AUTH" } },
  "batchSize": 512,
  "batchMs": 5000,
  "queueSize": 1024,
  "timeoutMs": 3000,
  "shutdownPolicy": "flush"
}
```

请求头只接受 `env:NAME` secret ref；值放入服务进程环境，禁止明文写入配置。找不到 secret 时安全退避。端点为 HTTP(S)，禁止用户名、密码、query 或 fragment。可选 tracesEndpoint / metricsEndpoint / logsEndpoint 是完整 signal URL；endpoint 为自动追加 /v1/traces、/v1/metrics、/v1/logs 的基础 URL。不会读取明文 OTLP 请求头环境配置。OTEL_SDK_DISABLED=true 强制关闭。

默认在排队达到 512 条或最老待发记录等待 5000 毫秒时调度发送，以先到者为准。空队列不发送；在途请求与重试退避优先。这是调度阈值，不是送达时限。batchMs 和 timeoutMs 为 10–30000 毫秒，queueSize 默认 1024 条、可设为 1–16384 条，batchSize 为 1–queueSize；单个请求最多包含 512 条记录，按 signal/resource 分组可能更少。队列另有包含在途记录的 1 MiB 上限。shutdownPolicy 为 flush（默认）或 discard，timeoutMs 停止后续关闭尝试，但无法证明原 scope 清理完成时仍保留待完成状态与计费。溢出、永久拒绝和部分拒绝增加 drop 计数；可重试故障保留记录，以带抖动的指数退避重试，最长 30 秒。Agent turn 不等待 collector。

默认子会话工厂仅在 Core 能证明原工具或 loop 调用时记录本机来源。关联证明缺失或过期时，普通会话仍可使用。Observer 开启期间，本机连续性修复在后台运行，只开启本机用量记录时也会执行；原工作尚未排空时可能等待。origin 元数据不继承父 grant、不开放内容预览，也不把 delegated fork 变成根。导入或复制的历史需要显式新登记和新 grant。

## 子代理的 OTLP 导出

用 `subagent_spawn` 启动的子代理以自己的子会话运行。运维导出开启期间，所有者可以为仍存活的子代理单独授权 OTLP 导出，与父会话分开。Web 的 **Observer** 区块不提供此操作：它的会话选择器只列出会话列表中的会话，而会话列表不含子代理。也没有对应的 CLI 命令。请以父会话所有者的身份，用子代理的会话 ID 调用所有者方法：

1. `_agnes/v1/admin.observer.enrollContinuation` 带 `reason: "fork"`，记录子代理自己的本机身份。
2. `_agnes/v1/admin.observer.activate` 带 `channel: "otlp"` 和 `get` 返回的 OTLP `destinationId`，为其授权。
3. `_agnes/v1/admin.observer.revoke` 带 `channel: "otlp"`，结束授权。`get` 显示状态：登记前为 `blocked`，登记后为 `local`，授权期间为 `active`。

与其他所有者变更一样，`enrollContinuation`、`activate` 和 `revoke` 都带上预期的策略命名空间和修订号。

- 子代理只在自己的授权下导出，从不继承父会话的授权。为父会话授权或撤销授权不改变子代理的授权，反之亦然。
- 只限 OTLP。对子代理的用量和轨迹授权，以及用量记录方法（`usagePage`、`status`、`rebuild`、`discard`）都会被拒绝。子代理自己创建的子代理不能授权。
- 授权只在子代理存活期间有效。只导出授权后开始的轮次：子代理创建时运行的轮次不导出，之后的轮次（例如由 `subagent_send_message` 启动的轮次）会导出。撤销后，仍存活的子代理可以再次授权。子代理结束时，授权随之结束。在 Worker 或 daemon 重启之前授权过的子代理 ID 不能再次授权。
- 子代理导出的每条 span 和日志记录都带资源属性 `session.parent_id`。其值是父会话在该目的地下的不透明会话标识，与父会话自身记录的 `session.id` 是同一个按目的地加盐的值，因此收集端无需任何原始 ID 就能把两者关联起来。即使父会话本身没有导出，该属性也存在。根会话和普通 fork 不带 `session.parent_id`。
- 与其他会话一样，导出的是结构元数据（见[导出的数据](#导出的数据)）。
- 运维导出关闭时，以上都不运行。所有通道都关闭时，什么都不运行，也不会查询任何子代理。

## 升级说明

- **Observer 默认关闭。** 升级不会开启任何通道。在所有者设置 Observer 并开启某个通道之前，不记录也不导出任何内容。
- **需要重新开启 OTLP 导出。** 导出现在只经由 daemon 所有者策略和按会话授权运行。已有的 `observability.json` 即使为 `"enabled": true`，设置会保留，但不导出任何内容，Web 中显示为 **已保存，未生效**。请设置 Observer，打开 **导出设置**，先关闭再开启导出，然后为每个会话授权。
- **日志不再带 trace 关联。** Host 日志条目和 Host 审计记录不再包含 `traceId` 和 `spanId` 字段。
- **Session Log 上传是另一个设置。** **设置 → 通用** 中的 **在使用模型API时上传Session Log**（`telemetry.json`、`_agnes/v1/admin.telemetry`）保持不变，与 Observer 相互独立。
- **旧版授权等级不变。** `agh consent` 仍以原格式保存 `telemetry.consent`。`ANON` 和 `FULL` 不会开启任何 Observer 通道；命令会提示 Observer 权限单独管理。

## 导出的数据

已提交且获得准入的事件产生 session → turn → step → model/tool spans 与关联的 OTLP logs，已记录边界使用账本时间戳。Resource 包含 service/version，以及按目的地隔离的 workspace/session/pin/generation 哈希；任意版本别名和路径不输出。进程范围 `observabilityKind` 仍可替换导出器，原有必需 SPI 调用兼容。Host 在任何所选导出器接收事件之前执行强制隐私过滤；Core 不执行网络导出。

官方运行时要求由服务端拥有的实时 scope，绑定目的地、授权代和原始逻辑轮。仅启用设置不授予会话导出权限；缺少 owner 准入或发送钩子时，生产导出器不发送。每条排队记录保留原 scope。scope 检查是可重复调用、只读的当前权限谓词，在采集和每次发送时复核，不消耗单次请求票据。在解析请求头并异步检查授权之后，传输层复核当前目的地/配置，并在启动请求前立即调用该严格同步检查。撤销会清除该 scope 的待发记录并尽力取消在途请求；未结算请求继续占用容量。换目的地不能让旧 scope 改投。受支持的合成连接探测不发送会话数据，也不建立会话准入；当前 daemon owner 明确返回连接测试不可用。

除非当前目的地 scope 的本地、可重复调用 `contentAllowed()` 谓词同步返回 true，否则所有所选导出器只接收闭合结构元数据。权限缺失、拒绝、抛错或返回异步值均不能开放内容；仅设置 content 不授予权限。官方导出器的 `redaction: "content"` 仍是额外上限。通道 1 把完整 `event.data` 作为一个预览值，覆盖任意 request、参数、结果和扩展载荷：首次脱敏前的原始 JSON 最多 16,384 字符，进入所选 SPI 前的脱敏值最多 4,096 字符，深度最多 64、节点最多 65,536。超限整个预览省略；任意 actor attributes 和部门载荷不输出。原始本地事实和独立完整轨迹过滤器保持原样。内容策略失效会中止旧 scope；官方已排队内容还会在异步授权后、发送前重新检查实时内容权限。凭据字段、已知 secret 格式、引用的 header 值、凭据环境变量值和私有状态根始终被脱敏。重启后先重建相连父子会话的污染状态；未知的 memory/隐私状态只传结构。导出器不读取私有文件。 当前默认 daemon 路径尚无可证明已排队内容的整组关联会话隐私仍有效的所有者端口，因此即使 `redaction` 为 `content` 也只导出结构元数据；grant、配置和物理策略检查不能开放预览。库或自定义可信 scope 仍可提供其支持的真实实时内容证明。

`AGH_HOME/observability/identity.seed` 中的私有 32 字节随机种子派生目的地盐和身份哈希，种子不外发。不安全或不可读的种子状态阻止采集，不回退为无盐哈希；丢失种子会丢失身份连续性。独立显式 API `createObservability(config, { home })` 可提供可信私有 home；未提供时使用临时身份，不承诺跨重启稳定。该独立 API 不建立 Harness 授权准入。

同进程/home 的代际租约共享水位和队列。关闭、更换目的地或改变脱敏级别会清除旧队列并计数，同时重置活动采集和关联。旧请求的迟到完成不能把新配置标记为成功。同目的地代际重叠保留序号水位。队列、关联与绑定会话数量均有界；规范切面不可用或元数据被淘汰时会丢弃并计数。进程崩溃可能丢失队列。经过认证的 scoped 请求若无法证明原始网络清理，会保留请求、字节与 scope 配额，并且不会越过未知执行重试；旧的非 scoped 尽力请求保留其普通重试行为。此尽力通道不替代账本或持久授权/回执机制。

Host 消费可信、精确切面的规范调用视图，并在可选 `observeCanonical` SPI 之前调用唯一的 `mapGenAiAttributes`。官方导出器不再从原始 `cost/ledger` token 字段计数。字段固定于 [GenAI 语义约定 e6658f1](https://github.com/open-telemetry/semantic-conventions-genai/blob/e6658f14c9d9ea0760825f029cb82e7673f48fab/model/gen-ai/spans.yaml)：input 包含一次缓存读写，output 已包含 reasoning，未知数值省略，规范费用单位/来源/完整性原样保留，不估算费用。修正以相同原调用身份输出替换 gauge 和关联记账日志，不重复累加替换总数。缺少精确模型关联时关联原始轮次，不猜测当前模型。可选的仅记账 `observeCanonicalRevision` 通道接收经过认证的新语义修订，保留按目的地加盐的稳定原始 call/turn 标识；原始 span 关联被淘汰后省略不可用的 trace/span 标识和历史资源，不重放旧 span，也不重复累加替换总额。

公开标识符白名单 v1 包含精确的规范模型字符串 `gpt-4.1`、`gpt-4.1-mini`、`gpt-4.1-nano`；这是保守的隐私白名单，不是完整模型目录或 provider 证明。未知 provider/operation 省略。工具明文标签修订 v1 仅覆盖 `@agnes/base@0.0.0` 默认 `read`、`write`、`edit`、`shell`、`todo` 定义，并要求独立 owner 证明匹配原始 SHA-256 定义指纹。名称相同、不同包版本/配置和任意别名均不能证明内置身份。原始标签和指纹不交给所选导出器；规范工具语义分类仍由原始不可变规则决定。

## 导出支持包

```sh
node agnes.mjs diagnostics export --out diagnostics.json
node agnes.mjs diagnostics export --session SESSION_ID --out diagnostics.json
```

需要通过本地 owner 连接访问 daemon；指定 session 时再次检查 owner 的会话权限。CLI 在本地以私有权限原子写入文件，输出路径不会传到服务器。

有版本的包包含 AGH/Node/平台版本、可用的 profile/composition hash、generation 状态与计数、安全 doctor 状态、近期错误 ID、最后 100 条允许的审计元数据。指定会话只额外加入其哈希、最后序号和哈希后的 loop/generation pin。不包含对话账本、文件正文、凭据、异常消息、堆栈或原始 audit detail。worker 不可用时明确显示，导出不会启动 worker。

App Server 方法 `_agnes/v1/diagnostics.export` 支持可选 `sessionId`、`limit`（1–500 条审计记录）、`diagnosticId`。边界规范化的错误进入 4096 条进程缓冲；CLI 和生产 daemon owner 在 `AGH_HOME/diagnostics/errors.jsonl` 持久化安全错误元数据，并回放启动前错误。导出合并 journal 与进程缓冲；按 `diagnosticId` 精确查询过滤保留的进程缓冲及有界近期日志，不扫描完整持久历史。不会持久化异常正文。独立 SDK 嵌入若需要其进程自产错误跨重启查询，应通过公共 `observeDiagnostics` 合约安装持久 sink。sink 失败会标记 `diagnosticUnavailable`。

进程缓冲最多保留 4096 条错误。日志读取的条目上限限于 1–1000，最多扫描最近 `limit × 4096` 字节；精确 ID 查询使用 limit 1。因此重启后旧 ID 可能不可用，即使日志行仍存在。审计文件另有末尾 1 MiB 读取上限。删除 home 或日志会丢失历史。公开提交前仍需审阅脱敏包：时间、版本、摘要、平台与运行计数可能暴露部署元数据。

相关接口见[排障](troubleshooting.zh-CN.md)、[CLI 参考](../reference/cli.zh-CN.md)、[App Server](../reference/app-server.zh-CN.md)。

## Web 诊断

打开 **设置 → 高级 → 运行诊断** 可查看近期安全错误记录、复制诊断 ID，或输入完整 ID 查询历史记录。**导出诊断包** 会下载脱敏 JSON；查询后仅选择该错误。页面还显示 Worker 状态、插件代数和绑定会话数，技术详情默认折叠。

**状态检查**按运行环境、数据与安全、隔离、连接显示为紧凑分组。后台服务细带显示版本及上次检查距今时间。不可用的工作进程使用空心点，不计入分组总数。需要处理的检查会显示修复说明，并在有对应入口时提供直达链接。**重新检查**刷新本地检查；**测试模型账户**还会测试模型连接，结果显示在账户行上。

同一页面的 **Observer** 区块显示是否有通道开启；主目录尚未设置时提供 **设置 Observer**；并选择按会话设置所作用的会话（默认为当前打开的会话）。其后是三张相互独立的卡片。关闭的通道即使队列为空也显示为 **关闭**。

- **运维导出（OTLP）** 显示所有者策略中的实际状态、collector 主机、最近成功时间，以及 App Server 与会话 Worker 导出器合计的待发送和已丢弃记录数。对所选会话显示授权状态，并提供 **授权** 与 **撤销**。**导出设置** 打开下文所述的设置。所有者策略尚未开启的已保存设置显示为 **已保存，未生效**。
- **用量摘要**：**在本机记录** 开启或关闭本机记录。在配置已验证的接收服务之前，**发送到接收服务** 显示为 **不可用**。**本机记录** 按保存时的原样显示所选会话的记录，每页最多 100 条或 1 MiB；确认后可 **重建** 或 **丢弃**。两者都带上页面读到的记录状态修订号，修订号已变化时会被拒绝；丢弃会保留仍被授权发送的记录。
- **轨迹共享**：没有配置已验证的接收服务时（标准安装即是如此）显示 **不可用**。有接收服务时，**共享给接收服务** 把通道开启到该服务并显示其主机，所选会话行提供 **授权** 与 **撤销**，并显示该会话的状态（已授权、等待发送，或已阻止及原因）。

每项所有者变更都带上页面最近读到的策略命名空间和修订号。发生冲突或被拒绝时，页面显示原因和当前设置。只读连接只能看到状态，没有操作控件。这些设置与 **设置 → 通用** 中的 **上传 Session Log** 无关。

导出设置支持启用、端点、内容策略、批次/队列限制、超时、关闭策略和请求头 secret refs。当前 daemon owner 不支持测试连接，页面会如实提示；不发送任何内容，也不保存设置。受支持的独立管理适配器可发送合成 traces、metrics 和 logs，不上传会话内容、不保存草稿。保存启用配置时，实际选中的提供者须应用并验证配置后才确认。页面分别显示 App Server 与运行中会话 Worker 的最近成功、队列、失败和丢弃数；Worker 不存在或查询失败会明确显示，健康查询不会启动 Worker。local-owner 管理方法为 `_agnes/v1/admin.observability`。诊断包始终不含内容。

## 轨迹共享

轨迹共享（通道 3）把脱敏后的会话事件发送给已验证的接收服务，因此需要这样一个服务。标准安装没有配置任何接收服务，所以该通道保持不可用，Web 卡片显示 **没有已验证的接收服务，不会共享任何内容。** 所有者方法以固定原因拒绝开启：`configure` 设置 `channel: "trajectory"`、`enabled: true` 但不带 `destinationId` 时返回 `observerDestinationRequired`；目的地不是已验证的接收服务时返回 `receiverUnverified`。开启的通道 3 一定带有目的地。

如果某个安装提供了已验证的接收服务，所有者先把通道开启到该服务，再用 `activate`（`channel: "trajectory"` 和相同的 `destinationId`）逐个授权会话。每个会话都要单独授权。共享从授权后开始的下一个逻辑轮次开始，之前的轮次永不发送：授权时正在进行的轮次、它的审批续接以及之后的结算都属于历史。在发送的范围内，这类历史行、Observer 控制事实或反馈记录只以带序号和固定原因（`history`、`control` 或 `feedback`）的标记出现，不含内容。事件都经过 Observer 的强制过滤：凭据和私有根会被脱敏；带记忆、访问过私有根或有关联会话的会话只共享结构。不会读取附件或私有文件。

投递是持久的，且每个会话依次进行。脱敏后的批次（最多 64 条源事件，按每帧最多 256 KiB 发送）先写入 `AGH_HOME/observability/trajectory/` 下的私有暂存区，并在首次请求前记入会话账本。只有接收服务对该批次的持久确认才会成为账本回执，回执之后才删除暂存字节。连接中断、HTTP 429 和 5xx 会以有上限的退避重发同样的字节；响应丢失后重试不会产生第二个回执。冲突（HTTP 409）或其他拒绝会阻止该会话的共享并保留批次，会话行显示为已阻止。daemon 重启后，同一授权继续投递同一个保留的批次。撤销会话授权会删除尚未发送的字节；接收服务已确认的内容无法收回。关闭通道 3 会以同样方式撤销持有未发送字节的授权并删除这些字节；重新开启后每个会话都要重新授权，之前的轮次仍然永不发送。

## 模型调用计时与辅助用量

调用详情区分整轮耗时和 provider 调用观测。新增字段均为可选毫秒值，使用同一 provider 时钟；未观测字段和旧记录保持未知。

| 字段 | 观测口径 |
| --- | --- |
| `prepareMs` | provider 入口至其本地请求准备结束、初始采集开始之前，不含 Core 上下文准备。 |
| `dispatchMs` | provider 入口至首次观测到实际传输发送的偏移，位于请求采集之后；不是额外可相加的阶段时长。 |
| `firstOutputMs` | provider 入口至首次向调用者提供解码后输出的偏移，包含推理、工具和媒体，不是纯服务商 TTFT。 |
| `outputMs` | 首次可见输出至适配器终态事件。 |
| `finalizeMs` | 适配器终态事件至适配器和轨迹采集清理完成。 |
| `providerCallMs` | provider 入口至清理完成，不是整轮耗时。 |
| `captureMs` | 等待采集钩子的时间区间并集，包含失败与重叠回调；与其他字段重叠，不可重复相加。 |

已有 `ttftMs` 与 `durationMs` 保留原采样点：初始采集结束后起算，分别采样于首次解码文本/工具输出与 usage。它们包含适配器本地工作，不代表纯服务商耗时。不会用旧样本或账本时间戳反算新阶段。

观测到 `usage` 后立即交付，避免等待清理期间取消而丢失真实账单。正常 `done` 可携带完整计时；错误仍即时可见，仅携带已知计时，清理在 `finally` 中执行。终态计时经过校验，终态后不发新事件。Core 的默认 Loop 与通用 Loop 使用同一个 ModelExecution 传输和结算路径：即时保留 usage，并将终态计时合入同一条费用记录，只调用一次 billing。取消时使用已知的真实用量结算，无需等待 provider 清理。后台标题记账也将终态计时合入已有费用记录。完成前取消时，未观测的收尾字段保持未知。

用量面板将后台标题调用与编号的回复调用明确区分，折叠摘要也标明标题调用。真实 token、credits 和费用仍计入总量；标题调用不代表回复进行了第二轮推理。

本地运行时将有界的生命周期信息写入 `data/audit/runtime.jsonl`（2 MiB，另保留一个轮转文件）。Worker stderr 只记录有上限的字节计数，不记录原文。本地所有者客户端可用 `{"runtimeLog": true}` 调用 `_agnes/v1/diagnostics.collect` 将其加入诊断；不带此选项仍返回原有 daemon/host 两份日志。Web 日志包请求此可选日志，并兼容旧服务端。

## 用量观测与公开文本延迟

Token 的五个桶新增可选观测元数据：`reported`、带版本化规则的 `derived`、`unsupported` 或
`unknown`。旧数值总量继续保留以兼容客户端。没有观测元数据的零值仍然未知，明确报告的零值才是
测得的零。规范投影使用整数或 null；任一参与调用缺失某桶的观测，该聚合桶就是未知。已知部分
总量仅供本地解释。credits 与 USD 微美元账单分别保留，只有明确的每美元 credits 换算因子才能
进行转换。本地账单、credits、预算与用量面板按传输层报告的 token 数估算，不论其观测状态。
规范投影只在每个 token 桶都已证实时才计入此类估算，否则该费用为未知而非零。真实 gateway
账单（包括零费用）不受 token 未知影响。

内置 Pi 传输库在 AGH 收到用量前，会把缺失字段归一化为数值零，且不保留每个桶的存在性。
因此这些数值当前保留未知观测：本地仍据此估算费用，规范投影则把该费用报告为未知。自定义 adapter 可在其传输契约提供明确证据时
提交显式观测。旧账本行不会通过猜测零值被升级为已观测。

`firstPublicTextMs` 使用同一个后端单调时钟，测量从 provider 调用入口到首个非空公开助手文本
的时间。推理、工具调用与媒体不算公开文本；该指标不含浏览器渲染与到浏览器的网络延迟。
`firstOutputMs` 保留原来更广的输出定义。逻辑轮的标量选择最早产生公开文本的调用，并保留其调用
序号。更早调用的文本存在性未知，或选中调用缺失计时，都会使标量未知；不能用稍后已测量的调用
替代。纯工具轮显示 `no_public_text`。审批恢复沿用原逻辑轮；计算该指标不会保留文本内容。

计时可由可信且通过 schema 校验的 `cost/ledger` 调整补充；调整引用原始费用行，仅补充计时的调整使用零费用差额。原调用的调用顺序保持不变，实时与重放汇总在同一来源截点更新。通用扩展载荷不能完成计时观测或创建规范修订。

共享纯记账投影按 effect 去重，调整只作用于被引用的原行，后台与子会话的自身费用分别归属，
不进入导出轮次的自身总量。本地会话视图可显式纳入其他 lane，并展示其分项。不可变规则及其摘要
绑定每个规范修订；重建必须使用原规则、已提交的费用事实与受支持的确定性实现。这些数据契约
本身不会启用 Observer 外发；真实接收端的验证仍是独立前提。

v1 side-call API 仍要求数值 credits。用量未给出 credits 时，按其冻结的旧报价计价，并带有 `creditObservation: 'quote'`，未知价格的兼容零值也带此标记。本地账单与树预算像其他支出一样按此数值结算；规范费用保持不完整。terminal 与 cost 行必须和已提交的原报价一致。

当前 daemon 策略所有者在经过认证的上下文通道不可用时拒绝正向 OTLP 保存与测试；关闭状态草稿仍可通过受保护的旧管理方法保存。usage 和 trajectory 分别维护策略 floor。标准安装不提供外部接收批准，外部 usage 和轨迹共享在可执行组装层验证真实接收契约之前都不可用。冷策略读取不会启动 Worker 或执行恢复。启动时 `AGH_TELEMETRY_DISABLED=1` 或 `true` 在所有者 checkpoint 转换成功后持久使既有 usage/trajectory grant 失效；移除覆盖值后必须重新激活。其他非空值属于配置错误。重启、配额及失败边界见[后端授权](../develop/observer-authority.zh-CN.md)。
