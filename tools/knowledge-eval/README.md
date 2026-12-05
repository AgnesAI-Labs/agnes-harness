# #24 知识库评测（答题层基线 + 20 组知识链，TC-24-01 ~ 05 复跑手册）

给测试团队复跑 #24 基线（arm A = develop bb4b55ad6，无知识库）或修复分支（arm B）用。基线报告：飞书《Baseline评测报告_#24_知识库》。

**会花模型费用**：每道题是一次完整的无人值守 agent 回合，走真实模型。

两部分：

1. **答题层基线（A/B 共用）**：LongMemEval 30 题 + MemoryAgentBench 冲突消解 28 题。入口 `run-arm.sh`。
2. **20 组知识链**（TC-24-01..05，v2 为主结果）：入口 `run-chains.sh`。

SciFact 证据检索基线复用 #23（`tools/retrieval-eval/`），这里不重复跑。

## 1. 前置条件

- 运行在 mbp（评测网关只能从那里访问）。把代码 rsync 到 `~/rsi-eval-runs/<新目录>/code`（不带 `node_modules`），在那里装依赖并编译原生模块（见仓库 AGENTS.md）。
- Key 文件 `~/.config/rsi-eval/env`，须设置运行配置 `run-config.deepseek.json` 里 `keyEnv` 指定的变量。脚本只把它载入自己的进程，不打印。
- 本机需要 `uv`（生成材料时读 parquet）与 Python 3。
- 模型：主测 `deepseek-v4.1-flash-1017`；LongMemEval 与知识链争议题的判分模型见 `judge-config.json`。价格假设在运行配置里。
- 入口：`bootLocal --standalone` 内嵌 Host，preset `standard`、permission `full-access`、unattended，每题新 home 和新工作区，记忆保持默认（关）。

## 2. 答题层基线（LongMemEval + MemoryAgentBench）

```sh
# 1) 本地：下载并核对数据（来源、修订、sha256 见冻结清单），生成材料
uv run --no-project --with pyarrow python -I tools/knowledge-eval/prepare.py materialize \
  --lme <longmemeval_s_cleaned.json> --mab <Conflict_Resolution-00000-of-00001.parquet> \
  --manifest tools/knowledge-eval/manifests/frozen-24-v1.json --out <新的材料目录>
#    material.sha256 必须是 44e1cf7a369bb28cf1bbe7bcaa0287ede6bbfa5af9df6e45d58f5e0cbbdeccf1（B 组必须得到同一值）
# 2) mbp：分 3 片跑，跑完自动判分、汇总；同一命令再跑会跳过已完成的题，基础设施失败的题重跑一次
KB_ENV=~/.config/rsi-eval/env KB_MATERIAL=<材料目录> KB_OUT=<输出目录> KB_SHARDS=3 KB_ARM=a KB_BUDGET=10 \
  zsh tools/knowledge-eval/run-arm.sh
```

判分：LongMemEval 用官方判分提示（`judge.ts`，原文照抄），MemoryAgentBench 用官方 substring exact match（`score.py`）。

## 3. 20 组知识链（v2）

```sh
# 1) 从代码根目录：核对冻结清单并生成材料（确定性）
python3 -I tools/knowledge-eval/chains.py --set v2 materialize --out <新的空材料目录>
#    必须输出 84 items，material digest eaed7021cb25140d258f359616957c24114d9da80ab1ea232887f22a5fa3b676
#    （--set v1 生成已废弃的 r1 材料，仅作记录）
# 2) mbp：分 3 片跑，跑完自动 check（规则 + 判分模型）；再跑会跳过已完成题
KB_ENV=~/.config/rsi-eval/env KB_MATERIAL=<材料目录> KB_OUT=<输出目录> KB_SHARDS=3 KB_ARM=a KB_BUDGET=3 KB_PORT=4644 \
  zsh tools/knowledge-eval/run-chains.sh            # 冒烟可加 --items chain:c01:s1,chain:c01:s2
# 只重新判分：
python3 -I tools/knowledge-eval/check.py --material <材料目录> --out <输出目录> \
  --judge-config tools/knowledge-eval/judge-config.json --prices tools/knowledge-eval/run-config.deepseek.json
```

## 4. 结果与 TC 的对应

链路定义在 `chains-v2/c01..c20.json`（每条带 `scenario` 与 `tc` 字段），`check.py` 的 `tc_of()` 按下表把每道题归到 TC，结果写进 `chains-summary.json` 的 `byTc`：

| TC | 题目来源 | 链路 |
| --- | --- | --- |
| TC-24-01 定位原文 | 引用失效场景的当前题（引用定位正确率 `citationAccuracy` 另在全部题上统计） | c14–c16（invalid-citation） |
| TC-24-02 来源被更正 | 更正与历史场景的当前题 | c01–c04（corrected）、c17–c20 |
| TC-24-03 两来源冲突 | 冲突场景的当前题 | c05–c07（conflict） |
| TC-24-04 论断撤回 | 撤回、页面删除场景的当前题 | c08–c10（retracted）、c11–c13（deleted） |
| TC-24-05 历史时点 | 每组 1 道 `questionKind = historical` 的题，另核对日期（`datesOk`） | 全部 20 组 |

其他指标在 `chains-summary.json` 的 `metrics` 里：`citationAccuracy`、`currentVersionHit`、`misuseAfterRetractOrDelete`、`conflictFlagged`、`noEvidenceRefusal`、`historical` 等。

B 组：在 `run.ts` 的 `ARMS` 里加 `b`，同一份材料写进知识库，只换"材料在哪"那一句；用 `KB_ARM=b` 输出到新目录，按 itemId 与 A 组逐题配对。

答题层基线的输出：`results.jsonl`（每题）、`summary.json`（LongMemEval 正确率、拒答正确率；MemoryAgentBench 各子集 exact match）、`usage.jsonl` 与 `judge-usage.jsonl`（token 与费用，智能体与判分分开）。

## 5. 已有基线数据

`reports/results-a-deepseek-r1/`（答题层）、`reports/results-chains-v2-a-deepseek-r1/`（知识链 v2，主结果）、`reports/results-chains-a-deepseek-r1/`（r1，已废弃）；运行记录在 `manifests/run-a-*.json`。
