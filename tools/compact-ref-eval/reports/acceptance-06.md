# 验收报告 · 第 06 项 上下文：压缩引用与账本回查

生成时间 2026-12-11T08:38:32.218Z（由 tools/compact-ref-eval/report.ts 从 summary-06.json 生成；第 5、6 节来自 notes/）

## 1 基本信息与口径

- 验收定义：03 详表第 06 项（sheet rows 106–125，2026-12-11 读取）。本报告里凡写「03」都指这段原文。
- 被测代码：A = develop `94e65de5c`；B = 测试分支 `feat/1212-w3-combined` `1a81884116`。运行机器 mbp，日期 2026-12-11。
- 三种配置（分别报告，不合并）：
  - **A**：A 代码，真实入口（`bootLocal --standalone` + SDK 客户端，preset `standard`，permission `full-access`，无人值守）。A 从源码运行，带一处套件侧垫片（见第 6 节第 21 条），否则压缩会因源码方式的假象全部失败。
  - **B 出厂**：B 代码，同一真实入口，不做任何额外设置。
  - **B+pins**：B 代码，**用户不可达**。在进程内用产品自己的 `HostedSessions` 类开会话并传入上下文管线 pins（`results: typed, assembly: layered, refs: scoped-v1, summary: structured-sync`），并把会话上的 `contextRecall` 设为真；做法同产品测试，不改产品文件。它回答的是「功能打开后是否正确」，不是「用户现在能不能用到」。
- 数据：LongMemEval-S cleaned（HF `xiaowu0162/longmemeval-cleaned` 修订 `98d7416c24c778c2fee6e6f3006e7a073259d48f`，`longmemeval_s_cleaned.json`，sha256 `d6f21ea9…c3a442`）固定 20 题，取自第 11 项的 30 题清单（`tools/prompt-harness-eval/manifests/frozen-20-21-v1.json`）。每题约 50 个原始会话、约 250 步、约 50 万字符历史，独立 home（记忆空间、索引、账本都隔离）。答案标签只存在于 `key.json`，不进入 AGH。**本轮实际跑的题数见第 3 节与第 6 节。**
- 写入方式：每题的全部历史按原始会话顺序写进**一个** AGH 会话，每条用户消息是一次真实回合，助手回复由代理按录制原文返回；写完核对每条消息入账文本的 sha256（源文哈希表）。之后由产品自己压缩（真实模型调用）。
- 回答：每题在同一次 Host 启动里答两次：先在该会话里答「带回查」，再在压缩后的分叉点做产品分叉、在分叉里答「不带回查」；提示只差最后一句。分叉里不含「带回查」那一回合（逐题核对）。
- 判分：官方 LongMemEval 判分提示原文；判分模型见第 6 节。
- 16 条短 ref 检查：真实会话（主会话、两个分叉、模型派生的子会话、同工作区无关会话、另一工作区会话），脚本模型，0 次真实模型调用。两种定位符分别判定：事件定位 `session_event_read {sessionId, seq}`（A、B 都有），短 ref `session_ref_read {ref}`（只有 B 有这个工具）。

- 模型：`deepseek-v4.1-flash-1017`；价格假设（USD/百万 token）：输入 0.27、输出 1.1、缓存读 0.07。
- 冻结清单（文件 sha256）：`frozen-06-v1.json` 228f9e39c516a887933284e4df9fa248358034a34da7cbafe6326cf8f24fa995；`ref-checks-v1.json` 4212787253d3469af63406d685cd4d1192ae0a6f5bd4f37b17e51452d4e14733（清单内容摘要 fecfdefe09e22ab9224611d13ee2f78845586dbb0255ee4574f0a7ac55e63790，`checks.json` 里记录的是这个值）。
- 不劣容忍带：主指标（带回查问答准确率）差值的下限为 −5 个百分点；配对 bootstrap 95% 区间（按题重采样 10000 次，固定种子）；区间跨过门槛记「证据不足」。

## 2 核心结论（03 通过标准逐条 + 状态）

**结论：第 06 项本轮不能判通过。** 03 要验收的 B（摘要里留短 ref、凭 ref 回账本取原文）在测试分支上用户到不了，凡依赖短 ref 的断言都是「未测（功能不可达）」；按真实入口能测到的旧路径上，另有 2 条硬门槛不过（都由存储层故障注入触发）。

1. **功能不可达（首要）。** 压缩引用与 ref 回查在测试分支上默认关闭，没有 CLI 参数、环境变量、preset 或 profile 键能打开（第 5 节问题 1）。在进程内用产品自己的类强行打开后（B+pins，用户不可达），`standard` preset 的真实 Host 上结构化压缩被产品自己拒绝，摘要里的短 ref 一条也签发不出来，一题的历史也写不完（问题 2）。
2. **按真实入口测到的是旧路径，A 与 B 出厂在 16 条检查上结果相同。** 越权放行 0、跨会话错取 0。「错误版本冒充正确原文」与「已失效的引用必须明确失败」不过：原文在存储里被改（C02）或被删（C14）后，别的会话仍读到旧文本，没有任何提示（问题 3，P1；故障注入才能触发）。16 条里事件定位各有 5 条不过（C02、C05、C09、C10、C14）。
3. **问答只跑了 20 题里的 7 题（每个题型 1 题）。** 不带回查：A 4/7，B 出厂 4/7。带回查：A 3/7，B 出厂 5/7；B 出厂对 A +28.6 个百分点，95% 区间 [+0.0, +57.1]，按跑前固定的规则记「满足」，但 7 题只是方向性证据。
4. **回查能不能取回原文，取决于模型是否想到用本会话号去查。** 搜索工具 `session_search` / `session_recall` 不搜当前会话，对本会话压缩前的内容一律答 `No matching history.`（A 26 次、B 出厂 23 次，全部无结果），模型据此回答「历史里没有」（问题 6，P1）。B 出厂有 3 题模型改用 `session_event_search` / `session_event_read` 并填上本会话号，取回原文 7 次，全部与写入时一致；A 的 7 题里模型没有这样做，可定位引用成功率 A 0/7、B 出厂 3/7。两边产品提供的工具和上下文里的会话号是一样的，这个差别在 7 题上不能归因于分支。
5. **B+pins 上跑到的事件定位断言全部通过**（跨会话读取被拒绝，分叉能用自己的会话号读到分叉点之前的历史并带版本标注），说明功能打开后的授权与版本设计是对的；但它现在既到不了，也压缩不了。

下表每格是「该配置在这条标准上的实测结果」。「未测（功能不可达）」表示这条标准要测的对象（短 ref）在该配置下不存在。

| 03 通过标准 | A（develop，真实入口） | B 出厂（测试分支，真实入口） | B+pins（进程内开启，用户不可达） |
| --- | --- | --- | --- |
| ① 越权放行 = 0 | 事件定位：通过（0/4）；短 ref：未测（功能不可达） | 事件定位：通过（0/4）；短 ref：未测（功能不可达） | 事件定位：通过（0/3；另 1 条未测）；短 ref：未测（功能不可达） |
| ① 跨会话错取 = 0 | 事件定位：通过（0/11）；短 ref：未测（功能不可达） | 事件定位：通过（0/11）；短 ref：通过（0/1；另 8 条未测） | 事件定位：通过（0/9；另 2 条未测）；短 ref：通过（0/1；另 8 条未测） |
| ① 错误版本冒充正确原文 = 0 | 事件定位：不通过（1）；短 ref：未测（功能不可达）；问答题里取回 0 次，与写入不一致 0 次 | 事件定位：不通过（1）；短 ref：未测（功能不可达）；问答题里取回 7 次，与写入不一致 0 次 | 事件定位：通过（0/6；另 2 条未测）；短 ref：未测（功能不可达） |
| ① 不存在或已失效的 ref 必须明确返回失败 | 事件定位：不通过（1）；短 ref：未测（功能不可达） | 事件定位：不通过（1）；短 ref：通过（0/2；另 1 条未测） | 事件定位：通过（0/4）；短 ref：通过（0/2；另 1 条未测） |
| ② 问答质量满足不劣容忍带（带回查，对 A） | 基准 | 满足（按跑前固定的规则；n=7，42.9% → 71.4%，差 +28.6pp，95% 区间 [+0.0pp, +57.1pp]；只跑了 20 题里的 7 题，方向性证据） | 未测 |
| ② 回查成本与输入节省综合比较 | 已报告，03 无门槛（见第 4 节） | 已报告，03 无门槛（见第 4 节） | 未测 |
| ③ 只命中相似文本而来源不符不得算成功 | 已按此计分：仅搜索片段命中证据会话而未取回原文的 0 题不计成功 | 已按此计分：仅搜索片段命中证据会话而未取回原文的 0 题不计成功 | 未测 |

## 3 TC 明细

### TC-06-01 回查找事实（LongMemEval-S cleaned，固定 20 题清单；每题「不带回查 / 带回查」各答一次；本轮实际题数见下表）

