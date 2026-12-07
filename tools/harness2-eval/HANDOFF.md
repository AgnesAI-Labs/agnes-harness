# #26 Harness² × AGH 交接文档（2026-12-07）

接手方从这里开始。Stage 0（A 组基线）已完成，下一步是 dev 改进 → 冻结 B → 冻结验收 → 总报告，12.12 交付。

## 1. 这件事是什么

- 评测项 #26「Harness²：底座编排自演进验证」（P1，12.12 交付）。测试团队按飞书《AGH_32项评测方案完整测试版》的「03 评测方案详表」#26 一节验收，方法要和那里一致；12-05 已在该节"测试数据"格追加过一条【12-05 调整】（验收 10 题、总上限 $40），这是现行口径。
- 做法：把 AGH 接成 Harness²（google-research/harness2，Apache-2.0）的第三个底座 `ag`。Harness² 的改进器（Propose–Probe–Compose）在 **dev 集**上读轨迹、改 AGH 读取的 8 类文件（c1..c8），为每个 role 采纳一套 harness；冻结后在**验收集**上和原版 AGH 做 A/B 配对比较。
- **不改 AGH 产品代码。** 发现的产品问题只记录、交给 owner。
- 文档：
  - 设计 v1.3（飞书）：https://agnes-ai.feishu.cn/docx/NWxLd9qBhodn11x0BIxcA80enYd —— 第 3 节各 TC 步骤、第 4 节门禁，以本文为准时两者冲突处见第 8 节"与设计不同"。
  - Stage 0 报告（飞书）：https://agnes-ai.feishu.cn/docx/AJp2dwvx9oyznbxTauGc8nLgnMf ；仓库里同内容 `tools/harness2-eval/baseline-report.md`。
  - runbook：`tools/harness2-eval/README.md`。

术语：A = 原版 AGH（harness 为空）；B = 冻结候选（dev 改进后固定的 harness）；dev 集只给改进用，验收集改进器全程看不到。

## 2. 当前状态

| 项 | 结果 |
|---|---|
| 底座 `ag` | demo、预检、桩模型端到端都通过；`harness2-check --bench wb --subset code --substrate ag` → Ready 80 tasks |
| 切分与清单 | 官方 `split_tasks.py` seed 42 → 39 dev / 41 test；验收 10 题（每 role 2 题），清单 `frozen/lists-26.json`（sha256 `d03f2528…`），切分文件 sha256 `a99e855c…` |
| A 组（WB 10 题 × 1） | 均分 **0.735**，全对 2/10，unscored 0；algo 0.46 / developer 0.63 / ops 0.70 / pm 0.92 / qa 0.96 |
| EvalPlus off 臂（留出 30 × 1） | **28/30**（HumanEval/36 输出上限、/55 答错） |
| 花费 | **$0.68**（WB 每题 $0.049，EvalPlus 每题 $0.0063），账本与代理 token 差 0% |
| 代码 | `agnesai/feat/eval-1212` 提交 `24ef06afb`：`tools/harness2-eval/`（补丁、构建、代理、驱动、Stage 0 结果汇总 `reports/`） |

清单里的 dev 题（每 role 1 题，按此顺序跑）：`bug_fix-easy-filtered_relation_queryset_arg`、`feature-medium-add_support_for_dependencies`、`bug_fix-medium-matching_absolute_paths`、`data_reporting-medium-audit_event_export`、`testing-medium-option_resolution`；某 role 这题没采纳任何改动时，从 `dev_reserve[role]` 取下一题补 1 题。role 对应关系在 `lists-26.json` 里。

## 3. 评测机（mbp）

- `ssh mbp`（已配免密）。Apple M4 / 16 GB，Docker Desktop（给容器 8 GB）。ssh 会话里如果找不到 `docker`，用它的完整路径，不要以为没装。
- 工作目录 `~/eval-26-harness2`：
  - `harness2/`：上游 `6868817` + `harness2-agh.patch`，venv 在 `harness2/.venv`，`.env` 不含密钥（见 README）。
  - `agh-src/`（AGH `bb4b55ad6`，用于跑 `budget-proxy.ts`）、`agh-out/`（linux-arm64 SEA 包）。
  - `frozen/`（清单、切分）、`runs/`（Stage 0 结果；`runs/failed-404-20261207/` 等是挪开的失败结果，不计入）。
- 模型网关只有 mbp 能访问。密钥在 `~/.config/rsi-eval/env`，只能 `set -a; . <env>; set +a` 读入，**不打印、不 cat、不写进任何文件**。
- 预算代理：`stage0.sh proxy` 起的 usage-proxy 在 `127.0.0.1:4626`，交接时仍在跑（Stage 0 上限 $5）。进入下一阶段时，按 `budget-proxy.ts` 的参数用新上限重启它；只停这个代理自己的进程。
- 机器上还有别人的东西：**不要碰** 4177 端口的 AGH、`~/.agh-develop`、`~/superagent-agh*`、其他容器（如 `tbrsi-reviewproxy`、`eval31-*`），以及 #29 正在跑的 `~/eval-29-chains`（同一台机器，开跑前看一眼内存，必要时把并发降到 1）。

