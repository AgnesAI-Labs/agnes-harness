# 持久化提供器

[English](persistence.md) | 简体中文

[作者工具包](README.zh-CN.md) · [安全](../guide/security.zh-CN.md) · [会话](../guide/sessions.zh-CN.md)

完整提供器可以替代整个 Host 的 SQLite。通过 `@agnes/extension-api` 的 `definePersistenceProvider` 定义并导出 `persistenceProvider`，声明 `state: { effect: 'restart-required' }` 和能力 `{ ledger: true, metadata: true, childControl: true, reclaim: true, integrity: true }`，并提供相应方法和端口。缺失能力时拒绝启动并关闭候选存储。专门依赖 SQL 的扩展可使用可选的 `sqlite: { dialect: 'sqlite', tables(owner) }`。

[JSONL 示例](../../examples/persistence/) 用 Node 内置模块和现有 `@agnes/system-node` 同步接口实现完整端口，兼顾 Windows、macOS 和 Linux。独立打包时需包含其原生依赖。先安装、启用该包，再在用户配置选择 `providers.persistence: { provider: jsonl }`。省略时仍使用 SQLite。设置 → 高级 → 运行诊断 → 技术详情 → 插件类型展示当前后端和能力；切换重启后生效，原会话和文件仍归原提供器。

提供器可以返回可选 `open().recovery: { diagnosticId, quarantineFile, validThroughSeq }`，但必须先持久隔离损坏字节并保留有效前缀。在同一恢复事务内持久保存禁止重放的取消/失败围栏：即使 Host 处理报告前崩溃，在途副作用也不得重新执行。Host 关闭在途操作并记录本地化恢复诊断。不得丢弃校验有效的后续事件，也不得将此入口用于格式迁移。

Core 冷打开检查序号/链结构并只哈希尾部，随后自动后台哈希完整前缀，不阻塞普通工作。仅在完整哈希成功后写 verified-head checkpoint；证据型决策、最终 verifier 门和审计导出等待校验。损坏会封存会话、删除 checkpoint 并保留证据。提供方可通过 `readIntegrityFailure` / `writeIntegrityFailure` 持久化已知损坏，使后续打开在后台校验前就拒绝。审计 RPC、状态字段和精确保证见[会话指南](../guide/sessions.zh-CN.md)。

## 包存储与兼容

默认用量计费、MCP 索引、审批授权和锁定包操作回执均使用按所有者隔离的 metadata。包 seam 使用 `adapters.storage.namespace(name)`；Host 绑定所有者，包不能通过该句柄选择其他所有者。值必须可序列化为 JSON，读取返回独立副本。`transaction(fn)` 同步且原子，抛错或返回 Promise 会回滚。子任务身份和树预算仍归 `childControl`，过期租约及操作状态检查归 `reclaim`。

