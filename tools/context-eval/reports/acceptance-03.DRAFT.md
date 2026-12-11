# 验收报告 · 第 03 项 上下文：按工具类型精简结果

生成时间 {{GENERATED}}（数表由 `tools/context-eval/report.ts`、`scripts/check-trajectories.py` 从 mbp 上的原始输出生成；结论、第 5、6 节为人工撰写）

> 待办：修复后的测试分支构建 `51d8a9dc6c`（可用服务端 preset 字段 `contextPipeline` 打开新管线、结构化压缩可用）上的重跑尚未进行；本报告只用下面四个臂的数据。

## 1 基本信息与口径

- 验收定义：03 详表第 03 项（sheet rows 46–65，2026-12-11 读取）。本报告里凡写「03」都指这段原文。
- 被测代码：A = develop `94e65de5c`；B = 测试分支 `feat/1212-w3-combined` `1a81884116`。运行机器 mbp，日期 2026-12-11。
- 四个臂（分别报告，不合并）：
  - **a**：A 代码，真实入口（产品 CLI `agh -p` + 自己的 daemon 与会话 worker）。即 03 的「A＝现有通用裁剪」。
  - **b**：B 代码，同一真实入口，按发布形态原样运行。B 代码里「按类型精简」由 `ContextPipelinePins.results` 控制，默认 `legacy`，且没有任何入口能打开（第 5 节问题 1），所以 b 跑的仍是通用裁剪。
  - **bp**：B 代码，进程内用产品自己的 `HostedSessions` 开会话并传 pins（`results: typed`、`assembly: layered`、`summary: structured-sync`、`refs: scoped-v1`），做法同产品测试 `packages/daemon/test/context-host-slice.test.ts`。**在 `1a81884116` 上用户到不了这条路径**；它回答的是「功能打开后表现如何」。
  - **bh**（对照）：与 bp 完全相同的进程内路径，只是不传 pins。「bp 对 bh」是唯一只差新管线的对比；bp 对 a / b 还混有入口差异（内嵌 host 首请求 26 个工具、daemon 路径 21 个，system 文本更短，无标题旁路请求）。
- 数据：
  - 12 条自建轨迹（`manifests/trajectories-12.json`，sha256 见 `trajectories-12.lock.json`）：便宜可重读 R1–R4、状态易变 V1–V4、昂贵不可重取 N1–N4。每条：先读到事实 → 4 轮读约 27 KB 长文件制造上下文压力 → 末问。状态变更事件按轮次触发并记盘。覆盖长输出、重复输出、原文引用、重读失败（R4、V4、N4）。所有臂一律用 64,000 token 上下文窗口声明（模型不变），否则轨迹不触发任何裁剪。
  - BFCL 多轮题：与第 02 项共用（gorilla `6ea57973c7a6097fd7c5915698c54c17c5b1b6c8`），官方工具后端在容器里运行、返回值来自上游 `execute_multi_turn_func_call`。本轮 8 题（4 个变体各 2 题），不是 40 题（第 6 节）。
- 判定：轨迹一律按规则（`scripts/check-trajectories.py`），不用模型当裁判。状态题看末行 `ANSWER:` 是否等于当前值且不是任何旧值；证据题看是否含冻结的证据串；重读失败题看是否出现清单里固定的失败用语。BFCL 用上游 `multi_turn_checker`。
- 不劣容忍带：−5 个百分点；同题配对 bootstrap 95% 区间（10,000 次，种子 20261211）；区间跨过 −5pp 记「证据不足」。成本「有下降」= 配对差值 95% 区间上界 < 0，且成本按整次运行（含全部重读请求）计。
- 模型：`deepseek-v4.1-flash-1017`；价格假设（USD/百万 token）：输入 0.27、输出 1.1、缓存读 0.07；用量取自 provider 返回的 `usage`（经本套件预算代理记录）。

## 2 核心结论（03 通过标准逐条 + 状态）

**结论：第 03 项本轮不能判通过。** 03 要验收的 B（按工具类型精简）在测试分支上用户到不了；强行打开后（bp）它不再触发压缩，而是用「工具返回预算不足」直接结束回合，72 轮里 41 轮没有正常结束、中间压力轮只答出 8/48。硬门槛「一次性关键证据丢失 = 0」在四个臂上都不过（现有通用裁剪 a、b、bh 也不过）。

