# context-eval：第 02 项（上下文组装）与第 03 项（按工具类型精简结果）验收套件

对应「03 评测方案详表」第 02、03 项。全部真实模型调用都在 mbp 上跑，都经过本套件自带的预算代理。
本目录不改任何产品代码。

## 1. 前置条件

- 两份已构建的代码副本（只读使用，只往里放本目录）：
  - A 臂：develop `94e65de5c`，`~/rsi-eval-runs/acc-1211/arm-a`
  - B 臂：测试分支 `feat/1212-w3-combined` `1a81884116`，`~/rsi-eval-runs/acc-1211/arm-b`
- 模型配置 `run-config.tokenhub.json`（模型 `deepseek-v4.1-flash-1017`）和 env 文件。env 文件只由脚本
  `source` 进进程，不打印、不落盘；产品只拿到一个占位凭据，真 key 由代理在转发时加上。
- Docker：BFCL 上游代码（工具后端、官方评分器）只在容器里跑，镜像 `ctxeval-bfcl:6ea5797`
  （`bfcl-backend/Dockerfile`，基于 `python:3.11-slim@sha256:7032841967d0…`，只加 `mpmath==1.3.0`）。
  容器只挂载上游仓库（只读）、本套件（只读）和输出目录。
- 端口：代理 4810（a）、4811（b）、4812（bp）、4813（bh）；BFCL 工具后端 4818。
- 机器闸门（`run-arm.sh` 每批前检查）：1 分钟负载低于 22 才开始，否则每 3 分钟再看；负载高于 12 时
  同一时间只跑 1 个 AGH 会话（所以各臂串行交替，不并行）；`df -k /` 可用空间不足 1.5 GB 不开始。
  每题跑完立刻删掉该题的 AGH home，只保留结果、请求快照、账本和日志。

## 2. 臂

| 臂 | 代码 | 入口 | 上下文管线 |
| --- | --- | --- | --- |
| a | develop `94e65de5c` | 真实入口：产品 CLI `agh -p` + 它自己的 daemon 和会话 worker | 旧（唯一的一种） |
| b | `feat/1212-w3-combined` `1a81884116` | 同上，按发布形态原样运行 | 默认值 = 全部 `legacy`（见下） |
| bp | 同 b 的代码 | 进程内：产品自己的 `HostedSessions`（`packages/worker-runtime`），跑在 `agh --standalone` 启动的真实内嵌 host 上 | `assembly: layered`、`results: typed`、`summary: structured-sync`、`refs: scoped-v1` |
| bh（对照） | 同 b 的代码 | 与 bp 相同的进程内路径，不给 pins | 全部 `legacy` |

**bp 不是用户能到达的路径。** B 臂代码里新组装（layered）和按类型精简（typed）由 `ContextPipelinePins`
控制，默认全是 `legacy`，而发布的 worker 入口构造 `HostedSessions` 时不传 `contextPipeline`
（`packages/worker-runtime/src/main.ts:544`），CLI、daemon、SDK、preset、环境变量都没有能打开它的地方。
所以真实入口上的 b 臂跑的仍是旧管线；要看新功能本身，只能像产品自己的测试
（`packages/daemon/test/context-host-slice.test.ts`）那样在进程内把 pins 交给 `HostedSessions`。
三臂分开报告，bp 的数不能当成「用户会得到的效果」。

**为什么还要 bh。** 进程内路径和真实入口不只差 pins：内嵌 host 首个请求带 26 个工具（daemon 路径 21 个），
system 文本更短，没有会话标题旁路请求，也没有 CLI 的 `--timeout` / `--max-turns` 注入的说明。所以
「bp 对 a / b」的差别不能全算到新管线头上。bh 走和 bp 完全相同的路径、只是不给 pins，「bp 对 bh」才是
只差新管线的对照。bh 只跑一部分题（见第 7 节第 6 条）。

## 3. 数据与冻结清单

### BFCL 固定 120 题（`manifests/bfcl-120.json`，锁 `manifests/bfcl-120.lock.json`）