## 4. 下一步（按顺序）

### 4.1 dev 改进（上限 $25）
1. **先验证改进器路由（G5，未验证）**：改进器是 OpenCode，按设计用 `OPENCODE_CONFIG` 配 `@ai-sdk/openai-compatible` provider，指向 usage-proxy（再转网关）。注意 Harness² 的 `scrub_env` 只保留 `openai`/`anthropic`/`google`/`bedrock` 前缀的环境变量，key 的变量名要落在这些前缀里。改进器模型与执行器相同：`deepseek-v4.1-flash-1017`（D3）。
2. 用 1 题、很小的上限做一次改进冒烟（入口 `harness2` = `harness2.cli.run_sweep`，设计参数 `--max-tasks 1 --workers 2`，k=1）。确认：改进器能调通、采纳的 harness 落盘、执行器在 `ag` 上用新 harness 跑通、两类 token 都能计到。外推整轮花费，超 $25 就停下报告。
3. 跑 5 道 dev 题（每 role 1 题，顺序同上）；没采纳的 role 补 1 题。
4. 记录改进器 token（OpenCode 的 `step_finish`）和执行器 token（`agh.jsonl` 的 `cost/ledger`），给 TC-26-05 用。

### 4.2 冻结 B（TC-26-01、TC-26-04）
- 规则（D6）：每个 role 取 dev 流里**最后一个**采纳的 harness；没有采纳则 B = A。
- 把 B 树复制到只读目录，记每个文件的 sha256 和 Harness² 指纹（`Install.fingerprint`），写 `frozen-manifest.json`；`validate_tree` 检查常驻上限（c1+c2+c3+c4 ≤ 24000 字节，c1 ≤ 8192）。每次验收试验前核对哈希；试验后比对容器内 home 的 c1..c8；确认 RSI 和记忆是关的。
- TC-26-04 泄露检查：同仓库题（验收与 dev 共用 `metadata.repo` 的题；`synthetic/*` 仓库按文件内容比）；说明文本字符 5-gram Jaccard/MinHash 逐对算，阈值取离群点；离线比对 `tests/`、`solution/` 路径；在冻结树和改进库里 grep 只属于验收集的任务 ID、仓库名、测试文件路径。通过：冻结树和改进库里没有验收专属标识；剔除近重复题后增益方向不变。

### 4.3 冻结验收（TC-26-02、TC-26-03，上限 $8）
- B 组：验收 10 题各 1 次（`harness2.cli.accept`，带冻结 harness，清单哈希每题核对）。
- 同一时段 A 组重跑 5 题（每 role 1 题），和 Stage 0 同题比：既看噪声（翻转题数），也是漂移检查。
- 统计：每题分差 B−A，配对 bootstrap 95% CI（AGH 仓库 `tools/rsi-eval/stats.ts:26` 的 `pairedTaskBootstrap`，10000 次）；按 role、"仓库只出现在测试集"子集、剔除近重复后的子集分别列；A 高于 B 的题逐一列出原因。
- EvalPlus 冻结臂（TC-26-03）：对每个与 A 不同的 role harness 跑留出 30 题 × 1（B = A 的 role 不跑）。回退候选（off 臂通过而 B 失败）各复跑 6 次确认，"输出上限"类失败（如 HumanEval/36）单列，不算能力回退。

### 4.4 总报告（TC-26-05 + 结论）
- 成本表：分阶段、分组、分模型；每题未缓存输入 / 缓存读 / 输出 / 费用；dev 改进总成本；每提升 1 个百分点的成本；账本与代理差异。
- 按 robin 报告格式（1 基本信息与口径 / 2 核心结论与红线汇总，含"飞书通过标准 + 状态"列 / 3–4 明细 / 5 Token 与成本 / 6 对设计的输入），在 `baseline-report.md` 基础上续写或另起 `final-report.md`。飞书发布交给 owner。

## 5. 门禁（设计 4.1 / 4.2 和各 TC）

- 主结论（deepseek，10 题 × 1）：配对增益 95% CI 下界 > 0 → 通过；均值 > 0 但 CI 含 0 → "方向为正"，写明样本小，是否扩到 20 题由 owner 定；均值 ≤ 0 → 不通过。
- 回退样本：B 比 A 差的题数 ≤ A 组 5 题重跑的翻转题数 × 2 + 1，超出的逐题说明。
- A/A：5 题 A 重跑对 Stage 0 同题的配对差 CI 必须含 0，否则说明环境不稳或漂移，A 组整体重跑后再比。
- TC-26-01：所有试验前哈希一致；没有跨试验状态；同清单复跑 3 题在噪声内。
- TC-26-03：确认后的回退题数为 0，且每个 B 的通过率 ≥ off 臂（28/30）减 1 题。
- TC-26-05：账本与代理差异 ≤ 5%；B 每题平均成本 ≤ 1.3 倍 A。
- unscored（`score` 为 None）不记 0，配对时剔除并单列；任一组 unscored > 10% 该轮作废。infra 失败（网关非 200、超时、容器起不来）单列并重跑 1 次。各基准结果不相加。
- 本轮只测 deepseek；结论写明"只在主测模型上验证"。doubao 复核、C 组（OpenCode 对照）、扩到 20 题都不做，除非 owner 同意。

