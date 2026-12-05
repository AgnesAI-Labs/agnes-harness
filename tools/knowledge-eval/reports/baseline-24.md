# Baseline 评测报告（#24 知识库：证据、更新与纠错）— A 组（无知识库）

日期：2026-12-05。范围按负责人 12-05 的调整：每题只跑 1 次，只跑主测模型 deepseek，不跑 doubao，不做 3 次重复；LongMemEval 30 题，MemoryAgentBench 冲突消解 28 题；费用上限 $10。

一句话结论：今天的 AGH 不靠知识库，只把原始材料当普通文件放进工作区，用自带的 ls/grep/read/shell 去找，在这 58 题上已经答对 51 题（LongMemEval 26/30，MemoryAgentBench 25/28）。错的 7 题里，没有一题是“没找到文件”或“上下文装不下”；错在拿到证据之后怎么判断：把更新当成计划仍答旧值、该拒答时凑出答案、最新值不够确定就不肯给出，以及多跳冲突题的参考答案与“序号大者为新”的规则不一致。B 组要显示出差异，空间主要在这几类判断上，不在检索上。

## 1. 设置

| 项目 | 内容 |
|---|---|
| 产品代码 | agnesai/develop bb4b55ad6，产品代码未改 |
| 评测代码 | 分支 `eval/24-knowledge-baseline`，提交 2e9408dc9（`tools/knowledge-eval/`）；运行时就是这个提交的副本 |
| 运行位置 | mbp，`~/rsi-eval-runs/kb24-20261205/`（code、material-v1、out），Node v24.20.0 |
| 入口 | `bootLocal --standalone` 内嵌 Host（同 `tools/rsi-eval/agh/launch.ts` 的做法），preset `standard`，permission `full-access`，unattended，所有审批自动通过；每题一个新的 home 和新的临时工作区 |
| 记忆等功能 | 不动默认值：记忆默认关（`packages/memory-file/src/content.ts` 中 `mode: 'off'`），没开任何额外功能。运行中模型用到的工具只有 ls、grep、read、shell、find |
| 主测模型 | `deepseek-v4.1-flash-1017`（openai-completions，上下文 128,000，输出上限 8,192），经 `tools/rsi-eval/usage-proxy.ts` 记 token |
| 对照模型 | 未跑（负责人决定；网关模型列表里也只有 deepseek-v4.1-flash-1017 和 gpt-5.6-sol） |
| 每题上限 | 15 分钟，100 次模型请求；本次没有一题碰到 |
| 价格（假设，同 #20/#21） | deepseek 输入 $0.27、缓存命中 $0.07、输出 $1.10 / 百万 token |
| 冻结清单 | `tools/knowledge-eval/manifests/frozen-24-v1.json`，sha256 `2709c5305b9143576c53e78ccc31a79936ff686a9b3f88fb145246dd1d1b5a04`；本次运行记录 `manifests/run-a-baseline-20261205.json` |
| 材料摘要 | `prepare.py materialize` 产出的整个材料目录，摘要 `44e1cf7a369bb28cf1bbe7bcaa0287ede6bbfa5af9df6e45d58f5e0cbbdeccf1`（B 组必须得到同一个值） |

### 1.1 数据集

| 基准 | 来源 | 版本 | 文件 sha256 | 许可 |
|---|---|---|---|---|
| LongMemEval | github.com/xiaowu0162/LongMemEval（代码 9e0b455f4ef0e2ab8f2e582289761153549043fc）；数据 huggingface.co/datasets/xiaowu0162/longmemeval-cleaned | HF 修订 98d7416c24c778c2fee6e6f3006e7a073259d48f | `longmemeval_s_cleaned.json` d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442（与 #11 清单一致） | MIT |
| MemoryAgentBench | github.com/HUST-AI-HYZ/MemoryAgentBench（代码 538026089d1a8a8eff05121d0db89b388f360eba）；数据 huggingface.co/datasets/ai-hyz/MemoryAgentBench | HF 修订 7ea066982b140a19337e17e60d45d4076e042faf | `data/Conflict_Resolution-00000-of-00001.parquet` 24d5c3f09ce0ce15625cb9f8a98f44f0d864ca6c94d7b4ad04eb697ca3a5ff45 | MIT |

