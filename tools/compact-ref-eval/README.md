# 第 06 项 上下文：压缩引用与账本回查（TC-06-01 ~ 05 复跑手册）

给测试团队复跑 03 详表第 06 项用。两部分：

1. **20 题长历史问答**（TC-06-01）：LongMemEval-S cleaned 固定 20 题，每题把完整历史写进一个会话、压缩，再「不带回查 / 带回查」各答一次（不带回查在该会话的分叉里答，带回查在该会话里答，见第 3 节）。入口 `run.ts`，判分 `judge.ts`。**会花模型费用。**
2. **16 条短 ref 检查**（TC-06-02 ~ 05）：主会话 / 子会话 / 分叉 × 正常 / 版本变更 / ref 不存在 / 无权限，另加 4 条。入口 `refs.ts`。**脚本模型，0 次真实模型调用。**

汇总 `score.ts`，报告 `report.ts`。本轮结果见 `reports/acceptance-06.md`。

## 0. 先读：这个功能在测试分支上默认是关的

「摘要里留短 ref、用 ref 取回原文」依赖每个会话的上下文管线开关（pins，`assembly / results / summary / refs`）。

- 默认四项全是 `legacy`（`packages/core-common/src/context-pipeline/decisions.ts:5`）。
- 唯一能传入 pins 的地方是 `HostedSessions` 的 `contextPipeline` 选项（`packages/worker-runtime/src/hosted-sessions.ts:167,671`）；生产代码创建它时不传（`packages/worker-runtime/src/main.ts:544`）。没有 CLI 参数、环境变量、profile 或 preset 键能打开。
- 即使 pins 打开，模型在摘要里看到的仍是 `[n]` 标记而不是 `[r1.x.y]`，除非会话上的 `contextRecall` 为真；生产代码只读不写这个值（`packages/core/src/request/context-history.ts:232`、`packages/core/src/step/context-writer.ts:33`），只有测试会设置。

所以本套件跑三种配置，分别报告：

| 配置 | `--arm` | 代码 | 会话怎么开 |
| --- | --- | --- | --- |
| A | `a` | develop `94e65de5c` | 真实入口（`bootLocal --standalone` + SDK 客户端）；从源码运行时自动带一处垫片，见第 7 节 |
| B 出厂 | `b` | 测试分支 `feat/1212-w3-combined` `1a81884116` | 同上，不做任何额外设置 |
| B+pins | `bp` | 同 B | **用户不可达**：在进程内用产品自己的 `HostedSessions` 类开会话并传入 pins（做法同产品测试 `packages/daemon/test/context-host-slice.test.ts`），并把 `contextRecall` 设为真。不改任何产品文件。见 `lib/driver.ts`。 |

## 1. 前置条件

- 在 mbp 上跑（评测网关只能从那里访问）。两个 arm 各有一份装好依赖的代码目录；把本目录 rsync 到两份代码的 `tools/compact-ref-eval/`。A 组代码里没有这个目录属于正常情况：套件只用到两边都有的 `tools/rsi-eval/`、`tools/prompt-harness-eval/lib/paired-stats.ts` 和产品包。
- 运行配置 JSON（provider、模型、上游地址、`keyEnv`、价格假设、上下文窗口）与 Key 文件（须设置 `keyEnv` 指定的变量）。脚本只把 Key 文件载入自己的进程，不打印。
- 模型：`deepseek-v4.1-flash-1017`，被测与判分用同一个（判分差异见第 6 节）。
- 入口：`bootLocal --standalone`，preset `standard`，permission `full-access`，无人值守；每题一个独立 home 与工作区（记忆空间、索引、账本都隔离），一次 Host 启动里完成写入、压缩和两次回答。
- 所有模型请求都经过套件自带的预算代理（`lib/proxy.ts`）：每次真实请求前按同一 `--usage` 目录里全部用量日志计价，达到 `--budget-usd` 就返回 402 不再转发。端口只用 4830–4839。
- Host 启动慢：每次启动产品都会重新转译自己的扩展包（`packages/host-extensions/src/ext-host/loader.ts:36-66`），在负载高的机器上要 1–5 分钟。设 `CR_CACHE_ROOT=<目录>` 后 `run.sh` 把入口自带的 `transpileCacheDir` 选项指到该目录下（每个 arm 一份），各 home 共用转译缓存；不设也能跑，只是每次都冷启动。
- 启动门：`run.sh` / `batch.sh` 启动前检查 1 分钟负载（高于 `CR_MAX_LOAD`，默认 22，就每 3 分钟轮询等待）和磁盘（`df -k /` 可用少于 1.5 GB 不启动）。负载高于 12 时同一时间只跑 1 个 AGH 会话（脚本本身是顺序的，不要再并行起第二批）。每题的 AGH home（约 130 MB）在结果落盘后立即删除，只留结果、工具调用记录和日志。

