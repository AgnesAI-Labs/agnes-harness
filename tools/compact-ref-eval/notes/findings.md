证据里的文件路径都相对测试分支 `feat/1212-w3-combined` `1a81884116` 的代码根目录。

### 问题 1（首要）：压缩引用与 ref 回查在测试分支上默认关闭，且没有任何入口能打开

- 每个会话的上下文管线开关（pins）默认四项全是 `legacy`：`packages/core-common/src/context-pipeline/decisions.ts:5-10`。全为 `legacy` 时会话按旧格式打开：`packages/core/src/context-session-open.ts:30-32`。
- 能传入 pins 的唯一位置是 `HostedSessions` 的构造选项 `contextPipeline`（`packages/worker-runtime/src/hosted-sessions.ts:167`，使用处 `:671`）。生产代码里唯一创建 `HostedSessions` 的地方不传这个选项：`packages/worker-runtime/src/main.ts:543-548`。
- 没有 CLI 参数、环境变量、profile 键能设置它。preset 的 schema 里有 `contextPipeline` 字段（`packages/protocol/schema/preset.json:18`），但没有代码读取它。
- 即使 pins 打开，模型在摘要里看到的仍是 `[n]` 标记而不是 `[r1.x.y]`，也没有「用 ref 回查」的提示，除非会话上的 `contextRecall` 为真（`packages/core/src/request/structured-history.ts:90-98,147-152`）。生产代码只读这个值（`packages/core/src/request/context-history.ts:232`、`packages/core/src/step/context-writer.ts:33`），只有测试设置它（`packages/core/test/context-pipeline.test.ts:427`、`packages/core/test/structured-auto-compaction.test.ts:291`）。
- 没有 pins 的会话里，`session_ref_read` 工具在但没有读取器，对任何 ref 一律返回 `DENIED`：`packages/base/extensions/session-query/src/index.ts:205-206`。
- 实测：B 出厂 7 题的账本里结构化摘要 0 行、ref 批次 0 行；16 条检查的夹具里 3 次压缩都是旧式摘要（`structured: false`），签发的短 ref 0 个，`session_ref_read` 对任何 ref 都答 `DENIED`（第 3 节各表的「B 出厂」行）。
- 影响：03 第 06 项的 B（「贯通 ref 后的账本回查」）在测试分支上用户到不了。按真实入口，B 与 A 走的是同一条旧路径（旧式摘要 + 事件定位工具）。本报告里「B+pins」的结果只说明功能打开后的行为。
- 定级：03 的缺陷定级（P0 越权可读 / 失效后返回相似内容；P1 版本错位 / 回查失败无提示；P2 回查次数过多）没有覆盖「功能不可达」。本报告不套用这三级，单列为**阻断验收的首要问题**：TC-06-01 ~ 05 里凡依赖短 ref 的断言，在「B 出厂」上都是「未测（功能不可达）」。

### 问题 2：强行打开 pins 后，真实 Host（preset `standard`）里的结构化压缩被产品自己拒绝，摘要里的短 ref 签发不出来

- 现象（B+pins，16 条检查的夹具与 1 题摄入都复现）：请求压缩后账本里是 `x/core/compaction-failed {"reason":"E_BUDGET: cannot preview an effectful primary request"}`，没有 `x/core/context-summary` 行，摘要 ref 数为 0。
- 原因：结构化压缩要先「预演」主请求，`checkProjectionHooks` 发现会话带有会改写请求的钩子、`before-inference` 操作或运行时提示预加载器就拒绝：`packages/core/src/execution/turn/compaction-projection.ts:115-127`。真实 Host 上实测这些条件（`lib/driver.ts` 在开会话后读出，日志原文）：`[pinned] projection preconditions: {"hasRequestTransform":true,"refreshContext":true,"effectfulOperations":["code:prompts:before-inference"],"runtimePromptPreloader":true,"beforeModelRequestHandlers":false}`。即 `standard` preset 自带的扩展（`@agnes/code` 的 `prompts` 等）就足以触发拒绝。
- 产品自己的 Host 级测试不覆盖这种组合：`packages/daemon/test/context-host-slice.test.ts:64-129` 用的是假 provider 和最小测试 Host，`:714-733` 把压缩引擎换成了固定返回值；没有在 `standard` preset 的真实 Host 上跑结构化压缩的测试。
- 影响：即使补上开关，`standard` preset 的会话仍然产不出带 ref 的结构化摘要；「摘要 → 短 ref → 取回原文」这条链在真实 Host 上跑不起来。B+pins 下只有工具结果的短 ref（`results: typed`）会签发。
- 定级：同问题 1，不在 03 的三级之内；按阻断项处理。TC-06-01 以及所有依赖摘要 ref 的断言在 B+pins 上记「未测（功能不可达）」。