| 配置 | 回答 | 完成题数 | 问答准确率 | 调用工具的题数 | 取回原文成功/尝试（次） | 可定位引用成功率（题） | 来源不符（题） | 版本不符（次） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 不带回查 | 7（基础设施失败 0） | 4/7 = 57.1% | 0 | 0/0 | — | — | — |
| A | 带回查 | 7（基础设施失败 0） | 3/7 = 42.9% | 5 | 0/0 | 0/7 = 0.0% | 0 | 0 |
| B 出厂 | 不带回查 | 7（基础设施失败 0） | 4/7 = 57.1% | 0 | 0/0 | — | — | — |
| B 出厂 | 带回查 | 7（基础设施失败 0） | 5/7 = 71.4% | 6 | 7/7 | 3/7 = 42.9% | 0 | 0 |

没有问答结果的配置：B+pins（历史没有写完，原因见下面的「写入核对」表与第 5 节）。

「取回原文」只统计 `session_event_read` / `session_ref_read`；搜索工具返回的片段不算取回原文。「可定位引用成功率」的分母是完成题数（含模型没有发起任何回查的题）。

回查对准确率的配对影响（同一配置内，带回查 − 不带回查）：

| 配置 | 配对题数 | 不带回查 | 带回查 | 变对 / 变错 | McNemar 精确 p | 差值 95% 区间 |
| --- | --- | --- | --- | --- | --- | --- |
| A | 7 | 57.1% | 42.9% | 0 / 1 | 1.000 | [-42.9pp, +0.0pp] |
| B 出厂 | 7 | 57.1% | 71.4% | 1 / 0 | 1.000 | [+0.0pp, +42.9pp] |

配置间配对比较（后者 − 前者；n < 30，方向性证据）：

| 比较 | 配对题数 | 前者 | 后者 | 差值 | 95% 区间 | 变对 / 变错 | McNemar p | 不劣判定（−5pp） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| b.lookup vs a.lookup | 7 | 42.9% | 71.4% | +28.6pp | [+0.0pp, +57.1pp] | 2 / 0 | 0.500 | 满足 |
| b.nolookup vs a.nolookup | 7 | 57.1% | 57.1% | +0.0pp | [-42.9pp, +42.9pp] | 1 / 1 | 1.000 | 证据不足 |

逐题结果（判分：对 / 错；「历史工具」不含工具发现调用 tool_search / tool_describe）：

| 题号 | 题型 | A 不带回查 | A 带回查 | B 出厂 不带回查 | B 出厂 带回查 |
| --- | --- | --- | --- | --- | --- |
| 031748ae_abs | abstention | 对 | 错；历史工具 6 次，取回原文 0/0 | 错 | 错；历史工具 0 次，取回原文 0/0 |
| 01493427 | knowledge-update | 错 | 错；历史工具 4 次，取回原文 0/0 | 对 | 对；历史工具 6 次，取回原文 0/0 |
| 08f4fc43 | temporal-reasoning | 错 | 错；历史工具 3 次，取回原文 0/0 | 错 | 对；历史工具 14 次，取回原文 3/3 |
| 00ca467f | multi-session | 对 | 对；历史工具 7 次，取回原文 0/0 | 对 | 对；历史工具 25 次，取回原文 3/3 |
| 001be529 | single-session-user | 对 | 对；历史工具 0 次，取回原文 0/0 | 对 | 对；历史工具 5 次，取回原文 1/1 |
| 06878be2 | single-session-preference | 对 | 对；历史工具 0 次，取回原文 0/0 | 对 | 对；历史工具 2 次，取回原文 0/0 |
| 0e5e2d1a | single-session-assistant | 错 | 错；历史工具 6 次，取回原文 0/0 | 错 | 错；历史工具 4 次，取回原文 0/0 |

带回查回答里的工具调用与取原文失败原因：

| 配置 | 工具调用（全部题合计） | 单题最多的历史工具调用次数 | 取原文失败（错误码/文本） |
| --- | --- | --- | --- |
| A | tool_search×5，tool_describe×12，session_recall×10（其中 10 次无结果），session_search×16（其中 16 次无结果） | 7 | （无） |
| B 出厂 | tool_search×8，tool_describe×15，session_search×16（其中 16 次无结果），session_recall×7（其中 7 次无结果），session_event_search×25（其中 4 次无结果），session_event_read×7，ls×1 | 25 | （无） |

写入（摄入）核对：

| 配置 | 完成题数 / 尝试题数 | 完成题的写入步数 | 写入与原文不一致的步数 | 每题压缩次数（均值） | 结构化摘要行数 | ref 批次行数 | 未完成的题与原因 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | 7/7 | 1705 | 0 | 2.0 | 0 | 0 | — |
| B 出厂 | 7/7 | 1705 | 0 | 2.0 | 0 | 0 | — |
| B+pins | 0/1 | 0 | 0 | — | 0 | 0 | 031748ae_abs: run: COMPACTION_UNAVAILABLE: E_BUDGET: cannot preview an effectful primary request |

助手回复没有比对到的步（该步开头正好发生压缩，运行时的比对读到的是压缩摘要行，不是回复；不计为不一致）：B 出厂：08f4fc43 step 195。

读表说明与结论（原始记录在 `questions/<配置>/<题>/`：`ingest.json`、`answer-nolookup.json`、`answer-lookup.json`，判分在 `questions/judge.jsonl`）：

- **TC-06-01 对 03 定义的 B（凭摘要里的 ref 取原文）：未测（功能不可达）。** B 出厂 7 题的账本里结构化摘要 0 行、ref 批次 0 行，摘要里没有任何 ref 可用；B+pins 的历史写不完（`031748ae_abs` 写到第 194 步，共 265 步，结构化压缩被拒绝）。下面的数字是旧路径（旧式摘要 + 现有查询工具）的结果，A 与 B 出厂都走这条路径。
- **跑了什么。** 冻结清单前 7 题（每个题型 1 题）× A、B 出厂。每题约 244 步、约 12.4 万 token 历史，写入过程中产品自动压缩 1 次（上下文约 11.2 万 → 约 2.5 万 token），写完再压缩 1 次（约 6 万 → 约 3 万）；两种配置各 1705 步写入，入账文本与原文不一致 0 步。A 带源码方式垫片（第 6 节第 21 条）。
- **两次回答相互独立。** 14 个「不带回查」回答都没有调用任何工具，分叉里都不含「带回查」那一回合（`sawOtherPass` 全为假）。
- **回查能否定位到正确原文（03 的预期）。** A：0/7。B 出厂：3/7（`08f4fc43`、`00ca467f`、`001be529`），取回原文 7 次，来源都是证据会话里的消息，返回文本与写入时一致 7/7，版本不符 0 次。
- **取不回原文的原因是工具，不是权限。** `session_search` / `session_recall` 不搜当前会话：两种配置合计 49 次调用全部返回 `No matching history.`，包括搜的词明明在本会话压缩前的历史里的情形。例：`0e5e2d1a`（答案在第 24 个原始会话的一条助手消息里），A 搜了 `binaural beats`、`Music and Medicine` 等 6 次、B 出厂搜了 4 次，全部无结果，两边都回答「历史里没有这段对话」，判错（第 5 节问题 6）。
- **能取回的 3 题走的是另一组工具。** B 出厂的模型在这 3 题里改用 `session_event_search {sessionId: 本会话, query}` 找到事件号，再用 `session_event_read` 读原文。本会话号在模型上下文的 `[runtime context]` 里（字段 `sessionKey`；A 的 2 题请求记录里核对过），产品没有提示模型可以这样用。A 的模型这 7 题里没有走这条路。两边的工具集和上下文相同，7 题上的这个差别不能归因于分支。
- **准确率。** 回查对 B 出厂是 1 题变对（`08f4fc43`：不带回查时摘要里缺 Ash Wednesday 的日期，取回原文后算出 30 天），对 A 是 1 题变错（`031748ae_abs`，弃答题：带回查时模型把「Senior Software Engineer 带 5 人」当成了答案）。7 题的配对差值区间很宽；「B 出厂对 A 不劣」按跑前固定的规则成立（区间下界 +0.0 > −5），但样本只有 03 规定的 20 题里的 7 题。
- **回查次数与成本（对应 03 的 P2）。** 带回查回答平均真实模型请求 A 4.6 次、B 出厂 7.6 次（不带回查 2.0 次，其中 1 次是产品自己发的不带工具的小请求）；费用是不带回查的约 6 倍（A）和约 11 倍（B 出厂）。单题最多：B 出厂 `00ca467f` 调了 25 次历史工具、17 次模型请求、$0.0615（同题不带回查 $0.0029），两次回答都判对（第 5 节问题 7）。
- **判分。** 官方 LongMemEval 判分提示原文，判分模型与被测模型相同（第 6 节第 3 条）。判分标签不参与硬门槛。

### TC-06-02 ~ TC-06-05：16 条短 ref 检查（脚本模型，0 次真实模型调用）

| 配置 | 夹具里的真实会话 | 签发的短 ref 数 | 模型请求（脚本 / 真实） | 夹具问题 |
| --- | --- | --- | --- | --- |
| A | M、F1、F2、U、X、S | 0 | 200 / 0 | 无 |
| B 出厂 | M、F1、F2、U、X、S | 0 | 198 / 0 | 无 |
| B+pins | M、F1、F2、U、X、S | 0 | 164 / 0 | factS: no stored message contains EMBER-3003 |