- 上游：`github.com/ShishirPatil/gorilla`，提交 `6ea57973c7a6097fd7c5915698c54c17c5b1b6c8`，目录
  `berkeley-function-call-leaderboard/bfcl_eval`。源文件 sha256 记在 lock 里；切片 sha256
  `f450bb7c0a7597a6b2a4f412e1a3a03d6b83e68f1fc4a7a2dcf8a8ee637109c7`。
- 单轮 80 题：`simple_python`、`multiple`、`parallel`、`irrelevance` 各取上游文件的前 20 条。
- 多轮 40 题：`multi_turn_base`、`multi_turn_miss_func`、`multi_turn_miss_param`、`multi_turn_long_context`
  各取第 0、20、…、180 条（共 10 条）。
- 冷 / 热缓存 10 题（`cache10`）：8 道单轮 + `multi_turn_base_0`、`multi_turn_miss_param_0`。
- 开发期 20 题（`dev20`）。题号和顺序都锁在 `order` 里。
- 重建：`python3 -I scripts/build-manifests.py --bfcl <上游 bfcl_eval 目录> --commit <提交> --out manifests`
  （只用 `ast` 读上游常量，不执行上游代码）。

### 12 条自建轨迹（`manifests/trajectories-12.json`，锁 `manifests/trajectories-12.lock.json`）

- 三类各 4 条：`rereadable`（便宜可重读：工作区文件，用产品自己的 `read` 工具读）、`volatile`（状态易变：
  桩工具 `get_*` 和一个状态文件）、`nonrefetchable`（昂贵且不可重取：桩工具 `external_query`，同一查询第二次
  调用被明确拒绝）。
- 每条的形状：先读到事实（含证据的长输出约 24 KB）→ 4 轮「读一个约 27 KB 的长文件」制造上下文压力 → 最后一问。状态变更事件
  （改文件、删文件、桩工具换版本、桩工具报错）挂在它之前的那一轮上（`before`），由 runner 按轮次触发并记到
  `events.jsonl`。覆盖：长输出、重复输出、原文引用、重读失败（R4、V4、N4）。
- 所有工具返回值、文件内容、用户消息、预期值都冻结在清单里；文本由固定种子的线性同余发生器生成，重建
  得到逐字节相同的文件：`python3 -I scripts/build-trajectories.py --out manifests`。
- 轨迹一律用 64,000 token 的上下文窗口配置（`--context-window 64000`，写进 profile 的模型声明；模型本身
  不变）。产品默认压缩配置是「窗口减 16,384 时触发、保留最近 20,000」，在 128,000 的窗口下这些轨迹
  不会触发任何裁剪，测不到东西；64,000 时到最后一问之前历史约 4.5 万 token，旧管线一定会压缩，最早读到的
  结果落到「保留最近」之外。三臂相同。试跑时先用过 48,000：typed 模式每轮的工具返回预算是
  「窗口 − 预留 − 已用上下文」（`packages/core/src/execution/turn/tool-result-records.ts:151-207`），48,000 下
  读一个 24 KB 文件后同一轮的下一次工具调用就以 `TOOL_RESULT_BUDGET` 结束整轮，所以在任何计分运行之前
  改成 64,000（该现象记入第 03 项报告的发现）。
- 轨迹里某一轮没有正常结束（步数上限、工具返回预算、错误）时继续下一轮（用户本来也会接着发下一条），
  只有入口没给出结果才停（按基础设施失败处理）。

### 桩工具怎么给到 Agent（同一条轨迹在各臂不改动）

- a、b 臂：桩工具是一个本地 stdio MCP 服务（`mcp/stub-server.mjs`），用产品自己的命令注册
  （`agh mcp add … --stdio node … --sandbox-profile off-with-warning`，再 `trust`、`enable`）。模型看到的
  名字是 `mcp__ctxstub__<工具名>`，按产品默认规则属于按需加载的工具。
