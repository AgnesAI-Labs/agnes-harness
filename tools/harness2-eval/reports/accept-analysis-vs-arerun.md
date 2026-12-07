# #26 冻结验收分析

门禁按原始精度判定。

## 主结论（B − A）

| 配对数 | 平均分差 | 95% CI | 判定 |
| --- | --- | --- | --- |
| 5 | -0.022 | [-0.350, 0.235] | 未通过 |

## 按角色

| 角色 | 配对数 | 平均分差 | 95% CI | 逐题分差 |
| --- | --- | --- | --- | --- |
| algo | 1 | 0.308 | — | model_evaluation-hard-ranking_metrics (0.308) |
| developer | 1 | -0.667 | — | bug_fix-easy-a_crash_in_local (-0.667) |
| ops | 1 | 0.250 | — | feature-easy-add_python_dotenv_disabled (0.250) |
| pm | 1 | 0.000 | — | product_policy-medium-refund_policy (0.000) |
| qa | 1 | 0.000 | — | tool_behavior-hard-testing_and_automation (0.000) |

## 子集

| 子集 | 配对数 | 平均分差 | 95% CI |
| --- | --- | --- | --- |
| 仅测试集仓库 | 3 | -0.139 | [-0.667, 0.250] |
| 剔除近重复 | 5 | -0.022 | [-0.350, 0.235] |

## 回退样本

| 任务 | 角色 | A | B | 分差 |
| --- | --- | --- | --- | --- |
| bug_fix-easy-a_crash_in_local | developer | 1.000 | 0.333 | -0.667 |

回退门禁 1 ≤ 1 · 通过

## A/A 与翻转

| 配对数 | 平均分差 | 95% CI | 含 0 门禁 | 翻转数 |
| --- | --- | --- | --- | --- |
| 5 | 0.000 | [0.000, 0.000] | 通过 | 0 |

## 翻转样本

| 任务 | 角色 | 阶段 0 A | A 重跑 | 分差 | 全对状态变化 |
| --- | --- | --- | --- | --- | --- |
| 无 | — | — | — | — | — |

## 成本（每题均值）

| 组别 | 费用（美元） | 输入 token | 输出 token | 缓存读取 token |
| --- | --- | --- | --- | --- |
| 阶段 0 A | 0.0656 | 38771.6 | 10618.2 | 621260.8 |
| B | 0.0696 | 41827.0 | 12091.5 | 643046.4 |
| A 重跑 | 0.0656 | 38771.6 | 10618.2 | 621260.8 |

配对成本 B/A 为 0.692，门槛 ≤ 1.3 · 通过

## 未评分

| 组别 | 未评分数 / 行数 | 占比 | 任务 |
| --- | --- | --- | --- |
| 阶段 0 A | 0/5 | 0.0% | — |
| B | 0/14 | 0.0% | — |
| A 重跑 | 0/5 | 0.0% | — |

B/A 未配对任务 · model_evaluation-hard-multiclass_report、feature-medium-humanize_metric_for_converting、feature-easy-dictofitems_type_for_configura、product_analytics-hard-ab_test_analysis、testing-medium-format_errors

## 基础设施失败候选

| 组别 | 任务 | 结束原因 | 错误 |
| --- | --- | --- | --- |
| B | bug_fix-easy-a_crash_in_local | — |  agent exit 137 |
| B | feature-easy-add_python_dotenv_disabled | — |  agent exit 137 |
| B | feature-easy-dictofitems_type_for_configura | — |  agent exit 137 |
| B | tool_behavior-hard-testing_and_automation | — |  agent exit 137 |
