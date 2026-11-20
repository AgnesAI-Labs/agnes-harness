# Observer 后端授权

[English](observer-authority.md) | 简体中文

Observer 控制事实只能由既有会话写者产生。Host 的内部专用命令经过会话代际路由、经过认证的 Worker 分发器和监督进程的所有者检查。命令不向插件提供任意追加能力，也不打开第二个账本写者。监督进程在冷准入时把内部 Observer 用途标记传递到 Worker 的打开及休眠唤醒路径。Host 暂缓历史待生成标题的模型调用，在真正的普通执行开始时恢复；已经运行的会话保留既有后台所有权。Observer 命令不会运行会话轮次。

`installRules` 从可信的固定版本注册表解析完整规则快照，计算摘要后写入本机账本。普通会话同时初始化随机 stream 和连续性见证。已知的仅本机策略可以没有任何启用的外部目的地；本机初始化不需要外发同意。导入和 fork 的历史必须显式登记新的连续分支。`bindLocalRebuild` 只绑定本机历史重建范围，不能产生外发授权。

`activate` 检查当前所有者策略修订，在与轮次准入共用的 `SessionImpl.locked` 中分配 stream、epoch 和 grant cut。`setRulesBoundary` 只能选择已经安装的规则，并撤销既有通道授权。逻辑轮始终绑定其首个物理 `turn/start` 之前的规则和 stream；审批恢复和延迟结算不能让旧活动重新取得资格。`observerTurnAdmission` 从后端验证过的完整提交前缀推导绑定，并沿同一 lane 内明确的 `continues.turn` 链定位首个开始。导入历史只能证明排除，不能证明授权。

所有 `x/observer/*` 事件都属于保留控制事实。已知事件使用闭合协议 schema，未知名称被拒绝。普通扩展、循环事件和通用 Worker append 不能写入这些事件。原生导入保留序号，把权限行替换为无权限的不可信导入行。Host feed、官方 provider 和旧轨迹出口会在导出器收到内容前排除 Observer 和反馈控制事实，包括惰性导入包装中顶层 `originalType` 指向 Observer 或反馈控制事件的情况。

## 连续性与请求准入

可信组装层提供位于 home 之外的私有登记根目录，以及规范化的 home、profile 和持久化位置。登记文件绑定平台文件身份、stream、已见证的源序号和摘要、策略修订及待确认清单身份。文件通过私有权限、原子替换和同步落盘更新，并拒绝与受管理的 home、数据及备份根目录重叠。同一登记位置的普通重启可以保留 stream。不同位置的副本、缺失见证、可检测的回退或文件身份变化不能恢复被复制的发送者。显式登记会记录新的 stream 和已验证的本机 lineage，不继承旧授权。

见证 I/O 不占用轮次准入锁。只有账本中的 grant 或 prepared 事实还不能发送；见证必须先可靠持久化。见证失败只阻塞 Observer，普通会话写者仍可继续。登记根目录进入实际组装的导出隐私上下文，包括父子会话的内容污染传播；它不会改变既有会话不可变的工作区沙箱身份。

进程内请求助手在写者边界内重新检查所有者、策略、stream、目的地和 epoch，然后同步调用请求开始回调；等待请求结果时已经释放写者锁。监督进程中的真实发送者还必须持有每 home 的请求闸门：在等待向 Worker 转发撤销、禁用、目的地或规则变化之前，`observerFenceRequests` 必须同步关闭该闸门。每次请求都要取得并重新检查同一个闸门。Worker grant 快照本身不是跨进程准入协议。

控制状态重建只保留三个通道的当前事实和 epoch 最大值、最多两份精确引用的规则快照，以及一份被请求的清单。每次控制查询只请求一行，没有总历史条数上限。查询在轮次锁之外进行，遍历时协作让出；写者 head 改变时重新读取。精确历史引用可能需要线性查找；生产控制索引和原始字节分页准入仍由所属后端负责。

## 组装与上线

`ObserverAssemblyOptions` 是可信可执行程序的组装输入，经 Worker 启动和 Host 组装传播。它提供所有者和当前策略校验、固定规则查找、连续性、源完整性、发送者 fencing，以及内部清单和回执能力验证。缺失或未知的外部策略会拒绝 grant。请求准入还必须注入后端正式接纳的 `ObserverReadPort`，不能用会话控制扫描代替。完整性和隐私读取在轮次锁之外进行，请求开始前再检查当前 head、grant 和所有者。缺失清单或接收端证明时，prepare 和 acknowledge 默认拒绝；JSON 通过 schema 校验不等于通过权限验证。`AGH_TELEMETRY_DISABLED=1` 或 `true` 在进程启动时读取一次，不受所提供设置影响，禁止 usage 和 trajectory 授权；其他非空值属于配置错误。已知的仅本机策略仍可初始化本机规则和身份。