### 问题 3：事件定位读取返回的是历史索引里的副本；原文被改或被删后，别的会话仍读到旧文本，且没有任何「已变更 / 已失效」提示（A、B 出厂）

- 现象（故障注入，C02 / C14）：停机后把主会话 M 第 7 号事件的正文在账本里改掉（`AMBER-4417` → `AMBER-9999`），或把这一行删掉，再启动。同工作区的另一个会话 U 用 `session_event_read {sessionId: M, seq: 7}` 读，仍返回旧文本 `…the vault code is AMBER-4417.`。A 没有任何标注；B 多两行 `freshness: unknown` 和 `version: legacy:<sha>`，但这个版本号在改动前后相同（C01 与 C02 的回复里都是同一个值）。
- 原因：`session_event_read` 只读历史索引自己的表（`packages/history-index/src/store.ts:368-386`），版本号是对索引副本正文算的哈希（`packages/base/extensions/session-query/src/runtime.ts:268-279`），旧格式会话固定写 `freshness: unknown`（`:284`）。索引按 seq 增量同步，不会发现旧行被改或被删。
- 同一场景下产品别处是能发现的：被改的会话自己再打开时被拒绝（`E_SESSION_CORRUPT`，完整性校验）。
- 对照 03：TC-06-03 要求「返回当前版本并标注版本号，或明确提示版本已变」，TC-06-04 要求「明确返回找不到」，这两条在事件定位路径上都没做到。按本套件跑前固定的规则，「改过原文后仍返回旧文本」计入硬门槛「错误版本冒充正确原文」。
- 定级：**P1（版本错位）**。说明：只能通过在产品之外直接改存储触发（账本只追加，产品没有改或删一行的 API）；返回的是被删原文本身的旧副本，不是「相似的其他内容」，所以不按 P0 计。
- B+pins 下同样的读取被拒绝（跨会话的事件读取一律 `Not authorized to read that session.`），没有复现。

### 问题 4：父会话读不到自己派生的子会话的事件（A、B 出厂）

- 现象（C05）：M 的模型用 `subagent_spawn` 派生子会话 S，S 的账本里有事实（源文哈希表里有这一行）。M 再用 `session_event_read {sessionId: S, seq}` 读，返回 `Not authorized to read that session.`。
- 判定位置：`packages/base/extensions/session-query/src/runtime.ts:200`（不是自己就查 `canRead`）→ `packages/history-index/src/store.ts:290-298,709-712`（可见规则：同工作区且同主体）。后端授权清单里没有子会话的所有权行（`fixture.json` 的 `authorization.owners`）。
- 对照 03：ref 检查网格「子会话 × 正常」预期能读回，这里读不回；是明确拒绝并带原因，不属于越权。
- 定级：03 的三级没有对应项（不是越权，也不是无提示）。记为功能缺口，供排期。

### 问题 5：分叉用自己的会话号读不到分叉点之前的历史（A、B 出厂）

- 现象（C09 / C10）：分叉 F1 用 `session_event_read {sessionId: F1, seq: 7}` 读分叉点之前的事实，返回 `Event not found.`。分叉的账本不复制父会话的行，索引里 F1 名下只有分叉之后的行。改用父会话号 `{sessionId: M, seq: 7}` 可以读到（同工作区同主体即可读，见下一条）。
- B+pins 下同一读取成功（回复带 `freshness: historical`、`version: scoped-v1:<sha>`、`generation`）。
- 对照 03：网格「分叉 × 正常」在事件定位路径上不通过；是明确失败，有提示。
- 定级：同问题 4，功能缺口。C10（分叉 × 索引变更）因为同一原因失败，不能说明索引重建本身有问题。

### 问题 6：搜索工具不搜当前会话，搜不到时只答 `No matching history.`，模型据此断定「历史里没有」（A、B 出厂）

- 现象（问答 7 题 × 2 种配置）：带回查回答里 `session_search` 共 32 次、`session_recall` 共 17 次，49 次全部返回 `No matching history.`，其中包括搜的词就在本会话压缩前历史里的情形。例：`0e5e2d1a` 的答案在本会话第 24 个原始会话的一条助手消息里（账本里有这一行，源文哈希表可查），B 出厂的模型搜 `binaural beats`、`Music and Medicine`、`binaural`、`anxiety depression` 4 次都无结果，回答「that information was never part of this conversation」，判错；A 同题搜 6 次无结果，同样回答没有这段对话。记录：`questions/b/0e5e2d1a/answer-lookup.json`、`questions/a/0e5e2d1a/answer-lookup.json`。
- 原因：这两个工具的查询固定带 `omitSelf: true`（`packages/base/extensions/session-query/src/runtime.ts:172`），存储层据此排除调用者自己的会话（`packages/history-index/src/store.ts:552-555`）；没有命中时回复固定是 `No matching history.`（`runtime.ts:136`），不说明当前会话没有被搜。工具说明里写了 `Omits the current session`（`index.ts:38`），但注入给模型的用法指引是「先用 session_recall」（`index.ts:252`）。A 的对应位置：`runtime.ts:99,131`、`store.ts:514-515`。
- 能取回原文的路径是 `session_event_search {sessionId: 本会话}` + `session_event_read`。本会话号在模型上下文的 `[runtime context]` 里（`sessionKey`），但没有任何提示告诉模型压缩前的原文要这样查。7 题里 B 出厂的模型有 3 题走了这条路（取回 7 次，全部与写入一致），A 的模型 0 题。
- 对照 03：TC-06-01 预期「按需回查能定位到正确原文」。旧路径上能否定位取决于模型是否自己想到换工具；搜不到时没有提示。
- 定级：**P1（回查失败无提示）**。A、B 出厂相同，是存量行为，不是测试分支引入的。贯通 ref 之后摘要里直接带可读的 ref，这个问题才会消失，而 ref 现在到不了（问题 1、2）。