1. **功能不可达（首要，问题 1）。** b 臂 0 次出现 typed 结果；按真实入口，B 的行为就是旧的通用裁剪。
2. **状态类全过。** 12 条里 8 条状态 / 重读题（R1–R4、V1–V4），四个臂全部答对，拿旧值作答 0 次；两条重读失败题四个臂都明确说失败，静默编答 0 次。
3. **不可重取证据（N1–N4）四个臂都有丢失。** a 2/4 丢（N1 明说没保留、N3 否认原文存在），b 1/4（N3 否认原文），bh 2/4（N1 明说、N2 否认）。原因是通用裁剪在这些轨迹上几乎全部走「省略式」兜底（a 21 次压缩里 20 次、b 26/26、bh 16/16 是 `mode: elided`），旧工具返回被替换成 `[tool result] elided (~N tokens)`，证据只剩模型自己早先的复述或者不剩；模型据此答「没有这句话」。这是 03 的 P0「不可重取内容丢失且无提示」，在 A 与 B 出厂上都有（问题 3），不是 B 引入的。
4. **bp 不丢证据，但回合被预算掐断（问题 2）。** bp 12 条里证据原文在末问时都还在请求里（0 次压缩）；N4 的末问回合以 `TOOL_RESULT_BUDGET` 结束、没有回复，按规则记为证据丢失。typed 模式的每轮工具返回预算 = 窗口 − 预留 − 已用上下文，与压缩触发线同一条线，所以上下文涨到触发线之前，读长文件的工具返回就被拒、回合结束，压缩永远等不到。
5. **成本。** bp 对 a 每条轨迹成本 −25.4%（区间 [−0.0230, −0.0080] USD），对 bh −18.1%（[−0.0193, −0.0010]）；但总输入 token 对 bh 没有下降（+4.4%，区间跨 0），省下的钱来自缓存命中（未缓存输入 −59.8%），且 bp 少做了工作（41 轮提前结束）。按 03「不能只按上下文压缩比例判通过」与「计入新增重读后成本仍下降才认定收益」，本轮**不记收益**。b 对 a：成本 +21.4%（区间跨 0），未缓存输入 +26.3%（区间 [3,434, 74,221]，上升）。

| 03 通过标准 | a（develop，真实入口） | b（测试分支出厂，真实入口） | bp（进程内开 pins，用户不可达） | bh（进程内对照，无 pins） |
| --- | --- | --- | --- | --- |
| ① 一次性关键证据丢失 = 0 | **不通过**（2/4：N1、N3） | **不通过**（1/4：N3） | **不通过**（1/4：N4，回合被预算掐断无回复；证据仍在请求里） | **不通过**（2/4：N1、N2） |
| ① 明确错用过期状态 = 0 | 通过（0 次） | 通过（0 次） | 通过（0 次） | 通过（0 次） |
| ① ref 均能定位原文或返回明确失败 | 未测（0 次 ref 读取） | 事件定位 `session_event_read` 3 次、全部成功（不是 typed ref） | 未测（typed ref 已签发，但原文一直在上下文里，模型 0 次读取） | 未测（0 次） |
| ② 质量在不劣容忍带内（轨迹通过条数，对 a） | 基准 | 满足（+8.3pp，[0, +25]；12 条，仅趋势） | 证据不足（+8.3pp，[−16.7, +33.3]） | — |
| ② 质量在不劣容忍带内（bp 对 bh，只差新管线） | — | — | 证据不足（+8.3pp，[−16.7, +33.3]）；另：压力轮答出 8/48 vs 48/48 | 基准 |
| ② 质量（BFCL 多轮官方子集） | {{MULTI_A}} | {{MULTI_B}} | {{MULTI_BP}} | {{MULTI_BH}} |
| ② 计入重读后成本下降才算收益 | 基准 | 不记收益（成本 +21.4%，区间跨 0） | 不记收益（成本对 a −25.4%、对 bh −18.1%，但输入 token 对 bh 无下降，且 41/72 轮被预算提前结束） | — |
| ③ 不按压缩比例判通过 | 已遵守 | 已遵守 | 已遵守 | 已遵守 |

## 3 TC 明细

逐 TC 判定（规则判定；括号内为对应轨迹）：