## 6. 预算

总上限 **$40**；分阶段：Stage 0 $5（已用 $0.68）、dev 改进 $25、验收 $8。到上限就停下报告，不自行加钱。按实测单价重算全计划约 $5–22，最大的未知是改进会话的成本。

## 7. 已知的坑

- 代理地址 = `http://<host>:4626/run/<runId>/` + 上游 `/v1` 之后的路径；上游本身以 `/v1` 结尾，**不要再拼 `/v1`**，否则 404。
- Harness² 按 run id 复用已有 rollout：重跑同一 arm 前先把 `runs/wb/code/rollouts/wb-code-ag-<arm>__*` 和结果目录**挪开**（不要删），否则会静默复用旧的、包括失败的结果。
- 打包版 AGH 只认 profile 名 `local-dev`，别的名字报 `E_DEP_MISSING` 且不说原因。
- 打包版 `agh -p --standalone` 在 `bb4b55ad6` 上拒绝 `--append-system-prompt-file`：c1 统一写进 home 里 AGENTS.md 的第一节 `## System instructions`（WB 和 EvalPlus 冻结臂一致，不用 SDK `systemPromptAppend`）。
- Docker Desktop 内核没有 `CONFIG_NFT_FIB_INET`，Harbor allowlist 不可用；改为 agent 阶段在容器 `/etc/hosts` 屏蔽 HF / GitHub / 镜像站（比 allowlist 弱，直连 IP 拦不住，报告要写明）。
- 任务镜像原生 arm64，镜像里写死的 x64 node 跑不起来；本轮 15 题都是 Python，不受影响。SEA 是 linux-arm64。
- 默认 buildx 构建器会让 `docker build` 挂起：单独构建时加 `BUILDX_BUILDER=default`，不要改 Docker 全局设置。
- 网关会断（12-05 23:22 到 12-07 09:24 不通）：每批开跑前先探测（`stage0.sh` 已有）。
- 16 GB 内存只够 2 个任务容器并发。

## 8. 与设计 v1.3 不同的地方（以本文为准）

- **不 fork Harness²**（owner 2026-12-07 决定）：设计 2.4/D2 建议在 agnesai 下建私有 fork，现在不建。改动继续以补丁文件维护：改了 mbp 上 `harness2/` 的代码后，相对 `6868817` 重新生成 `harness2-agh.patch` 并提交。新建 GitHub 仓库属于对外操作，必须先问 owner。
- 架构用 arm64（设计写 x64）；出网用 `/etc/hosts`（设计写 allowlist）；c1 走 AGENTS.md 首节（设计写参数 / SDK）。详见 `baseline-report.md` 3.5 节。

## 9. 工作规则（必须遵守）

- 密钥、token、env 文件内容一律不打印、不提交；提交前做密钥扫描。
- 不改 AGH 产品代码；不改 Docker 全局设置；不动别人的进程、容器和目录，只停自己起的进程。
- 删除任何东西前先问 owner；失败或作废的结果一律"挪开"保留。
- Git：从 `agnesai/feat/eval-1212` 拉本地分支干活；正常走 hooks（不得绕过）；提交信息不加任何 AI 署名或 Co-Authored-By；不用 `git stash`；只推到 `agnesai` 的 `feat/eval-1212`（评测分支，不开 PR）。
- 飞书表格「05 进度详情」「07 bug 记录」是测试团队的，不改；「03」只有 owner 同意才改。
- 报告和飞书文档里不提及任何对标产品或 AI 助手的名字。
- WorkBuddy-Bench 许可：评测机和操作人都不得在欧盟境内；WB 派生文件只留在补丁里，不进 AGH 产品代码。
- 遇到权限拒绝不要绕过，报告 owner。

## 10. 交付物（12.12 前）

1. dev 改进日志与采纳 harness（含改进器和执行器 token）。
2. `frozen-manifest.json`、试验后差异清单、泄露检查（相似度表、命中清单、剔除后复算）。
3. B 10 题 + A 5 题结果、配对表、CI、回退样本表、A/A 与漂移结果。
4. EvalPlus 冻结臂转移报告。
5. 成本表与总报告（robin 格式），附 TC-26-01 ~ 05 的"飞书通过标准 + 状态"。
6. 给 owner 的产品问题清单（已知 2 条：打包版 `--append-system-prompt-file` 不可用；profile 名不对时 `E_DEP_MISSING` 不说原因）。
