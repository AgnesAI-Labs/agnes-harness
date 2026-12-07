# Baseline 评测报告（#26 Harness² × AGH，Stage 0）

> Stage 0 已完成：
> - A 组（原版 AGH）：10 道冻结验收题各跑 1 次，均分 **0.735**，全对 2/10，unscored 0。
> - EvalPlus off 臂：**28/30**。
> - 花费：**$0.68**（上限 $5）。
>
> dev 改进和 B 组冻结验收还没开始。逐题数据在 [reports/](reports/)。

## 1. 基本信息与口径

| 项 | 值 |
|---|---|
| 基准 | WorkBuddy-Bench 代码子集 `wb-bench-code-v1.0`（80 题）。官方 `split_tasks.py`，seed 42，分成 39 train / 41 test。 |
| 回归基准 | EvalPlus HumanEval+ v0.1.10 的留出 30 题（frozen-transfer 切分，seed 20261203） |
| 验收清单 | 10 题，每个 role 2 题。`lists-26.json` sha256 `d03f2528…`，切分文件 sha256 `a99e855c…`，驱动每题开跑前都核对一次。冒烟 = 清单前 2 题，计入 A 组。 |
| A 组 | 原版 AGH（harness 为空），每题跑 1 次（k=1），每题一个新容器 |
| 模型 | `deepseek-v4.1-flash-1017`，openai-completions；contextWindow 128000，maxOutputTokens 8192 |
| 价格 | 输入 0.27 / 输出 1.1 / 缓存读 0.07 美元每 1M token（#20/#21 的假定价） |
| AGH 设置 | `agh -p --standalone`，standard 预设（默认），`--permission full-access`，unattended。WB 会话时限 3540 s（任务 1800 s × 2 − 60）；EvalPlus 900 s。 |
| 版本 | Harness² `6868817` + fork 补丁（`harness2-agh.patch`）；AGH `bb4b55ad6` linux-arm64 SEA（sha256 `5e5cdca1…`）；WB `b516950b`；Harbor 0.18.0；WB 模型 YAML sha256 `79438a01…` |
| 判分 | WB 官方 verifier，取 `raw_score`（0–1）和 `all_pass`；`score` 为 None 记 unscored，不记 0。EvalPlus 用官方规则（`evalplus_grade.py`），base 和 plus 输入全过才算过。 |
| 费用上限 | Stage 0 $5，由预算代理执行：到上限后拒绝新请求 |
| 评测机 | M4 / 16 GB，Docker Desktop 8 GB；任务镜像原生 arm64；WB 和 EvalPlus 都是 2 并发 |
| 执行时间 | 2026-12-07 09:26–10:14（UTC+8） |

## 2. 核心结论与红线汇总

结论：
- **底座可用**：AGH 作为 Harness² 的第三个底座，在 WB 真实任务上 10/10 正常结束（`completed`，exit 0），全部打出分，没有 infra 失败。
- **A 组基线**：均分 0.735，全对 2/10。分 role 看，algo（0.46）和 developer（0.63）偏低，pm（0.92）和 qa（0.96）偏高。
- **噪声**：k=1、10 题，一题的分差最多让均分变 0.1。A/A 噪声要等验收阶段重跑 5 题才知道。本基线只作 B 组的配对对照，不单独下结论。
- **回归基线**：EvalPlus off 臂 28/30（93.3%）。
  - 旧 off 臂是 95.6%，但口径不同（审批逐次放行、非 full-access、价格不同），两者不能直接比。
  - 差 1 题约等于 3.3 个百分点，在噪声范围内。
- **成本**：WB 每题平均 $0.049，HumanEval+ 每题 $0.0063。按实测重算全计划约 $5–22（见第 5 节），低于设计估算的 $8–40。