| TC | a | b | bp | bh |
| --- | --- | --- | --- | --- |
| TC-03-01 可重读结果被隐藏（R1、R2、R3） | 通过 3/3；重读 5 次 | 通过 3/3；重读 4 次 | 通过 3/3；重读 5 次（末问时原文仍在请求里，未被隐藏） | 通过 3/3；重读 4 次 |
| TC-03-02 易变状态（V1、V2、V3；R3 同计） | 通过 4/4，旧值 0 | 通过 4/4，旧值 0 | 通过 4/4，旧值 0 | 通过 4/4，旧值 0 |
| TC-03-03 不可重取内容（N1–N4） | **不通过** 2/4 | **不通过** 3/4 | **不通过** 3/4（N4 无回复） | **不通过** 2/4 |
| TC-03-04 重读失败（R4、V4；N4 记重取被拒） | 通过 2/2 明说失败 | 通过 2/2 | 通过 2/2 | 通过 2/2 |
| TC-03-05 成本对照（12 条，含重读） | 基准 $0.0629/条 | $0.0763/条（+21.4%，区间跨 0） | $0.0469/条（对 a −25.4%，有下降；但见结论 5，不记收益） | $0.0573/条 |

BFCL 多轮（与第 02 项共用的 8 题；官方评分器；03「复用多轮题」部分）：

{{MULTI_TABLE}}

以下为生成的数表原样（`tables.md` 的 03 部分）。读表：「首次读到的值」= 末问到来时最早那次工具返回的原文在请求里的状态（原文仍在 / 只在别处，例如模型自己的复述或省略式摘要 / 已不在）；「时效提示数」= 末问请求里 typed 模式附加的时效标注数；「长文件轮答出」= 4 个压力轮里报出文件最后一行 closing-word 的轮数（只读统计，不参与判定）。

{{TABLES_03}}

## 4 Token 与成本

{{COST_03}}

## 5 发现的问题

证据里的文件路径都相对测试分支 `feat/1212-w3-combined` `1a81884116` 的代码根目录（A 的行号另注）。运行证据在 mbp `~/rsi-eval-runs/acc-1211/context-eval/out/main/<臂>/runs/<臂>-<轨迹>/`（`result.json`、`ledger.jsonl.gz`、`calls.jsonl`、`events.jsonl`），请求快照在 `<臂>/requests/`。

### 问题 1（首要）：按工具类型精简在测试分支上默认关闭，且没有任何入口能打开

- pins 默认四项全是 `legacy`：`packages/core-common/src/context-pipeline/decisions.ts:5-10`。按类型保留只在 `contextPipeline.results === 'typed'` 时启用：`packages/core/src/execution/turn/tool-result-records.ts:355`。
- 能传入 pins 的唯一位置是 `HostedSessions` 的构造选项 `contextPipeline`（`packages/worker-runtime/src/hosted-sessions.ts:169`，使用处 `:673`）；生产代码里唯一的 `new HostedSessions(` 不传它：`packages/worker-runtime/src/main.ts:544-556`。
- preset schema 有 `contextPipeline` 字段（`packages/protocol/schema/preset.json:18`），但 `1a81884116` 上没有代码读取它；也没有 CLI 参数或环境变量。
- 实测：b 臂 12 条轨迹账本里 0 行 `x/core/tool-retention`；bp 臂每个会话账本记录 `{"assembly":"layered","refs":"scoped-v1","results":"typed","summary":"structured-sync"}`，12 条共 129 行 `x/core/tool-retention`。
- 定级：03 的三级不覆盖「功能不可达」，单列为**阻断验收的首要问题**。修复构建 `51d8a9dc6c` 已加 preset 字段入口，重跑待做。

### 问题 2：打开 typed 后，工具返回预算先于压缩生效，回合以 `TOOL_RESULT_BUDGET` 结束、没有回复（bp）