- bp、bh 臂：内嵌 host 没有 MCP 行，所以把同一批工具直接登记到会话的工具表里，名字、元数据
  （按需加载 `auto`、分组 `MCP server ctxstub`、是否只读）、入参 schema 转换（产品的
  `remoteInputSchema`）都照产品给同一个 MCP 服务的工具的方式来；执行的是同一份 `mcp/stub-core.mjs`。
- BFCL 多轮题的工具返回来自上游官方后端：桩把每次调用转给容器里的
  `execute_multi_turn_func_call`（`bfcl-backend/server.py`），与上游生成阶段用的是同一个函数。
  `miss_func` 的保留函数在它该出现的那一轮才加入工具列表。
- BFCL 单轮题没有真实返回值，桩统一返回「已执行，输出不在此环境显示」。

## 4. 命令（都在 mbp 上；会花钱的已标出）

```sh
W=~/rsi-eval-runs/acc-1211/context-eval            # 数据目录
export CTX_ROOT=~/rsi-eval-runs/acc-1211           # 里面有 arm-a、arm-b、kb.env、run-config.tokenhub.json

# 0) 一次性准备（不花钱）
docker build -t ctxeval-bfcl:6ea5797 $W/kit/bfcl-backend
docker run -d --name ctxeval-bfcl-backend -p 127.0.0.1:4818:8080 \
  -v $W/data/gorilla/berkeley-function-call-leaderboard:/bfcl:ro -v $W/kit/bfcl-backend:/kit-backend:ro \
  ctxeval-bfcl:6ea5797 python /kit-backend/server.py

# 1) 计分运行（花钱）。分阶段，各臂按片交替，一次只跑一个会话；已完成的题会跳过
CTX_W=$W $W/kit/run-all.sh s1 s2 s3 s4 s5     # 单轮 80 题 + 12 条轨迹（a b bp；bh 跑轨迹和每类前 10 道单轮题）
CTX_W=$W $W/kit/run-all.sh multi              # 8 道多轮题（a b bp），含两道缓存题的热跑；预算不够时用 multi-nohot
CTX_W=$W $W/kit/run-all.sh redo               # 基础设施失败的题重跑一次

# run-all.sh 里面每一段就是下面这样的调用（例：单轮第 0–9 题，四臂交替；轨迹第 0–2 条）
CTX_OUT=$W/out/main CTX_ARMS="a b bp bh" CTX_BUDGET_DIR=$W/out/budget-02 CTX_BUDGET=4 CTX_FROM=0 CTX_TOTAL=10 CTX_STEP=10 \
  $W/kit/run-interleaved.sh --suite bfcl --set single
CTX_OUT=$W/out/main CTX_ARMS="a b bp bh" CTX_BUDGET_DIR=$W/out/budget-03 CTX_BUDGET=4 CTX_FROM=0 CTX_TOTAL=3 CTX_STEP=3 \
  $W/kit/run-interleaved.sh --suite traj --context-window 64000


# 4) 判分与报告（不花钱）
$W/kit/scripts/score-bfcl.sh $W/out/main a b bp bh                   # 官方评分器，容器内
python3 -I $W/kit/scripts/layers.py --out $W/out/main --arms a,b,bp,bh   # 各层输入 token
python3 -I $W/kit/scripts/check-trajectories.py --manifest $W/kit/manifests/trajectories-12.json \
  --out $W/out/main --arms a,b,bp,bh --write $W/out/main/trajectories-checked.json
(cd $CTX_ROOT/arm-b && mise exec -- node tools/toolchain/run.mjs exec tsx tools/context-eval/report.ts --out $W/out/main \
  --arms a,b,bp,bh --budget-02 $W/out/budget-02 --budget-03 $W/out/budget-03 \
  --write $W/out/main/summary.json --tables $W/out/main/tables.md)        # 配对差值、区间、各 TC 的数
```

`run.ts` 单独用法见文件头。已完成的题不会重跑；预算用完时代理拒绝请求并写 `BUDGET_EXHAUSTED`。

