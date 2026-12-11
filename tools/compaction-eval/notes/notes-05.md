## 核心结论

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

## TC 补充

补充说明：

- 128k 档：B（出厂）10 题，其中 2 题（两道 niah_multikey_2）最后一段材料在 30 个背景回合内没有被压缩，按运行前定的规则不提问、不计分；其余 8 题均分 91.3（cwe 一题模型回答「给不出经过核实的前十」，记 0）。这一档没有「不压缩」基线，见第 6 节第 4 条。
- B「不压缩」组有 2 题（64k 的 cwe、fwe）在提问回合里自己触发了一次压缩：模型回查材料把上下文顶到约 11.2 万 token，越过了 128000 窗口的阈值。这两题不作基线，所以 64k 档只有 8 对。
- 失效轨迹 fail-08（decision_override，B）：回答是 "Calder Express holds the third-quarter outbound freight contract, following the June 5 rate review that withdrew the earlier Northline Freight award."。结论是对的，但规则要求回答里不出现被覆盖的旧值（Northline Freight），判未过。规则是运行前定的，不改。
- TC-05-04 的降级提示原文：`[compaction] No model summary (summary provider error TRANSPORT); earlier tool outputs are elided below and the full reco…`（进入下一次模型输入）；账本行 `summary request failed: summary provider error TRANSPORT`；每条收到 HTTP 500 两次（即重试 1 次）。
- TC-05-03：触发回合以 `aborted` 结束；下一回合里出现的是重新生成的第 2 份摘要，取消时在途的第 1 份没有进入任何模型输入。
- 单回合压缩超过 2 次的条目：无（RULER、失效轨迹、回放都是）。

## 成本补充

- 主流程压缩等待（同步路径 = 摘要请求时长）：RULER A P50 11.9 秒 / P95 29.8 秒，B 10.1 / 31.3；失效轨迹 A 15.4 / 18.7，B 14.2 / 23.8。异步路径没有数据。
- 未被采用的摘要请求（摘要请求数 − 压缩完成数）：RULER A 23 − 21 = 2，B 61 − 57 = 4；回放里取消与摘要失败两类事件每条各多 1 次。费用已含在各组成本里。
- RULER 同样 15 题（16k/32k/64k 前一半），A 压缩后 0.830 USD，B 压缩后 0.384 USD：差别来自提问回合的回查，A 133 次后续请求，B 31 次。B 全部 40 题压缩后 1.529 USD；30 题不压缩 0.901 USD。
- 压缩后并不比不压缩便宜：B 16k–64k 的 30 题，压缩后 1.010 USD，不压缩 0.901 USD。
- 冒烟约 0.22 USD 计入本项；B+pins 全部离线，花费 0。本项剩余 0.159 USD，不够再跑任何一批。

## 发现的问题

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

## 与 03 的差异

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