守护进程在既有 home 所有权锁下安装一个后台协调器。追加、会话和子任务钩子只提交有界唤醒提示；每五秒的对账也会发现丢失的提示。源读取通过经过认证的专用 Worker 请求/回复通道，使用实际选中的持久化 provider。缺少或不完整的 Observer 能力会拒绝观察，但不会切换数据库或阻止普通会话。可执行程序在既有 home 独占锁下安装所有者；缺失或不可信策略保持未知，直到显式登记，不伪造 revision、凭据或外发同意。

原始与规范化源都可选地提供固定 cut 的显式只读事务快照。操作串行执行，每页最多 64 行、1 MiB，单行最多 4 MiB；JSON 遍历最多深度 64、65,536 个节点。同一事务内的完整性验证只向前推进。验证游标与连续读取游标独立：先验证末尾后，第一次扫描仍可从序号 1 开始。只能查询当前已验证 cut 的摘要。关闭或取消会停止并排空操作，在读取另一个会话前释放事务；已经返回的摘要仍标识原有精确 cut，但不能证明新事务的内容。没有快照能力的 provider 保留正确的有界分页语义，不获得可扩展追赶性能承诺。

隐私重建与投递使用不同的快照。投递事务必须独立完整验证固定 cut，并与重建摘要一致，之后才能释放候选事件。head 改变时也要重新验证上一个 cut；head 未改变时不会重复扫描源。新 cut 的对账仍可能重读完整前缀，因此持续追加成本、大数据追赶吞吐和 WAL 保留仍须通过性能验收。跨事务或文件变化不会复用验证证明。

`ancestry` 仍只描述继承的原始前缀所有权。可选 `privacyParents` 只描述委派隐私关系，包括使用全新日志的子任务：同一快照内读取有界父身份及其真实已提交 head。它不能拼接父日志、转移开销或 pin，也不能继承 grant。父 head 超过本次对账 cut 时，该家族必须等待验证；自定义 provider 缺少关系证明时只能外发结构信息。缺失私有根或工作区权威会拒绝外发。缺少持久所有者证据的历史 memory 内容始终按结构信息处理。

可信本机 `onContext` 接收有界、已验证的重建页，包括历史规则和控制事实。可信本机 `onCommitted` 接收新提交的原始事实，保留 memory 使用量；默认守护进程所有者从两者物化已准入的本机用量，且都不暴露给导出器。独立的 `onExport` 必须取得当前服务端资格证明，并在任何官方或自定义导出器之前应用共享的私有路径、凭据、控制事实和 memory 强制过滤。绑定资源不传递原始工作区或私有根目录。这种后台安排使交互等待不受缓慢或抛错的异步导出器影响；任意受信任的同步插件代码仍可能阻塞所在进程。

协调器先收集家族关系和当前隐私元数据，再检查源事件；每个会话都使用整个关联家族的私有根并集。新增家族私有根会触发历史重检，并再次核对原 cut 摘要。家族元数据缺失时只扣留受影响家族，其他会话仍可继续。memory 私有上下文会污染整个家族，但不会改变另一个会话自身的 `memory` 标志。

本机批次仍保留五个字段，其中 `privacy` 的 `ObserverSourcePrivacy` 包含有效家族 `privateRoots`、源 `memory` 标志和可选 `tainted`。在 `onContext` 中，只有已经证明的污染才标记为 `true`；缺省表示尚未解决，不能作为内容公开的证明。完成全部重建并验证新的投递 cut 后，`onCommitted` 和可信守护进程 `onExport` 适配器才接收明确布尔值。投影和完整轨迹消费者必须为后续不含路径的负载保留家族污染，拒绝未解决上下文，并对自身完整有界源应用共享强制过滤；通道一预览截断不能充当完整轨迹源。插件绑定或观察之前必须去掉这些私有根及原始本机上下文。

守护进程的独占源预算覆盖整个快照生命周期和所有 Observer 授权转发路径，包括重叠的 Worker 代际。Host 也串行执行源工作；只读取元数据的 privacy 查询不占此通道。策略变化先封锁请求，再等待预算；Worker 生命周期变化会同步取消旧协调器和请求尝试。嵌套连续性回调只能为精确的当前授权会话，以及经过认证的当前 Worker 连接与代际读取。它只协调资源，不产生线上的权限。页回调只可等待本机非源 I/O：递归源读取或需要重建源的写者调用会立即拒绝。后续 prepare、admit 和规则工作必须在快照关闭后、回调上下文之外执行。

home 请求闸门保存一次性尝试，绑定精确 grant、所有者代际、会话、通道、目的地、stream 和 epoch。收到写者认证回复后，在真实请求开始前同步重新检查当前 home 闸门。撤销在转发写者命令之前封锁待处理尝试；迟到回复不能重新打开它们。快照取消使用明确的 Worker 取消帧，清理始终绑定原 Worker 代际及创建租约的精确内部 Host。冷会话打开不能重新路由已有租约。快照创建同时接收调用者和 Host 生命周期取消信号；原所有者绑定必须保留到关闭排空完成。

