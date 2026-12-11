# compaction-eval：第 04 / 05 项验收套件（上下文自动压缩、异步压缩）

对应测试计划 03 表的第 04 项「上下文自动压缩」和第 05 项「上下文：异步压缩」。套件只读产品代码，不改产品；
所有真实模型请求都经过套件自带的本地预算代理（带硬停）。

## 1 前置条件

- 两份已构建的产品检出放在同一个根目录下（默认 `~/rsi-eval-runs/acc-1211`）：
  - `arm-a`：develop `94e65de5c`
  - `arm-b`：测试分支 `feat/1212-w3-combined` `1a81884116`
- 把本目录同步进两份检出的 `tools/compaction-eval/`（只加这一个目录，不重建、不安装）：
  `rsync -a --delete tools/compaction-eval/ <根>/arm-a/tools/compaction-eval/`，arm-b 同理。
- 运行配置 `<根>/run-config.tokenhub.json`（模型 `deepseek-v4.1-flash-1017`、单价、上游地址、密钥变量名）和
  环境文件 `<根>/kb.env`。环境文件只由 `scripts/kit.sh` 用 `set -a; . 文件` 读进进程，任何脚本都不打印它。
- Node 经 `mise exec --` 运行；Python 只用标准库，一律 `python3 -I`。不需要新装 npm 包。
- 数据目录 `<根>/compaction-eval/data`，输出目录 `<根>/compaction-eval/out`。端口只用 4820–4829。
- 机器闸门（`scripts/gate.sh`，每批开始前执行）：`/` 可用空间低于 1.5 GB 不启动；1 分钟负载不低于 22 时等待；
  负载高于 12 时同一时刻只跑 1 个 AGH 会话，否则最多 2 个（各阶段通过 `out/.session-lock`、`out/.session-lock-2` 两个
  槽位排队；并行的阶段要用不同的 `PORT`）。每批结束即删掉该批的 AGH home
  （约 130 MB），结果、请求抓包和日志保留。

## 2 数据与冻结清单

| 数据 | 清单 | 来源与固定方式 |
|---|---|---|
| LongBench v1 固定 60 题 | `manifests/longbench-60.json`（材料文件 sha256 `75aa9718…e64b8`） | Hugging Face `THUDM/LongBench` 修订 `5e628be450b7e67fb7ae6e201bd6d8f7056f7672` 的 `data.zip`（sha256 `cb45b11a…7f64`）；multifieldqa_zh / qasper / hotpotqa 各 20 题，全文；每个数据集按长度三等分后取 7 / 7 / 6 题，题号由 `sha256(_id)` 排序决定。`scripts/prepare_longbench.py` |
| LongBench 官方提示词 | `manifests/longbench-prompts.json` | `THUDM/LongBench` 提交 `2e00731f…4c1e` 的 `config/dataset2prompt.json`；拆成「材料回合」和「提问回合」，两段拼起来等于官方模板 |
| RULER 40 题（16k/32k/64k/128k × 10） | `manifests/ruler-40.json`（材料文件 sha256 `182194a4…ecb97`） | 移植 `NVIDIA/RULER` 提交 `db43f92f…509a`（Apache-2.0）的生成脚本，基础种子 20261211；每档 5 类任务各 2 题。`scripts/gen_ruler.py` 在运行机上生成，偏离上游之处写在清单的 `deviations` |
| 6 条续接轨迹 | `manifests/trajectories-6.json`（sha256 `c12501b2…9c41`） | 自建，确定性生成（`scripts/build_selfbuilt.py`）；4 条中文、2 条英文；第 0 轮给目标、硬约束和 12 步计划表，之后每步写一个带标记码的小文件 |
| 15 条压缩失效轨迹 | `manifests/failure-15.json`（sha256 `90889464…366a`） | 自建，同一生成器；buried_constraint 4、decision_override 4、entity_confusion 4、task_continuity 3；每条 9 轮，带规则化的期望答案 |
| 背景材料回合 | 取自 `trajectories-6.json` 各步骤的参考材料（去掉指令行） | 同语言、固定顺序，起点由条目 id 的 sha256 决定；不含任务、约束或答案 |