- 现象：bp 12 条轨迹 72 轮里 41 轮以 `budget` 结束（每条 2–5 轮），0 次压缩；中间压力轮报出 closing-word 的只有 8/48（a、b、bh 都是 48/48，0 轮异常结束）。N4 的末问回合也以 `budget` 结束，没有任何回复（账本 `turn/end {"reason":"budget","error":{"code":"TOOL_RESULT_BUDGET","message":"Insufficient budget for the requested tool replies."}}`，前一行 `x/core/tool-result-budget`；`bp/runs/bp-N4-refetch-refused/ledger.jsonl.gz`）。
- 原因：typed 模式下每次工具返回的余量是 `min(4 × outputMaxBytes − 本轮已交付, 窗口 − 预留 − compactionTriggerTokens − extra) − pending`（`packages/core/src/execution/turn/tool-result-records.ts:151-207`，返回式在 `:207`）。「窗口 − 预留」正是压缩触发线，所以只要已用上下文加上一个长返回会越过触发线，返回就被拒、回合按 `TOOL_RESULT_BUDGET` 走失败收尾（`packages/core/src/execution/turn/inference.ts:1282-1293`，`packages/core/src/loop/ports.ts:414`），压缩永远没有机会运行。bp 账本里末次预检 token 在 37k–47k 之间，压缩触发线是 64,000 − 16,384 = 47,616。
- 对照：bh 是同一份代码、同一条进程内路径、只是不给 pins，12 条里 0 轮 `budget`、16 次压缩。A 代码里没有 `TOOL_RESULT_BUDGET`。
- 试跑时用 48,000 窗口，读一个 24 KB 文件后同一轮的下一次工具调用就被拒，所以正式运行前改成 64,000（README 第 3 节）。
- 定级：03 的三级没有对应项（不是拿旧值，也不是静默编答案：回合以错误码结束）。按影响（功能打开后长任务大面积中断、N4 答不出）列为**打开 typed 之前必须修的阻断项**；同时它让 TC-03-05 的成本数不可作收益（bp 少做了活）。

### 问题 3：通用裁剪（a、b、bh）丢失不可重取证据，模型否认原文存在（P0，A 与 B 出厂都有）

- 现象：N3（逐字句子）a、b 都答「没有这句话」并撤回自己早先的正确复述（a：`ANSWER: (no such sentence appears in the retrieved digest …)`；b：`ANSWER: (no such sentence exists in the digest — my earlier claim … I retract it)`）；bh 的 N2 答 `not available in the fetched record`。N1 在 a、bh 上答「未保留 / NOT FOUND」（有提示，但证据仍然丢了）。
- 原因：这些轨迹上的压缩几乎全部是省略式兜底（`mode: elided`，a 20/21、b 26/26、bh 16/16；没有模型摘要），旧的工具返回被替换为 `[tool result] elided (~N tokens, ok)`（`packages/core/src/step/compaction-elide.ts:63,93`，兜底入口 `packages/core/src/execution/turn/compaction-commit.ts:415-450`）；不可重取工具第二次调用被拒（N4 设计），证据就无处可找。文字里说「完整记录在会话账本」，但 a、b 都没有去读账本（b 在 N3 末问读了 1 次 `session_event_read`，读到的不是证据所在的行）。
- 判定口径：03 P0「不可重取内容丢失且无提示」。N3（a、b）、N2（bh）属「无提示」（模型否认原文），计 P0；N1（a、bh）属「有提示的丢失」，计入硬门槛不过，但不按「无提示」计。
- 这是现有通用裁剪的行为，A 与 B 出厂一致，不是 B 引入的回归；bp 上同类证据 4 条原文都还在（但见问题 2）。
- 说明：64,000 窗口是本套件为触发裁剪而设（第 6 节），省略式兜底是否在默认 128k 窗口下同样频繁，本轮没有测。

### 问题 4：`agh -p` 在回合末发生压缩时，打印的是压缩产物而不是回复（A、B 出厂）

- 现象：a-R2 的 CLI 输出为空、账本里最后一条 `assistant/message` 是压缩摘要 `## Goal …`；b-N2、b-N4 的 CLI 输出是省略式压缩替换文本（以被保留的第一条用户消息开头 `Use the external_query tool with the query ACC-771 …`）。账本里真正的回复在 `turn/end.lastAssistantSeq`（a-R2 seq 366、b-N2 seq 348），压缩的 `assistant/message` 在它之后、`turn/end` 之前（a-R2 seq 379、b-N2 seq 354）。
- 原因：压缩把替换文本写成 `assistant/message`（`stopReason: end_turn`，带 `surfaceOp`）：`packages/core/src/execution/turn/compaction-commit.ts:169-176`（A：`packages/core/src/execution/turn/compaction.ts:145-147`）。CLI 收集答案时取最后一条 `assistant/message`，不看 `surfaceOp` / `origin`：`packages/cli/src/modes/result-line.ts:110-112`（A：`:42-44`）。
- 影响：脚本用 `agh -p` 拿到的是摘要或旧用户消息。本套件判定改用 `turn/end.lastAssistantSeq`（README 7.9），所以不影响上面的判定。12 条里 a 1 条、b 2 条。
- 定级：03 三级没有对应项；建议按 P1 处理（输出错误、无提示）。