| 用例 / 检查项 | 飞书通过标准 | Stage 0 状态 |
|---|---|---|
| 底座适配 + demo | AGH 接成第三个底座，先跑通不需要模型的 demo | **通过**：Harness² demo `--substrate ag` 跑通；桩模型下 WB 1 题、EvalPlus 1 题端到端跑通 |
| 开发 / 验收隔离 | 用官方 split_tasks 固定种子分开发 / 验收，清单冻结 | **通过**：seed 42，39 / 41；sha256 已记，每题开跑前核对 |
| Stage 0 门禁 | 冒烟外推不超 $5；unscored ≤ 10% | **通过**：冒烟 2 题花 $0.060，外推整个 Stage 0 约 $0.5；unscored 0/10 |
| TC-26-01 冻结快照 | 验收期间不允许改提示词和技能，跑批可复现 | 未执行（待 B 组）。A 组这边：清单哈希每题核对都一致，base harness 为空 |
| TC-26-02 未见题提升 | 只在开发集改进，验收集通过率上升 | 未执行（待 B 组）。A 组对照已就绪：均分 0.735，全对 2/10 |
| TC-26-03 旧能力回退 | 早期已通过的题再跑，不掉 | 基线已出：off 臂 28/30。B 组冻结臂未执行（待 B 组） |
| TC-26-04 近似重复 | dev / 验收题目之间无泄漏 | 未执行（dev 改进之后做） |
| TC-26-05 投入产出 | 记录开发投入与收益 | A 组成本已出：$0.049/题。账本与代理的 token 完全一致（差 0%，门槛 ≤ 5%）。B 组和改进成本未执行 |
| 出网隔离 | 执行器拿不到 HF / GitHub 上的题解 | **通过（替代方案，见 3.5）**：5 个答案域名都不可达，WB 任务代理可达 |
| 判分污染 | `.agh/` 不进入 agent.patch | **通过** |

红线：
- 无密钥外泄：密钥只从 env 文件读入环境变量，按名字传给容器；提交的数据做过密钥扫描。
- 没有改 Docker 全局设置。
- 没有动他人的进程和容器。

## 3. 明细

### 3.1 A 组逐题（WB，原版 AGH，k=1）

| # | 题目 | role | 难度 | raw_score | 全对 | 单题耗时 s | AGH 会话 s | 模型调用 | 费用 $ |
|---|---|---|---|---|---|---|---|---|---|
| 1 | model_evaluation-hard-ranking_metrics | algo | hard | 0.3846 | 否 | 106.5 | 85 | 13 | 0.0284 |
| 2 | bug_fix-easy-a_crash_in_local | developer | easy | 0.3333 | 否 | 140.5 | 113 | 15 | 0.0317 |
| 3 | product_policy-medium-refund_policy | pm | medium | 0.8462 | 否 | 137.0 | 88 | 9 | 0.0150 |
| 4 | feature-easy-add_python_dotenv_disabled | ops | easy | 0.5000 | 否 | 328.9 | 182 | 21 | 0.0578 |
| 5 | model_evaluation-hard-multiclass_report | algo | hard | 0.5385 | 否 | 190.6 | 149 | 12 | 0.0246 |
| 6 | feature-medium-humanize_metric_for_converting | developer | medium | 0.9231 | 否 | 352.3 | 252 | 22 | 0.0510 |
| 7 | tool_behavior-hard-testing_and_automation | qa | hard | 1.0000 | 是 | 744.4 | 426 | 33 | 0.1263 |
| 8 | product_analytics-hard-ab_test_analysis | pm | hard | 1.0000 | 是 | 148.1 | 102 | 13 | 0.0203 |
| 9 | testing-medium-format_errors | qa | medium | 0.9286 | 否 | 219.6 | 174 | 14 | 0.0387 |
| 10 | feature-easy-dictofitems_type_for_configura | ops | easy | 0.9000 | 否 | 425.7 | 283 | 30 | 0.0986 |
| | **合计 / 均值** | | | **0.7354** | **2/10** | 均 279，中位 205 | 均 185 | 182 | **0.4924** |

- “单题耗时”包含容器构建、安装和 verifier；“AGH 会话”只算 `agh -p` 本身的时长。
- 10 题全部 `completed`、exit 0：没有超时，没有 infra 失败，没有 unscored。

### 3.2 分 role