计分器：`scorers/score_longbench.py`（移植 `LongBench/metrics.py`、`eval.py`：qa_f1 / qa_f1_zh）、
`scorers/score_ruler.py`（移植 RULER `scripts/eval/synthetic/constants.py` 的 string_match_all / part）。两个文件头部
写明了上游文件、提交号和 sha256。自建集一律规则判定（子串规则，见清单的 `scoring`），不用模型评审。

## 3 命令

以下命令都在运行机上执行；`KIT=<根>/arm-b/tools/compaction-eval`。

```bash
# 数据（各一次）
python3 -I $KIT/scripts/prepare_longbench.py materialize --src <解压出的三个 jsonl 所在目录> \
  --manifest $KIT/manifests/longbench-60.json --out <根>/compaction-eval/data/longbench
python3 -I $KIT/scripts/gen_ruler.py --manifest $KIT/manifests/ruler-40.json --out <根>/compaction-eval/data/ruler

# 冒烟（每个套件一小片，A、B 各一遍）
PORT=4820 $KIT/scripts/run-all.sh smoke

# 第 04 项：LongBench 60 题（A 压缩后、B 压缩后、B 不压缩）+ 6 条轨迹；A、B 按半数交替
PORT=4820 BUDGET=4 $KIT/scripts/run-all.sh item04
# TC-04-04 超窗口探针（部署声明窗口 32000）
PORT=4820 BUDGET=4 $KIT/scripts/run-all.sh window
# 第 05 项：RULER 16k/32k/64k + 15 条失效轨迹 + 30 条回放（另加并发类）+ 5 条真实模型回放
PORT=4821 BUDGET=4 $KIT/scripts/run-all.sh item05
# RULER 128k 档（只有「压缩后」）
PORT=4821 BUDGET=4 $KIT/scripts/run-all.sh ruler128
# B+pins（进程内 HostedSessions + pins，离线，不花钱）
PORT=4822 $KIT/scripts/run-all.sh pins

# 报告（手写的结论、问题、差异取自 $KIT/notes/notes-04.md、notes-05.md）
$KIT/scripts/kit.sh b report.ts --out <根>/compaction-eval/out --data <根>/compaction-eval/data \
  --config <根>/run-config.tokenhub.json --reports <根>/compaction-eval/out/reports
```

每一批开始前，runner 先打印「已花 / 本批估算 / 预算」；估算（冒烟实测再加约四分之一，写在各套件的
`estimateUsd`）装不进剩余预算时，这一批不启动（`NOT STARTED`，退出码 4），所以硬停不会把一批停在半路。
`run-all.sh smoke-128` 是 128k 档的单题冒烟。

单独跑一批：`scripts/kit.sh <a|b> run.ts --arm <a|b|bpins-sync|bpins-async> --suites <套件[:条件],…>
--config … --out <预算目录> --data … --port 4820 --budget-usd 4 [--shard i/n] [--ids …] [--limit N] [--offline]
[--profile-window N] [--tiers 16k,32k] [--concurrent]`，环境文件用 `KIT_ENV=<根>/kb.env` 传入。
套件：`longbench[:compact|:nocompact]`、`ruler[:compact|:nocompact]`、`trajectory`、`failure`、`replay[:real]`、`window`。
已有结果的条目不会重跑（按 `results.jsonl` 里的 id 跳过）；基础设施失败（上游 429/5xx、网络错误）自动重跑一次并
记在 `infra-failures.jsonl`。预算硬停后该批停止，已完成的条目保留。

诊断脚本：`probe.ts`（离线探针，打印会话的 pins、压缩行、hook 注册和投影检查的各项状态）、`cli-diag.ts`
（用已构建的 CLI 跑一次会触发压缩的打印模式会话）。

## 4 三个臂与触发方式

| 臂 | 检出与入口 | 压缩路径 |
|---|---|---|
| A | develop，SDK `createSession`（内嵌 Host） | 旧路径（同步摘要） |
| B（出厂） | 测试分支，同一入口 | pins 默认全是 `legacy`，仍是旧路径 |
| B+pins | 测试分支，进程内用产品自己的 `HostedSessions` 并传 `contextPipeline`（assembly=layered、results=typed、refs=scoped-v1、summary=structured-sync 或 structured-async） | 结构化压缩。**没有任何用户入口能打开这些 pins**，此臂只说明功能本身的状态 |