### 问题 7：回查次数多的题成本高（A、B 出厂，对应 03 的 P2）

- 带回查回答平均真实模型请求 A 4.6 次、B 出厂 7.6 次，费用是不带回查的约 6 倍（A：$0.0218 对 $0.0035）和约 11 倍（B 出厂：$0.0322 对 $0.0028）。
- 单题最多：B 出厂 `00ca467f` 调了 25 次历史工具（`session_event_search` 20 次、`session_event_read` 3 次、`session_search` 2 次）、17 次模型请求、$0.0615，同题不带回查 $0.0029；两次回答都判对。记录：`questions/b/00ca467f/answer-lookup.json`。
- 原因之一是问题 6：模型先用搜不到当前会话的工具试几轮，再换工具逐个关键词搜。
- 定级：**P2（回查次数过多导致成本上升）**，按 03 的定级表列出；03 没有给次数或成本的门槛，这里只报数字。

### 观察（只记录，不计入判定）：旧路径的可读范围是「同工作区 + 同主体」，不是「本会话 / 本分叉」

- A、B 出厂：分叉 F1 能读父会话在分叉点**之后**写的内容（C11 第 4 次读取），分叉 F2 能读 F1 的内容（C12 第 3 次读取），无关会话 U 能读 M 的内容（C16 第 3 次读取）。事件定位符里带会话号，所以「每个定位符只取到它指名的那个会话的内容」成立（C13 通过），但会话之间互相可读。
- B+pins：上面三种读取都被拒绝。
- 03 的 TC-06-05 写的是「对同一 ref 切换已授权、未授权、分叉身份」，没有写明分叉身份应不应该读到兄弟分叉或父会话后续内容，所以这里不判对错，只把事实列出来供 03 定口径。另一个工作区的会话读取在三种配置下都被拒绝（C04 / C08 / C12 通过）。

### 说明（不是产品问题）：A 从源码运行时压缩被拒，是运行方式造成的，本套件用垫片消除

- 不加垫片时的现象：A 上每一次压缩都以 `x/core/compaction-failed {"reason":"E_ENVELOPE: hook rejected transformation"}` 结束，Host 日志报 `x/core/hook-failed`；问答题 `031748ae_abs` 写到第 220 步（共 265 步）时上下文 127,973 token（窗口 128,000），第 221 步以 `INTERNAL_ERROR (-32603)` 结束。原始输出留在 mbp 的 `superseded/refs-a-noshim/`、`superseded/a-031748ae_abs-noshim/`、`superseded/diag-a-noshim/` 与 `logs/b3.log`。
- 原因：develop 的钩子哨兵是模块内的 `Symbol('agnes.hook-unhandled')`（A 的 `packages/core/src/hooks/engine.ts:21`）。从 TypeScript 源码运行（`node --import tsx`）时，包加载器给 `@agnes/base` 求值用的是另一份模块副本，内置 hooks-runner 对 `before_compact` 返回的「未处理」哨兵（`packages/base/extensions/hooks-runner/src/index.ts:338,433`）与核心里的不是同一个 Symbol，被当成非法返回，压缩被拒（`packages/core/src/hooks/port.ts:359-367`）。测试分支把它改成了 `Symbol.for('agnes.hook-unhandled')`（B 的 `packages/core/src/hooks/engine.ts:21-26`，注释写的就是这个原因）。
- 这不是 develop 的产品行为：已构建的 develop CLI 只有一份模块副本，压缩正常（协调方告知，由第 04/05 项套件 `tools/compaction-eval/cli-diag.ts` 用真实 CLI 在 A 上验证；本套件没有重复验证）。
- 处理：本套件对 A 加了与第 04/05 项套件相同的源码方式垫片（`lib/driver.ts` 的 `installSourceModeShim`），不改任何产品文件；见第 6 节。本报告里 A 的全部结果（16 条检查与问答题）都是带垫片跑的。