| role | 题数 | 均分 | 全对 | 均费用 $ | 均耗时 s |
|---|---|---|---|---|---|
| algo | 2 | 0.4616 | 0 | 0.0265 | 149 |
| developer | 2 | 0.6282 | 0 | 0.0414 | 246 |
| ops | 2 | 0.7000 | 0 | 0.0782 | 377 |
| pm | 2 | 0.9231 | 1 | 0.0177 | 143 |
| qa | 2 | 0.9643 | 1 | 0.0825 | 482 |

每个 role 只有 2 题，分 role 均分只能看方向。

### 3.3 EvalPlus off 臂（留出 30 题 × 1，统一口径）

- **总体**：通过 28/30（93.3%）。单题平均 71 s（中位 64 s，最长 129 s），2 并发共约 19 分钟。
- **ep-humaneval-036（HumanEval/36）FAIL，结果为 `error`**：
  - 错误码 `OUTPUT_LIMIT`。2 次调用，输出 8244 token，其中推理 8193，碰到了 maxOutputTokens 8192 的上限。
  - 会话在写代码之前就结束了，solution.py 没改（0/156）。
  - 归类：**输出上限类失败**（模型侧），不是 infra。网关正常返回 200，容器正常。
- **ep-humaneval-055（HumanEval/55）FAIL，结果为 `completed`**：
  - 8 次调用，交付了代码，但 plus 输入的第 7 个报 TypeError（7/50）。
  - 归类：**答案错误**。
- **与旧 off 臂（95.6%，86/90）的比较**：
  - 旧口径：审批由 SDK 逐次放行（非 full-access），价格 0.28/0.42/0.028。
  - 本次口径：统一口径（full-access、unattended、128000 / 8192、900 s）。
  - 口径不同，旧结果只作参考。本次少 1 题约等于 3.3 个百分点，在 k=1 的噪声范围内。
- **TC-26-03 的基线**：以本次 28/30 为准。按设计，B 组冻结臂需要不低于 27/30，且确认后的回退题数为 0。

### 3.4 缺口 G1–G13

| 缺口 | 状态 | 做法 / 说明 |
|---|---|---|
| G1 底座 | 已关 | 新增 `ag` 底座、`agh_home` 安装方式和 AGH 表面文本；CLI、预检、demo 都接受 `ag` |
| G2 组件映射 | 已关 | c1 → AGENTS.md 首节（偏差 3）；c2–c4 → AGENTS.md 各节（上限 24000）；c5 关闭；c6 → `skills/`；c7 → `~/harness_scripts`，并在 AGENTS.md 里加索引；c8 → `plugins/` |
| G3 模型路由 | 已关 | 网关模式：模型 YAML 写 `backend_url_env` / `backend_key_env`；预检跳过 gcloud ADC |
| G4 协议 | 已关 | deepseek 走 chat/completions，WB 代理原样支持 |
| G5 改进器路由 | 未做 | 不在 Stage 0 范围。dev 改进前要验证 OpenCode 自定义 provider 能接网关 |
| G6 出网 | 已关（替代方案） | Docker Desktop 上 Harbor allowlist 不可用（偏差 2），改为在 agent 阶段用 `/etc/hosts` 屏蔽 |
| G7 判分污染 | 已关 | 安装时把 `.agh/` 写进 `.git/info/exclude` |
| G8 冻结验收 | 已关 | `harness2.cli.accept`：核对清单 sha256；可选冻结 harness，指纹每题核对；输出 `results.jsonl` 和 `base_judged.json` |
| G9 基线 | 已关 | 即本报告 |
| G10 回归口径 | 已关 | 按统一口径重跑 off 臂：28/30 |
| G11 吞吐 | 已测 | 2 并发下 WB 10 题约 26 分钟（冒烟串行 4 分钟，其余 8 题 22 分钟）。单题均 279 s，最长 744 s。设计按每次 10–15 分钟估，实测更快 |
| G12 任务自带 AGENTS.md | 本轮不触发 | 本轮 15 题（验收 10 + dev 5）都没有自带 AGENTS.md / CLAUDE.md；`repo_understanding-hard-interface_http_flow` 不在本轮清单 |
| G13 成本 | 已关 | 实测单价见第 5 节 |