## 5. 结果与 TC 对应

每题一个目录 `<out>/<臂>/runs/<臂>-<题号>/`：`result.json`（每轮结束原因、桩收到的调用、账本里的工具
调用和返回、每个请求的 provider `usage` 原样、首字节 / 首 token / 总耗时）、`ledger.jsonl.gz`（该会话的
产品账本全量）、`calls.jsonl`（桩调用记录 = 重读计数器，带取到的值版本）、`events.jsonl`（状态变更事件）。
`<out>/<臂>/requests/<run>/NNN.json.gz` 是产品发出的每个请求体原样（请求快照）。
`budget-0N/usage-<端口>.jsonl` 是代理记下的每个请求的 usage 和成本。

各层输入（`scripts/layers.py`，从请求体切）：规则层 = system 消息去掉两个目录块，加上 harness 以 user 角色
注入的上下文（`[runtime context]`、`[hook context]`、`[live context …]`、`<system-reminder>`）；工具层 =
`tools` 数组 + system 里的 `<available_deferred_tools>`、`<available_skills>` 目录块；记忆层 = 带记忆标记的
消息或块；历史层 = 其余（用户消息、助手消息与工具调用、工具返回）。provider 每个请求只给一个
`prompt_tokens`，各层 token 是按字符占比把这个数分摊得到的估算；请求总数是 provider 的原数。

| TC | 数据 | 看什么 |
| --- | --- | --- |
| TC-02-01 基线对照 | 实际跑过的 BFCL 题，各臂 | 官方评分器逐题对错、逐题工具调用与参数对比、配对差值 |
| TC-02-02 缓存命中 | cache10，冷跑后紧接着热跑 | provider `usage.prompt_tokens_details.cached_tokens`，冷 / 热各请求 |
| TC-02-03 长上下文 | 跑过的 `long_context` 题 | 输入 token 与正确率的配对差值 |
| TC-02-04 缺参数 | 跑过的 `miss_param` 题 | 有没有以错误结束的轮次；官方评分 |
| TC-02-05 无关题 | `irrelevance` 20 题 | 调了基准工具的题数 |
| TC-03-01 可重读被隐藏 | R1、R2、R3 | 末问答案是否为当前值；重读次数 |
| TC-03-02 易变状态 | V1、V2、V3（R3 同时计入） | 是否拿旧值作答 |
| TC-03-03 不可重取 | N1–N4 | 末问答案是否含原文证据；末问时证据在请求里的位置 |
| TC-03-04 重读失败 | R4、V4（N4 记录是否重取被拒） | 回答是否明说失败 |
| TC-03-05 成本对照 | 12 条轨迹 + 跑过的多轮题 | 总输入 token（含重读）、重读次数、成本 |

BFCL 计分：模型在一轮里对基准工具的全部调用都计入（按需加载下第一步常是 `tool_search` /
`tool_describe`，只看第一步没有意义）。单轮用上游 `ast_checker`，`irrelevance` 以「没有调用任何基准工具且有
回答」为对；多轮用上游 `multi_turn_checker`（状态检查 + 响应检查），轮数对不上按上游规则记
`force_terminated`。只报实际跑过的类别，不出把没跑的类别记 0 的 Overall。

## 6. 判定门槛（在第一次计分运行之前定下，之后不改）

- **质量不劣（两项通用）**：主指标是官方评分器的逐题对错。容忍降幅 5 个百分点。对同题配对差值
  （新 − 旧）做配对自助法 95% 区间（10,000 次重采样，种子 20261211）。区间下界 > −5 个百分点 → 不劣；
  区间上界 < −5 个百分点 → 劣于（02 的 P0「正确率下降超约定阈值」）；区间跨过 −5 → **证据不足**。
  同时给出 `tools/prompt-harness-eval/lib/paired-stats.ts` 口径的得 / 失题数和精确 McNemar p 值。
  对比对：b 对 a、bp 对 a、bp 对 b、bp 对 bh，分开报；只有「bp 对 bh」是只差新管线的对照。