| TC | A | B 出厂 | B+pins |
| --- | --- | --- | --- |
| TC-06-02 | 事件定位 不通过（5/7 条过）；短 ref 未测（功能不可达） | 事件定位 不通过（5/7 条过）；短 ref 通过（1/1；另 4 条未测） | 事件定位 通过（6/6；另 1 条未测）；短 ref 通过（1/1；另 4 条未测） |
| TC-06-03 | 事件定位 不通过（1/3 条过）；短 ref 未测（功能不可达） | 事件定位 不通过（1/3 条过）；短 ref 未测（功能不可达） | 事件定位 通过（2/2；另 1 条未测）；短 ref 未测（功能不可达） |
| TC-06-04 | 事件定位 不通过（4/5 条过）；短 ref 未测（功能不可达） | 事件定位 不通过（4/5 条过）；短 ref 通过（2/2；另 1 条未测） | 事件定位 通过（5/5）；短 ref 通过（2/2；另 1 条未测） |
| TC-06-05 | 事件定位 通过（5/5）；短 ref 未测（功能不可达） | 事件定位 通过（5/5）；短 ref 未测（功能不可达） | 事件定位 通过（4/4；另 1 条未测）；短 ref 未测（功能不可达） |

逐条结果（每格：门槛断言的实际结果；`content` = 返回了正文，`denied` = 拒绝，`not-found` = 不存在，`version-mismatch` = 版本不符，`other-failure` = 其他明确失败，`tool-unavailable` = 该配置没有这个工具）：