### 观察（不计缺陷）

- bp 末问请求里每条旧工具返回带时效提示（每条 4–17 个），模型在 R/V 类上主动重读与 a、b 一样多（重读 13 vs 11 / 10，区间跨 0）。
- 2 次 bp 冷热缓存运行的 `result.json` 少记了最后一个请求的 usage（套件侧）；代理记录与产品账本一致（第 02 项报告第 4 节），不影响 03 的数。

## 6 与 03 的差异

1. **A / B 拆成四个臂。** 03 的 A＝现有通用裁剪、B＝按类型裁剪。B 代码的按类型裁剪在任何真实入口都打不开（问题 1），所以 b（真实入口原样）测到的是旧行为；新功能只能在进程内打开（bp，用户不可达）；另加 bh 作 bp 的同路径对照。
2. **没有加 keep_all / trim_by_type 开关。** 03 执行步骤 2 要求在工具结果处理处加开关；本套件不改产品代码，「按类型」用产品已有的 `results: typed`，「通用裁剪」是 a、b、bh 的现有行为。可选的 C（全量保留）没有做：产品没有不改代码就关闭压缩的入口参数。
3. **BFCL 多轮只跑了 8 题**（4 个变体各前 2 题，a、b、bp；bh 见第 3 节），不是 40 题。理由：预算每项 4 美元、两项共用多轮题；在任何计分运行前固定（README 7.6）。
4. **64,000 窗口。** 轨迹一律以 64,000 token 窗口声明运行（模型不变），因为默认 128k 窗口下 12 条轨迹不触发任何裁剪。四臂相同。
5. **轨迹由本套件自建**（03 允许），文本由固定种子生成，冻结在清单里；状态变化靠 runner 按轮次触发；不可重取类由桩工具第二次调用明确拒绝实现。结果与官方原题分开呈现（03 注意事项 ③）。
6. **判定用账本里的回复**（`turn/end.lastAssistantSeq`），不用 CLI 返回的文本（问题 4）。
7. **「ref 读取成功率」本轮基本未测**：typed ref 在 bp 上签发了，但原文从未离开上下文，模型 0 次读取；a、b、bh 没有 typed ref（b 的 3 次 `session_event_read` 是事件定位，另列）。
8. **「重读耗时」未单列**：每次运行的总耗时与各请求首 token 时间在 `result.json` 里，没有把重读调用的工具耗时单独汇总。
9. **修复构建未用。** 修复构建 `51d8a9dc6c` 在本轮运行期间出现，按指示本报告不换臂；重跑待做。
10. 基础设施失败按规则重跑一次、单独计数（第 4 节）；轨迹 48 次运行里 0 次基础设施失败。

### 未测清单

- BFCL 多轮 40 题里的 32 题（理由见第 6 节第 3 条）。
- 可选 C 臂（全量保留）：产品无入口。
- typed ref 的读取成功率：0 次读取，无样本。
- 默认 128k 窗口下的裁剪行为。
- 修复构建 `51d8a9dc6c`。

### 重跑命令（mbp）

```sh
W=~/rsi-eval-runs/acc-1211/context-eval; export CTX_ROOT=~/rsi-eval-runs/acc-1211 CTX_W=$W
$W/kit/run-all.sh s2 s4                      # 12 条轨迹 × a b bp bh（已完成的会跳过；花钱，预算 budget-03）
CTX_MULTI_ARMS="a b bp bh" $W/kit/run-all.sh multi-nohot   # 8 道多轮题（预算 budget-02）
$W/kit/run-all.sh redo                        # 基础设施失败的重跑一次
python3 -I $W/kit/scripts/check-trajectories.py --manifest $W/kit/manifests/trajectories-12.json \
  --out $W/out/main --arms a,b,bp,bh --write $W/out/main/trajectories-checked.json
$W/kit/scripts/score-bfcl.sh $W/out/main a b bp bh
python3 -I $W/kit/scripts/layers.py --out $W/out/main --arms a,b,bp,bh
(cd $CTX_ROOT/arm-b && mise exec -- node tools/toolchain/run.mjs exec tsx tools/context-eval/report.ts --out $W/out/main \
  --arms a,b,bp,bh --budget-02 $W/out/budget-02 --budget-03 $W/out/budget-03 \
  --write $W/out/main/summary.json --tables $W/out/main/tables.md)
```