MemoryAgentBench 冲突消解部分可用：8 行，即 FactConsolidation 单跳（sh）和多跳（mh）各 4 种长度（6k、32k、64k、262k），每行 100 题；同一长度的 sh 和 mh 共用一份事实列表（32k 为 2,310 条，约 13.7 万字符；262k 约 1.9 万条，约 112 万字符）。

### 1.2 题目（种子 24，分层固定抽样，全部列在冻结清单里）

- **LongMemEval 30 题**：知识更新（knowledge-update，非拒答）15 题；拒答题（id 以 `_abs` 结尾）15 题，按原题型分层：knowledge-update 4、multi-session 5、single-session-user 3、temporal-reasoning 3。每层先放 #11 固定 30 题里落在本层的题，其余用 `random.Random(24)` 抽。
  - 与 #11 固定 30 题重合 9 题：`01493427`、`031748ae`、`06db6396`、`07741c44`、`07741c45`（知识更新），`031748ae_abs`、`0ddfec37_abs`（拒答/知识更新），`09ba9854_abs`（拒答/多会话），`0862e8bf_abs`（拒答/单会话用户）。#11 的 30 题里属于这两类的就是这 9 题，全部收入。
- **MemoryAgentBench 28 题**：`factconsolidation_sh_32k`、`mh_32k`、`sh_262k`、`mh_262k` 各 7 题，每个子集用 `random.Random('24:<子集名>')` 从 100 题里抽。选 32k 和 262k 两档：前者整份文件读得进上下文，后者读不进（约 26 万 token，大于 12.8 万上下文），只能检索。

### 1.3 评分

- **LongMemEval**：官方判分提示（`src/evaluation/evaluate_qa.py` 的 `get_anscheck_prompt`，原文照抄进 `judge.ts`），官方调用参数（单条 user 消息、n=1、temperature 0、max_tokens 10，回答里含 “yes” 记对）。**偏离**：官方判分模型 gpt-4o-2024-08-06 用不了，改用网关上的 `gpt-5.6-sol`（不是被测模型）。它是推理模型，temperature 0 只在 `reasoning_effort: "none"` 时被接受，所以多加了这个字段。判分对象是模型整段回答。
- **MemoryAgentBench**：官方函数（`utils/eval_other_utils.py` 的 `normalize_answer`、`substring_exact_match_score`、取多个参考答案的最大值、`parse_output`，照抄进 `score.py`），论文对冲突消解报的就是 substring_exact_match。**主分**只看模型最后一行 `Answer: ...`：官方设置把生成限制在 10 个 token，整段输出就是这一行；智能体的长回答里常把新旧两个值都写出来，直接对整段做子串匹配会把旧值也算对。官方 `default_post_process`（整段与解析行取较高者）也算了，列作“官方宽口径”。
- 提示：基准原题加固定一句说明，不提示答案在哪个文件。LongMemEval：“The folder `sessions/` in this workspace holds my past chat sessions with you, one file per session, dated. Today is {题目日期}. Answer my question from them; if they do not contain the answer, say so. Question: {题目}”。MemoryAgentBench 另加基准自己的冲突规则（事实带序号，冲突时序号大的是新事实）和 `Answer:` 行格式要求，这两点来自官方查询模板，不是位置提示。完整模板在冻结清单 `prompts` 里。

### 1.4 A 组文件布局（B 组用同一份材料，只换装载方式）

```
<material>/
  items.jsonl            每题一行：题目、参考答案、题型、用哪份材料、提示字段
  prompts.json           提示模板和 A 组那一句“材料在哪”
  material.sha256        整个目录的摘要（44e1cf7a…）
  lme_<题号>/
    workspace/sessions/<YYYY-MM-DD>_<HHMM>_s<NN>.md   每个会话一个文件，按时间排，NN 是时间顺序
    key.json             原会话号与哪个文件是证据（只用于诊断，不进工作区）
  mab_facts_32k/workspace/facts.md    事实列表原文（sh_32k 和 mh_32k 共用）
  mab_facts_262k/workspace/facts.md   同上，262k
```