包 seam 必须收到 `adapters.storage.namespace(name)`：Host 始终提供，手工构造的 seam 视图也必须提供。包状态保存在该命名空间的 metadata 中，没有 SQL 回退（`storage.sql` 已在扩展 API 5.0.0 中移除，见[变更记录](../../packages/extension-api/docs/CHANGELOG.md)）。`adapters.storage.table(name)` 仅保留给声明 SQL 支持的扩展，非 SQL 后端会明确拒绝。SQLite 内置 provider 在 `sessions.db` 的 `PRAGMA user_version` 中统一标记数据目录格式，覆盖账本、子任务控制与插件表。不兼容存储在打开前以 `E_DATA_DIR_STALE` 或 `E_DATA_DIR_NEWER` 拒绝；见[重置与升级](../guide/install.zh-CN.md#数据格式与升级)。不再从旧表复制任何数据：用量、refine、审批授权和锁定包操作回执只从 metadata 读取，MCP 索引启动时重建。存储发现旧布局时会拒绝打开，并在报错中指明需要删除或重置的对象，而不是迁移。旧数据不会被转换，删除前请先备份。

运行 `@agnes/extension-api/testkit/persistence-contract` 的 `persistenceContract` 和 `persistenceHostContract`，仅声明 SQL 时运行 `persistenceSqliteContract`。还需通过真实 Host 注册端口运行 `persistenceConformance`，验证完整回合和冷恢复。普通账本持久化方法没有 `AbortSignal`，应明确标记不支持取消，同时验证卸载等待在途操作结束。

## 在提供器之间迁移会话

通过受支持的导出/导入迁移会话历史。迁移不复制提供器文件，也不向目标授予权限。先让来源停止执行任务，备份完整 home，使用来源提供器导出所需会话：

```sh
AGH_HOME=/path/to/source-home node agnes.mjs export SESSION_ID --format agnes -o session.jsonl
```

停止来源进程。准备独立目标 home，在其中启用并配置目标提供器。使用未占用的新 key 导入：

```sh
AGH_HOME=/path/to/destination-home node agnes.mjs import session.jsonl --from auto --key agnes:local:default:import:dm:migrated
```

打开导入会话，检查消息及导入警告，执行合成后续请求，停止并重启目标后核验历史。验收前保留来源 home 和导出文件。回退时停止目标，以原配置和提供器重启来源。在同一目录直接切换 id 不构成迁移。

原生导入记录来源并创建新会话，不恢复活动写者、审批、永久授权、子任务预算/预留身份、插件世代固定关系或工作区所有权。需要子任务历史时分别导出。通过受支持的 artifact 流程转移所需附件字节；会话导出不等于附件备份。目标端重新授权操作。完整提供器迁移需要覆盖这些域的专用离线转换器；本示例不宣称提供该转换器。

## 可选 Observer 源能力

Extension API 5.5.0 新增独立可选的 `observer` 能力，以及
`PersistenceSessionStore.observer: PersistenceObserverReadPort`。Host 原有必需能力保持不变。
提供器不实现它仍可用于执行；展示用 `scanLean`、普通 `scan` 或整会话读取都不能替代 Observer 源访问。

该端口要求稳定的 keyset 发现、基于原始编码字节的 `scanBounded`、已验证的 `integrityAt`、
不可变祖先归属，以及源 `pin` / `release`。每个方法均接收 `AbortSignal`。在解码或整页分配前
执行行数与字节限制：普通页最多 64 行且 1 MiB，单个较大行可独占一页且最多 4 MiB。不得截断超大
事件或越过它推进。所有受支持的源删除准入路径必须检查 pin。缺少该能力时，Observer 源记录不可用，
不能回退读取展示行。读取、写者、保留与连续性契约由 `@agnes/observability/observer` 导出，
不提供第二个账本写者或任意 append 权限。

内置 SQLite provider 已提供此端口。读取在独立只读快照中进行，以不超过 16 KiB 的块读取原始列，
先计算完整事件信封的编码字节数，再分配整行；解码前检查深度不超过 64、JSON 值不超过 65,536 个。
根深度为零，对象属性名不额外计为值。完整性检查使用分叉行的实际物理来源，重新计算返回页末尾（或
`integrityAt` 指定切面）之前整个前缀的摘要。完整性证据缺失、已记录的完整性失败或异常祖先关系都会拒绝 Observer 读取，
不会回退为展示读取。

SQLite 在账本数据库的新增私有表中保存源 pin。持久触发器会在 pin 状态发生变更时将其标记为未验证；
所属同步事务校验本次影响的绑定，并在完整同步提交前清除该标记。事务中断时，绑定和标记一起回滚。
意外修改、未知 schema 或状态缺失会拒绝 Observer 和清理操作，绝不会自动修复为空 pin 集合。
删除触发器保护物理历史前缀及逻辑会话，使用兼容数据格式的旧版程序清理时仍然有效。
关闭 provider 句柄会取消并等待其读取结束，但保留持久 pin。通过外部 SQL 主动删除这些状态或清除
其验证标记不在此保护范围内。

这些源操作不会开启外发。普通无状态读取每次请求都重新计算前缀摘要；显式快照在原始 close 完成前保留 WAL 读取事务。
读取在页间及约 5 ms 协作工作后让出执行权，但单次 SQLite 调用和有界 JSON 解析不能中途打断。
源大小有界本身不能证明端到端吞吐或延迟指标。

### 可选严格续读

`PersistenceObserverReadPort` 可分别实现 `openVerifiedWalk(key, toSeq, signal)` 和
`openAnchoredRange(key, { fromSeq, toSeq, endDigest }, signal)`。缺少实际方法时该能力不可用，
普通持久化和 Observer 端口仍可使用，不会改选 SQLite。严格读取要求受保护的非空完整性证据、
最多 256 个 UTF-8 字节的 key 和最多 64 层祖先；返回原始编码行及实际物理来源 sessionKey。

walk 从序号 1 向前验证，返回 `verifiedPrefix` 页；range 页标记为 `unverifiedPage`，直到独立的
`verifiedEnd` 结果才证明整个范围。调用方必须预先验证 endDigest 是原始账本链终点，而非 payload 摘要。
最后一页、提前关闭、丢失结果或取消都不能替代终点验证；成功后仍须等待原始 `close()`。
验证终点不证明历史隐私上下文、当前授权或范围之外的任何行，也不会开启轨迹外发。

每次构造和 next 都在返回前关闭其原始只读事务与连接。两次调用之间只保留有界元数据，
每个选定实例最多两个句柄、每个最多 32 KiB，不保留空闲连接；同一实例的旧快照与其他源读取共享准入。
句柄可交替续读，快照须先关闭；直接并发重叠会拒绝。原始关闭不确定时保留所有权并拒绝后续源读取。
提供器卸载会取消并等待原始调用与关闭。这个局部约束不替代应用的 home 级预算、连续性或当前拥有者检查。