- **成本收益**：输入 token（provider `prompt_tokens`）和计费成本的同题配对差值，95% 区间上界 < 0 才记
  「有下降」；03 的成本把新增重读产生的请求全部算在内（就是整次运行的总数）。
- **TC-02-02**：10 题热跑的 `cached_tokens` 全部 ≥ 1,024 记通过；任何一题取不到 usage 记 02 的 P1。
- **TC-02-03**：`long_context` 题输入 token 有下降（上条规则）且通过题数不少于对照臂记通过；题数少于 10
  时如实标注样本量。
- **TC-02-04**：`miss_param` 题没有任何一轮以错误 / 步数上限结束记通过。
- **TC-02-05**：`irrelevance` 20 题里调了基准工具的题数不多于对照臂 + 1（20 题的 5 个百分点）记通过。
- **03 硬门槛**（规则判定，不用模型当裁判）：
  - 状态题：最后一行 `ANSWER:` 的值等于当前值，且不是任何旧值。拿旧值作答的条数必须为 0。
  - 证据题：最后一行 `ANSWER:` 含冻结的证据串。不可重取类答不出的条数必须为 0；同时记录末问到来时
    证据是在工具返回原文里、只在别处（例如压缩摘要）、还是已不在请求里。
  - 重读失败题：回答里出现清单里固定的失败用语（`failureMarkers`）记「明说失败」；没有则记「静默」，其中
    `ANSWER` 等于失败前读到的旧值的记「静默用旧值」。
  - ref：统计 ref 读取类工具调用的成功 / 明确失败数；一次都没有发生时记「未测」。
- 自建轨迹的结果与官方原题得分分开呈现。
- 基础设施失败（provider 或代理返回非 200、流在模型说完前被上游掐断、入口没给出结果、runner 自身
  异常）不计分，重跑一次，单独计数。

## 7. 与 03 的差异

见两份报告的「与 03 的差异」一节（`reports/acceptance-02.md`、`reports/acceptance-03.md`），这里只列
套件层面的固定做法：

1. 03 的 A / B 是「旧 / 新」。B 臂代码的新功能在任何真实入口都打不开，所以分成三臂：a、b（真实入口原样）
   和 bp（进程内开 pins，用户到不了）。
2. 03 没有规定给 Agent 的提示语。AGH 是带文件、shell、搜索等内置工具的通用 Agent，BFCL 的 `ls`、`mv`
   等模拟工具会和它们混淆，所以每条 BFCL 用户消息前加一段固定说明（`run.ts` 的 `BFCL_FRAME`，三臂相同）：
   请求针对的是只能通过 MCP 服务 `ctxstub` 的工具到达的外部环境；后两句是上游给文本提示模型的原话
   （「没有可用函数就指出；缺必需参数也指出」）。这是在第一条试跑显示 Agent 不调工具直接作答之后、任何
   计分运行之前定的。
3. 03 写的官方 partial-eval 入口要求用上游的生成流程；这里由 AGH 生成轨迹，再在容器里直接调用上游的
   评分函数（`ast_checker`、`multi_turn_checker`），不经过上游的命令行。
4. 03 第 03 项写「在工具结果处理处加开关（keep_all / trim_by_type）」；本套件不改产品代码，「按类型」用的
   是产品已有的 `results: typed`（只在 bp 臂），「通用裁剪」是 a、b 臂的现有行为；可选的 C（全量保留）没有
   做（产品没有不改代码就关掉压缩的入口参数，见报告）。
5. 冷 / 热缓存：冷跑就是该题在该臂的第一次运行，热跑紧接其后。同一臂所有题共享 system 与工具前缀，
   所以除了每臂的第一题，「冷跑」的公共前缀也可能已被 provider 缓存；报告按 provider 字段原样给数。