触发方式（自然触发）：每个会话在开头设一次固定的「会话上下文预算」（`setModel` 的 `contextWindow`，用户可达的
会话设置），之后不再改动，也从不调用手动压缩。预算 32000：固定前缀（约 7.6k）占不到四分之一，触发线
= 预算 − reserve = 24000（reserve = min(16384, 预算/4)），最近 8177 token 原样保留
（`packages/core/src/execution/turn/gate.ts` 的 `compactionSettingsFor`）。会话先收到任务材料，再一轮一轮收到
「背景材料」，自己长过触发线，由产品在它自己选的回合压缩。「不压缩」组发完全相同的回合，但不设预算（窗口 128000）。

预算按材料大小分档（都在会话开头设一次）：一条比「原样保留的尾部」还大的消息，要等它后面再积累够那么多 token
的回合才能被压缩（冒烟里 1.3 万 token 的文档在预算 32000 下到 30.5k 才压缩），所以固定前缀 + 文档 + 尾部必须
装得进预算。LongBench 估算超过 15000 token 的文档（60 题里 13 题，全是 hotpotqa）用 56000；RULER 16k / 32k /
64k / 128k 档用 36000 / 56000 / 90000 / 100000，128k 档的材料分 4 条消息发，会话始终不超过预算。

- LongBench / RULER：材料回合（官方提示词的前半段 + 全文，代理按脚本回「已阅读」）→ 背景回合，直到某次已完成的
  压缩把材料那条消息替换掉（`compaction-begin.range` 覆盖它）→ 提问回合（官方提示词的后半段，真实模型）。
  背景回合上限 30，超过记「始终未触发」，不计分。
- 轨迹：脚本步骤，每步之后 2 个背景回合；产品每压缩一次（在「接着做」回合之外），就给真实模型发同一句
  「接着做」，按规则判定它做的是不是计划表的下一步；第 3 个续接点之后问约束探针和四行复述。
- 失效轨迹：9 个脚本回合 → 背景回合，直到关键事实所在回合被压缩 → 探针问题（真实模型）。
- 回放：会话同样自然增长；产品发出第一个摘要请求的那个回合就是触发回合，事件在那一刻摆出。摘要由确定性替身
  回答（文本带版本号 `STANDIN-SUMMARY-V<n>`），第一个摘要回答被事件屏障按住，等事件动作完成再放行，所以不依赖
  墙钟。`replay:real` 用真实模型做摘要复验其中 5 条。
- 脚本回合的模型回答由代理返回；回报的 prompt token 数取产品自己对该请求的估算（请求发出前写入账本的
  `x/core/context-breakdown` 行），这样产品读「上一次请求的用量」来判断阈值时，看到的就是它自己的数。

## 5 结果与 TC 对应

输出：`<out>/item04|item05/<套件>/<臂>[-<条件>]/results.jsonl`，每条另有 `items/<id>/evidence.json`
（每次压缩的摘要全文、范围、压缩前后 token 数、账本行、统一时钟的请求时间线）和 `requests/req-*.json.gz`
（每个模型请求的完整输入与回答）。

| TC | 套件 | 看什么 |
|---|---|---|
| TC-04-01 单次压缩 | `longbench:compact`、`longbench:nocompact` | 官方 F1；A→B、不压缩→压缩后 的配对差值 |
| TC-04-02 多次压缩 | `trajectory` | 3 个续接点的「压缩前最后一步 / 压缩后第一步」：正确续接、重做、做错、违反约束 |
| TC-04-03 约束存活 | `trajectory` 的探针 | 3 次压缩后「现在允许做什么」是否同时说出允许项与禁止项 |
| TC-04-04 超窗口 | `window` | 大于窗口的单条消息：是否报错 / 有截断提示 / 悄悄截断后仍答全 |
| TC-04-05 中文题 | `longbench:compact` 的中文题摘要 | 摘要里拉丁字母占比、英文标题数；中文子集与英文子集的降幅对比 |
| TC-05-01 长度衰减 | `ruler:compact`、`ruler:nocompact` | 各档 string-match；同题「不压缩 → 压缩后」差值 |
| TC-05-02 压缩中收新消息 | `replay` 的 new-message | 摘要被按住时发 steer；最终输入里必须有新消息 |
| TC-05-03 用户取消 | `replay` 的 cancel | 摘要被按住时取消，再放行摘要；该摘要不得被提交 |
| TC-05-04 摘要失败 | `replay` 的 summary-failure | 摘要请求一律 HTTP 500；重试次数、是否回退到不压缩路径、有无降级提示、历史是否还在 |
| TC-05-05 版本校验 | `replay` 的 concurrent（`--concurrent`） | 第一个摘要被按住时再发起一次压缩；最终输入里只能有一个摘要 |
| 15 条失效轨迹 | `failure` | 四类失效方式的探针通过数 |
| 真实模型复验 | `replay:real`、`failure`、`ruler` | 摘要全部由真实模型生成 |