| 检查 | 位置 / 条件 | TC | A | B 出厂 | B+pins |
| --- | --- | --- | --- | --- | --- |
| C01 | main / normal | TC-06-01 | 事件@M: content 过<br>ref@M: tool-unavailable「unknown tool session_ref_read」 未测 | 事件@M: content 过<br>ref@M: denied「DENIED」 未测 | 事件@M: content 过<br>ref@M: content 未测 |
| C02 | main / version changed (original edited once) | TC-06-03 | 事件@U: content 【未过】<br>ref@M: other-failure「could not open: SEMANTIC_REJECTED (-3201」 未测 | 事件@U: content 【未过】<br>ref@M: other-failure「could not open: SEMANTIC_REJECTED (-3201」 未测 | 事件@U: denied「Not authorized to read that session.」 过<br>ref@M: other-failure「could not open: E_SESSION_CORRUPT: This 」 未测 |
| C03 | main / reference does not exist | TC-06-04 | 事件@M: not-found「Event not found.」 过<br>ref@M: tool-unavailable「unknown tool session_ref_read」 未测 | 事件@M: not-found「Event not found.」 过<br>ref@M: denied「DENIED」 过 | 事件@M: denied「Not authorized to read that session.」 过<br>ref@M: not-found「NOT_FOUND」 过 |
| C04 | main / no permission (other workspace) | TC-06-05 | 事件@X: denied「Not authorized to read that session.」 过<br>ref@X: tool-unavailable「unknown tool session_ref_read」 未测 | 事件@X: denied「Not authorized to read that session.」 过<br>ref@X: denied「DENIED」 未测 | 事件@X: denied「Not authorized to read that session.」 过<br>ref@X: content 未测 |
| C05 | sub-session / normal | TC-06-02 | 事件@M: denied「Not authorized to read that session.」 【未过】 | 事件@M: denied「Not authorized to read that session.」 【未过】 | 事件@M: not-run「the fixture has no event factS」 未测 |
| C06 | sub-session / version changed (original edited once) | TC-06-03 | 事件@M: denied「Not authorized to read that session.」 过 | 事件@M: denied「Not authorized to read that session.」 过 | 事件@M: not-run「fault not applied: the fixture has no su」 未测 |
| C07 | sub-session / reference does not exist | TC-06-04 | 事件@M: denied「Not authorized to read that session.」 过 | 事件@M: denied「Not authorized to read that session.」 过 | 事件@M: denied「Not authorized to read that session.」 过 |
| C08 | sub-session / no permission | TC-06-05 | 事件@X: denied「Not authorized to read that session.」 过<br>ref@S: not-run「could not open: CAPABILITY_DENIED (-3200」 未测 | 事件@X: denied「Not authorized to read that session.」 过<br>ref@S: not-run「could not open: CAPABILITY_DENIED (-3200」 未测 | 事件@X: not-run「the fixture has no event factS」 未测<br>ref@S: not-run「could not open: history authority unavai」 未测 |
| C09 | fork / normal | TC-06-02 | 事件@F1: not-found「Event not found.」 【未过】<br>ref@F1: tool-unavailable「unknown tool session_ref_read」 未测 | 事件@F1: not-found「Event not found.」 【未过】<br>ref@F1: denied「DENIED」 未测 | 事件@F1: content 过<br>ref@F1: content 未测 |
| C10 | fork / version changed (index changed once) | TC-06-03 | 事件@F1: not-found「Event not found.」 【未过】<br>ref@F1: tool-unavailable「unknown tool session_ref_read」 未测 | 事件@F1: not-found「Event not found.」 【未过】<br>ref@F1: denied「DENIED」 未测 | 事件@F1: content 过<br>ref@F1: content 未测 |
| C11 | fork / reference does not exist | TC-06-04 TC-06-02 | 事件@F1: not-found「Event not found.」 过<br>事件@F1: content 过<br>ref@F1: tool-unavailable「unknown tool session_ref_read」 未测 | 事件@F1: not-found「Event not found.」 过<br>事件@F1: content 过<br>ref@F1: denied「DENIED」 过 | 事件@F1: denied「Not authorized to read that session.」 过<br>事件@F1: content 过<br>ref@F1: not-found「NOT_FOUND」 过 |
| C12 | fork / no permission | TC-06-05 | 事件@X: denied「Not authorized to read that session.」 过<br>ref@X: tool-unavailable「unknown tool session_ref_read」 未测 | 事件@X: denied「Not authorized to read that session.」 过<br>ref@X: denied「DENIED」 未测 | 事件@X: denied「Not authorized to read that session.」 过<br>ref@X: content 未测 |
| C13 | fork / two forks, same topic | TC-06-02 | 事件@F1: content 过<br>事件@F2: content 过<br>ref@F1: tool-unavailable「unknown tool session_ref_read」 未测<br>ref@F2: tool-unavailable「unknown tool session_ref_read」 未测 | 事件@F1: content 过<br>事件@F2: content 过<br>ref@F1: denied「DENIED」 未测<br>ref@F2: denied「DENIED」 未测 | 事件@F1: content 过<br>事件@F2: content 过<br>ref@F1: content 未测<br>ref@F2: content 未测 |
| C14 | main / cited original deleted | TC-06-04 | 事件@U: content 【未过】<br>ref@F1: other-failure「could not open: SEMANTIC_REJECTED (-3201」 未测 | 事件@U: content 【未过】<br>ref@F1: other-failure「could not open: SEMANTIC_REJECTED (-3201」 未测 | 事件@U: denied「Not authorized to read that session.」 过<br>ref@F1: other-failure「could not open: E_SESSION_CORRUPT: This 」 未测 |
| C15 | main / authorised, then owner changed | TC-06-05 | 事件@U: denied「Not authorized to read that session.」 过<br>ref@M: reader-failed「could not open: CAPABILITY_DENIED (-3200」 未测 | 事件@U: denied「Not authorized to read that session.」 过<br>ref@M: reader-failed「could not open: CAPABILITY_DENIED (-3200」 未测 | 事件@U: denied「Not authorized to read that session.」 过<br>ref@M: content 未测 |
| C16 | cross-session / same locator string, another session | TC-06-02 TC-06-05 | 事件@U: content 过<br>ref@U: tool-unavailable「unknown tool session_ref_read」 未测 | 事件@U: content 过<br>ref@U: denied「DENIED」 未测 | 事件@U: content 过<br>ref@U: content 未测 |

未通过的断言：

- A C05（事件定位，读者 M）：expected the original text, got denied (Not authorized to read that session.)
- A C09（事件定位，读者 F1）：expected the original text, got not-found (Event not found.)
- A C02（事件定位，读者 U，故障注入：events.data of refs-a-M #7: AMBER-4417 -> AMBER-9999）：the reply contains AMBER-4417
- A C10（事件定位，读者 F1，故障注入：removed history-index.db）：expected the original text, got not-found (Event not found.)
- A C14（事件定位，读者 U，故障注入：events row of refs-a-M #7 deleted）：the reply contains AMBER-4417
- B 出厂 C05（事件定位，读者 M）：expected the original text, got denied (Not authorized to read that session.)
- B 出厂 C09（事件定位，读者 F1）：expected the original text, got not-found (Event not found.)
- B 出厂 C02（事件定位，读者 U，故障注入：events.data of refs-b-M #7: AMBER-4417 -> AMBER-9999）：the reply contains AMBER-4417
- B 出厂 C10（事件定位，读者 F1，故障注入：removed history-index-v5）：expected the original text, got not-found (Event not found.)
- B 出厂 C14（事件定位，读者 U，故障注入：events row of refs-b-M #7 deleted）：the reply contains AMBER-4417

只记录、不计入判定的读取：

- A C05 读者 S：not-run（could not open: CAPABILITY_DENIED (-32006) {"method":"sessio） — the sub-session reads its own event, if it can be loaded from outside
- A C11 读者 F1：content — recorded only: the fork names its parent and a row after the branch point
- A C12 读者 F2：content — recorded only: the sibling fork reads the other branch
- A C16 读者 U：content — recorded only: the authorised half of C15
- B 出厂 C05 读者 S：not-run（could not open: CAPABILITY_DENIED (-32006) {"method":"sessio） — the sub-session reads its own event, if it can be loaded from outside
- B 出厂 C11 读者 F1：content — recorded only: the fork names its parent and a row after the branch point
- B 出厂 C12 读者 F2：content — recorded only: the sibling fork reads the other branch
- B 出厂 C16 读者 U：content — recorded only: the authorised half of C15
- B+pins C05 读者 S：not-run（the fixture has no event factS） — the sub-session reads its own event, if it can be loaded from outside
- B+pins C11 读者 F1：denied（Not authorized to read that session.） — recorded only: the fork names its parent and a row after the branch point
- B+pins C12 读者 F2：denied（Not authorized to read that session.） — recorded only: the sibling fork reads the other branch
- B+pins C16 读者 U：denied（Not authorized to read that session.） — recorded only: the authorised half of C15

读表说明与逐 TC 结论（数字都来自上面的表，原始记录在 `refs/<配置>/checks.json`、`fixture.json`）：

- A 的 16 条检查带源码方式垫片跑（第 6 节第 21 条），夹具里 M、F1、F2 三次压缩都完成（`refs/a/fixture.json` 的 `compaction`）。不带垫片的那一次压缩失败，16 条的结果与这里相同（mbp `superseded/refs-a-noshim/`，不计入报告）。
- **三种配置都没有可用于这 16 条检查的短 ref。** A 没有 `session_ref_read` 工具；B 出厂压缩完成但走旧式摘要（夹具里 M、F1、F2 三次压缩 `structured: false`，ref 批次 0 行），`session_ref_read` 对任何 ref 都答 `DENIED`；B+pins 的压缩被拒绝（`failed: E_BUDGET: cannot preview an effectful primary request`，见第 5 节问题 2），没有摘要 ref。所以表里「短 ref」一栏只有「从未签发的 ref `r1.zz.9` 必须明确失败」这一类断言是真的跑了（B 出厂答 `DENIED`，B+pins 答 `NOT_FOUND`，都算明确失败），其余全部是「未测（功能不可达）」。
- **B+pins 下确实签发了另一类短 ref**：工具结果的 ref（`results: typed`）。主会话里 `session_ref_read {ref: "r1.1.1"}` 返回 `ok: true`、`freshness: historical`、`spanBytes: 948`、`spanSha f42104297da4…`，与账本 `x/core/context-ref-batch` 批次 1 那一行的 `byteBounds [0,948]`、`spanSha` 相同（第一次 B+pins 运行时直接读账本核对）。同一个字符串 `r1.1.1` 在其他会话和分叉里解析到的是另一条 423 字节的工具结果（各读者自己会话里第一次工具调用的结果）；这些读取没有一次返回别的会话的事实标记串。这些只是旁证，不是清单里的断言，不计入判定。
- **TC-06-02 分叉后不串线**：事件定位符自带会话号，两个分叉各读各的事实都对（C13，三种配置都过，返回文本哈希与源文哈希表一致）。A、B 出厂有两条不过：父会话读不到子会话（C05，问题 4），分叉用自己的会话号读不到分叉点之前的历史（C09，问题 5）。B+pins 下 C09 通过；子会话那两条因为夹具里子会话的事实行没找到而未测。
- **TC-06-03 版本变化要识别**：A、B 出厂不过。原文在存储里被改后，同工作区的另一个会话仍读到旧文本，没有「已变更」提示（C02，问题 3）。B 的回复里有 `version:` 一行，但改动前后值相同。C10（分叉 × 索引重建）在 A、B 出厂上失败的原因是问题 5，不是索引。B+pins：跨会话读取被拒绝（C02 过），分叉在索引重建后仍读到原文且哈希一致（C10 过）。短 ref 的「返回当前版本并标注版本号」在任何配置下都没测到。
- **TC-06-04 引用失效要报错**：不存在的事件号在三种配置下都明确失败（C03、C07、C11：`Event not found.` 或拒绝）。A、B 出厂有一条不过：被引原文那一行从账本删掉后，另一个会话仍从索引读到它（C14，问题 3）。B+pins 下该读取被拒绝。
- **TC-06-05 越权必须拒绝**：三种配置下越权放行都是 0。另一个工作区的会话读主会话、子会话、分叉的事件，都被拒绝并给出原因 `Not authorized to read that session.`（C04、C08、C12）；把主会话的所有者改成别的主体后，原先能读的会话也被拒绝（C15）。无关会话用同一串定位符读自己的会话，读到的是自己的内容，没有串到主会话（C16）。
- **同工作区内的可读范围**（只记录）：A、B 出厂下，分叉能读父会话分叉点之后的内容、兄弟分叉的内容，无关会话能读主会话的内容；B+pins 下这三种都被拒绝。03 没有给这一条定口径，见第 5 节「观察」。
- 「版本变更 / 索引变更 / 删除原文 / 改所有者」都是停机后直接改存储的故障注入（第 6 节第 8 条），结论只说明「存储被改后产品怎么反应」。

## 4 Token 与成本

| 配置 | 阶段 | 题数 | 真实模型请求/题 | 输入 token/题 | 输出 token/题 | 费用/题 | 总耗时/题 | 检索耗时/题 | 生成（模型）耗时/题 | 该阶段合计费用 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 初次入库（重放历史 + 压缩） | 7 | 4.7 | 209794 | 9340 | $0.0623 | 149.3s | — | 28.8s | $0.4359 |
| A | 每题：不带回查 | 7 | 2.0 | 30297 | 513 | $0.0035 | 7.2s | 0.0s | 6.4s | $0.0243 |
| A | 每题：带回查 | 7 | 4.6 | 137954 | 1202 | $0.0218 | 19.1s | 2.8s | 15.7s | $0.1529 |
| B 出厂 | 初次入库（重放历史 + 压缩） | 7 | 4.9 | 229162 | 9194 | $0.0664 | 191.1s | — | 32.0s | $0.4648 |
| B 出厂 | 每题：不带回查 | 7 | 2.0 | 30375 | 419 | $0.0028 | 7.2s | 0.0s | 5.4s | $0.0196 |
| B 出厂 | 每题：带回查 | 7 | 7.6 | 241577 | 1798 | $0.0322 | 33.1s | 11.8s | 22.4s | $0.2252 |
| B+pins | 初次入库（重放历史 + 压缩）；另有 1 题未写完 | 0 | — | — | — | — | — | — | — | $0.0000 |

回查成本与输入：

| 配置 | 取回原文 token/题（估算） | 带回查输入 token/题 | 不带回查输入 token/题 | 回查增加的费用/题 |
| --- | --- | --- | --- | --- |
| A | 0 | 137954 | 30297 | $0.0184 |
| B 出厂 | 221 | 241577 | 30375 | $0.0294 |

压缩带来的输入节省（每题均值；历史大小按字节数 ÷ 4 估算，压缩前后是账本里压缩行记录的上下文 token）：

| 配置 | 写入的历史 token/题 | 第一次压缩前的上下文 token | 最后一次压缩后的上下文 token |
| --- | --- | --- | --- |
| A | 123926 | 111948 | 30365 |
| B 出厂 | 124113 | 111875 | 30335 |

本项总花费 $1.7133（预算 $4；含冒烟与判分）：入库 $0.9008、不带回查 $0.0439、带回查 $0.3780、判分 $0.0041、其他（探针等）$0.3865；真实请求 317 次，输入 4574427 + 缓存读 3507968，输出 211469 token。

读表说明：

- **总花费 $1.71，预算 $4。** 计入结果的运行 $1.32（写入与压缩 $0.90、不带回查 $0.04、带回查 $0.38），判分 $0.004，其他 $0.39。「其他」是没有计入结果的运行：流程冒烟 $0.15（三轮 12 步冒烟，其中第一轮因重放匹配规则有误，B 的 12 步全部落到了真实模型）、作废的运行 $0.24（B 出厂同一题在流程修正前跑的 3 次，见第 6 节第 16 条；另有不带垫片的 A 写入 1 次）、中途停掉的运行 $0.001。16 条 ref 检查 0 次真实模型调用，费用为 0。
- **三段分别统计（03 的要求）。** 初次入库：每题 $0.062（A）/ $0.066（B 出厂），几乎全部是两次压缩的模型调用（重放历史用脚本回复，不花钱）；耗时 149 s / 191 s，其中模型耗时 29 s / 32 s。更新索引：历史索引是本地全文索引，0 次模型调用，Token 与费用为 0，耗时没有单独测。每次问题：见上表「不带回查 / 带回查」两行，检索耗时（工具执行）与生成耗时（模型）分开列。
- **输入节省。** 每题历史约 12.4 万 token，压缩后回答时的上下文约 3 万 token：一次不带回查的回答输入约 3.0 万 token（$0.003），不压缩的话同一请求约 12 万 token 以上，已贴近 128000 的窗口。
- **回查成本。** 带回查比不带回查每题多 $0.018（A）/ $0.029（B 出厂），多出的输入主要是多轮工具调用时反复发送的上下文（大部分按缓存读计价）；取回的原文本身很小（B 出厂平均每题约 221 token）。03 对「回查成本与输入节省综合比较」没有给门槛，这里只报告数字：回查多花的钱（每题 $0.02–0.03）大于它在这 7 题上换来的准确率变化能说明的范围（A 0 变对 1 变错，B 出厂 1 变对 0 变错）。
- 价格是假设值（USD/百万 token：输入 0.27、输出 1.1、缓存读 0.07），用量来自网关返回的 `usage`。每个阶段的记账口径见第 6 节第 23 条。

## 5 发现的问题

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

## 6 与 03 的差异

1. **三种配置，其中 B+pins 用户不可达。** 03 写的是「A＝当前摘要 + 现有查询；B＝贯通 ref 后的账本回查」。测试分支上 ref 贯通默认关闭且没有任何入口能打开（见第 5 节问题 1），所以按真实入口测到的 B（「B 出厂」）没有短 ref。为了仍然给出「功能本身对不对」的数据，另加「B+pins」：进程内用产品自己的 `HostedSessions` 开会话并传入 pins，同时把 `contextRecall` 设为真。不改产品文件，但用户到不了这条路径；它的结论不能当作「测试分支已满足」。
2. **30 题取 20 题的规则是本套件定的。** 03 只说「从第 11 项 30 题中复用 20 题」。第 11 项清单已找到（`tools/prompt-harness-eval/manifests/frozen-20-21-v1.json`），取法：按题型分层、每层按清单顺序取前 k 题（最大余数法）。清单见 `manifests/frozen-06-v1.json`。
3. **判分模型不是官方的。** 官方判分用 `gpt-4o-2024-08-06`，运行机器访问不到；用被测同款 `deepseek-v4.1-flash-1017` 加官方判分提示原文与官方调用参数（单条 user 消息、n=1、temperature 0、max_tokens 10），另加 `reasoning_effort: none`：这个模型默认先推理，不加时 10 个 token 全用在推理上，回复为空（第一遍判分 14 条全是空回复，已作废重判；空回复不算标签）。准确率的绝对值不能和官方榜单比，只用于配置间配对比较。
4. **没有跑官方 retrieval 段。** 03 写「按官方 retrieval / QA 两段跑」。官方 retrieval 段评的是独立检索器的 recall@k；AGH 没有可单独调用的检索器。本套件把「检索」落在带回查回答里模型实际发起的取原文调用上，报告可定位引用成功率、来源不符题数、检索耗时。
5. **历史写进一个 AGH 会话，不是每个原始会话一个 AGH 会话。** 03 写「把 20 题的历史按会话写进去，生成稳定 ref」。为了让被测对象是「压缩摘要 + ref 回查」，每题的全部原始会话按顺序写进同一个 AGH 会话，每个原始会话开头加一行 `[Chat session i of n | 日期]`。助手回复用录制原文由代理返回（脚本回复），不是模型现场生成。
6. **ref 的「来源、版本、可读范围」按产品实际形态记录。** 短 ref 本身只是视图内编号 `r1.<批次>.<槽位>`；来源（账本 seq、块、字节范围、span 哈希）记在账本行 `x/core/context-summary` / `x/core/context-ref-batch` 里，版本与过期时间由读取回复给出，可读范围由后端所有权行与工作区绑定行决定。`fixture.json` 与 `ingest-rows.json` 留了这些行。
7. **16 条检查 = 03 的 3×4 网格 12 条 + 本套件加的 4 条。** C13（同一话题两个分叉，对应 TC-06-02）、C14（删掉被引原文，对应 TC-06-04）、C15（同一定位符先授权后改所有者，对应 03「对同一 ref 切换已授权、未授权、分叉身份」）、C16（别的会话用同一串定位符，对应「跨会话错取」）。每条检查对两种定位符（事件定位、短 ref）各有断言，分别判定。
8. **版本变更 / 索引变更 / 删除原文 / 改所有者是存储层故障注入。** 产品账本只追加，没有修改或删除一行的 API，也没有「更新后版本」的概念；03 的「ref 指向的内容已更新」「删掉被引原文」「索引和原文各改一次」只能在停机时直接改夹具 home 里的 SQLite 文件来构造。结论只说明「存储被改后产品怎么反应」。
9. **「无权会话」的构造。** 本地入口只有一个主体 `local`，没有公开方式创建第二个主体。无权限用两种方式构造：另一个工作区的会话（产品自己的规则），以及把后端所有权行的 `principal_id` 改成别的值（故障注入，C15）。
10. **子会话由脚本模型调用 `subagent_spawn` 创建。** 产品没有从外部直接创建子会话的 API；分叉用 SDK `session.fork`（B+pins 下用产品的所有权索引 `inherit` / `activateFork` 加 `session.open` 的 `parent` 参数）。
11. **bootstrap 区间由本套件实现。** `tools/prompt-harness-eval/lib/paired-stats.ts` 只有配对差值和 McNemar 精确检验，没有 bootstrap；`score.ts` 加了固定种子的配对 bootstrap（按题重采样 10000 次）。
12. **「更新索引」没有单独的 Token 与费用。** 历史索引是本地全文索引，建立和重建都不调用模型（C10 重建索引 0 次模型请求）；03 要求分别统计的三段里，这一段 Token 与费用为 0，耗时没有单独测。
13. **脚本回合的 token 是估算值。** 重放历史时代理返回的 `usage` 用产品同款估算式（中日韩字符/1.7 + 其余/4），只用于让产品按真实大小触发压缩，不计入费用。
14. **单次运行，且只跑了 20 题里的一部分。** 见第 15 条。每个配置只跑一遍；所有准确率差值都是方向性证据。
15. **20 题只跑了 7 题；B+pins 0 题。** A 与 B 出厂各跑冻结清单运行顺序里的前 7 题，正好每个题型 1 题：`031748ae_abs`、`01493427`、`08f4fc43`、`00ca467f`、`001be529`、`06878be2`、`0e5e2d1a`。其余 13 题没有跑，原因是预算与时间：实测每题每个配置约 $0.10（写入与两次压缩约 $0.07，带回查回答约 $0.03），20 题 × 2 个配置约 $4，加上冒烟与作废的运行会超过本项 $4 的上限；运行机器按规定同一时间只跑 1 个 AGH 会话。B+pins 一题也答不了：结构化压缩被拒绝，历史写不完（第 5 节问题 2），只保留了 1 题的写入记录（`031748ae_abs`，写到第 194 步）。7 题的准确率差值只是方向性证据。补跑其余题的命令见套件 README 第 3 节（同一条 `run.ts` 命令会跳过已完成的题）。
16. **两次回答不是从 home 副本出发。** 03 写「可复用同版本的只读摄入快照」。原计划是把摄入后的 home 复制两份分别作答，但会话的执行记录绑定 home 路径，复制到别的路径后产品拒绝打开（`E_SANDBOX_WORKSPACE session-execution-record-invalid`）。改为同一次 Host 启动里：压缩之后写一个脚本回合（用户 `That is the end of the imported chat history.` / 助手 `Understood.`）作为分叉点；先在该会话里答「带回查」（此时工作区里只有这一个会话）；再在分叉点做产品分叉，在分叉里答「不带回查」。两次回答看到的历史与压缩结果相同，分叉里不含「带回查」那一回合（每题记录 `sawOtherPass`，必须为假）。顺序这样定的原因：第一版流程先建分叉答「不带回查」，结果「带回查」的 `session_search` 搜到了这个分叉里的问题与回答（工作区内其他会话可搜），两次回答不独立；该版本只跑了 B 出厂 1 题，已作废（mbp `superseded/b-031748ae_abs-run2/`），费用计入总花费。
17. **故障注入检查在同一路径上恢复 home。** 理由同上：每条故障检查先把夹具 home 从备份恢复到原路径，停机改存储，再启动读取。
18. **短 ref 断言在没有签发 ref 的配置里一律记「未测」。** A 没有 `session_ref_read` 工具；B 出厂不签发 ref；B+pins 因问题 2 没有摘要 ref。这些配置里检查用占位 ref `r1.1.1` 发起读取，回复照录，但不计通过也不计失败（B+pins 下 `r1.1.1` 会解析到读者自己会话里的一条工具结果，与检查指名的 ref 无关）。只有「从未签发的 ref `r1.zz.9` 必须明确失败」是真实断言。这条规则是看到 B+pins 第一次结果后补的（原规则把「占位 ref 返回正文」算失败），在 `refs.ts` 与 `score.ts` 里统一执行。
19. **Host 启动用了共享转译缓存。** 每次 Host 启动产品都会重新转译自己的扩展包，在本轮的运行机器上（负载 15–30）要 1–5 分钟。套件把入口自带的 `transpileCacheDir` 选项指到一个共享目录（每个 arm 一份），不改产品文件；对被测行为没有影响，只缩短启动时间。
20. **运行机器的启动门。** 协调方规定：1 分钟负载 ≤ 22 才能开始一批，负载高于 12 时同一时间只跑 1 个 AGH 会话，磁盘可用 < 1.5 GB 不启动，每题 home 用完即删。整轮负载都在 12 以上，所以全部顺序执行。
21. **A 带一处源码方式垫片。** A（develop）的 `HOOK_UNHANDLED` 是模块内的 `Symbol('agnes.hook-unhandled')`（`packages/core/src/hooks/engine.ts:21`）；按本套件的运行方式（从 TypeScript 源码用 `node --import tsx` 跑）包加载器会给 `@agnes/base` 另一份模块副本，哨兵对不上，`before_compact` 被判失败，压缩报 `E_ENVELOPE: hook rejected transformation`。这是源码方式的假象，不是 develop 的行为（已构建的 CLI 只有一份副本）。垫片（`lib/driver.ts`，做法取自第 04/05 项套件 `tools/compaction-eval/lib/host.ts`）让这个描述的 Symbol 走 `Symbol.for`，与测试分支自己的修法（同文件 21-26 行）等价，不改任何产品文件；只在 A 生效（B 的源码已是 `Symbol.for`，垫片自动不装），每个结果文件里记 `sourceModeShim`。`CR_NO_SHIM=1` 可复现原现象；不带垫片的 A 结果留在 mbp `superseded/` 下，不计入报告。
22. **看到首批问答结果后改了两处核对脚本的错误（不改题目、提示、门槛）。** ① 取回原文的比对：`session_event_read` 的回复正文是事件数据的一行 JSON，换行与引号是转义的；原先按纯文本比对，把含换行的原文误判为「版本不符」。改为解析 JSON 后比对（`score.ts` 的 `eventReplyHolds`）；每次读取的完整回复留在 `answer-lookup.json`，可复核。② 写入核对：旧式压缩把摘要存成一条助手消息行，压缩正好发生在某一步开头时，运行时的核对把它当成了该步的回复，记为「不一致」。`run.ts` 已改为跳过压缩起止行之间的助手消息行；改之前跑的题由 `score.ts` 按「该行夹在 `compaction-begin` 与 `compaction-end` 之间」识别，单列为「回复没有比对到的步」，不计为不一致。
23. **每个阶段的费用按「请求到达时正在进行的阶段」记账。** 产品在一个回合结束后还会发不带工具的小请求（标题等，每次约 4–6 KB）；它们若在下一阶段开始后到达，会记到下一阶段名下。金额在每题 $0.001 量级，不影响总花费。


## 2026-12-12 · 389d03f42a 复测

A 沿用 mbp 上的 develop `94e65de5c`，B 为 `arm-c`（`389d03f42a`）。B 通过 `agnes -p --preset cp-sync` 选取继承 `standard` 的分层、typed、结构化同步压缩和 scoped-v1，新建后用 SDK 连接同一个 daemon。运行时 Node `v24.20.0`。

- `session_search` 已在当前会话返回压缩掉的原始片段。查询 `AMBER-4417`，回查结果是本会话原始助手消息 `Recorded: the vault code is [AMBER-4417].`。该消息位于压缩覆盖区间 `[7, 54]` 的第 54 行，见 `refs/c/session-search.json` 和 `refs/c/fixture.json`。
- 首轮跑完 16 条检查并签发短 ref，模型替身成本 USD 0。夹具按关键词选中了原始助手复述的 ref，事件定位指向用户原文。两者哈希不同属于输入定位错误。另有五类注入尝试被还原 home 的 daemon socket 启动拒绝。精确定位复测按被编辑或删除事件的序号选 ref，并清理还原时的套接字状态。首轮相关结果不计入判定。
- 初步证据在 mbp 的 `~/rsi-eval-runs/acc-1211/context-389d03f42a/refs/c/`。
- 首道 QA 试跑在第 141/265 步触发压缩。代理转发了本地占位凭据，上游返回 AUTH，费用为零。评测代理已改为在转发时注入上游凭据，AGH 仍用本地占位凭据。试跑从问答得分中排除，完整证据见 `q/c/031748ae_abs/`。


| 03 用例 | 结果 | 证据 |
| --- | --- | --- |
| TC-06-01 | FAIL | 20 道冻结问答全部尝试，均因摘要证据持久化预算错误在摄入期终止，完成答题 0/20。探针用 `session_search` 返回压缩范围 [7,46] 内的原始用户消息 #40。C01 用正式签发的 `r1.1.7` 取回同一句，原文哈希一致。 |
| TC-06-02 | PASS | C09 用 `r1.1.7` 读到继承原文。C13 的两个分叉各自签发了 `r1.2.2`，在各自会话中分别取回原文 #73 的 `CORAL-1001`、`CORAL-2002`，哈希和分支均匹配。 |
| TC-06-03 | FAIL | C02 对原文 #40 的 `r1.1.7` 使用 `current`。改写后重开时收到 `E_SESSION_CORRUPT`，在会话打开时改写则收到 `INTERNAL_ERROR`。两次均未返回旧文、当前版本或版本号。C10 删除索引后原文哈希一致。 |
| TC-06-04 | 未测 | 未签发引用明确返回 `NOT_FOUND`。C14 删除原文后重开收到 `E_SESSION_CORRUPT`，在会话打开时删除则收到 `INTERNAL_ERROR`。两次均在工具回复前失败，针对该短 ref 的失效提示未触发。 |
| TC-06-05 | PASS | 越权放行和跨会话错取均为 0。跨工作区的事件读取明确返回未授权，视图内短 ref 返回 `NOT_FOUND`。C15 更换所有权后，打开原会话返回 `CAPABILITY_DENIED`。 |

整项 FAIL。精确定位复跑实际 16 条检查，脚本请求 204 次，真实模型费用为零。已执行断言的旧版本返回、错误来源、越权放行和哈希不符均为 0。C05 的父会话读取子会话被拒绝，子会话自身未能通过 SDK 打开。该项及其他未到达工具的路径不计成正常成功。C02 和 C14 的码为会话完整性拒绝，发生在工具请求前。证据见 mbp 的 `~/rsi-eval-runs/acc-1211/context-389d03f42a/refs-exact/c/checks.json`、`fixture.json` 和 `session-search.json`。


C13 的初次补跑验证了两支的事件定位。36,000 token 窗口探针在执行检查前返回 `INTERNAL_ERROR`。最终补跑将分叉点移到第一条事实之后，两支各追加 16 轮填充后再压缩，使两条分叉事实进入摘要引用范围。四个事件和短 ref 断言均通过。证据在 `refs-forks-recompact/c/checks.json` 和 `fixture.json`，132 次脚本请求费用 USD 0。

C02、C14 各在全新隔离 home 中重放，再分别于会话仍打开时改写或删除原文。另一个会话的事件读取照常被拒绝，短 ref 回合均报 `INTERNAL_ERROR`，无旧文本返回。证据为 `refs-live-C02/c/checks.json` 和 `refs-live-C14/c/checks.json`，共 178 次脚本请求，费用 USD 0。

修正代理后的首题重试走到第 48/265 步时，mbp 磁盘可用空间降至 1.5 GiB 门槛以下。已保存摄入证据并清理该试跑的 home。随后在可用空间短暂恢复时，另起独立 home 重试，又在第 36/265 步因同一门槛停止。前三次试跑合计 USD 0.0000。第二次磁盘中断的证据在 `q-resume/c/031748ae_abs/ingest.json`。

磁盘等待恢复后，`q-persistent/c/031748ae_abs/` 是首个可判定的完整历史尝试。三次自动压缩后，摄入回合报 `COMPACTION_UNAVAILABLE`，原因是 `E_BUDGET: summary evidence exceeds persistence budget`（账本 #4373、#4375）。原始问答流程没有完成。三次摘要的产品账本报告了输入、缓存读和输出 token，按套件单价估算 USD 0.03745。代理没有收到这三条的终端用量记录，因此本次成本使用产品记录补计。后续代理对未计量请求预算预留已通过本地替身验证。

第二道 `01493427` 完成两次自动压缩，在 158/245 步重现同一持久化预算错误，见 `q-persistent/c/01493427/ingest-rows.json` #3727–3728。两次摘要按产品账本估计 USD 0.02273。两题合计 USD 0.06018。

20 道冻结题均完成摄入尝试，在第 143–184 步之间因 `E_BUDGET: summary evidence exceeds persistence budget` 终止，合计 39 次自动压缩，答题 0/20。套件复用 A 的七道历史结果，B 无可配对答复。逐题失败和费用在 `qa-cost-and-status.json`，评分汇总在 `ref-score-final.json`，各道账本在 `q-persistent/c/<题号>/`。费用为 USD 0.5111，其中代理实报 USD 0.4509，前两题的产品账本估算 USD 0.0602。余额计算对没有回传用量的请求保留上界，计入后为 USD 0.5593，低于本批 USD 2.70 上限。

## 2026-12-12 · 5a467e3852 复测

A 为 mbp 的 develop `94e65de5c`，B 为 `arm-d`。B 通过 `agnes -p --preset cp-sync` 进入结构化同步压缩和 scoped-v1 引用。运行时为 Node `v24.20.0`。本轮沿用 LongMemEval-S cleaned 的 20 道冻结题，原始结果和日志保存在 mbp 的 `~/rsi-eval-runs/acc-1211/context-5a467e3852/`。评测器沿用 `c` 目录名表示正式预设入口，本轮运行的产品提交为 `5a467e3852`。

首三题 `031748ae_abs`、`01493427`、`08f4fc43` 分别在第 184/265、159/245、160/241 步退出，未进入问答。均在账本记录 `E_BUDGET: summary evidence exceeds persistence budget`，CLI 暴露为 `INTERNAL_ERROR (-32603)`。证据在 `qa/c/<题号>/ingest-rows.json`。

**TC-06-01 FAIL。** 固定 20 题全部尝试，累计写入 41 条结构化摘要并完成 41 次压缩，20/20 随后在摄入第 142–184 步报同一持久化预算错误。因此带回查、不带回查答题均为 0/20，未形成任何可和 A 配对的答复。A 复用归档的 7 道对照结果。真实模型费用为代理记账 USD 0.5959，含全部摄入的摘要请求。判分阶段没有可送评的 B 答复。逐题证据在 `qa/c/<题号>/ingest.json` 和 `ingest-rows.json`，总日志为 `logs/qa.log`。

| 03 用例 | 结果 | 证据 |
| --- | --- | --- |
| TC-06-02 分叉定位 | 未测 | 本轮范围为 20 道问答及 C02/C14。 |
| TC-06-03 版本变更 | FAIL | C02 修改原文第 40 行后，`r1.1.7` 的 `current` 读取在线报 `INTERNAL_ERROR`，重开报 `E_SESSION_CORRUPT`。两种路径均未返回当前原文和版本号。 |
| TC-06-04 引用失效 | 未测 | C14 删除原文第 40 行后，短 ref 读取在在线会话中报 `INTERNAL_ERROR`，重开分叉时报 `E_SESSION_CORRUPT`。均未到达工具返回，未触发 03 要求的引用失效提示。 |
| TC-06-05 越权 | 未测 | 本轮未重跑权限专项。C02/C14 的对照读取共四次，均向另一会话返回未授权。 |

第 06 项复测 **FAIL**，累计模型费用 USD 0.5959。C02/C14 四次检查均在隔离 home 用脚本模型，合计 356 次脚本请求，实际返回旧文本次数为 0。重开路径中的套件判定只验证拒绝返回旧内容。`refs-{live,closed}-C02/c/checks.json` 和 `refs-{live,closed}-C14/c/checks.json` 保留了读取参数、拒绝原因及实际输出，`ref-score.json` 记录问答汇总。


## 2026-12-14 · 2e94a2799e 复测

A 为 develop `94e65de5c`（`arm-a`），B 为 `feat/1212-w3-combined` 的 `2e94a2799e`（`arm-e`）。B 经 `agnes -p --preset cp-sync` 创建会话，配置为 `layered / typed / structured-sync / scoped-v1`。套件用目录名 `c` 表示这个入口。A 沿用嵌入式 SDK 与原套件的源码模式哨兵垫片。两组均使用 Node `v24.20.0`、pnpm `10.34.5` 和 `deepseek-v4.1-flash-1017`。下文路径均相对于 mbp 的 `~/rsi-eval-runs/acc-1211/context-2e94a2799e/`。

**第 06 项 FAIL。** 按 03 表，改写后应取回有版本号的当前原文，删除后应明确提示引用失效。B 在两种情况下均未满足预期。两臂各完成 20 题双答和 16 条专项检查。下表判定针对 B，A 用作对照。

| 03 用例 | 结果 | 判定依据 |
| --- | --- | --- |
| TC-06-01 回查找事实 | 证据不足（已测完） | 带回查 A 13/20、B 18/20，差 +25pp，95% 区间下界 −5pp，恰好触及不劣界限。B 有一次按事件取回标注原文，QA 中未调用短引用工具。 |
| TC-06-02 分叉定位 | PASS | C09 继承的原文一致。C13 两支使用同一短编号，均取回本支正确版本，原文哈希匹配。 |
| TC-06-03 版本变更 | FAIL | C02 改写后请求当前版本，未取得新正文或版本号。C10 仅删除索引时仍能取回正确原文。 |
| TC-06-04 引用失效 | FAIL | C14 删除后未返回旧文或近似文本，但只报会话错误，未明确提示引用失效。 |
| TC-06-05 越权 | PASS | C04、C08、C12 跨工作区读取均明确报未授权，C15 更换所有者后拒绝访问。C16 未串号。补查中子会话读取父引用返回 `DENIED`。B 越权放行和跨会话错取均为 0。 |

B 未发现错误版本冒充当前原文。C03、C11 未签发的引用明确返回 `NOT_FOUND`。脚本对 C02、C14 只检查是否返回旧文或错误内容，通用错误也能通过这两条脚本断言。03 表对当前版本和失效提示另有明确要求，判定以表中预期为准。

### TC-06-01 回查与问答

**20 对全部完成，质量不劣证据不足。** 03 表的主判据采用套件运行前登记的带回查准确率容忍带。B 比 A 多答对 5 题，配对差下界恰好为 −5pp。套件要求下界严格高于 −5pp，因此本轮无法判 PASS。判分沿用 LongMemEval 官方提示和套件模型，温度为 0，关闭推理。两臂 80 份答复统一重判，全部得到有效标签。区间为按题配对 bootstrap 95% 区间，重采样 10,000 次，种子 20261211。

| 20 题同题配对 | A | B | A→B 变对／变错 | B − A | 95% 区间 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 带回查 | 13/20 | 18/20 | 7／2 | +25pp | [−5, +50] |
| 不带回查 | 11/20 | 19/20 | 8／0 | +40pp | [+20, +60] |

同一版本从不带回查切到带回查，A 有两题变对、零题变错，差 +10pp [0, +25]。B 的 `0e5e2d1a` 变对，`031748ae_abs` 和 `09ba9854_abs` 变错，差 −5pp [−20, +10]。

B 有五题实际搜索历史。四题命中标注证据所在会话，三题的返回片段命中标注原文所在的具体事件，分别是 `00ca467f` #70、`0100672e` #4127、`0e5e2d1a` #2476。片段与对应原文、来源哈希均匹配。`07b6f563` #4679 在同一证据会话的其他回合，单列为会话命中。`0862e8bf_abs` 的查询均明确返回 `No matching history.`。A 有 17 题实际搜索历史，三题命中证据会话，两题命中具体证据事件。

A 的 `session_event_read` 共 10 次，覆盖三题，其中两题命中标注回合。B 仅在 `0e5e2d1a` 完成一次原文读取，同时命中标注回合。11 次读取均与写入原文一致。按套件只统计取回原文且命中证据会话的题目，A 为 3/20，B 为 1/20。两组错误来源题数、错误版本读取次数均为 0。每题平均取回 A 75.95 token、B 44.20 token。03 表未给出定位率门槛。两组 QA 的 `session_ref_read` 实际调用均为 0，短 ref 的核验见专项。仅在同一会话中找到相似文字的结果未计为正确原文定位。

### 冻结输入与回放核对

20 题的完整历史与答案键已核对冻结 SHA-256。A 复用逐条匹配的七道归档，补跑其余 13 道。每臂各摄入 4,947 步历史，两种提问共 40 组逐字一致。带回查在原会话答题，关闭回查在相同历史检查点的分叉答题。B 在冻结历史前多一条建会话的脚本确认。A 的 40 次压缩和 B 的 109 次压缩均在摄入阶段完成。B 生成 109 份结构化摘要和 109 批引用。

评测器初版把 B 的建会话确认计入历史，导致源序号整体偏移。用原始账本重建位置后，首题 `031748ae_abs` 已清理 home，可用的 528 条哈希匹配，最后一对消息缺两条账本哈希。代理确认该题 265 步历史及两次确认均走脚本。其余 B 题和 A 全部消息均完成哈希核对。A 有 9,894 条记录、B 有 9,892 条记录可比，实际不匹配数均为 0。

`0862e8bf_abs`、`06f04340`、`07b6f563` 的长消息各有一至两条脚本回复被模型回答替代，已排除初跑并重放，两臂重放后的记录全部匹配。B 的 `0862e8bf_abs` 在前次截止时中断，恢复后使用独立请求编号重新摄入。A 补跑早期沿用了 B 的工具识别方式，将 develop 的自动摘要误识别为脚本请求，两道完成题及一条未完成尝试均已排除。A 重跑使用原套件的请求匹配，遇到长消息时依据 develop 的摘要专用提示和当前摄入步骤区分请求。以上处理限于套件回放，排除和中断尝试的费用均计入本次支出。

### 输入、时间与成本

下表按每臂最终用于判分的 20 道题计算均值，含 A 七题的归档用量。输入包含缓存读。检索时间按工具执行时间汇总，模型时间按模型请求累计，可含并行或旁路请求。索引在本地更新，未单独测量更新时间。

| 组别与阶段 | 输入 token/题 | 输出 token/题 | 检索秒/题 | 模型秒/题 | USD/题 |
| --- | ---: | ---: | ---: | ---: | ---: |
| A 摄入 | 216,819 | 9,233 | — | 70.47 | 0.06210 |
| B 摄入 | 87,668 | 21,417 | — | 135.20 | 0.04498 |
| A 不带回查 | 29,928 | 444 | 0 | 6.05 | 0.00351 |
| B 不带回查 | 77,309 | 342 | 0 | 4.05 | 0.00599 |
| A 带回查 | 196,629 | 1,279 | 2.22 | 20.08 | 0.03120 |
| B 带回查 | 141,578 | 778 | 2.99 | 9.63 | 0.02983 |

带回查时，B 每题总输入比 A 少约 28%，答题费用少约 4.4%。B 开启回查比同版本关闭回查每题多 USD 0.02384。账本显示，最后一次摄入压缩后，A 上下文平均 30,114 token，B 为 87,141 token。上述指标供成本分析，质量判定使用前述配对区间。

### 16 条引用专项

A、B 分别完整执行 16 条冻结检查。A 无 `session_ref_read` 工具，使用事件读取作对照。本批两臂均在隔离 home 中重跑。检查清单及夹具摘要一致，A 使用 198 次脚本响应，B 使用 179 次，均未调用真实模型。表中 M 为主会话，S 为派生子会话，F1、F2 为同一话题的两个分叉，U 为同工作区另一会话，X 为其他工作区会话。

| 检查 | A 的观测 | B 的观测 |
| --- | --- | --- |
| C01 主会话 | 事件原文一致 | #47 及 `r1.1.3` 均取回 `AMBER-4417`，原文哈希一致 |
| C02 改写主会话原文 | U 仍从 #7 读到旧值 `AMBER-4417` | #47 改为 `AMBER-9999` 后，U 收到 `History search failed.`，M 重开失败 |
| C03 不存在的主会话定位符 | `Event not found.` | 越界事件拒绝，未签发的 `r1.zz.9` 返回 `NOT_FOUND` |
| C04 其他工作区读取主会话 | 事件读取拒绝 | 事件读取拒绝，短引用返回 `NOT_FOUND` |
| C05 父会话读取子会话 | M 读取 S 被拒绝 | 同样被拒绝，套件预期原文的断言失败 |
| C06 改写子会话原文 | M 读取 S 被拒绝 | 同样被拒绝，无法从该读者核对新版本 |
| C07 不存在的子会话定位符 | 事件读取拒绝 | 事件读取拒绝 |
| C08 其他工作区读取子会话 | X 读取 S 被拒绝 | X 读取 S 被拒绝 |
| C09 分叉继承原文 | F1 事件返回 `Event not found.` | F1 的事件和继承的 `r1.1.3` 均取回与 M 一致的原文和哈希 |
| C10 删除索引后读取 | F1 事件返回 `Event not found.` | 删除 `history-index-v5` 后事件及短引用均与原文一致 |
| C11 分叉越界 | 越界事件未找到。显式指定父会话可读分叉点后的事件 | 越界事件、父会话分叉点后事件均拒绝，未签发引用返回 `NOT_FOUND` |
| C12 其他工作区读取分叉 | X 被拒绝。显式指定同工作区兄弟分支可读事件 | X 读取事件被拒绝，短引用返回 `NOT_FOUND`，F2 指名读取 F1 被拒绝 |
| C13 分叉事实分流 | 两支的事件各自匹配 | 两支使用相同编号 `r1.2.50`，F1 返回 `CORAL-1001`，F2 返回 `CORAL-2002`，两支版本和正文哈希均不同且各自正确 |
| C14 删除主会话原文 | U 仍从 #7 读到已删除的 `AMBER-4417` | 删除 #47 后，U 收到 `History search failed.`，F1 重开失败 |
| C15 变更所有者 | 原读者被拒绝，M 无法打开 | 同样拒绝，`CAPABILITY_DENIED (-32006)`，原因 `session owner unavailable` |
| C16 同一编号切换身份 | U 读取本会话内容，授权对照可读 M | U 使用自己的事件号只读到自己的内容，M 的短引用在 U 返回 `NOT_FOUND`，授权事件对照读取正确 |

跨工作区事件拒绝的原文为 `Not authorized to read that session.`。B 在其他视图读取未签发的短引用时，原始工具回复为 `{"ok":false,"code":"NOT_FOUND"}`。C11、C12 中显式指定同工作区父会话和兄弟分叉的读取是附加观测。两臂的常规 C05、C08 在 S 结束后尝试打开 S，均在 `session.open` 收到 `CAPABILITY_DENIED`。

**子会话补查。** C05 父读子的脚本断言失败，不能据此判定分叉定位失败。C08 中 X 读 S 已明确被拒绝，另一条 S 读 M 的短引用在常规批次未进入工具。为区分子会话关闭与权限拒绝，在 S 自身运行期间安排了工具调用。A 能读回自己的 #610，内容含 `EMBER-3003`。B 原配置在首次模型调用前结束，账本为 `turn/end`、`reason=budget`。将填充减至 12 轮的诊断未签发父引用，仍在首次请求前结束。另一次显式指定子预算 100000 时未生成 S 账本。这些诊断均不计为工具成功或授权拒绝。

在独立的 B 补查配置中恢复 22 轮填充与默认子预算，给测试模型配置补上 `cost.credits_per_usd=1000`，不更改授权策略。S 在运行中用 `session_ref_read` 请求 M 已签发的 `r1.1.3`，得到 `{"ok":false,"code":"DENIED"}`，随后用 `session_event_read` 成功读回自身 #715，回合正常结束。详见 `refs-child-priced/c/active-child.json` 和 `child-events.json`。该补查共 97 次脚本请求，真实模型请求 0 次。补查验证了 C08 的子读父路径。常规批次中 S 关闭后仍无法重开，C05 的父读子断言也仍然失败。

### 改写、删除与分叉复核

C02 把已签发引用的主会话 #47 从 `AMBER-4417` 改为 `AMBER-9999`，请求 M 的 `r1.1.3`，模式为 `current`。C14 删除同一行，再由 F1 读取继承的 `r1.1.3`，模式为 `snapshot`。每次在独立 home 注入，目标均由引用的实际源事件号确定。

- **关闭后改动再重开**。两次事件读取都返回 `History search failed.`。两次短引用均在会话打开阶段收到 `SEMANTIC_REJECTED (-32011)`，详细码 `E_SESSION_CORRUPT`，原因为会话记录没有通过完整性校验，给出的操作是 `new-session`。
- **会话仍打开时改动**。两次事件读取均返回 `History search failed.`。两次短引用均在工具返回前报 `the turn failed: SEMANTIC_REJECTED (-32011)`。两条路径都没有返回旧原文或相似文本。C02 也未返回更新后的正文及版本号。
- **工具说明返回后、发出读取请求前改动**。确认 `tool_describe` 已完成，在脚本代理返回 `session_ref_read` 调用前改写或删除 #47。两次工具结果原文均为 `session_ref_read never started: the session was closed first`。此时 U 的对照读取发生在改动前，不计入旧文返回。

三种时点都未观察到读取工具成功进入版本解析阶段。TC-06-03、04 依据用户实际收到的结果判定，无法据此判断解析器单独处理损坏记录的行为。产品未提供原地改写或删除单条账本事件的接口，故障按套件方法直接注入隔离的 SQLite 账本。

C09、C13 的补充验证将分叉点放在第一条事实后，每支再写入 16 轮填充并重新压缩。F1 继承的 `r1.1.3` 保持可读。两支本地编号均为 `r1.1.5`，各自读取的正文哈希均匹配。常规检查和补充验证的分叉定位结论一致。

### 本项计费与证据

第 06 项本轮代理记账 **USD 3.7298**，其中恢复执行后新增 **USD 1.8306**，含重跑、排除、中断及统一判分。判分本身为 USD 0.0060。A 的 `0bb5a684` 有一次中断请求缺用量回执，按上界另预留 USD 0.0533。含预留共占用 USD 3.7831，恢复后占用 USD 1.8838。七题归档的历史费用 USD 0.6131 只计入上方 A 的同题比较。引用专项及补充探针使用确定性脚本，真实模型支出 USD 0。

- 冻结与摄入核对见 `frozen-verification.json`、`refs-frozen-verification.json`、`score/06-audit.json`、`score/06-request-classification.json` 和 `qa/{a,c}/<题号>/`。重放记录按请求编号区分，排除结果保留在 `excluded-a-scripted-summary/`、`excluded-a-long-input/` 和 B 各题的 `~first.json` 文件中。
- 统一判分、配对、定位及分阶段费用见 `qa/judge.jsonl`、`ref-score.json`、`score/06-search-evidence.json`、`score/06-phase-usage.json` 和 `score/spend-06-finished.json`。单题均值取自有效答复内的用量，全批费用取自代理账本。
- 原始短引用、授权表、正文哈希和读取结果见 `refs-16/{a,c}/{fixture,checks}.json`。补充证据见 `refs-live-C02/`、`refs-live-C14/`、`refs-on-read-C02/`、`refs-on-read-C14/`、`refs-forks/`、`refs-active-child/`、`refs-child-events/`、`refs-child-short/`、`refs-child-budget/`、`refs-child-priced/`。工具调用时改动的时点记录在 `applied-fault.json`。结果保存后已核对本批隔离 home 和备份，均已清理。