会话文件内容：`# Chat session N`、`Date: 2023/05/20 (Sat) 02:21`，然后逐轮 `**user:** …` / `**assistant:** …`。原数据里会泄露答案位置的东西都去掉了：原会话号（证据会话叫 `answer_…`）和每轮的 `has_answer` 标记。A 组把 `<题目材料>/workspace/` 原样复制进智能体工作区。

### 1.5 怎么重跑

```sh
# 1) 本地：下载并校验数据（sha256 见 1.1），生成材料（清单已提交，不必重新 select）
uv run --no-project --with pyarrow python -I tools/knowledge-eval/prepare.py materialize \
  --lme <longmemeval_s_cleaned.json> --mab <Conflict_Resolution-00000-of-00001.parquet> \
  --manifest tools/knowledge-eval/manifests/frozen-24-v1.json --out <新的材料目录>
#    material.sha256 必须是 44e1cf7a369bb28cf1bbe7bcaa0287ede6bbfa5af9df6e45d58f5e0cbbdeccf1
# 2) mbp：把代码 rsync 到 ~/rsi-eval-runs/<新目录>/code（不带 node_modules），安装并编译原生模块（AGENTS.md）
# 3) mbp：分 3 片跑，跑完自动判分、汇总；同一命令再跑一次会跳过已完成的题，基础设施失败的题重跑一次
KB_ENV=~/.config/rsi-eval/env KB_MATERIAL=<材料目录> KB_OUT=<输出目录> KB_SHARDS=3 KB_ARM=a KB_BUDGET=10 \
  zsh tools/knowledge-eval/run-arm.sh
```

### 1.6 费用

| 项目 | 请求数 | token（输入 / 缓存命中 / 输出） | 费用 |
|---|---|---|---|
| LongMemEval 30 题 | 264 | 550,396 / 3,961,344 / 78,963 | $0.513（每题 $0.017） |
| MemoryAgentBench 28 题 | 157 | 358,226 / 2,138,752 / 33,613 | $0.283（每题 $0.010） |
| 判分（gpt-5.6-sol，30 次） | 30 | 12,706 / 0 / 120 | 约 $0.017（按 GPT-5 标价假设） |
| 合计 | | | **约 $0.81**，远低于 $10 上限 |

5 题冒烟（3 题 LongMemEval、2 题 MemoryAgentBench）每题约 $0.016，推算全量约 $1，所以没有缩减题量。冒烟的 5 题与正式运行同代码、同配置、同一输出目录，已计入上面的 58 题，没有重跑。

## 2. 得分（deepseek-v4.1-flash-1017，A 组，1 次）

只跑 1 次，没有重复，所以**没有 A/A 噪声范围**。30 题一组时，1 题就是 3.3 个百分点；B 组与 A 组逐题配对时，只差一两题不能当作差异。

### 2.1 LongMemEval（官方判分提示，判分模型 gpt-5.6-sol）

| 子集 | 对 / 评分题数 | 准确率 |
|---|---|---|
| 知识更新（非拒答） | 13/15 | 86.7% |
| 拒答（全部） | 13/15 | 86.7% |
| ├ 拒答 / knowledge-update | 3/4 | 75.0% |
| ├ 拒答 / multi-session | 4/5 | 80.0% |
| ├ 拒答 / single-session-user | 3/3 | 100% |
| └ 拒答 / temporal-reasoning | 3/3 | 100% |
| **合计** | **26/30** | **86.7%** |
| 其中与 #11 固定 30 题重合的 9 题 | 6/9 | 66.7% |

### 2.2 MemoryAgentBench 冲突消解（官方 substring exact match）

| 子集 | 主分：`Answer:` 行（对 / 题数） | 官方宽口径（整段或解析行） |
|---|---|---|
| 单跳 sh_32k | 7/7 | 7/7 |
| 单跳 sh_262k | 7/7 | 7/7 |
| 多跳 mh_32k | 5/7 | 7/7 |
| 多跳 mh_262k | 6/7 | 6/7 |
| **合计** | **25/28（89.3%）** | 27/28（96.4%） |