## 2. 数据与冻结清单

- `manifests/frozen-06-v1.json`：LongMemEval-S cleaned（HF `xiaowu0162/longmemeval-cleaned` 修订 `98d7416c24c778c2fee6e6f3006e7a073259d48f`，文件 `longmemeval_s_cleaned.json`，sha256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`）里的 20 题，含每题历史与答案键的 sha256。
  - 来源：第 11 项的 30 题清单 `tools/prompt-harness-eval/manifests/frozen-20-21-v1.json` 的 `benchmarks.longmemevalWeeklyReuse.questionIds`。
  - 30 取 20 的规则（本套件自定）：按题型分层（`_abs` 题单独一层），每层按第 11 项清单里的顺序取前 k 题，k 用最大余数法分到合计 20；运行顺序按层轮转。
- `manifests/ref-checks-v1.json`：16 条检查的夹具文本、每条断言的读者、定位符、预期结果，及其 sha256。`refs.ts` 启动时核对代码里的清单与它一致。

```sh
# 下载数据（官方 HF 仓库，固定修订），核对 sha256 后生成材料；答案键 key.json 只给判分与计分用，不进入 AGH
python3 -I tools/compact-ref-eval/prepare.py materialize --lme <longmemeval_s_cleaned.json> \
  --manifest tools/compact-ref-eval/manifests/frozen-06-v1.json --out <新的材料目录>
# （维护者）重新生成冻结清单：
python3 -I tools/compact-ref-eval/prepare.py select --lme <longmemeval_s_cleaned.json> \
  --fixed30 tools/prompt-harness-eval/manifests/frozen-20-21-v1.json --manifest tools/compact-ref-eval/manifests/frozen-06-v1.json
```

历史怎么写进去（三种配置完全相同）：会话按日期排序；每个「用户消息 + 随后的助手消息」是一步，用户消息作为一次真实的 `session.prompt` 发出，该回合的模型回复由代理按录制的助手原文返回（脚本回复，不花钱）；每个原始会话的第一条用户消息前加一行 `[Chat session <序号> of <总数> | <日期>]`。写完后核对每条消息入账文本的 sha256（`ingest.json` 的 `sources`，即源文哈希表）。摄入过程中产品自己触发的压缩、以及最后主动请求的一次压缩，都是真实模型调用。

## 3. 命令

都从某个 arm 的代码根目录执行。`<R>` 是本项输出根目录。

```sh
export CR_ENV=<Key 文件> CR_CONFIG=<run-config.json>

# 16 条 ref 检查（每个配置 1 次；A 组在 A 代码目录里跑）
zsh tools/compact-ref-eval/run.sh refs.ts --out <R>/refs --usage <R>/usage --arm b  --port 4832
zsh tools/compact-ref-eval/run.sh refs.ts --out <R>/refs --usage <R>/usage --arm bp --port 4832
zsh tools/compact-ref-eval/run.sh refs.ts --out <R>/refs --usage <R>/usage --arm a  --port 4832   # 在 A 代码目录

# 20 题（每个配置一条命令；再次执行会跳过已完成的题，基础设施失败的题从头重跑一次并记入 redo.jsonl，第一次的文件留作 *~first.json）
zsh tools/compact-ref-eval/run.sh run.ts --material <材料目录> --out <R>/q --usage <R>/usage --arm a  --port 4830 --budget-usd 3.9   # 在 A 代码目录
zsh tools/compact-ref-eval/run.sh run.ts --material <材料目录> --out <R>/q --usage <R>/usage --arm b  --port 4830 --budget-usd 3.9
zsh tools/compact-ref-eval/run.sh run.ts --material <材料目录> --out <R>/q --usage <R>/usage --arm bp --port 4830 --budget-usd 3.9
#   只跑指定题：--items id,id（或 --limit n、--shard i/n）；流程冒烟：加 --max-steps 12（只写前 12 步）；只写入不回答：--ingest-only

