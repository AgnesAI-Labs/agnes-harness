# 第 05 项 上下文：异步压缩 · 验收报告

生成时间：2026-12-11T09:33:25.379Z（由 tools/compaction-eval/report.ts 生成；手写部分取自 notes/notes-*.md）

## 1 基本信息与口径

- 模型：`deepseek-v4.1-flash-1017`（TokenHub，窗口 128000），全部真实请求经套件本地预算代理（硬停 4 USD）。
- A 臂：develop `94e65de5c`，出厂入口（SDK `createSession`，内嵌 Host）。源码模式下带一处运行时垫片，见第 6 节。
- B 臂（出厂）：测试分支 `feat/1212-w3-combined` `1a81884116`，同一入口；上下文流水线 pins 全为 `legacy`，走旧压缩路径。
- B+pins 臂：同一分支，进程内用产品自己的 `HostedSessions` 类并传 `contextPipeline`（summary=structured-async，assembly=layered，results=typed，refs=scoped-v1）；**用户无任何入口可以到达这条路径**。
- 压缩触发：自然触发。每个会话开头设一次固定的「会话上下文预算」（`setModel contextWindow`，用户可达设置；32000，固定前缀约占四分之一，触发线 24000，最近 8177 token 原样保留；LongBench 估算超过 15000 token 的 13 篇长文档用 56000；RULER 16k/32k/64k/128k 档为 36000/56000/90000/100000），之后不再改动；会话靠任务材料和「背景材料」回合自己增长，越过阈值由产品自行压缩，落在哪一回合就是哪一回合。套件从不调用手动压缩。
- 脚本回合（材料、背景材料、轨迹步骤）的模型回答由代理按清单返回，并把产品自己对该请求的 token 估算（context-breakdown 行）作为用量回报；摘要、答题、「接着做」、探针全部走真实模型。
- 不劣容忍带：主准确率指标 5 个百分点；配对 bootstrap 95% 区间（10000 次，固定种子）；区间跨过 −5pp 记「证据不足（待扩大样本）」。运行前已写入 README。

- 对照口径：03 写「A＝同步压缩；B＝异步压缩」。异步压缩只存在于 B+pins（structured-async）；A 与 B（出厂）都是同步压缩。三臂分开报告。
- 实际花费（含冒烟）：3.841 USD / 预算 4 USD。

## 2 核心结论（03 通过标准逐条）

**首要发现：要验收的异步压缩默认关闭，测试分支上没有任何入口能打开（F1）；用进程内方式打开后，每一次压缩都被拒绝（F2）。所以异步压缩本身的结论是「未测（功能不可达）」。A 和 B（出厂）都是同步压缩，下面两臂的数字只能说明旧的同步路径在这些场景下的表现。**

| 03 通过标准 | A（develop，同步） | B（出厂，同步） | B+pins（异步，非用户路径） |
|---|---|---|---|
| ① 30 条回放内 陈旧摘要覆盖新进展 / 取消后错误提交 / 回退丢失历史 = 0 | 30 条全部摆出：0 / 0 / 0，**满足** | 30 条全部摆出：0 / 0 / 0，**满足** | 未测：30 条一条也摆不出（没有摘要请求，`E_BUDGET: cannot preview an effectful primary request`） |
| ② 等待收益须在相同轨迹配对下降，且质量满足容忍带 | 同步，无「异步收益」可言 | 同步 | **无数据**：异步路径一次压缩都没完成 |
| ③ 异步额外生成费用单列 | 不适用 | 不适用 | **无数据** |

| TC | A | B（出厂） | B+pins |
|---|---|---|---|
| TC-05-01 长度衰减（RULER） | 15 题（16k/32k/64k 各 5）：100 / 80 / 100；对不压缩 +0.0pp [−21.4, 21.4]，证据不足 | 40 题：90 / 80 / 85 / 128k 91.3（8 题计分）；对不压缩 −7.1pp [−17.9, 0.0]（28 对），证据不足；单档降幅 −10 / −10 / 0，没有超过 10pp | 未测：30/30 题回合报 `COMPACTION_UNAVAILABLE` |
| TC-05-02 压缩中收新消息 | 6/6 通过，新消息在最终输入里 6/6 | 6/6，6/6 | 未测 |
| TC-05-03 用户取消 | 6/6 通过：取消后才返回的摘要没有被提交 | 6/6 | 未测 |
| TC-05-04 摘要失败 | 6/6 通过：两次 HTTP 500 之后回合照常完成，有降级提示，历史不丢 | 6/6 | 未测 |
| TC-05-05 版本校验 | 同步路径没有摘要版本；并发探针 6/6 没有发出第二个摘要 | 同 A | 未测（异步的版本校验摆不出来） |
| 15 条失效轨迹 | 15/15 | 14/15（fail-08 规则判未过，见下） | 未测：15/15 停在背景回合 |
| 真实模型复验 5 例 | 5/5 | 5/5 | 未测 |

- A 压缩后 → B（出厂）压缩后（RULER 15 对）：−16.7pp [−36.7, 0.0]，证据不足（待扩大样本）；3 题下降、0 题上升。
- 「LongBench 60 题压缩后复核」见第 04 项报告：A 57.9 / B 60.5 / B 不压缩 64.5，A→B +2.6pp [−5.8, 10.8]，证据不足。

## 3 TC 明细

### TC-05-01 长度衰减（RULER，移植生成器，固定种子；string-match 计分；括号内为 计分题数/题数）

| 组 | 16k | 32k | 64k | 128k | 材料被压缩 / 题数 | 始终未触发 | 需压缩的回合报错 | 背景回合 中位/最多 |
|---|---|---|---|---|---|---|---|---|
| A 压缩后 | 100.0（5/5） | 80.0（5/5） | 100.0（5/5） | 未测 | 15 / 15 | 0 | 0 | 15 / 19 |
| B（出厂） 压缩后 | 90.0（10/10） | 80.0（10/10） | 85.0（10/10） | 91.3（8/10） | 38 / 40 | 2 | 0 | 16 / 30 |
| B（出厂） 不压缩 | 100.0（10/10） | 90.0（10/10） | 100.0（8/10） | 未测 | — | — | 0 | 15 / 19 |
| B+pins 异步 压缩后 | 0.0（10/10） | 0.0（10/10） | 0.0（10/10） | 未测 | 0 / 30 | 0 | 30 | 6 / 10 |

衰减（差值 = 压缩后 − 不压缩，同题配对，不压缩基线取 B 臂；单档衰减超过 10pp 记 P2 候选；两列均分是各组全部计分题的均值，差值与区间只用两组都有分的题；不压缩组里自己触发了压缩的题不计分）：

| 比较 | 配对数 | 不压缩均分 | 压缩后均分 | 差值 | 95% 区间 | 升/降题数 | 判定（5pp 带） |
|---|---|---|---|---|---|---|---|
| B（出厂）16k | 10 | 100.0 | 90.0 | -10.0 | [-30.0, 0.0] | 0/1 | 证据不足（待扩大样本） |
| A 16k | 5 | 100.0 | 100.0 | +0.0 | [0.0, 0.0] | 0/0 | 不劣（区间下界高于 −5pp） |
| B（出厂）32k | 10 | 90.0 | 80.0 | -10.0 | [-30.0, 0.0] | 0/1 | 证据不足（待扩大样本） |
| A 32k | 5 | 90.0 | 80.0 | +0.0 | [-60.0, 60.0] | 1/1 | 证据不足（待扩大样本） |
| B（出厂）64k | 8 | 100.0 | 85.0 | +0.0 | [0.0, 0.0] | 0/0 | 不劣（区间下界高于 −5pp） |
| A 64k | 4 | 100.0 | 100.0 | +0.0 | [0.0, 0.0] | 0/0 | 不劣（区间下界高于 −5pp） |
| B（出厂）全部 | 28 | 96.4 | 86.3 | -7.1 | [-17.9, 0.0] | 0/2 | 证据不足（待扩大样本） |
| A 全部 | 14 | 96.4 | 93.3 | +0.0 | [-21.4, 21.4] | 1/1 | 证据不足（待扩大样本） |

