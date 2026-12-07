# #26 冻结验收分析

门禁按原始精度判定。

## 主结论（B − A）

| 配对数 | 平均分差 | 95% CI | 判定 |
| --- | --- | --- | --- |
| 10 | 0.094 | [-0.004, 0.215] | 方向为正 |

## 按角色

| 角色 | 配对数 | 平均分差 | 95% CI | 逐题分差 |
| --- | --- | --- | --- | --- |
| algo | 2 | 0.173 | — | model_evaluation-hard-ranking_metrics (0.385)、model_evaluation-hard-multiclass_report (-0.038) |
| developer | 2 | 0.019 | — | bug_fix-easy-a_crash_in_local (0.000)、feature-medium-humanize_metric_for_converting (0.038) |
| ops | 2 | 0.300 | — | feature-easy-add_python_dotenv_disabled (0.500)、feature-easy-dictofitems_type_for_configura (0.100) |
| pm | 2 | -0.038 | — | product_policy-medium-refund_policy (-0.077)、product_analytics-hard-ab_test_analysis (0.000) |
| qa | 2 | 0.018 | — | tool_behavior-hard-testing_and_automation (0.000)、testing-medium-format_errors (0.036) |

## 子集

| 子集 | 配对数 | 平均分差 | 95% CI |
| --- | --- | --- | --- |
| 仅测试集仓库 | 6 | 0.112 | [0.013, 0.273] |
| 剔除近重复 | 10 | 0.094 | [-0.004, 0.215] |

## 回退样本

| 任务 | 角色 | A | B | 分差 |
| --- | --- | --- | --- | --- |
| product_policy-medium-refund_policy | pm | 0.846 | 0.769 | -0.077 |
| model_evaluation-hard-multiclass_report | algo | 0.538 | 0.500 | -0.038 |

回退门禁 2 ≤ 9 · 通过

## A/A 与翻转

| 配对数 | 平均分差 | 95% CI | 含 0 门禁 | 翻转数 |
| --- | --- | --- | --- | --- |
| 5 | 0.199 | [-0.000, 0.435] | 通过 | 4 |

## 翻转样本

| 任务 | 角色 | 阶段 0 A | A 重跑 | 分差 | 全对状态变化 |
| --- | --- | --- | --- | --- | --- |
| model_evaluation-hard-ranking_metrics | algo | 0.385 | 0.538 | 0.154 | 否 |
| bug_fix-easy-a_crash_in_local | developer | 0.333 | 1.000 | 0.667 | 是 |
| feature-easy-add_python_dotenv_disabled | ops | 0.500 | 0.750 | 0.250 | 否 |
| product_policy-medium-refund_policy | pm | 0.846 | 0.769 | -0.077 | 否 |

## 成本（每题均值）

| 组别 | 费用（美元） | 输入 token | 输出 token | 缓存读取 token |
| --- | --- | --- | --- | --- |
| 阶段 0 A | 0.0492 | 35044.7 | 10520.1 | 402918.4 |
| B | 0.0696 | 41827.0 | 12091.5 | 643046.4 |
| A 重跑 | 0.0656 | 38771.6 | 10618.2 | 621260.8 |

配对成本 B/A 为 1.414，门槛 ≤ 1.3 · 未通过

## 未评分

| 组别 | 未评分数 / 行数 | 占比 | 任务 |
| --- | --- | --- | --- |
| 阶段 0 A | 0/10 | 0.0% | — |
| B | 0/10 | 0.0% | — |
| A 重跑 | 0/5 | 0.0% | — |

## 基础设施失败候选

| 组别 | 任务 | 结束原因 | 错误 |
| --- | --- | --- | --- |
| 无 | — | — | — |