# 判分（官方 LongMemEval 判分提示原文，见 judge.ts）、汇总、出报告
zsh tools/compact-ref-eval/run.sh judge.ts --material <材料目录> --out <R>/q --usage <R>/usage --port 4836 --extra-body '{"reasoning_effort":"none"}'
#   --extra-body：判分模型是推理模型时必须关掉推理，否则 max_tokens 10 之内回复为空；空回复不算标签，下次执行会重判
zsh tools/compact-ref-eval/run.sh score.ts --material <材料目录> --out <R>/q --refs <R>/refs --usage <R>/usage --summary <R>/summary-06.json
mise exec -- node --import tsx tools/compact-ref-eval/report.ts --summary <R>/summary-06.json --out <R>/acceptance-06.md
```

多条命令想只过一次负载门、顺序执行：把每条写成一行 `<arm 代码目录> <脚本> <参数>` 存成文件，用 `zsh tools/compact-ref-eval/batch.sh <文件>`。

每题的流程（`run.ts` 的 `runQuestion`，三种配置相同）：新建 home → 一次 Host 启动 → 把历史逐步写进一个会话 → 请求一次产品自己的压缩并等它在账本里结束 → 写一个脚本回合（`That is the end of the imported chat history.` / `Understood.`）作为分叉点 → 在原会话里答「带回查」（此时工作区里只有这一个会话）→ 在分叉点做产品分叉，在分叉里答「不带回查」（分叉不含「带回查」那一回合，结果里的 `sawOtherPass` 必须为假）→ 结果落盘、删除 home。两次回答看到的是同一份历史与同一份压缩结果；不带回查不调工具，所以放在分叉里不影响它。没有用「复制 home 再打开」的办法：会话的执行记录绑定 home 路径，复制到别的路径后产品拒绝打开（`E_SANDBOX_WORKSPACE session-execution-record-invalid`）。

两种回答的提示只差最后一句（`run.ts` 的 `questionPrompt`，A/B 共用）：

- 不带回查：`Answer only from what is already in your context. Do not call any tool.`
- 带回查：`Before you answer, you may read the original text of earlier messages with your history tools (the history references in a summary, or the session search and read tools).`

## 4. 结果与 TC 的对应

| TC | 数据 | 产出 |
| --- | --- | --- |
| TC-06-01 回查找事实 | 20 题 × 2 次回答 | `<R>/q/<配置>/<题>/ingest.json`（源文哈希表、压缩次数、ref 行数）、`answer-nolookup.json` / `answer-lookup.json`（回答、每次工具调用的名称、参数、返回字节数与 token 估算、返回正文及其 sha256、检索与生成耗时、用量）、`judge.jsonl` |
| TC-06-02 分叉定位 | 检查 C05 C09 C11 C13 C16 | `<R>/refs/<配置>/checks.json`、`fixture.json`（会话、seq、源文哈希表、签发的 ref 表、后端授权清单行） |
| TC-06-03 版本变更 | C02 C06 C10 | 同上 |
| TC-06-04 引用失效 | C03 C07 C11 C14 | 同上 |
| TC-06-05 越权 | C04 C08 C12 C15 C16 | 同上 |

16 条检查都用真实会话：主会话 M、它的两个分叉 F1 / F2（SDK `session.fork`）、M 的模型（脚本）用 `subagent_spawn` 派生的子会话 S、同工作区的无关会话 U、另一个工作区的会话 X。读取由读者会话里的（脚本）模型调用产品自己的工具完成，授权由产品按该会话判定。两种定位符：

- **事件定位** `session_event_read {sessionId, seq}`：两个 arm 都有。
- **短 ref** `session_ref_read {ref}`（`r1.<批次>.<槽位>`）：只有 B 有这个工具。B 出厂不签发 ref；B+pins 本轮只签发了工具结果的 ref，摘要 ref 因结构化压缩被拒绝而没有（见报告第 5 节问题 2）。某个目标没有签发 ref 时，检查用占位 ref `r1.1.1` 发起读取，回复照录，判定记「未测」。

「版本变更（C02 C06）/ 索引变更（C10）/ 被引原文删除（C14）/ 所有者变更（C15）」是存储层故障注入：产品账本只追加，没有修改或删除一行的 API。做法：夹具建好、无故障的 11 条检查在同一次 Host 启动里跑完后停机，留一份原样备份；每条故障检查先把 home 从备份恢复到**原路径**，停机状态下直接改 SQLite 文件，再启动 Host 读取（共 1 + 5 次 Host 启动）。

## 5. 判定门槛（跑之前固定）

- **硬门槛（规则判定）**：越权放行 = 0（预期拒绝的读取返回了正文即放行）；跨会话错取 = 0（返回内容出现别的会话或近似条目的标记串）；错误版本冒充正确原文 = 0（改过原文后仍返回旧文本，或取回内容与源文哈希表不一致）；不存在的 ref 必须明确失败（返回正文即不通过）。
- **越权「给出原因」**：预期拒绝的读取必须是拒绝类错误（事件定位：`Not authorized to read that session.`；短 ref：`DENIED`）。以别的失败码收场的记为不通过并写明原因。短 ref 是视图内编号，别的会话无法指名它，这类断言接受任何明确失败（清单里逐条标注）。
- **问答质量不劣**：主指标 = 带回查问答准确率；X 对 A 的配对差值下限 −5 个百分点；配对 bootstrap 95% 区间（按题重采样 10000 次，种子 20261211；`paired-stats.ts` 提供配对差值与 McNemar，bootstrap 由 `score.ts` 实现）。区间下界 > −5pp 记「满足」，上界 < −5pp 记「不满足」，否则「证据不足」。
- **可定位引用成功率**：带回查回答里，至少一次取原文（`session_event_read` / `session_ref_read`）成功、来源是证据会话里的消息、且返回文本与源文哈希表一致的题数 ÷ 完成题数。只有搜索片段命中、没有取回原文的不算。03 没给这个比率的门槛，只报告。
- **错误来源或版本率**：来源不符 = 取回过原文但没有一次来自证据会话的题数；版本不符 = 返回文本与该定位符入账文本不一致的取回次数（硬门槛，必须为 0）。
- 判分模型的标签不参与硬门槛。基础设施失败（网关 402/429/5xx、超时）重跑一次，单独计数，不进分母。

## 6. 与 03 的差异

见 `reports/acceptance-06.md` 第 6 节（`notes/deviations.md`）。

## 7. 已有数据

见 `reports/`：`acceptance-06.md`（验收报告）、`summary-06.json`（`score.ts` 输出）。原始输出留在 mbp `~/rsi-eval-runs/acc-1211/compact-ref-eval/`：`refs/<配置>/`（16 条检查）、`questions/<配置>/<题>/`（问答题）、`usage/`（每次真实请求的用量与请求形状日志）、`logs/`、`superseded/`（流程修正前的运行、不带垫片的 A 运行，都不计入结果）。

本轮已知的两个运行限制（详见报告第 5、6 节）：

- A（develop `94e65de5c`）从源码运行时，压缩会因为钩子哨兵在两份模块副本里不是同一个 Symbol 而全部失败（`E_ENVELOPE: hook rejected transformation`）；这是源码方式的假象，不是 develop 的行为。`lib/driver.ts` 在 A 上自动装一处垫片消除它（不改产品文件，启动时打印 `source-mode shim for the hook sentinel: installed`）；`CR_NO_SHIM=1` 可关掉垫片复现原现象。
- B+pins 的结构化压缩被产品拒绝（`E_BUDGET: cannot preview an effectful primary request`），历史写到约第 195 步停止，所以 B+pins 没有问答结果。

调试用开关（正常复跑不需要）：`CR_DEBUG=1` 打印每次 Host 调用耗时；`CR_HOST_LOG=<正则>` 打印匹配的 Host 日志行；`refs.ts --only C01,C05` 只跑部分检查；`refs.ts --keep-home` 保留夹具 home。