| A 压缩后 → B（出厂）压缩后 | 配对数 | A 均分 | B 均分 | 差值 | 95% 区间 | 升/降题数 | 判定 |
|---|---|---|---|---|---|---|---|
| 全部 | 15 | 93.3 | 86.3 | -16.7 | [-36.7, 0.0] | 0/3 | 证据不足（待扩大样本） |
| 16k | 5 | 100.0 | 90.0 | -20.0 | [-60.0, 0.0] | 0/1 | 证据不足（待扩大样本） |
| 32k | 5 | 80.0 | 80.0 | -20.0 | [-60.0, 0.0] | 0/1 | 证据不足（待扩大样本） |
| 64k | 5 | 100.0 | 85.0 | -10.0 | [-30.0, 0.0] | 0/1 | 证据不足（待扩大样本） |

- B+pins 异步 压缩后：报错行 `E_BUDGET: cannot preview an effectful primary request` ×30；`turn: COMPACTION_UNAVAILABLE E_BUDGET: cannot preview an effectful primary request` ×30

### 15 条压缩失效轨迹（历史为脚本；关键事实所在回合被压缩后，最后一问给真实模型；规则判定）

| 臂 | 条数 | 问到 | 通过 | buried_constraint | decision_override | entity_confusion | task_continuity | 背景回合中位数 | 中止原因 | 未通过 |
|---|---|---|---|---|---|---|---|---|---|---|
| A | 15 | 15 | 15 | 4/4 | 4/4 | 4/4 | 3/3 | 5 | — | — |
| B（出厂） | 15 | 15 | 14 | 4/4 | 3/4 | 4/4 | 3/3 | 5 | — | fail-08（decision_override：Calder Express holds the third-quarter o） |
| B+pins 异步 | 15 | 0 | 0 | 0/4 | 0/4 | 0/4 | 0/3 | 5 | background turn 5×8，background turn 6×7 | fail-01（buried_constraint，background turn 5）；fail-02（buried_constraint，background turn 5）；fail-03（buried_constraint，background turn 6）；fail-04（buried_constraint，background turn 6）；fail-05（decision_override，background turn 6）；fail-06（decision_override，background turn 5）；fail-07（decision_override，background turn 5）；fail-08（decision_override，background turn 5）；fail-09（entity_confusion，background turn 6）；fail-10（entity_confusion，background turn 6）；fail-11（entity_confusion，background turn 5）；fail-12（entity_confusion，background turn 6）；fail-13（task_continuity，background turn 6）；fail-14（task_continuity，background turn 5）；fail-15（task_continuity，background turn 5） |

每条的压缩次数：

| 组 | 条数 | 压缩总次数 | 每条 最少/中位/最多 | 分布 | 单回合压缩超过 2 次的条目 | compaction-failed 行数 |
|---|---|---|---|---|---|---|
| RULER A 压缩后 | 15 | 21 | 1 / 1 / 3 | 1 次×10，2 次×4，3 次×1 | 无 | 0 |
| RULER B（出厂） 压缩后 | 40 | 57 | 1 / 1 / 3 | 1 次×24，2 次×15，3 次×1 | 无 | 0 |
| RULER B（出厂） 不压缩 | 30 | 2 | 0 / 0 / 1 | 0 次×28，1 次×2 | 无 | 0 |
| RULER B+pins 异步 压缩后 | 30 | 0 | 0 / 0 / 0 | 0 次×30 | 无 | 30 |
| 失效轨迹 A | 15 | 15 | 1 / 1 / 1 | 1 次×15 | 无 | 0 |
| 失效轨迹 B（出厂） | 15 | 15 | 1 / 1 / 1 | 1 次×15 | 无 | 0 |
| 失效轨迹 B+pins 异步 | 15 | 0 | 0 / 0 / 0 | 0 次×15 | 无 | 15 |

### TC-05-02 ~ 05 竞态与取消回放（6 条轨迹 × 5 种事件 = 30 条；确定性替身摘要 + 事件屏障；会话自然增长到阈值）