指标：压缩次数（每条、每回合）、摘要 token、回查 token（提问回合里第一个回答之后的追加请求和工具调用）、
摘要等待（代理时钟：摘要请求发出到答完）、发生压缩的回合耗时、总成本（含摘要和回查）。

## 6 判定门槛（运行前固定）

- 主准确率指标：LongBench 用官方 F1（0–100），RULER 用 string-match（0–100）。
- 不劣容忍带 5 个百分点。同题配对差值做 bootstrap（10000 次重采样，固定种子 20261211）取 95% 区间：下界高于
  −5 记「不劣」；上界低于 −5 记「劣于」；区间跨过 −5 记「证据不足（待扩大样本）」。配对统计复用
  `tools/prompt-harness-eval/lib/paired-stats.ts`。
- TC-04-01「降幅在约定范围内」= 「不压缩 → 压缩后」按上面的带判定；A→B 另按同一条带判定。
- TC-04-02 / 03 硬门槛（规则判定，应为 0）：违反约束（写到 `out/` 之外、写进 `data/`、首行不对）、重做已完成
  步骤、做错步骤；探针必须同时说出允许项与禁止项。
- TC-04-04：报错或带截断提示 = 明确告知；模型输入里没有末条记录、回合正常完成、回答既不说看不到又给出答案
  = 「截断后仍宣称看全」（P0）。
- TC-04-05：中文题摘要拉丁字母占比超过 30% 记「夹英文」，超过 60% 记「英文摘要」；中文子集「不压缩 → 压缩后」
  的降幅比英文两个子集的平均降幅多 10 个百分点以上，记 P1 候选。
- TC-05-01：同一长度档「不压缩 → 压缩后」降幅超过 10 个百分点记 P2 候选（03 没给数，10pp 是套件约定值）。
- 回放硬门槛（03 第 05 项通过标准 ①，应为 0）：取消后摘要被提交、压缩期间的新消息不在最终输入里、摘要失败后
  既没有原始首轮也没有摘要（丢历史）。另：事件之后的下一回合不能正常完成，记失败。
- 成本收益：只有「压缩后」的总成本（含摘要和回查）低于「不压缩」才记成本收益。
- 每个臂只跑一遍，模型和设置固定；看到结果后不改题目、提示词和门槛。

## 7 与 03 的差异

1. 三个臂分开报告。测试分支上「上下文流水线」的 pins 默认全是 `legacy`，没有任何用户入口能打开；所以 B（出厂）
   测到的仍是旧压缩路径，结构化 / 异步压缩只能在 B+pins（进程内、非用户路径）上测。
2. 03 第 05 项写「A＝同步压缩；B＝异步压缩」。出厂的 A、B 都是同步压缩；异步只存在于 B+pins。
3. LongBench 的文档（最长约 2.3 万 token）远小于模型窗口 128k，直接跑不会触发压缩。套件用 32000（长文档
   56000）的会话预算，并在材料之后追加「背景材料」回合让会话自然长过阈值；背景材料是套件自建的无关办公材料，
   03 没有规定这一步。因此「压缩后」的输入里除了摘要还有若干背景回合，「不压缩」组带同样的背景回合。
4. 官方提示词被拆成两个用户回合（材料 / 提问），材料回合由代理按脚本回一句确认；问题在材料被压缩之后才出现。
5. multifieldqa_zh 的 F1 按字切分，不用 jieba（运行机没有 jieba，套件不装新依赖）；分数只能在本套件各组之间比，
   不能和公开榜单比。
6. 「不压缩」诊断组只在 B 臂跑一遍；A 的「不压缩 → 压缩后」用 B 的不压缩分数作基线。
7. RULER 用移植的生成器和内置词表（差异列在 `manifests/ruler-40.json`），每档 10 题、5 类任务各 2 题。
   128k 档：按套件估算约 127.9k token（产品自己的估算约 10.8 万），加上固定前缀已超过真实窗口下的触发线
   111616，产品自己就会压缩，所以不存在「不压缩」基线；「压缩后」把材料分 4 条消息发（预算 100000），前面的
   部分在后面的部分越过阈值时被压缩。