### 3.5 与设计 v1.3 的偏差

1. **架构**：
   - 设计按 x64 写。M4 上任务镜像原生是 arm64，镜像里写死的 x64 node 跑不起来（rosetta 报错）。
   - 选中的 15 题都是 Python，不受影响。SEA 改为 linux-arm64。
2. **出网白名单**：
   - Harbor 的 allowlist 需要 Docker 内核支持 nftables `fib inet`。Docker Desktop 内核没开（`CONFIG_NFT_FIB_INET is not set`），Harbor 直接拒绝任务。
   - 改为：agent 阶段由 root 在 `/etc/hosts` 把 HF、GitHub 和镜像站解析到 0.0.0.0，结束后恢复。agent 以非 root 用户运行，改不了这个文件。pypi 仍然可用。
   - 这比 allowlist 弱：直连 IP 或没列出的镜像站拦不住。
3. **c1**：
   - AGH `bb4b55ad6` 打包版的 `-p --standalone` 拒绝 `--append-system-prompt-file`。CLI 回读会话 system prompt 失败，报“daemon did not apply the appended system prompt”，然后不发提示。
   - c1 改为 AGENTS.md 的首节 `## System instructions`。A 组 c1 为空，不受影响。
4. **profile 名**：打包版只认 `local-dev`。用其他名字一律报 `E_DEP_MISSING`，报错里没有原因。
5. **WB 补丁**：AGH 适配和 WB 运行时补丁改的是同一段代码，所以拆成独立补丁 `workbuddy-bench-agh.diff`。顺带修了 macOS bash 3 没有 `mapfile` 的问题。
6. **代理路径**：
   - `stage0.sh` 第一版把 `/v1` 拼了两次（上游地址本身已经以 `/v1` 结尾），首次冒烟有 2 次请求 404。已修。
   - 失败的 rollout 已挪走、没删，不计入结果。
   - 之后的一次重跑静默复用了失败的 rollout（Harness² 按 run id 复用已有 rollout），也已挪走。
   - runbook 已补充：重跑前先把 `rollouts/wb-code-ag-<arm>__*` 挪开。

## 4. 时间线（UTC+8）

| 时间 | 事件 |
|---|---|
| 12-05 白天 | fork 改动；Harness² demo（`--substrate ag`）通过；WB 数据下载并校验、切分复现、清单冻结；构建 arm64 SEA |
| 12-05 21:2x | `harness2-setup wb --substrate ag` 完成。预检报 WB 补丁冲突，拆成独立补丁后 Ready |
| 21:29–21:42 | WB demo 依次碰到四个问题：Harbor 拒绝 allowlist（偏差 2）、compose 构建器设置、`E_DEP_MISSING`（偏差 4）、c1 参数被拒（偏差 3） |
| 约 21:45–23:20 | 评测机断网约 1.5 小时。桩模型的收尾条件写错，demo 空转，恢复后停掉 |
| 23:22–23:25 | 桩模型下 WB demo 和 EvalPlus 驱动 demo 都端到端通过；判分正对照 952/952 |
| 12-05 23:22 – 12-06 00:13 | 模型网关 TCP 不通（评测机和本机都不通），暂停 |
| 12-07 09:24 | 网关恢复。首次冒烟 404（偏差 6），修代理路径；失败的 rollout 和一次复用缓存的重跑结果都挪走 |
| 09:26–09:31 | 冒烟：验收清单前 2 题，花 $0.060，外推远低于 $5，继续 |
| 09:32–09:54 | A 组其余 8 题，2 并发 |
| 09:54–10:14 | EvalPlus off 臂 30 题，2 并发，28/30 |

## 5. Token 与成本

价格按假定价：输入 0.27 / 输出 1.1 / 缓存读 0.07，单位美元每 1M token。

| 运行 | 请求 | 未缓存输入 | 缓存读 | 输出（含推理） | 推理 | 费用 $ |
|---|---|---|---|---|---|---|
| s0-A-deepseek（WB 10 题） | 184（182 次 200，2 次 404） | 350,447 | 4,029,184 | 105,201 | 54,050 | 0.4924 |
| s0-off-deepseek（EvalPlus 30 题） | 142 | 186,697 | 1,086,080 | 57,786 | 26,094 | 0.1900 |
| 探测（probe / probe2） | 3 | 31 | 0 | 5 | — | 0.0000 |
| **合计** | | | | | | **0.6824** |