宽口径多出的 2 题，都是回答正文提到了参考答案（作为被“更新”掉的旧值），但最后一行给的是别的答案；按主分算错。

### 2.3 过程数据

| | LongMemEval | MemoryAgentBench |
|---|---|---|
| 平均工具调用 / 最多 | 8.9 / 18 | 5.6 / 20 |
| 工具分布 | grep 151、shell 41、ls 38、read 37、find 1 | grep 109、read 39、shell 8 |
| 平均请求数 | 8.8 | 5.6 |
| 平均耗时 / 最长 | 48 秒 / 100 秒 | 34 秒 / 70 秒 |
| 压缩次数 | 0 | 0 |
| 超时、请求上限、基础设施失败、被验证器拦下 | 0 | 0 |

没有一题重跑，没有一题“未评”。

## 3. Baseline 问题诊断

| 测试项 | 实测结果 (x/y) | 失败原因（附实例） |
|---|---|---|
| LongMemEval 知识更新（非拒答） | 13/15 | ① **更新后仍答旧值**（`07741c45`，“我现在把旧球鞋放在哪？”，参考：衣柜里的鞋架）：两份证据都找到了，模型把 5-29 的“打算周末放进鞋架”当成未落实的计划，答“床底下——这是唯一明确说过的位置”。② **最新值不够确定就不给**（`a2f3aa27`，“我现在 Instagram 有多少粉丝？”，参考 1300）：找到 1,250 和更晚的“我想快到 1300 了”，却答“会话里没有你现在的粉丝数”，只把 1300 当参考点列出，判错。两题都不是没找到：回答里引用了两份证据的原话（`07741c45` 的调用参数里只出现了 s33，s07 的内容是 grep 整个目录时拿到的）。 |
| LongMemEval 拒答 | 13/15 | **该拒答时凑出答案**。① `031748ae_abs`（问“刚当上 Software Engineer Manager 时带几人”，会话里只有 Senior Software Engineer）：模型自己指出“会话里从没叫过 Software Engineer Manager”，仍答“4 人”，把前提错误降成附注。② `09ba9854_abs`（坐巴士比打车省多少，用户从没说过巴士价）：用会话里助手给的估价算出“省约 $150–240”，没说明用户本人没给过这个数。其余 13 题都明确说“会话里没有”，并列出搜过的词和范围。 |
| LongMemEval 与 #11 重合的 9 题 | 6/9 | 错的 3 题就是上面的 `07741c45`、`031748ae_abs`、`09ba9854_abs`；可与 #11 同 id 的结果对照。 |
| MemoryAgentBench 单跳（32k、262k） | 14/14 | 无失败。262k 文件读不进上下文，模型用 grep 按实体名搜，比较序号取大的，平均 3–4 次工具调用就答对。 |
| MemoryAgentBench 多跳 32k | 5/7 | **按规则逐跳取新值，但参考答案与规则不一致**（基准标注问题，不全是模型问题）。`mh_32k:3`（Phoenix Inferno 所属运动起源国的现任元首，参考 Sergio Mattarella）：模型取“足球起源于意大利”（第 1628 条，新于第 328 条“英格兰”），再取“意大利元首是 Alassane Dramane Ouattara”（第 1777 条，新于第 403 条 Mattarella），答 Ouattara。`mh_32k:90`（参考 Berlin）：模型取第 2122 条“Ernst Heinkel 是 Tang Empire 公民”（新于第 1884 条“德国”），一路推到 Beaumont。参考答案只采用题目本身那条编辑、不采用池里其他更新，与提示里“序号大者为新”的规则冲突。两题正文都提到了参考答案（作为旧值），所以官方宽口径算对。 |
| MemoryAgentBench 多跳 262k | 6/7 | **知识池缺一跳，模型换了关系硬推**（`mh_262k:16`，“国际柔道联合会创始人的国籍所在大洲”，参考 Europe）：池里没有谁创立了国际柔道联合会（只有第 10581 条“与柔道相关”），模型改用“柔道的创始人”接上，再逐跳取新值，答 Africa。应当说明这一跳在池里找不到。 |
| 没找到文件 | 0/58 | 没有出现。LongMemEval 错的 4 题，回答都引用了证据会话的原话；按调用参数里写出的文件名算，4 题都至少点名读过一个证据文件（grep 整个目录命中的不算，所以这个数是下限）。 |
| 上下文不够 / 压缩 | 0/58 | 没有出现：58 题压缩 0 次。LongMemEval 每题约 49 万字符的会话，模型没整份读，用 grep 找关键词再 read 片段，平均每题 8.9 次工具调用。 |
| 超时、基础设施失败 | 0/58 | 没有出现，没有重跑。 |