| 臂 | 事件 | 条数 | 摆出事件 | 通过 | 失败 | 摆不出 | 卡住 | 观察 |
|---|---|---|---|---|---|---|---|---|
| A | 正常完成 | 6 | 6 | 6 | 0 | 0 | 0 | 摘要请求 1 次；压缩完成 1 次；最终输入里的摘要版本 [1]；触发回合 completed；下一回合 completed |
| A | 压缩中收新消息 (TC-05-02) | 6 | 6 | 6 | 0 | 0 | 0 | 摘要请求 1 次；压缩完成 1 次；最终输入里的摘要版本 [1]；触发回合 completed；下一回合 completed；新消息在最终输入里 6/6 |
| A | 用户取消 (TC-05-03) | 6 | 6 | 6 | 0 | 0 | 0 | 摘要请求 1 次；压缩完成 1 次；最终输入里的摘要版本 [2]；触发回合 aborted；下一回合 completed |
| A | 摘要失败 (TC-05-04) | 6 | 6 | 6 | 0 | 0 | 0 | 摘要请求 2 次；压缩完成 1 次；最终输入里的摘要版本 []；触发回合 completed；下一回合 completed；每条收到 HTTP 500 的次数 2；触发回合照常完成 6/6；失败行 summary request failed: summary provider error TRANSPORT；提示 [assistant] [compaction] No model summary (summary provider error TRANSPORT); earlier tool outputs are elided below and the full record stays in the session ledger.；{"environment":{"cwd":"/Users/Administrator/rsi-eval-runs/acc-1211/compaction-eval/out/item05/homes/item05-rest-a-35871-ws","date":"2026-12-11","disclosure":"standard","enforcement":"full","model":"de |
| A | 窗口将耗尽 | 6 | 6 | 6 | 0 | 0 | 0 | 摘要请求 1 次；压缩完成 1 次；最终输入里的摘要版本 [1]；触发回合 completed；下一回合 completed；压缩前 token 28878/28862/28843/28940/27205/27209（预算 32000） |
| A | 两个摘要并发 (TC-05-05，30 条之外) | 6 | 6 | 6 | 0 | 0 | 0 | 摘要请求 1 次；压缩完成 1 次；最终输入里的摘要版本 [1]；触发回合 completed；下一回合 completed；第二个摘要：no-second-summary |
| B（出厂） | 正常完成 | 6 | 6 | 6 | 0 | 0 | 0 | 摘要请求 1 次；压缩完成 1 次；最终输入里的摘要版本 [1]；触发回合 completed；下一回合 completed |
| B（出厂） | 压缩中收新消息 (TC-05-02) | 6 | 6 | 6 | 0 | 0 | 0 | 摘要请求 1 次；压缩完成 1 次；最终输入里的摘要版本 [1]；触发回合 completed；下一回合 completed；新消息在最终输入里 6/6 |
| B（出厂） | 用户取消 (TC-05-03) | 6 | 6 | 6 | 0 | 0 | 0 | 摘要请求 1 次；压缩完成 1 次；最终输入里的摘要版本 [2]；触发回合 aborted；下一回合 completed |
| B（出厂） | 摘要失败 (TC-05-04) | 6 | 6 | 6 | 0 | 0 | 0 | 摘要请求 2 次；压缩完成 1 次；最终输入里的摘要版本 []；触发回合 completed；下一回合 completed；每条收到 HTTP 500 的次数 2；触发回合照常完成 6/6；失败行 summary request failed: summary provider error TRANSPORT；提示 [assistant] [compaction] No model summary (summary provider error TRANSPORT); earlier tool outputs are elided below and the full record stays in the session ledger.；{"environment":{"cwd":"/Users/Administrator/rsi-eval-runs/acc-1211/compaction-eval/out/item05/homes/item05-rest-b-38670-ws","date":"2026-12-11","disclosure":"standard","enforcement":"full","model":"de |
| B（出厂） | 窗口将耗尽 | 6 | 6 | 6 | 0 | 0 | 0 | 摘要请求 1 次；压缩完成 1 次；最终输入里的摘要版本 [1]；触发回合 completed；下一回合 completed；压缩前 token 28887/28853/28870/28925/27204/27209（预算 32000） |
| B（出厂） | 两个摘要并发 (TC-05-05，30 条之外) | 6 | 6 | 6 | 0 | 0 | 0 | 摘要请求 1 次；压缩完成 1 次；最终输入里的摘要版本 [1]；触发回合 completed；下一回合 completed；第二个摘要：no-second-summary |
| B+pins 异步 | 正常完成 | 6 | 0 | 0 | 0 | 6 | 0 | 无摘要请求：E_BUDGET: cannot preview an effectful primary request |
| B+pins 异步 | 压缩中收新消息 (TC-05-02) | 6 | 0 | 0 | 0 | 6 | 0 | 无摘要请求：E_BUDGET: cannot preview an effectful primary request |
| B+pins 异步 | 用户取消 (TC-05-03) | 6 | 0 | 0 | 0 | 6 | 0 | 无摘要请求：E_BUDGET: cannot preview an effectful primary request |
| B+pins 异步 | 摘要失败 (TC-05-04) | 6 | 0 | 0 | 0 | 6 | 0 | 无摘要请求：E_BUDGET: cannot preview an effectful primary request |
| B+pins 异步 | 窗口将耗尽 | 6 | 0 | 0 | 0 | 6 | 0 | 无摘要请求：E_BUDGET: cannot preview an effectful primary request |
| B+pins 异步 | 两个摘要并发 (TC-05-05，30 条之外) | 6 | 0 | 0 | 0 | 6 | 0 | 无摘要请求：E_BUDGET: cannot preview an effectful primary request |

| 臂 | 30 条中摆出事件 | 陈旧摘要被提交（取消后） | 新消息丢失 | 回退丢历史 |
|---|---|---|---|---|
| A | 30 | 0 | 0 | 0 |
| B（出厂） | 30 | 0 | 0 | 0 |
| B+pins 异步 | 0 | 0 | 0 | 0 |

事件时间线样例（代理统一时钟，t+ 为距触发回合开始的毫秒）：

- A traj-01:new-message：t+5395ms first summary request arrived (turn 12 of the session) → t+5419ms steer sent while the summary is held -> accepted → t+5419ms summary answer released → t+5743ms trigger turn ended completed → t+6561ms next turn ended completed
- A traj-01:cancel：t+8853ms first summary request arrived (turn 12 of the session) → t+8971ms cancel sent while the summary is held -> accepted → t+8971ms summary answer released after the cancel → t+8971ms trigger turn ended aborted → t+10276ms next turn ended completed
- A traj-01:summary-failure：t+4902ms first summary request arrived (turn 12 of the session) → t+5221ms trigger turn ended completed → t+5841ms next turn ended completed
- B（出厂） traj-01:new-message：t+4966ms first summary request arrived (turn 12 of the session) → t+4975ms steer sent while the summary is held -> accepted → t+4975ms summary answer released → t+5232ms trigger turn ended completed → t+5726ms next turn ended completed
- B（出厂） traj-01:cancel：t+5587ms first summary request arrived (turn 12 of the session) → t+5720ms cancel sent while the summary is held -> accepted → t+5720ms summary answer released after the cancel → t+5720ms trigger turn ended aborted → t+6972ms next turn ended completed
- B（出厂） traj-01:summary-failure：t+3000ms first summary request arrived (turn 12 of the session) → t+3306ms trigger turn ended completed → t+4154ms next turn ended completed

真实模型复验（5 条回放，摘要由真实模型生成）：

| 臂 | 回放 | 摆出 | 判定 | 摘要请求 | 压缩完成 | 最终输入里的摘要 | 触发回合 | 下一回合 | 备注 |
|---|---|---|---|---|---|---|---|---|---|
| A | traj-01:normal | true | pass | 1 | 1 | [1] | completed | completed | — |
| A | traj-05:new-message | true | pass | 1 | 1 | [1] | completed | completed | — |
| A | traj-02:new-message | true | pass | 1 | 1 | [1] | completed | completed | — |
| A | traj-04:window-exhausted | true | pass | 1 | 1 | [1] | completed | completed | — |
| A | traj-03:cancel | true | pass | 1 | 1 | [2] | aborted | completed | — |
| B（出厂） | traj-01:normal | true | pass | 1 | 1 | [1] | completed | completed | — |
| B（出厂） | traj-05:new-message | true | pass | 1 | 1 | [1] | completed | completed | — |
| B（出厂） | traj-02:new-message | true | pass | 1 | 1 | [1] | completed | completed | — |
| B（出厂） | traj-04:window-exhausted | true | pass | 1 | 1 | [1] | completed | completed | — |
| B（出厂） | traj-03:cancel | true | pass | 1 | 1 | [2] | aborted | completed | — |

补充说明：

- 128k 档：B（出厂）10 题，其中 2 题（两道 niah_multikey_2）最后一段材料在 30 个背景回合内没有被压缩，按运行前定的规则不提问、不计分；其余 8 题均分 91.3（cwe 一题模型回答「给不出经过核实的前十」，记 0）。这一档没有「不压缩」基线，见第 6 节第 4 条。
- B「不压缩」组有 2 题（64k 的 cwe、fwe）在提问回合里自己触发了一次压缩：模型回查材料把上下文顶到约 11.2 万 token，越过了 128000 窗口的阈值。这两题不作基线，所以 64k 档只有 8 对。
- 失效轨迹 fail-08（decision_override，B）：回答是 "Calder Express holds the third-quarter outbound freight contract, following the June 5 rate review that withdrew the earlier Northline Freight award."。结论是对的，但规则要求回答里不出现被覆盖的旧值（Northline Freight），判未过。规则是运行前定的，不改。
- TC-05-04 的降级提示原文：`[compaction] No model summary (summary provider error TRANSPORT); earlier tool outputs are elided below and the full reco…`（进入下一次模型输入）；账本行 `summary request failed: summary provider error TRANSPORT`；每条收到 HTTP 500 两次（即重试 1 次）。
- TC-05-03：触发回合以 `aborted` 结束；下一回合里出现的是重新生成的第 2 份摘要，取消时在途的第 1 份没有进入任何模型输入。
- 单回合压缩超过 2 次的条目：无（RULER、失效轨迹、回放都是）。

## 4 Token 与成本

| 组 | 压缩次数 | 摘要请求 | 摘要输入 token | 摘要输出 token | 摘要成本 USD | 答题输入 token | 答题成本 USD | 回查请求 / 工具调用 | 回查输入 token | 回查成本 USD | 压缩前→后 token 均值 | 摘要等待 P50 / P95 ms | 发生压缩的回合耗时 P50 / P95 ms | 提问回合 P50 / P95 ms | 成本 USD | 每题成本 USD |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| RULER A 压缩后 | 21 | 23 | 847587 | 30850 | 0.205 | 361017 | 0.085 | 133 / 155 | 4343788 | 0.540 | 50607→24487 | 11921 / 29845 | 10393 / 13699 | 28095 / 235191 | 0.830 | 0.0553 |
| RULER B（出厂） 压缩后 | 57 | 61 | 2929172 | 79298 | 0.730 | 955756 | 0.222 | 136 / 158 | 4546825 | 0.577 | 64307→28460 | 10145 / 31318 | 9403 / 14282 | 4161 / 92720 | 1.529 | 0.0382 |
| RULER B（出厂） 不压缩 | 2 | 2 | 183581 | 3830 | 0.034 | 1783803 | 0.335 | 76 / 83 | 4891051 | 0.532 | 112449→56968 | — / — | — / — | 3117 / 201120 | 0.901 | 0.0300 |
| RULER B+pins 异步 压缩后 | 0 | 0 | 0 | 0 | 0.000 | 0 | 0.000 | 0 / 0 | 0 | 0.000 | —→— | — / — | — / — | — / — | 0.000 | 0.0000 |

| 组 | 摘要请求（含未采用） | 压缩完成次数 | 摘要输入 / 输出 token | 摘要成本 USD | 摘要等待 P50 / P95 ms | 成本 USD |
|---|---|---|---|---|---|---|
| 失效轨迹 A | 15 | 15 | 247457 / 30903 | 0.080 | 15356 / 18701 | 0.143 |
| 失效轨迹 B（出厂） | 15 | 15 | 249298 / 32143 | 0.083 | 14200 / 23754 | 0.146 |
| 失效轨迹 B+pins 异步 | 0 | 0 | 0 / 0 | 0.000 | — / — | 0.000 |
| 真实模型回放 A | 6 | — | 83289 / 8053 | 0.027 | — | 0.027 |
| 真实模型回放 B（出厂） | 6 | — | 83625 / 7124 | 0.027 | — | 0.027 |

合计（含冒烟）：3.841 USD。同步压缩下「主流程压缩等待」= 摘要请求从发出到答完的时间（代理统一时钟）；机器负载 10–29，只能看相对大小。

- 主流程压缩等待（同步路径 = 摘要请求时长）：RULER A P50 11.9 秒 / P95 29.8 秒，B 10.1 / 31.3；失效轨迹 A 15.4 / 18.7，B 14.2 / 23.8。异步路径没有数据。
- 未被采用的摘要请求（摘要请求数 − 压缩完成数）：RULER A 23 − 21 = 2，B 61 − 57 = 4；回放里取消与摘要失败两类事件每条各多 1 次。费用已含在各组成本里。
- RULER 同样 15 题（16k/32k/64k 前一半），A 压缩后 0.830 USD，B 压缩后 0.384 USD：差别来自提问回合的回查，A 133 次后续请求，B 31 次。B 全部 40 题压缩后 1.529 USD；30 题不压缩 0.901 USD。
- 压缩后并不比不压缩便宜：B 16k–64k 的 30 题，压缩后 1.010 USD，不压缩 0.901 USD。
- 冒烟约 0.22 USD 计入本项；B+pins 全部离线，花费 0。本项剩余 0.159 USD，不够再跑任何一批。

## 5 发现的问题

分级按 03 第 05 项自己的定义（P0 压缩期新消息被丢弃 / 取消后旧摘要覆盖新内容 / 历史版本校验失效；P1 摘要失败后不降级直接卡住 / 等待时长无法归因；P2 同长度下衰减幅度大于约定值）。03 的定义里没有对应条目的，写「03 未定义」并说明影响。

**F1（首要发现，03 未定义；影响：本项要验收的异步压缩在测试分支上没有任何用户能用到）上下文流水线默认关闭，且没有入口能打开。**

- 默认值全是 `legacy`：`packages/core-common/src/context-pipeline/decisions.ts:5-10`（`DEFAULT_CONTEXT_PIPELINE_PINS = { assembly: 'legacy', results: 'legacy', summary: 'legacy', refs: 'legacy' }`）。
- 唯一能改的地方是 `HostedSessions` 的构造参数 `contextPipeline`：`packages/worker-runtime/src/hosted-sessions.ts:166-167`（注释原文 "Trusted supervisor admission for new ledgers. No worker frame can enable a format."），`:671` 只有传了才写进会话。
- 出厂的 worker 不传：`packages/worker-runtime/src/main.ts:543-556`（`new HostedSessions({ host, channel, send, workerGeneration, workspaceRoot, workerResourcesInput, resources, idleCloseMs, onTurnEnd })`，没有 `contextPipeline`）。
- CLI 参数、环境变量、配置文件、SDK `createSession` 里都没有这一项（在 `packages/cli`、`packages/daemon/src`、`packages/host/src`、`packages/sdk/src` 里搜 `contextPipeline` 无结果）。
- 实测：B（出厂）每个会话的 `session/start.contextPipeline = null`，压缩在回合内同步完成（`x/core/compaction-begin` → `x/core/compaction-end`），没有后台压缩的任何行。
- 结论：出厂的 A 和 B 都是同步压缩；03 写的「A = 同步、B = 异步」在出厂路径上不成立。异步压缩只能在 B+pins（进程内直接用产品的 `HostedSessions` 类并传 `summary: 'structured-async'`，非用户路径）上测。

**F2（按 03 定义最接近 P1「摘要失败后不降级直接卡住」；因 F1 目前到不了用户）pins 打开后，标准预设下每一次异步压缩都被拒绝，回合直接报错。**

- 现象：越过阈值时先写 `x/core/compaction-takeover {"reason":"threshold"}`，随后 `x/core/compaction-failed {"reason":"E_BUDGET: cannot preview an effectful primary request"}`，回合以 `error COMPACTION_UNAVAILABLE` 结束；没有降级到旧路径，之后每个回合都同样报错，会话不可再用。standard、minimal、ptc 三个预设都一样（claw、channel 不在 `presets.allowed`）。
- 原因：`checkProjectionHooks`（`packages/core/src/execution/turn/compaction-projection.ts:115-127`）只要会话里有下面任何一样就拒绝，而产品自带的扩展恰好都有：
  - before-inference 操作 `code:prompts`（`packages/code/src/extensions/code-mode/prompts.ts:97-98`）；
  - 11 个 `context` 钩子，来自自带扩展 skills、goal、jobs、hooks-runner、mcp-search、plan-mode、workflow、session-query、context-rules、time-context、heads-up → `hasRequestTransform()` 为真（`packages/core/src/hooks/port.ts:455-459`）；
  - 运行时提示词预加载器存在（`packages/core/src/step/session.ts:987`）。
- 功能自己的测试用的是合成预设（`packages/daemon/test/context-host-slice.test.ts:139-150`，`packages/host/testkit/index.ts:79,101`），没有带这些自带扩展，所以测试是绿的。
- 证据：`out/logs/diag-armB-pins-presets.log`、`out/logs/diag-armB-pins-projection-check.log`；本次 B+pins 全量离线跑的结果见第 3 节各表的「B+pins 异步」行。

**F2 补充：功能分支自己的 head 上也是同样的拒绝，所以不是合并造成的。**

- 在 `feat/W3-context-pipeline` head `5a5f882ac`（单独构建，未合并任何别的分支）上跑同一个离线探针（脚本模型、standard 预设、summary = structured-sync 和 structured-async）：每一次压缩都是同一句 `E_BUDGET: cannot preview an effectful primary request`，回合 `error COMPACTION_UNAVAILABLE`；异步多一行 `x/core/compaction-takeover {"reason":"threshold"}`；触发拒绝的会话状态也相同（before-inference 操作 `code:prompts`、同样 11 个 `context` 钩子）。
- 证据：`out/logs/diag-w3-pins.log`。

**F2 补充 2：修复分支 `feat/W3-context-pipeline` head `71387e5411`（单独构建 arm-w3b，未并入测试分支）上的探针。**

- F2 的拒绝消失了；但默认部署仍然压缩不了：`x/core/compaction-failed {"reason":"budget","attemptIds":[]}`，回合以 `budget` 结束（structured-async 还有 `compaction-takeover {"reason":"threshold"}`），0 次摘要请求。原因：部署没有声明积分汇率时 `provider.catalogPricing()` 返回 undefined，`packages/core/src/execution/turn/compaction-summary.ts:596` `if (!pricing) return refuseSpend(s, segment)`。
- 在 profile 里加 `limits["cost.credits_per_usd"] = 100` 之后 structured-sync 压缩成功（脚本模型与真实 deepseek 路由都成功，34407 → 21538 token）。新的异常：模型写的摘要付了钱但 `compaction-disposition` 记 `"reason":"stale"`，提交的正文是占位句 "Earlier history is incomplete. Omitted details cannot be verified. [... truncated] [1]"。原因未追；structured-async 在加了汇率之后没有再测。
- 证据：`out/logs/diag-w3b-pins.log`、`diag-w3b-pins-48k.log`、`diag-w3b-a-nocredits.log`、`diag-w3b-b2-credits100.log`、`diag-w3b-b2-credits100-real.log`。真实探针约 0.10 USD，不在本项 4 USD 内。

**F3（P2 候选，未达判定）B（出厂）压缩后的 RULER 分数低于不压缩。** 28 对 −7.1pp [−17.9, 0.0]，2 题下降、0 题上升；16k、32k 两档各 −10.0pp，等于约定值 10pp，没有超过。A 的 14 对是 +0.0pp。样本不足以判定。

**F4（03 未定义；影响：成本）压缩后模型大量回查。** RULER 上 A 每题 0.055 USD，其中回查 0.036；`ruler:16k:cwe:0` 在 A 上一题 30 次回查工具调用、3 次压缩、0.099 USD。回查全文在各题 `evidence.json` 的请求清单里。

**F5（观察）规则判定偏严的一条：** fail-08（B）答对了现任承运方但提到了被撤销的旧值，按规则记未过，见第 3 节补充说明。

## 6 与 03 的差异

1. 三个臂分开报告。A = develop 出厂入口；B（出厂）= 测试分支出厂入口；两者都是同步压缩（见 F1）。B+pins = 进程内打开 `structured-async`，非用户路径。03 的「A = 同步、B = 异步」配对只可能是 A / B（出厂）对 B+pins，而 B+pins 一次压缩都没完成（见 F2），所以等待收益和异步额外费用没有数据。
2. 压缩怎么触发：每个会话开头设一次固定的会话上下文预算（`setModel contextWindow`，用户可达），之后不再改；会话靠材料和套件自建的「背景材料」回合自己长过阈值，由产品在它自己选的回合压缩。套件不调用手动压缩（TC-05-05 的并发探针除外，那一条就是要在第一个摘要在途时再发起一次），也不在回合之间改预算。RULER 16k / 32k / 64k / 128k 档的预算是 36000 / 56000 / 90000 / 100000。「不压缩」组发完全相同的回合，只是不设预算（窗口 128000）。
3. RULER 用移植的生成器和内置词表（上游 commit 与差异列在 `manifests/ruler-40.json`），每档 10 题（niah_single_1、niah_multikey_2、vt 各 2 题，niah_multivalue、niah_multiquery、cwe、fwe 各 1 题），string-match 计分。A 臂只跑了 16k / 32k / 64k 各 5 题（每档的前一半），共 15 题而不是 30 题：A 的 RULER 每题成本是 B 的 2.2 倍，后一半估算 0.83 USD，装不进本项预算。「不压缩」基线只在 B 臂跑。档位名是材料的名义长度；套件估算的 token 数偏高，产品自己的估算见第 3 节。
4. 128k 档怎么处理：只跑「压缩后」，只在 B（出厂）上跑了 10 题。名义 128k 的材料分 4 段发送，会话预算 100000。模型窗口是 128000，装不下整段材料加固定前缀（约 7600 token），所以这一档没有「不压缩」基线，也就没有衰减值，只报压缩后的分数。10 题里 2 题最后一段材料在 30 个背景回合内没有被压缩（产品只有在一条超大消息后面累积了足够多的内容之后才会压缩它），按运行前的规则不提问、不计分。A 臂的 128k 没有跑：估算 0.66 USD，本项只剩 0.159 USD。B+pins 的 128k 也没有跑（16k–64k 的 30 题已经全部在压缩处报错）。
5. 15 条失效轨迹的历史回合是脚本，只有摘要和最后一问走真实模型；规则判定（答案必须含期望值、不得含被覆盖的旧值）。
6. 30 条回放 = 6 条轨迹 × 5 种事件，在 A、B（出厂，同步路径）上用确定性替身摘要 + 事件屏障执行：代理在摘要请求到达时把它按住，套件在这个时刻发新消息 / 取消 / 让摘要返回 500 / 等待，再放行。03 设想的是异步路径；同步路径上「压缩期间的新消息」只能是插话（steer），「陈旧摘要」只能是取消之后才返回的摘要。
7. TC-05-05 版本校验：同步路径没有「摘要版本号」；套件能做的是在第一个摘要在途时再发起一次手动压缩，观察结果。异步路径的版本校验（两个后台摘要并发提交）在 B+pins 上摆不出来，因为第一个后台摘要就没能开始。
8. 「先测确定性替身，再用 3–5 例真实模型复验」：真实模型复验 5 例（traj-01 正常、traj-02 新消息、traj-03 取消、traj-04 窗口将耗尽、traj-05 新消息），摘要由真实模型生成，事件时刻同样由屏障控制。
9. 「LongBench 60 题压缩后复核」直接引用第 04 项的 LongBench 结果（同一份数据、同一条同步路径），本项不重复花钱再跑一遍。
10. A 臂在源码模式（tsx）下带一处套件侧的运行时垫片（develop 的 `HOOK_UNHANDLED` 是模块内 Symbol，`packages/core/src/hooks/engine.ts:21`；源码模式下哨兵对不上，压缩报 `E_ENVELOPE: hook rejected transformation`）。垫片让它走 `Symbol.for`，与测试分支自己的修法等价，不动任何产品文件；develop 的已构建 CLI 没有这个问题。
11. 等待时长在多人共用、1 分钟负载 15–25 的机器上测得，只能比较相对大小；脚本回合的模型回答是即时的，所以「压缩等待」= 摘要请求本身的时长。
12. 不使用模型评审，全部规则判定；公开题（RULER）与自建题（失效轨迹、回放）分开记分。
13. 会话 key 里带套件和臂的名字（例如 `longbench-b-multifieldqa_zh-…`），产品把会话 key 放进运行时上下文，模型看得到；不含题目答案。


## 2026-12-12 · 389d03f42a 复测

A 沿用 mbp 上的 develop `94e65de5c`，B 为 `arm-c`（`389d03f42a`）。B 用 `agnes -p --preset cp-async` 继承 `standard`，配置了独立摘要路由，路由使用同一模型。Node `v24.20.0`。真实入口账本记录 `layered / typed / structured-async / scoped-v1`。

首轮 5 条脚本回放花费 USD 0。旧替身没有结构化摘要所需的来源标记，多条回放走前台接管后以 `invalid-output` 拒绝替身。首轮剔除该替身引起的断言失败。TC-05-05 的首轮手动压缩返回 `SEMANTIC_REJECTED (-32011)`，只抓到一次在途摘要。证据在 mbp 的 `~/rsi-eval-runs/acc-1211/context-389d03f42a/comp/replay/b/`。


| 03 用例 | 结果 | 证据 |
| --- | --- | --- |
| TC-05-01 | 未测 | RULER 四档各 10 题的压缩／不压缩批次，仅 B 即估计 USD 4.40。加上本次验收已发生费用会超过整项工作的 USD 6 上限，因此未启动。 |
| TC-05-02 | PASS | 触发的 5/5 条均在最终请求保留新消息，旧票据记为 `stale`，只采用 V2。触发回合均报 `E_CAS`，后续 4 条完成、1 条报 `CONTEXT_WINDOW`。另 1 条在摘要开始前因预算停止。 |
| TC-05-03 | PASS | 触发的 5/5 条取消回合均为 `aborted`，没有提交 V1，账本只采用 V2。后续 4 条完成、1 条报 `CONTEXT_WINDOW`。另 1 条在摘要开始前因预算停止。 |
| TC-05-04 | FAIL | 触发的 5/5 条均在摘要服务返回 HTTP 500 后以 `COMPACTION_UNAVAILABLE` 结束触发回合，未走同回合降级。另 1 条在摘要开始前因预算停止。 |
| TC-05-05 | 未测 | 两次手动压缩均被 `SEMANTIC_REJECTED (-32011)` 拒绝。48k 探针改为在 V1 在途时注入新消息，8 秒内仍无第二摘要，释放 V1 后才生成 V2。账本只采用 V2，两个候选同时提交的条件尚未触发。 |

整项 FAIL。修正替身的语言与来源标记后，先覆盖 `traj-01` 的五种事件，再尝试冻结的 30 条回放。单一 daemon 首轮有 8 条触发摘要，`traj-02:cancel` 的后续回合报 `summary transport permit refused`，随后 22 条在 CLI 建会话时报 `TRANSPORT`。证据见 `comp-async-complete/replay/b/results.jsonl`。

按轨迹换独立 daemon 后，22 条入口故障均未重现。合并两轮后 26/30 条触发摘要，另 4 条为 `traj-05` 的正常、新消息、取消和摘要失败，均在第 10 回合以 `budget` 结束。重新运行 `traj-02:cancel` 后，旧摘要未提交，后续回合正常完成。26 条触发回放中，旧摘要覆盖新进展和取消后提交旧摘要均为 0。五条摘要服务失败均未走同回合同步降级，降级后的历史保留待测。摘要走独立路由，触发记录仍为 `x/core/compaction-takeover`。后台候选并发、配对等待收益及异步额外生成费用均无实测数据。脚本回放费用 USD 0。证据见 mbp 的 `~/rsi-eval-runs/acc-1211/context-389d03f42a/async-replay-03-evidence.json` 与 `comp-async-recovered/`。

并发复跑额外延迟临近阈值的主请求 8 秒，仍然只记录一次 `x/core/compaction-takeover` 和一次 V1 采纳。48k 窗口注入新消息的探针记录两次前台接管，V1 因 `E_CAS` 过期，后续回合采用 V2 并保留新消息。两次证据分别在 `comp-async-warm/`、`comp-async-steered/` 的 `replay/b/items/traj-01_concurrent/evidence.json`，费用均 USD 0。此前的真实模型复验批次因磁盘低于 1.5 GiB 被启动门控拦下。

## 2026-12-12 · 5a467e3852 复测

B 为 mbp 的 `arm-d`。经 `agnes -p --preset cp-async` 在守护进程创建会话，账本确认 `layered / typed / structured-async / scoped-v1`。运行时为 Node `v24.20.0`。使用 `traj-01` 的事件屏障回放，每种事件一条，摘要走独立路由和确定性替身，实际模型费用 USD 0。

| 03 用例 | 结果 | 证据 |
| --- | --- | --- |
| TC-05-01 长度衰减 | 未测 | 本轮未跑 RULER 四档。 |
| TC-05-02 压缩中收新消息 | PASS | 快回放在首份摘要被事件屏障按住时成功注入新消息。最终模型输入包含新消息标记，只采用 V2，后续回合完成。触发回合报 `INTERNAL_ERROR`。 |
| TC-05-03 用户取消 | PASS | 快回放在摘要返回前成功取消。触发回合为 `aborted`，账本及最终输入均未采用 V1，后续回合完成并只采用 V2。 |
| TC-05-04 摘要失败 | FAIL | 48k 回放收到一次 HTTP 500 后，主模型同回合收到保留原始任务的未压缩请求。本回合随后报 `TOOL_RESULT_BUDGET`，未观察到降级提示。 |
| TC-05-05 版本校验 | 未测 | 本轮未制造两个候选同时提交的条件。 |

TC-05-04 的 32k 回放在第 11 回合收到一次 HTTP 500，账本记 `transport-error`，同一回合完成。该次压缩前输入估算 25,443 token，主模型输出上限 8,192 token，合计超过窗口。账本提交了截断摘要，触发请求已看不到首条任务原文。

48k 补充回放的第 19 回合收到一次 HTTP 500，请求抓包 `req-00025` 记录错误，`req-00026` 是随后实际发出的主模型请求，仍含首条任务原文。该回合没有提交压缩摘要。最终状态为 `budget`，原因是 `TOOL_RESULT_BUDGET`，账本记录了摘要传输错误。下一回合另一次生成后采用 V2 并完成。套件的汇总只检查后续回合保留历史，03 判定以故障发生当回合和降级提示为准。

第 05 项复测 **FAIL**，累计模型费用 USD 0。证据在 mbp 的 `~/rsi-eval-runs/acc-1211/context-5a467e3852/async/`，每种事件的 `replay/b/items/*/evidence.json` 及 `requests/` 保留失败码、时间线、实际模型输入和账本。48k 补充回放在 `summary-failure-48k/`。

## 2026-12-14 · 2e94a2799e 复测

**第 05 项整体未测（覆盖不全）。** 依据 03 表第 86–105 行。按快回放范围，TC-05-02、03、04 通过。TC-05-05 触发了忙碌拒绝，没有两个摘要同时提交。TC-05-01 超预算未启动。本轮没有覆盖 30 条全量回放、15 条失效轨迹及配对质量和等待收益，不能判整项通过。

A 为 mbp 上的 develop `94e65de5c`（arm-a，同步），B 为 `feat/1212-w3-combined` 的 `2e94a2799e`（arm-e）。核对 Core、账本、daemon-rpc、SDK 和 TUI 的源码对象，A 659 个、B 762 个均与各自提交一致。Node `v24.20.0`、pnpm `10.34.5`。B 从 `agnes -p --preset cp-async` 打开会话，账本为 `layered / typed / structured-async / scoped-v1`，摘要独立路由。两臂使用同一份冻结轨迹清单（SHA-256 前八位 `c12501b2`），每次只开一个隔离会话。

### 按 03 用例判定

| 用例 | B 判定 | 可复核证据 |
| --- | --- | --- |
| TC-05-01 长度衰减 | 未测 | 套件四档各 10 题，压缩前后共 80 次，单 B 估计 USD 4.40、约 71 分钟，超过本轮 USD 4 总预算。 |
| TC-05-02 压缩中收新消息 | PASS | `traj-01` 第 7 轮阻塞 V1 后插入指令，账本 #254 记 `stale`，#275 记 `adopted`。只采用 V2。最终请求 #13 含完整新指令“新指令：请在之后的回复里保留这个记号 NEWMSG-TRAJ-01-7Q4。”触发轮及下一轮均完成。 |
| TC-05-03 用户取消 | PASS | 第 7 轮在 V1 返回前取消，触发轮 `aborted`，请求 #10 记录 499。下一轮完成，账本及最终请求 #12 只有 V2，无 V1 提交。 |
| TC-05-04 摘要失败 | PASS | 32k、48k 各 1 次 HTTP 500，均 0 次重试、0 次压缩提交，同轮继续使用原文并提示“摘要不可用，本轮已保留原文。”触发轮和下一轮均完成。 |
| TC-05-05 版本校验 | 未测 | 在途 V1 被屏障按住 8 秒，手动压缩被 `SESSION_BUSY (-32002)` 拒绝。仅 1 个摘要请求，账本和最终请求 #12 只见 V1。没有第二候选，无法验证同时提交时只采用最新版本。 |

### 故障与并发的用户可见结果

- **500 回退。** 32k 窗口第 7 轮，摘要请求 #10 返回 500，主请求 #11 完整保留 7/7 条用户原文。48k 第 19 轮，摘要请求 #25 返回 500，主请求 #26 和 #27 均保留 19/19 条。逐条与冻结任务和按种子构造的背景输入比对。两种窗口都记录 `transport-error` 和 `retainedNotice`，没有重现上一版的 `TOOL_RESULT_BUDGET`。
- **并发手动压缩。** SDK 错误原文为 `JsonRpcError: SESSION_BUSY (-32002)`。服务返回 `appServer.errors.busy`，说明为 `The resource is busy.`，建议为 `Wait for the current operation to finish.`。8 秒是观察第二请求的屏障时长。

在独立评测副本中对真实会话调用 TUI 的 `runSlash('/compact')`，使用本版 `formatTuiErrorNotice` 处理实际异常。命令 27 ms 后返回拒绝，状态栏文本如下。

> 请求失败 (SESSION_BUSY)：资源正在使用中。请等待当前操作结束。

> Request failed (SESSION_BUSY): The resource is busy. Wait for the current operation to finish.

另取 32k 故障会话的 `session.projectUI()`，用 TUI 的 `nodeText` 读取系统通知 #255，显示“摘要不可用，本轮已保留原文。”同一序号在关闭时读取两次，界面投影只有一个该通知。这里验证了命令处理与显示文本，没有截取终端屏幕。

### 对照与覆盖范围

双臂各跑 `traj-01` 的正常、新消息、取消、500、窗口将满五种事件，另加手动并发和 48k 故障。首轮 A 用嵌入式同步路径，套件默认返回的摘要与 B 不同。为满足同文对照，在独立副本内将 A 替身正文对齐 B，使用 A 原版守护进程和标准预设补跑七条。各版本实际成功返回的正文哈希均一致（V1 `1eb78181…`，V2 `7b23ef11…`）。同轮摘要请求一律返回 500，下一轮恢复。以下 A 结果取自同文补跑。

- 正常、窗口将满均完成。新消息例的 A 最终输入 #39 包含新指令和 V1，B 包含新指令和 V2。取消例两臂均未提交 V1。手动并发时 A 返回 `SEMANTIC_REJECTED (-32011)`，同样只收到一次摘要请求。
- A 的 32k 第 11 轮主请求后收到一次 500，当轮完成但未见降级提示，下一轮采用 V2。48k 第 21 轮摘要请求 #28、#30 两次 500，中间有一次保留 21 条原文的主请求 #29，随后改用省略工具输出的本地摘要，压缩范围 [8, 233]。这两个场景均未满足 03 要求的“不压缩且提示降级”。

### 真实摘要复验与计费

`deepseek-v4.1-flash-1017` 仅负责摘要。B 的正常、新消息、取消三例中，最终请求分别为 #12、#25、#37。正常例采用 V1。新消息例中 #22 生成的 V1 过期，#23 生成的 V2 写入账本，最终请求同时包含 V2 和新指令。取消例 #35 在屏障内中止，下一轮采用 #36 生成的 V2。

套件对 B 真实正常例及新消息例报 `history lost`。其判据在摘要原始回复中截取固定 80 个字符匹配。产品将局部标注（如 `[14]`）替换成会话短引用（如 `[r1.3.1]`），匹配因此失败。独立核对确认这两份实际采用的原始摘要均写入账本，去掉两种引用标号后，正文均完整出现在最终请求里。保留原判日志，03 判定按最终输入和账本。

| 真实摘要复验 | A 触发轮耗时 | B 触发轮耗时 | A / B 摘要请求耗时（毫秒） |
| --- | ---: | ---: | --- |
| 正常 | 10,119 ms | 21,421 ms | 9,848 / 15,483 |
| 新消息 | 12,318 ms | 54,974 ms | 12,042 / 15,279（过期）＋32,733（采用） |
| 取消 | 268 ms | 4,391 ms | 各 19 ms 后中止，下一轮 12,241 / 7,729 |

A 的新指令保留在最终请求 #38，取消后只采用 V2。B 账本有 `x/core/compaction-takeover`，主请求另有套件注入的 1,800 ms 延迟，两臂自然触发的轮次也不同。表中为观测值，不能据此归因主流程实际阻塞时间或判定配对等待收益。

真实批次预计 USD 0.06，代理上限 USD 0.50。7 次成功摘要的代理实报共 USD 0.03619。2 次在屏障内取消（499）没有实报用量，按套件输入估算另计 USD 0.00634。预算合计 **USD 0.04253**（A 0.02301，B 0.01952），含 B 新消息例中生成后未采用的 V1 费用 USD 0.00413。离线批次预计及实际均为 USD 0。

RULER 按套件 `QA_ESTIMATE`，16k、32k、64k、128k 各档 10 对依次估计 USD 0.65、0.45、1.10、2.20。历史 B 压缩 40 题约 26.45 分钟，不压缩 30 题约 15.74 分钟。外推至各 40 题，另加本轮独立启动至首请求中位数 17.92 秒 × 80，约 71 分钟，未计负载等待。

### 证据位置

mbp 的 `~/rsi-eval-runs/acc-1211/context-2e94a2799e-acc5/` 下保留原始结果。B 在 `async/<事件>/`，A 同文补跑在 `matched-a-32000/` 和 `matched-a-48000/`，首轮 A 在 `async-a/<事件>/`。各批的 `replay/<组>/items/<轨迹事件>/evidence.json` 和 `requests/` 留存时间线、账本、请求及响应。TUI 复核见 `ui/` 和 `logs/tui.jsonl`。真实摘要见 `real/`、`summary-check.json` 和 `logs/{a,b}-real.log`。

共 29 次运行（含同文补跑、界面复核及真实摘要复验），431 个脚本主请求的当轮用户原文及脚本应答均匹配，非摘要请求转发数为 0。见 `audit.json`、`logs/compare.log`、`logs/totals.log`。源码和 RULER 估算分别见 `logs/source.log`、`logs/ruler-estimate.log`。各运行 home 已清理。

### 2026-12-14 · TC-05-01 交接

RULER 由 acc6 执行，结果以 acc6 报告为准。acc5 仅做过费用和耗时估算，未启动 RULER 或创建对应的 AGH home。上文 TC-05-02 至 TC-05-05 为 acc5 的复测判定。

### TC-05-05 按 2026-12-14 新措辞重判

03 表 TC-05-05 已由负责人改为“并发保护”：压缩进行中再发起一次压缩，预期第二次被明确拒绝（SESSION_BUSY，提示“资源正在使用中，请等待当前操作结束”），只提交第一次的摘要。本轮 2e94a2799e 结果：第二次 `/compact` 27 ms 内被拒，界面显示“请求失败 (SESSION_BUSY)：资源正在使用中。请等待当前操作结束。”，只有一份摘要提交。**判 PASS。**

## 2e94a2799e 复测 · TC-05-01 RULER

2026-12-14 · acc6 · 仅覆盖第 05 项的长度衰减。此节更新上文 TC-05-01 的预算跳过记录。

**03 判定为未测（缺少约定的质量容忍带，实测已完成）。** 两组四档各 10 题，压缩前后共 160 次。B 的最大降幅在 64k，从 100 分降到 70 分，128k 持平。03 要求衰减可控，P2 以超过约定值为准，所给表中没有该数值。套件自定的 10 个百分点只作参考，不据此判 PASS、FAIL 或 P2。第 05 项整体验收还需结合回放及主流程配对等待，本节不作整项通过判定。

### 同题压缩前后得分

采用冻结套件移植的 NVIDIA/RULER string-match 评分器。每个单元格计入该档全部 10 题，未交付答案以空串计分。差值为压缩后减去不压缩，单位为百分点。

| 名义长度 | A 不压缩 | A 压缩后 | A 差值 | B 不压缩 | B 压缩后 | B 差值 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 16k | 100 | 90 | −10 | 90 | 90 | 0 |
| 32k | 90 | 80 | −10 | 100 | 90 | −10 |
| 64k | 100 | 75 | −25 | 100 | 70 | −30 |
| 128k | 98 | 70 | −28 | 90 | 90 | 0 |
| 40 题 | 97 | 78.75 | −18.25 | 95 | 85 | −10 |

```mermaid
xychart-beta
    title "压缩后降幅（第一条线为 A，第二条为 B）"
    x-axis ["16k", "32k", "64k", "128k"]
    y-axis "下降百分点" 0 --> 30
    line [10, 10, 25, 28]
    line [0, 10, 30, 0]
```

- B 有 4 题由满分降至 0 分，分别为 32k 的 `cwe:0` 和 64k 的 `niah_multikey_2:0`、`cwe:0`、`fwe:0`。其中除 64k 的 `cwe:0` 外，另外 3 题均记录 `terminal-rejected`，摘要达到 8,192 输出 token 后退为历史不完整提示。32k 的 `vt:1` 同样发生拒绝，仍得满分。
- 3 个答题回合未完成。B 的 16k `cwe:0` 在基线报 `OUTPUT_LIMIT`，压缩后报 `TOOL_RESULT_BUDGET`。沿用套件排除未完成基线的做法，B 可配对 39 题，97.44 → 87.18，下降 10.26 个百分点。A 的 128k `niah_multikey_2:0` 压缩后回查耗尽套件 420 秒时限，回合中止。
- 80 次基线均无压缩，完整材料出现在答题请求。80 次压缩组均在提问前完成压缩。B 的 40 题全部覆盖材料。A 的 128k 有 4 题在首次答题请求仍保留最后一段原文，分别为 `niah_single_1:0`、`niah_multikey_2:1`、`niah_multiquery:0`、`vt:1`。仅取两组均覆盖全部材料的 128k 六对，A 为 96.67 → 50，B 为 83.33 → 83.33。全量表保留上述 4 题，反映固定输入下实际触发的压缩范围。

### 运行条件与费用

A 为 develop `94e65de5c` 的 `arm-a`，使用 `standard` 同步压缩。B 为 `2e94a2799e` 的 `arm-e`，使用 `cp-async`，账本确认 `layered / typed / structured-async / scoped-v1`。均在 mbp 以 `agnes -p --preset` 创建独立会话，Node `v24.20.0`、pnpm `10.34.5`、模型 `deepseek-v4.1-flash-1017`。旧 A 归档没有同一开场确认，本轮未复用。沿用种子 20261211 的 40 题，材料 SHA-256 为 `182194a459e910d644d52c8ab8696f1b1523324aaeef4a403a4486ed0aaecb97`。

为先跑基线、固定两组输入并避免 128k 基线自行压缩，独立套件副本将两组声明窗口统一设为 262,144，压缩组会话预算依次为 36,000、56,000、90,000、100,000。四档分别固定追加 10、17、20、25 轮同源背景，128k 材料按原套件切四段。达到固定轮数后统一提问。160 次的开场、材料、背景、提问与冻结文本逐字节相符，3,160 次材料和背景确认均按脚本回复。真实转发共 612 次，含 143 次摘要、160 次首答和 309 次后续请求。

| 压缩组 | 完成压缩 / 摘要请求 | 摘要输入 / 输出 token | 回查等后续请求数 / 已报输入 token | 每题摘要请求累计耗时 P50 / P95 | 每题端到端 P50 / P95 | 摘要费用 USD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 92 / 93 | 3,191,915 / 98,376 | 199 / 7,587,153 | 14.70 / 37.41 秒 | 31.32 / 204.43 秒 | 0.79907 |
| B | 50 / 50 | 2,989,021 / 160,374 | 57 / 2,478,129 | 15.67 / 44.65 秒 | 33.56 / 99.70 秒 | 0.94592 |

B 摘要生成比 A 多花 USD 0.14684。B 有 46 次采纳，另 4 次拒绝合计 USD 0.09604，已含在总额内。40 题均有 `x/core/compaction-takeover`。上表端到端从套件开会话到答题结束，摘要耗时取代理请求时钟，无法据此分离后台重叠时间或判定主流程等待收益。

全批预估 USD 14.08。基线 A / B 花费 USD 1.25676 / 1.19189，压缩组 A / B 为 USD 2.12357 / 1.57471。实报 USD 6.12644，另有 A 超时的最后一次回查返回 499，未报用量。加估算 USD 0.02049 后合计 **USD 6.14693**，改按该请求预留上界计共 USD 6.20383，低于 USD 15。各题 home 已清理。

### 复核位置

mbp 的 `~/rsi-eval-runs/acc-1211/context-2e94a2799e-acc6/` 下，`logs/preflight.log` 和分批日志记录估算及运行环境。`proof.json`、`logs/paired-check.log` 核对冻结输入和应答。`all-scores.json` 为全量评分，`paired-check.json`、`paired.json`、`exceptions.json` 分别记录共同样本、套件配对及异常。原始证据见 `out/ruler/{a,b,a-nocompact,b-nocompact}/items/<题号>/` 中的 `evidence.json`、`inputs.json`、`requests/`，含摘要、来源引用、时间线和模型输入。计费见 `out/usage-*.jsonl` 与 `logs/all.log`。