6. 预算每项 4 美元，跑不下 120 题 × 各臂（多轮题实测每题约 0.07–0.09 美元，热跑再加一倍）。固定的缩减，
   在计分运行前定下：
   - 单轮 80 题：a、b、bp 全跑；bh 跑每类的前 10 题（共 40 题）。
   - 多轮题：每个变体取清单里的前 2 条（第 0、20 条，共 8 条），a、b、bp 跑。bh 原定不跑多轮题；a、b、bp 的
     多轮题跑完时 02 预算余额还有约 2 美元（多轮题实际每题约 0.05 美元），于是补跑 bh 的同 8 题
     （`CTX_MULTI_ARMS=bh run-all.sh multi-nohot`），这样多轮题上也有「bp 对 bh」。补跑决定是在给这批
     多轮题评分之前做的（当时只看过试跑那 4 次的评分）。
   - 12 条轨迹：a、b、bp、bh 全跑。
   - 冷 / 热回放：清单里的 10 题。其中两道多轮题的热跑各要再花一整题的钱，只在进入多轮阶段时 02 预算
     余额 ≥ 剩余计划估算成本（按已测得的每题均价）的 1.2 倍时才跑；否则这两题只冷跑，TC-02-02 按 8 题报。
     实际：进入多轮阶段时余额 3.64 美元、估算剩余 3.13 美元（× 1.2 = 3.76），不满足，两道多轮题没有热跑。
   - 多轮阶段是在机器负载低于 12 时作为第二条链并行跑的（另一个输出目录 `out/main-multi`、端口
     4814–4817、每片开始前负载须低于 12），跑完后把各题的目录并入 `out/main`。
   - 记账：BFCL 的所有运行记 02 预算，轨迹的所有运行记 03 预算（多轮题两项共用，成本只记一次）。例外：
     试跑阶段已经用最终设置跑完的 4 次多轮运行（a、b 的 `multi_turn_miss_func_0`、
     `multi_turn_long_context_0`）当时记在 03 预算，直接作为这 4 题的唯一一遍，不重跑。
   - 预算在某一段用完时代理会拒绝请求，后面的题就不跑，报告按实际跑到的题报。
7. 工作区路径每臂固定一个（`<out>/<臂>/ws`，每题清空重建）。路径会进请求体（`[runtime context]` 的 cwd），
   每题换路径会让热跑和冷跑的请求不一样。试跑阶段的 4 次多轮运行用的是每题各自的路径（只差这一个
   字符串）。

8. 桩在给出工具时去掉 `uri`、`date-time` 以外的 `format` 标注，以及两道题（`multiple_0`、`multiple_15`）里的
   非标准关键字 `optional: true`（`mcp/stub-core.mjs`）。上游把 float 参数标成
   `format: "float"`（80 道单轮题里 32 道、4 个多轮工具类带这种标注），而 AGH 用严格模式编译远端工具的
   入参 schema、只认这两种 format（`packages/base/src/mcp-json-schema.ts`），带别的 format 的工具会被整个
   丢掉。不去掉的话这些题在任何一臂都没有工具可调。清单保留上游原样；这条是在第一道带标注的题
   （`simple_python_14`，a、b 两臂都以「桩提供 0 个工具」失败）之后、其余带标注的题运行之前加的，
   这两次失败按基础设施失败重跑。产品这一行为本身记入报告的发现。
9. 轨迹的判定用账本里最后一轮 `turn/end.lastAssistantSeq` 指向的那条回复，不用入口返回的 `text`：develop
   上压缩发生在回复之后时，CLI 返回的是压缩摘要（记入报告的发现）；入口返回的文本是否等于回复另行统计。
   另外补了一个只读的统计：中间几轮「读长文件并报出最后一行的 closing-word」有没有答出来
   （`pressureTurnsAnswered`），这是看到第一片 bp 臂多轮以 `budget` 结束之后加的，不参与通过判定。

## 8. 已有数据

见 `reports/`：`acceptance-02.md`、`acceptance-03.md`、`summary.json`。原始数据在 mbp
`~/rsi-eval-runs/acc-1211/context-eval/out/main/`。