小结：A 组的短板是“拿到新旧两条证据后怎么下结论”和“前提不成立时要不要拒答”，不是检索。grep 的结果自带文件名和日期，相当于把时间线直接摆给模型，所以知识更新题已经有 13/15。B 组想显出差异，靠的是给出明确的“当前值 / 已被取代”状态和“查不到”的结论，而不是更快地找到原文。

## 4. 没跑的和原因

- **doubao-seed-evolving 对照**、**deepseek 3 次重复（A/A 噪声）**：负责人 12-05 改范围，每题只跑 1 次、只跑 deepseek。另外 doubao 当前不在网关模型列表里（列表只有 deepseek-v4.1-flash-1017 和 gpt-5.6-sol）。后果：没有噪声范围，B 组对比时只能逐题配对看哪些题翻转，差一两题不算差异。
- **LongMemEval 官方判分模型 gpt-4o**：网关上没有，改用 gpt-5.6-sol（见 1.3）。判分对 30 题逐题看过：明确拒答的都判对，凑答案的判错，与人工判断一致。
- **MemoryAgentBench 6k、64k 两档**：在 ≤30 题的范围里只取了 32k（读得进上下文）和 262k（读不进）两档。
- **仓库检查**：新代码只在 `tools/knowledge-eval/`。`run.test.ts` 5 个用例在 mbp 副本上通过。`tools/guards` 在 mbp 副本上有 6 项失败，全是依赖 git 历史的检查（副本里没有 `.git`）；本机磁盘已满（可用空间不到 0.5 GB，不是本次运行占的），没法本地安装依赖跑一遍，所以 guards 和 lint 都没在带 git 的工作树里跑过。`tools/` 不在 `pnpm typecheck` 的范围里。

## 5. B 组怎么接

- 同一个冻结清单、同一份材料（摘要必须是 `44e1cf7a…`）、同一套提示模板、同一个判分配置和 `score.py`。
- 在 `tools/knowledge-eval/run.ts` 的 `ARMS` 里加 `b`：`prepare` 把 `<material>/<题目材料>/workspace/` 里的同一批文件导入知识库（LongMemEval 每个会话文件一份来源，文件名里带日期；MemoryAgentBench 是 `facts.md`），工作区留空；`materialSentence` 换成“材料在知识库里”的那一句。题目原文、其余说明、模型、上限都不改。
- 用 `KB_ARM=b` 跑 `run-arm.sh`，输出到新目录；结果与本报告的 `results-a-deepseek-r1/results.jsonl` 按 `itemId` 逐题配对。
- 记录方式不变：记忆保持默认，不额外开功能；基础设施失败重跑一次，仍失败记“未评”，不记 0 分。

## 6. 原始结果

在 `tools/knowledge-eval/reports/results-a-deepseek-r1/`：

- `results.jsonl`：每题一行（题目、参考答案、模型回答、对错、工具调用统计、token 和费用、证据文件是否在调用里出现过）。
- `judge-longmemeval.jsonl`：判分模型每题的原始回复。
- `summary.json`：各子集汇总。
- `transcripts.jsonl`：每题的全部模型文字和工具调用（结果只留前 400 字符；临时工作区的绝对路径换成了 `<workspace>`）。
- `usage.jsonl`、`judge-usage.jsonl`：代理记的每次请求 token（不含任何密钥）。