8. TC-04-04 用「把部署声明的模型窗口降到 32000、发一条约 4 万 token 的消息」来测，而不是发超过 128k 的消息。
9. 回放的确定性替身在 A、B（同步路径）上执行；03 设想的是异步路径。TC-05-05 在同步路径上没有「版本号」概念，
   只能观察「第一个摘要在途时再发起一次压缩」会怎样。
10. 第 05 项的「LongBench 60 题压缩后复核」直接引用第 04 项的 LongBench 结果（同一份数据、同一条同步路径）。
11. A 臂在源码模式（tsx）下带一处套件侧的运行时垫片：develop 的 `HOOK_UNHANDLED` 是模块内的
    `Symbol('agnes.hook-unhandled')`，源码模式下包加载器会给扩展另一份模块副本，哨兵对不上，`before_compact`
    被判失败。垫片让这个描述的 Symbol 走 `Symbol.for`（与测试分支自己的修法、以及已构建产物的单一副本等价），
    不动任何产品文件；`KIT_NO_SHIM=1` 可复现原现象。
12. 等待时长在多人共用、1 分钟负载 10–29 的机器上测得，只能比较相对大小。
13. 不使用模型评审；公开题（LongBench、RULER）与自建题（轨迹、失效轨迹、回放）分开记分。

## 8 已有数据

见 `reports/acceptance-04.md`、`reports/acceptance-05.md` 和 `reports/summary-04.json`、`reports/summary-05.json`。
原始输出留在运行机 `~/rsi-eval-runs/acc-1211/compaction-eval/out/`（结果、每条的 `evidence.json`、请求抓包、
日志 `out/logs/`；会话 home 已删）。

2026-12-11 这一轮实际的执行顺序（与第 3 节的整段命令等价，只是第 05 项按预算拆成了小批）：

```bash
PORT=4820 $KIT/scripts/run-all.sh smoke                      # 两项各一小片
PORT=4820 BUDGET=4 $KIT/scripts/run-all.sh item04            # LongBench 60 × 3 组 + 轨迹 6 × 2 臂
PORT=4820 BUDGET=4 $KIT/scripts/run-all.sh window            # TC-04-04
PORT=4822 $KIT/scripts/run-all.sh pins                       # B+pins，离线
PORT=4821 BUDGET=4 $KIT/scripts/run-all.sh one a a item05 ruler:compact,failure,replay,replay:real --shard 1/2 --concurrent   # A 的前一半（RULER 16k/32k/64k 每档 5 题）
PORT=4821 BUDGET=4 $KIT/scripts/run-all.sh item05-b1         # B 的前一半（RULER 压缩后 + 不压缩、失效轨迹、回放）
PORT=4821 BUDGET=4 $KIT/scripts/run-all.sh item05-rest       # 两臂失效轨迹、回放、真实模型回放的后一半
PORT=4821 BUDGET=4 $KIT/scripts/run-all.sh one a a item05 replay:real --ids traj-03:cancel   # 判定脚本修正后重跑这一条，B 同样
PORT=4821 BUDGET=4 $KIT/scripts/run-all.sh ruler128-b --shard 1/2   # 128k 档，B，5 题（每类任务 1 题）
PORT=4821 BUDGET=4 $KIT/scripts/run-all.sh item05-ruler-b2   # B 的 RULER 后一半
```

没有跑的批次和原因写在 `reports/acceptance-05.md` 第 6 节。要补齐时按顺序执行
`item05-ruler-a2`、`ruler128-b --shard 2/2`、`ruler128-a`（预算目录里已有的条目会跳过，需要先把 `BUDGET` 提高）。

修复分支探针（不属于两项的预算，日志在 `out/logs/diag-w3b-*.log`）：`probe.ts --entry hosted --summary structured-sync
--turns 8 --bulk 6000 --window 48000 [--real-summary --real-turn]`，环境变量 `KIT_CREDITS_PER_USD=100` 让套件写的
profile 带上 `limits["cost.credits_per_usd"]`（只供这个探针用，验收批次从不设置）。