实际 scope、来源、provider 和网络证明齐备时，默认所有者支持普通根会话的经过认证 OTLP 元数据，也支持存活常驻子会话在其自身授权下的经过认证 OTLP 元数据（见[存活子会话的 OTLP 授权](#存活子会话的-otlp-授权)）。其他子会话/委派来源以及缺少整组关联会话实时隐私证明的内容仍被拒绝。外部 usage 需要可执行程序验证真实接收契约；trajectory 的实际 catalog/来源钩子缺失时仍不可用。这些边界不构成完整功能或性能验收。完整机器或虚拟机连同 home 外的登记一起复制，可能与普通重启无法区分；操作者必须在继续使用克隆前显式登记新分支。本机见证不是防克隆的分布式 fencing 服务。


## 默认关闭

只有在已落定的所有者策略中至少开启一个通道时，Observer 才运行：`channels.otlp.enabled`（运维导出）、`channels.usage.enabled`（用量记录；`destinationId` 另外选择外发路由，发送仍需要按会话授权）或 `channels.trajectory.enabled`。不带目的地开启的 usage 只做本机记录，所有者快照报告 `local` 状态，`AGH_TELEMETRY_DISABLED` 不会拒绝它。没有环境变量或单独开关。

daemon 与每个 Host 读取同一份物理策略。daemon 的策略运行时在有界刷新后回答开、关或未知。Host 在每次打开会话时通过 `@agnes/system-node/observer-policy-current` 同步判断一次：已落定的策略单独决定；configure 提交过程中，磁盘上的策略和正在提交的目标都必须开启某个通道，因此关闭操作在写入目标后立即停止准入。未知、缺失或不安全的元数据不准入任何会话。这次打开用同一个答案决定其 origin generation 和本机事实。

所有通道关闭时，daemon 不启动 Observer tick，不打开用量存储，也不读取或固定任何源。新会话不会写入 rules、identity、local-admission 或 child-origin 事实，Host 也不发送每次追加的唤醒提示。对从未记录过的 home，查看器读取返回空的 out-of-scope 视图，不创建文件。所有者操作使某个通道处于开启状态时启动 tick。最后一个通道关闭后，tick 停止发现和源读取，等待已隔离的投递和 OTLP scope 结束，释放每个会话的检查源保留（记录保留仍按保留规则处理），然后停止。未知或提交中的读取保持当前模式。daemon 启动时，若先前开启期留下本机用量状态，会同样排空一次；关闭期间显式执行的重建或丢弃之后也同样排空。仅本机的用量不持有会话授权，后台授权恢复不会为它打开会话。

## Home 策略与当前 usage 权限

六个所有者管理方法共享全局 namespace/revision CAS，并分别维护三个通道的最小 grant revision。完整 grant 保留原签发修订：其他通道的配置不会改变它；受影响通道要求 floor ≤ 签发 revision ≤ 当前 revision，且原始 stream、epoch、cut、目的地及 actor 全部匹配。namespace 登记盘点所选源的所有历史身份，只从有效、特权的 grant/revoke 事实取最大值；rules、identity、prepared 和 receipt 不会把 UI 修订写成源最大值。home 外见证绑定完整的当前提交 head 及其源最大值。

默认 daemon 所有者接入既有 usage issuer 和请求闸门。冷状态只读有界的已有元数据及当前所有者的温热状态，不启动 Worker、不扫描源、不修复存储、不探测接收端。缺少 OTLP 上下文准入或 trajectory catalog 证明时，正向操作明确拒绝。usage 必须具有可执行组装层提供的真实接收契约和最新路由/认证证明；标准安装不预置外部接收批准。持久指纹绑定规范目的地、契约版本以及权威的路由/认证/secret-version generation，只包含 secret 引用标识，不含 secret 值。即使目的地 ID 与 enabled 未变，证明变化仍要求显式配置并提升受影响通道 floor。

普通后台恢复只在核对当前源连续性、实时 Host actor/owner、接收端、namespace、floor 及原 Worker/Host 后恢复同一个完整 grant 和原 prepared 重试，不追加 grant。启动时 `AGH_TELEMETRY_DISABLED=1` 或 `true` 会立即拒绝 usage 和 trajectory，取得私有优先级 Worker ACK，再通过同一所有者队列及精确 checkpoint CAS 原子提升两个 floor，保留 enabled 选择、独立 OTLP 和本机用量。移除覆盖值后必须重新激活，旧 grant/batch 不恢复资格。未知、只读或配额失败继续拒绝，不报告持久覆盖成功；其他非空环境值属于配置错误。

home 生命周期内只有一个物理预算，覆盖 usage control/projection/records、policy、准备 checkpoint，以及由这些路径引起的 registry 和临时峰值，最多十六个固定账户并保留既有 1 MiB 控制预留。Worker 换代复用已准入盘点，未知计费不得重置。每会话源连续性见证属于源授权存储，不纳入此派生 usage 配额。私有 checkpoint envelope 连同 wrapper 总计最多 16 KiB，并绑定实际 home 外 registry。不安全、未来版本或绑定不符的元数据不会被修复成权限。同步 current 检查会读取有界的私有元数据和物理身份；本次不作性能验收声明。

私有所有者源命令精确绑定 operation、input、run ID、credential、session、namespace/revision 及原 Worker/Host。对外结果未知会立即撤去权限，但仍占用 home 源预算，直到原认证回复及 drain，或预先捕获的原进程真实退出证明完成。网络 current/请求开始检查不能借用这个临时命令上下文。既有异步 Host 授权仍可能占用普通父 mutex，优先策略拒绝不能穿透该普通 held-lock 限制。物理绑定检查拒绝普通所选文件替换，但不能证明未观察到的文件系统 ABA，也不能区分包含 registry 的整机克隆。

## 本机规范用量

Observer 开启期间，普通新会话的钩子启动首轮之前，唯一 Host 事实生产者提交原始规则、随机 stream 身份，以及闭合的 `x/observer/local-admission` 标记。标记引用规则与身份的精确序号。准入只等待这些本机账本事实，不等待监督进程、home 外见证、派生文件或网络。导入、继承分支及跳过后台写者或会话启动钩子的会话不会自动准入。仍存活的 Host 创建能力可稍后在源租约之外登记首次外部见证；重放标记不能恢复该能力。显式验证的 continuation 在新分支追加本机边界，不更改继承历史。

守护进程在可能失败的检查之前 pin 实际选中的源 provider，并使用已验证、有界的原始页重建。Core 为纯函数和索引驱动保留同一逐事件语义转换。不断增长的 effect、原始 cost、推理、工具、调用、调用区间和时序堆分别存入索引单元。每个事件的游标、状态、规范修订候选和 changed-call 快照在一个事务内发布。规范字节由原始规则快照决定，格式为 JCS UTF-8 加 LF；当前价格或工具配置变化不会重写历史。原 `v1` 空工具分类表仍可重放。历史重建固定使用原绑定当时的身份；后续 continuation 身份不会改变这些字节。纯函数序列化轮状态采用派生布局版本 2；不兼容布局会明确拒绝并要求从源重建，不改变账本或规范记录版本。

本机所有者只在重建完成并关闭源租约后发布 proof。规范调用读取器只读取已经验证的精确 cut 快照和独立的可信原始工具指纹，不在 export 中读取源或调用写者。cut、源摘要和投影代际都是证据，不是发送权限。官方及自定义导出器仍须另有存活的所有者授权，覆盖原始逻辑轮和目的地资格；缺少授权则拒绝投递。缺少原始 spawning-parent 证据不会让子会话变成根会话。

全部本机用量存储共享一个默认 256 MiB 配额（范围 16 MiB–1 GiB），包含规范分段、投影与控制索引、日志、临时发布文件和通道专属的外部准备 checkpoint。最后 1 MiB 留给控制操作。启动时先盘点所有自有组件及外部 checkpoint，再允许恢复分配索引页或临时文件。控制引导路径先持久化计划 hold 并 pin provider，随后才打开普通投影存储；写者锁字节在发布前预留。配额失败保留源 hold，且仍可通过控制存储读取本机状态。准备 checkpoint 独立于会话连续性中的 prepared IDs，绑定精确 namespace、journal identity、sequence 和 digest。旧 checkpoint 证据缺失会隔离外发，但已验证的本机记录仍可读。可丢弃的投影索引每次打开均重建；规范、prepared、accepted 字节各自的权威边界保持不变。正因为每次都重建（投影由已验证的来源重建，记录存储与普通控制索引由各自已同步的日志重建），这些索引不发布根：其页面在固定上限内留在内存，更冷的页面溢出到私有文件，这些文件计入同一配额，读回时只接受与内存中记录的长度和摘要一致的页面。带 checkpoint 的轨迹 catalog 仍保留其已发布的磁盘索引。

以下所有者 RPC 要求经过认证的本机管理权限和会话所有权；修改还要求写管理权限及可写配置。它们不会启动模型轮次。

| `_agnes/v1/admin.observer.` 后的方法名 | 输入 | 输出 |
| --- | --- | --- |
| `usagePage` | `sessionId`，可选 `cursor` 和 `limit`（1–100） | 持久规范记录字符串、状态和可选游标；整个编码响应不超过 1 MiB。 |
| `status` | `sessionId` | 本机状态、修改 revision、源保留状态及固定失败原因。 |
| `rebuild` | `sessionId`、`expectedRevision` | 唯一写者固定历史 rebuild binding 并完成重建后的新本机 revision。 |
| `discard` | `sessionId`、`expectedRevision` | 丢弃本机视图；经验证从未授权的字节及 hold 可删除。 |

客户端不能选择 rebuild 的规则版本、源 cut 或 stream。旧未标记会话必须显式调用此操作；它始终只作用于本机，在外发见证不可用时仍可成功。过期 revision 会拒绝修改。discard 先持久化所有者决定；未知或存在准备历史的记录保留字节和源 hold，并报告 `observerRetentionUnknown`，不会伪造回执或放弃已授权待发批次。自动 30 天清理也只接受经验证的从未授权或已接受证据；pending 和未知证据继续保留。取消和关闭会先排空自有存储工作，再释放写者锁。

## 子会话来源与本机连续性修复

Core 仅从正常提交的 intent 及实际消耗的工具 permit 或 loop receipt 捕获子会话来源。默认工厂先将一次性捕获绑定，再创建或延后子会话。同一 producer 所有的逻辑会话单元把当前首次起点、停放的 continuation、receipt 和未排空原始工作合计限制为 64 个槽位。取消和有界重开立即关闭资格，原 dispatch、作者调用及已开始的创建工作仍继续占票；未知冷所有者或外来所有者不能重置配额，也不能从 JSON 重建 token。版本 1 保留真实非空 step 起点；版本 2 仅表达真实 loop 没有 step 的情况，要求 null，不伪造 step 或 span。实际 tracked writer 还绑定精确一次性的私有 append 输入；调用者 JSON、复制字段，以及通过 session 或 log append 的并发重放都不能签发另一个 origin。已提交 origin 的真实正常行和 payload 摘要仍保留在同一 receipt 槽中，直到原见证经验证覆盖；作者工作结束本身不释放这项证明占票。

同一 Host producer 通过一次普通父锁和账本 append 提交 origin，绕过 Observer 命令及 witness 尾部，在 ACK 前同步标记来源 dirty，再唤醒后台发现。前台不扫描来源、不等待投影、supervisor callback 或见证 I/O；普通账本锁和存储仍是真实依赖。dirty origin 同步阻止新的正向证明：根准入、scope 安装、`activate` 与 Task 6 准入都等待真实修复，旧完成不能清除新代。有效 origin 不会使同一存活会话已发布的 OTLP guard 失效，当前轮次持续采集到真实结束，已排队的记录也不会被清除；origin 脏标记及其见证完成都不会使该 guard 失败。其他 Observer 控制和无效 origin 行仍使其失效。重绑恢复、出生种子和会话替换会使前缀含 origin 的 guard 失败；前缀不含 origin 的 guard 从不依赖 origin 状态，所以唤醒后会话的首次修复不会使其失败。仅因等待见证而拒绝的根准入不会使会话失效，也不会跨越读取头部之后追加的 origin 发布。改变家族隐私视图的创建（例如 worktree 隔离）仍由隐私摘要检查隔离。

发现回调位于 unchanged-head 快捷跳过之前。后台先排空原父快照，再验证所选子会话自身来源和创建记录，排空原子快照，最后重验父来源。发现的 head 只能选择 cut；继承前缀或 deferred/cancelled/creating 阶段不能证明自身 birth，也不能单独证明来源不存在。仅 origin 的父见证不发布子关系、根身份或外发 grant。缺少实时父所有权或原始证明仍拒绝。OTLP 和全部外发通道关闭时也可执行本机修复。

同一 producer 关闭后重开只转移未完成义务，不复制正向 guard。全部 Core 槽位真实排空后，既有 continuity 行中的私有版本化前缀 seal 允许后台重新接入同一 producer；替换 Host 无法认证它。seal 通过每个 producer 的私有 MAC 绑定原物理 continuity 与已验证正常前缀，不授予权限，也不证明旧 I/O 清理。即使更晚的普通 witness 携带较旧 seal，修复仍从 seal 认证的覆盖前缀开始，每个后续 origin 仍需原始 receipt。旧 guard 永久失效，重开会话须等全新来源验证及原 full-head CAS、fsync、清理排空后才恢复正向。版本 1 continuity 仍可读取，但缺少 seal 时不能恢复已丢失的 origin owner。不会保留关闭会话历史或永久配额槽。

own birth 仅从真实首个正常会话头提交捕获。fork 使用全新 opaque construction handle 和规范的一次性 receipt，existing-child 返回、复制字段或 callback 都不能填充证明；普通新根使用真实私有会话头 append scope。既有有界 local-admission holder 只保留一个小型 birth token，直到原初始化及 birth-only full-head seal 真正排空，零 child 会话也如此。fork 仍须独立建立 continuation 和 local admission。后台通过闭合私有 birth descriptor，先排空父前缀，再读取自身来源，核验正常会话头摘要及完整 policy 最大值。已验证自身域之前的继承 origin 关联不属于新 owner 的 issuer 扫描。birth 来源不使委派会话成为普通根，也不转移 grant。

只有原私有 continuity producer 能以精确旧行 CAS 推进严格完整当前 head 见证。它验证全部中间 origin，以及混合 prepared/receipt 的原保留来源、规范 preparation 和字节、真实 transport receipt 或持久 accepted journal；不重放 Host 一次性 verifier，也不签发替代回执。同一 home 所有者最多接纳七个普通工作，保留第八槽供 fence；元数据仍共用原 512 条/1 MiB 预算。最多两个尚未完成的 usage proof 句柄，各在捕获前预留 64 条和 128 KiB；只有原 client 工作排空且原 witness 写入、fsync、cleanup 真正成功后才释放。私有同 client 的 never-issued-write 证明可在原工作排空后释放未使用捕获。失联、取消或 false exit 结果都不是 drain；caller Worker 真实退出也只证明该 Worker 工作结束，不能证明 daemon I/O 完成。这些本机元数据证明不授予发送或内容权限，父子 grant 和当前隐私仍各自独立。

## 经过认证的 OTLP scope

默认所有者依据真实默认 Host/Core 写者及原始来源，识别普通根和显式登记的新 fork、import、copy、restore 根。继承前缀必须匹配原父级 cut；目标还须有自身可信会话头、新 identity、精确 local-admission 引用、已验证的 continuation 和独立新 grant。中和后的导入历史权限不能充当该 grant。所属 child-control 查询与目标自身的 delegation 事实使委派会话（含 delegated fork）仍归类为子会话；缺少元数据不等于根。无法证明分类时仍拒绝。私有认证控制绑定完整 grant、namespace、路由/配置/内容摘要、来源与隐私摘要、原始逻辑 turn 和 projection generation；JSON 回调或客户端标志不授予权限。最终本地谓词同时验证同一所有者的物理策略配对与 registry、来源、配置、所选 provider 和本地 fence；发送授权还解析真实当前 Host actor。同步私有文件读取有界，但不属于纯缓存或性能承诺，也不能检测所有文件系统 ABA 或完整 registry 克隆。

原始 `onContext`、`onCommitted` 保留本地来源 lease 契约。外部传递必须在原始验证 lease 完成关闭后，经唯一可选可信 `onDetachedPage` 所有者回调处理每个页面，包括过滤后为空的页面。闭合 `acceptedThrough` 仅接受原始连续前缀；容量不足时留下后缀供有界重扫。空私有页面不授予导出权限。canonical 页面最多 64 个完整条目、1 MiB，仅保留当前和下一页；同一实时 scope 跨部分 cut 保持到真实原始完成或失效。

每个 home 的 scope、索引任务、frontier 与未知退休共计最多 512 个记录、1 MiB 描述符。先预留完整传递描述符及 cursor 最大增长，再进行索引准入；页面 cursor/ordinal 在 ACK 或 SPI 前持久化。空的实时传递仍保留在有序 pending 中，但不伪造语义变化。当前 generation 的 frontier 仅接纳新的语义 changed 快照，只有原始工作结束后才推进已 drain 前缀。未知写入或网络执行继续占用配额。

可选 `drainScope(scope)` 与只读 `lifetimeDrained` 必须是原始 provider 的证明，服务及引用计数 facade 保留完全相同的 Promise 和 receiver。缺失证明时保持有界任务，直到真实原始 lifetime drain 或预先捕获的原始 Worker 确认退出。完成与退休不会强制 flush 或伪造 turn/span end，普通批次和退避保持不变。健康网络 drain 当前仅支持固定 owning Undici HTTP/1 路径的非空标量 string/Buffer OTLP POST。上传、响应、body 或回调清理若不支持、被中止或无法证明，就保持未知；单独收到响应不构成清理配额返还证明。

每次 projection 打开都会重置派生索引。仅同一 manager 管理的转换能先 fence 旧 capture epoch，在原始索引关闭前验证既有 progress，并保留已捕获旧任务直到真实 drain/退出。只有该已知关闭 receipt，加上最新来源连续性/完整 grant、actor/credential/owner、策略 floor、配置及当前精确 ACK，才能建立新的已验证 H 基线；重建的 S≤H 不获导出资格。冷 manager、缺失/损坏的已登记 progress 或未知旧任务不能把空索引当作首次设置或历史权限。冷状态读取保持只读，不启动恢复。整组关联会话隐私的实时证明不可用时，实际默认排队内容仍只允许元数据。

可丢弃前沿包含实际 Root、完整授权及 owner/Worker/Host 实例元数据的封闭、有界副本。发布前，同一份预留保守覆盖持久化和保留的副本。只要原 Session 仍归属当前所有者，封锁或排空任务都不能释放该前沿；替换必须先移除已封锁且原始工作已排空的 Session，再释放共享计费。发布结果未知时保留原计费。该内部派生记录扩展不能恢复原生来源或发送权限。

只有原始整页循环及全部 Host/SPI 回调成功结束后，已完成的 cut 才能压缩进同一存活 scope 的连续待排空范围。每个新 cut 和游标仍须在确认前分别持久化。原始来源位置标量区分语义 cut 不变但稍后真实结束的情况，旧任务查询永久失效。语义排空前缀一直等待同一原 scope 排空。不同 scope、修订通道、未知回调、代际变化和发布失败都不能被压缩掉。

既有可观测性 contract 叶模块仅新增具名的纯 scope 描述符校验器/类型及有界原始起点判定器；它们只计算调用方事实，不授予权限。另一个可选的同进程 backend 参数，将原 Worker 构造的同一个不可变 Scope 经捕获的 Host 转发到本地绑定工厂，IPC 不接受该参数。只有已登记的同一对象，加上当前原生/来源/物理/提供者检查，才可在来源界限内越过旧版十六页保护。逻辑封口会单独移除流式页准入，不改变已排队记录权限或原提供者排空责任。原四参数 backend 及提供者方法保持兼容。


默认选定 SPI 动作前，只有在本地登记的同一 scope 才会重新验证 daemon 当前物理元数据及真实 Host actor，随后同步重查原生、来源和配置 guard。该授权与原始 SPI Promise 共同计入待完成传递，结束前不得退休。只读私有授权请求的外层取消与其经过认证的原始回复不同；链路丢失或原始结果未知时保留 scope，不返还清理配额。每个准入动作新增 actor 解析和有界物理元数据读取，不代表性能验收。

目标 Root 查询可在安装 ACK 前，将一个原生 claim 保留在同一已计费 Session/frontier 上。精确安装成功后接纳该 claim。Host 经认证的回复明确表示未发布任何内容（`{supported: false}`，或已验证前缀但没有 source binding）时释放该 claim，之后的 tick 可以再次准入该目标，例如在 origin 见证之后；Worker 对该 scope 安装的封闭拒绝（见下文）同样释放该 claim。派发失败、回复丢失或不确定，或已发布 binding 后被拒绝时，新的目标查询仍保持不可用，直到预先捕获的原始 Worker 真实退出。期间 frontier 始终保留原生记录、查询及回复的保守字节预留。不会按超时返还配额或强制关闭普通 Worker，本阶段不声称已实现未使用 claim 的主动清理。

当 Host 本地绑定失效而所有者没有收到封锁时（例如会话在其 Worker 上关闭后重新打开），该 scope 会退休，不会泄漏或一直占用。对于这种 scope 下的页任务或安装，Worker 先封锁该 scope，再以唯一的封闭错误码 `E_OBSERVER_SCOPE_DEAD` 回复，因此结论是最终的；执行结束时若未提供其任务的全部页面，也给出同一结论，Host 自身的错误文本不会越过链路。收到这一经过认证的回复后，所有者按已封锁的方式退休该 scope：从未完成的任务经由普通退休排空结算，这些任务和 scope 自身的预留只在 Worker 的退休回复之后释放。被拒绝的安装没有绑定任何原生目标，因此也会结束原生 claim，该行会在之后的 tick 中再次准入。该逻辑轮次的其余部分不再传递。通道 1 是尽力而为、丢失计数的通道：每个已扫描但从未传递的行（其 scope 从未完成的任务，以及该轮次结束前的所有后续行）都计入所有者 OTLP 的 `dropped` 计数。这些行不会重新扫描：被拒绝任务的一部分可能已经到达提供者，而 frontier 只准入之后的行。回复丢失、传输错误或其他任何拒绝，仍保持现有的占用，直到捕获的 Worker 真实退出。没有提供者收到过的 scope 不存在需要等待的提供者工作：Worker 从未交给 Host feed 的 scope，在其页执行全部结束后即可退休；Host feed 从未捕获的 scope，在失效或最后一页到达时由 Host 以已结算的证明结束。之后的轮次照常安装新的 scope。

Supervisor 关闭时先封锁并等待原始 scope 退休，再关闭派生索引及原始 Worker 链路所有者。原始授权、SPI 或 provider 清理未知时，该关闭可保持等待；关闭期限不是排空证明。

## 存活子会话的 OTLP 授权

存活的常驻子会话可以持有自己的通道 1 授权。存活子会话指：`kernel.get` 能返回、未在关闭、账本中写明其父会话，且已提交的子任务记录（`lookupByKey`）指向同一父会话和同一边界的会话。默认子会话没有普通所有权行，也不会为它们写入这样的行；daemon 改为在内存中保存只供 Observer 使用的操作者条目。`resolve`、`lineage` 和 `activeSessionIds` 都看不到操作者条目；会话列表、反馈清单、服务会话打开、reclaim、管理客户端、权限上下文和产物读取保持原有访问权限。

只读的 `observer.backend` 操作 `otlp.child`（`{version: 1, childSessionId}`）向 Host 询问某个 ID 是否为存活子会话。Host 返回父会话 ID、创建 ID、类型（`spawn` 或 `fork`）、边界序号和子会话实例号：实例号是按每个存活会话对象保存的 64 位十六进制随机值，从不由 JSON 推导，替换后的对象得到新值。daemon 只在当前捕获的 Worker 上发送该查询，从不获取 Worker，也不打开或唤醒会话；查询本身不授予任何权限。Host 拒绝表示子会话不再存活；传输错误只拒绝当前操作，保留条目。

管理包装层把每次操作的 `{method, channel}` 绑定进它为该操作安装的入口检查，嵌套 recheck 看到同一个范围。对没有普通行的 ID，入口检查的子会话分支只在通道 1 开启期间、只对 `get`、`enrollContinuation`，以及 `channel: "otlp"` 的 `activate` 或 `revoke`，接受存活子会话的父会话的活动普通所有者。usage 或 trajectory 的授权与撤销、`rebuildLocal`、用量方法和旧 observability 方法仍按普通所有者拒绝（`-32003` 或 `-32006`）。子会话自己的子会话会被拒绝，因为它们的父会话没有普通所有者。`current(childId, 'usage')` 和 `current(childId, 'trajectory')` 从不查询操作者条目；子会话的嵌套策略授权只列出 OTLP 目的地。

`enrollContinuation` 或 `activate` 登记条目；`get` 和 `revoke` 从不登记，`revoke` 要求条目已存在。检查与插入在 daemon 的同一个同步步骤中完成，中间没有 await。条目保存父会话 ID、创建 ID、子会话实例号、主体（父会话的活动普通所有者）、Worker 连接与代际，以及 Host 实例号。登记只有五种结果：

- `new`：原先既无条目也无普通行，插入条目。
- `retry`：已有尝试身份完全相同的条目，复用它。
- 拒绝 `ordinaryRow`：该 ID 已有普通所有权行，待定或活动均是。该行保持不变，客户端收到普通所有者拒绝。
- 拒绝 `conflict`：已有身份不同的条目，或该条目正在移除。
- 拒绝 `capacity`：表中已有 512 个条目；拒绝前先复查现有条目并移除失效的条目。

结果未知的激活使其条目保持惰性：在精确重试或移除之前，它不支持任何授权使用。

子会话的命令经由父会话在同一 Worker 代际中已有的远程会话发送。父会话不存在时拒绝，父会话休眠时不唤醒。`observer.command` 帧带闭合的 `target: {sessionId, childIncarnation}`；源预算、所有者命令记录和嵌套 `authorize` 都以子会话 ID 为键。Host 执行之前，Worker 检查该子会话仍在这个父会话下存活，且实例号相同。此后每个子会话步骤（策略命令、根准入、scope 安装、`otlp.page`、`otlp.authorize`、导出准入）都复查条目、捕获的 Worker 与 Host、父会话的活动所有者，以及该 ID 仍没有普通行；对象身份和实例号由 Host 校验。子会话 scope 描述符带 `child: {parentSessionId, childIncarnation}`。子会话根准入就是根折叠，区别只在于：子会话自身的 `session/start` 必须带 `delegation`，其类型和创建 ID 与任务记录一致；`parent` 必须等于 `{key: parentId, boundarySeq}`。普通根准入仍拒绝委派子会话。以子会话为键的 Observer 请求只能到达 `authorize`、连续性、`otlp.page`、`otlp.authorize` 和 OTLP 导出准入，从不到达用量。

条目在以下情况结束：撤销子会话授权；查询发现子会话不再存活或已换成另一个对象；Host 拒绝该子会话的根准入或 scope 安装；针对所有会话的通道 1 隔离；Worker 变化。条目结束时其 OTLP 授权立即停止。条目继续占用配额，直到子会话的 OTLP scope、重置前的原始工作和保留的原生工作全部排空；随后子会话的 OTLP 进度按其自身记录的 cut 退休，frontier 预留释放。未经验证的旧索引仍保留其计费，与其他会话相同。子会话从不走 OTLP 恢复路径：对没有活动普通所有者的 ID，`sourceReady` 在调用任何解析器之前返回；OTLP 恢复对子会话在第一项检查处返回。一份有界、不计费的已结算记录（最多 512 条）允许同一个存活子会话在撤销后于同一 Worker 上再次授权。Worker 变化会清除这些记录，因此在 Worker 或 daemon 重启之前授权过的子会话不能再次授权。

来源发现把操作中的子会话（它没有自己的远程会话）计为已对账，前提是在捕获的 Worker 上通过 `otlp.child` 查询确认它仍是条目所指的同一个存活子会话；否则条目结束。发现不为子会话打开任何内容，也不为它运行 `reconcileLocal`，因此已授权子会话自己的来源不会在后台修复：其后续轮次的根准入要等待一个只有显式所有者激活才能提供的见证。某个会话在先前被检查为不在范围内、之后首次被用量投影选中时（已登记的子会话、之后登记的 fork 或重建绑定），用量物化器先在 head 处复验已检查的摘要，再折叠已验证的前缀。这只改变本机记录；导出仍从授权 cut 之后开始。

导出的 `SessionPrincipalOwnership` 接口（`@agnes/daemon-foundation/storage/session-ownership`）新增可选的只读方法 `reservationState(sessionId): 'pending' | 'active' | undefined`，由 `SessionPrincipalOwnershipIndex` 和 `MemorySessionPrincipalOwnership` 实现。没有该方法的索引无法证明某个 ID 没有普通行，因此子会话分支不可用，按普通拒绝处理。原有方法不变。

`ObservabilitySession` 绑定上下文新增可选字段 `parentSessionKey`。Host feed 只在为子会话 scope 首次绑定会话时设置它，取值来自该 scope 描述符中已验证的 `child.parentSessionId`；根会话和普通 fork 没有该字段。官方 provider 把它作为 `session.parent_id` 加入会话的根资源，与 `session.id` 一样用目的地盐哈希，因此等于父会话自身导出的 `session.id`；子会话的每个 span 和日志都带它。自定义 provider 与已经收到会话键一样，在进程内收到原始父会话键，可以忽略它。官方 provider 导出的记录中从不出现原始 ID。