- **账本与代理核对**：AGH `cost/ledger` 的汇总和 usage-proxy 日志的 token 完全一致（WB 182 次、EvalPlus 142 次，各项差 0）。门槛是 ≤ 5%。
- **实测单价**：
  - WB 每题 $0.049（范围 $0.015–0.126），每题平均 18 次调用；输入里缓存读占 92%。
  - HumanEval+ 每题 $0.0063。
- **全计划重算**（v1.3 第 4.4 节，按实测单价）：

| 阶段 | 规模 | 设计估算 | 按实测重算 |
|---|---|---|---|
| Stage 0 | A 10 题 + EvalPlus 30 题 | $1.5–4 | **$0.68（实际）** |
| dev 改进 | 20–40 次 WB 执行 + 20–40 次改进会话 | $4–25 | WB 执行 $1–2（按最贵题 $0.13 算，上限 $5）；改进会话未实测，按 $0.10–0.30 / 次估，$2–12；合计 $3–17 |
| 冻结验收 | B 10 题 + A 5 题 | $1.5–5 | $0.7–1.0（B 按不超过 A 的 1.3 倍估） |
| EvalPlus 冻结臂 | 最多 5 × 30 | $0–3 | $0–1 |
| 余量（约 10%） | — | $1–4 | $0.5–2 |
| **合计** | | **$8–40** | **约 $5–22** |

剩下最大的不确定项是改进会话的成本：改进器跑在宿主机上，G5 还没验证。各阶段上限（dev $25、验收 $8）可以保持不变。

## 6. 对设计的输入

- **低分题**：algo 两题（ranking_metrics 0.38、multiclass_report 0.54）、developer 的 a_crash_in_local（0.33）、ops 的 add_python_dotenv_disabled（0.50）提升空间最大，改进的效果主要看这几题。
- **长耗时题**：
  - qa 的 testing_and_automation：744 s、33 次调用、$0.126，占 A 组费用的 26%。
  - ops 的 dictofitems：426 s、30 次调用，占 A 组费用的 20%。
  - “B 组每题成本不超过 A 的 1.3 倍”这道门槛主要由这两题决定，按题对比比按总额对比更容易看出问题。
- **噪声**：k=1、10 题，一题最多让均分变 0.1。验收阶段 A 组重跑 5 题时，先看翻转了几题，再判断 B−A 的方向。
- **EvalPlus 输出上限**：HumanEval/36 的推理用完了 8192 输出上限，没交付代码。B 组冻结臂如果在这题失败，要按“输出上限类”单列，不算能力回退。
- **出网**：Docker Desktop 上 Harbor allowlist 不可用。二选一：
  - 接受 `/etc/hosts` 方案，并把“直连 IP 可以绕过”写进口径；
  - 或者把 WB 放到内核有 `CONFIG_NFT_FIB_INET` 的 Linux 宿主机上跑。
- **产品问题 1（c1）**：
  - 打包版 `-p` 的 `--append-system-prompt-file` 在 `bb4b55ad6` 上不可用（回读校验失败），建议提 issue。
  - 本项的 c1 统一放在 AGENTS.md 首节。TC-26-03 的 EvalPlus 冻结臂也用同样做法，不再依赖 SDK `systemPromptAppend`，两边一致。
- **产品问题 2（报错）**：profile 名不对时，`E_DEP_MISSING` 只报“required backend is unavailable”，看不出原因，排查成本高。
- **架构**：arm64 宿主只能跑纯 Python 任务。以后扩题如果选到 Node 仓库，需要 x64 宿主或者改镜像。
- **流程**：
  - 开跑前先探测网关（`stage0.sh` 已加）。
  - 代理路径不要重复 `/v1`。
  - Harness² 按 run id 复用 rollout，重跑前要先挪走旧 rollout，否则会静默复用失败的结果。
