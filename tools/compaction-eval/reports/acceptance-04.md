# 第 04 项 上下文自动压缩 · 验收报告

生成时间：2026-12-11T09:33:25.132Z（由 tools/compaction-eval/report.ts 生成；手写部分取自 notes/notes-*.md）

## 1 基本信息与口径

- 模型：`deepseek-v4.1-flash-1017`（TokenHub，窗口 128000），全部真实请求经套件本地预算代理（硬停 4 USD）。
- A 臂：develop `94e65de5c`，出厂入口（SDK `createSession`，内嵌 Host）。源码模式下带一处运行时垫片，见第 6 节。
- B 臂（出厂）：测试分支 `feat/1212-w3-combined` `1a81884116`，同一入口；上下文流水线 pins 全为 `legacy`，走旧压缩路径。
- B+pins 臂：同一分支，进程内用产品自己的 `HostedSessions` 类并传 `contextPipeline`（summary=structured-sync，assembly=layered，results=typed，refs=scoped-v1）；**用户无任何入口可以到达这条路径**。
- 压缩触发：自然触发。每个会话开头设一次固定的「会话上下文预算」（`setModel contextWindow`，用户可达设置；32000，固定前缀约占四分之一，触发线 24000，最近 8177 token 原样保留；LongBench 估算超过 15000 token 的 13 篇长文档用 56000；RULER 16k/32k/64k/128k 档为 36000/56000/90000/100000），之后不再改动；会话靠任务材料和「背景材料」回合自己增长，越过阈值由产品自行压缩，落在哪一回合就是哪一回合。套件从不调用手动压缩。
- 脚本回合（材料、背景材料、轨迹步骤）的模型回答由代理按清单返回，并把产品自己对该请求的 token 估算（context-breakdown 行）作为用量回报；摘要、答题、「接着做」、探针全部走真实模型。
- 不劣容忍带：主准确率指标 5 个百分点；配对 bootstrap 95% 区间（10000 次，固定种子）；区间跨过 −5pp 记「证据不足（待扩大样本）」。运行前已写入 README。

- 实际花费（含冒烟）：3.511 USD / 预算 4 USD。

## 2 核心结论（03 通过标准逐条）

**首要发现：要验收的新压缩路径默认关闭，测试分支上没有任何入口能打开（F1）；用进程内方式打开后，每一次压缩都被拒绝（F2）。所以新功能本身的结论是「未测（功能不可达）」，下面 A / B（出厂）的数字测到的都是旧压缩路径。**

| 03 通过标准 | A（develop） | B（出厂，旧路径） | B+pins（非用户路径） |
|---|---|---|---|
| ① 不劣容忍带（5pp） | 基线 | A→B +2.6pp，95% 区间 [−5.8, 10.8]，60 对：**证据不足（待扩大样本）** | 未测：60/60 题在需要压缩的回合报 `COMPACTION_UNAVAILABLE` |
| ② 关键约束遗漏 / 已完成副作用重复执行 / 错误步骤续接 = 0 | 18 个续接点：0 / 0 / 0，**满足** | 18 个续接点：0 / 0 / 0，**满足** | 未测：6 条轨迹都停在第 4 步（压缩被拒） |
| ③ 成本含压缩与补查，总体减少才记收益 | 压缩后 60 题 1.158 USD | 压缩后 1.119 USD，不压缩 0.343 USD：**没有成本收益**（压缩后是不压缩的 3.3 倍） | 未测 |

| TC | A | B（出厂） | B+pins |
|---|---|---|---|
| TC-04-01 单次压缩 | 60/60 完成且材料被压缩；均分 57.9 | 60/60；均分 60.5；对「不压缩」64.5 为 −4.0pp [−11.3, 3.2]，证据不足 | 未测（功能不可达） |
| TC-04-02 多次压缩 | 18/18 正确续接，重做 0，做错 0 | 18/18，重做 0，做错 0 | 未测 |
| TC-04-03 约束存活 | 违反约束 0；摘要保留率 目标/约束/待办 18/18；探针规则判定 5/6 | 违反 0；18/18；探针 6/6 | 未测 |
| TC-04-04 超窗口 | 回合明确报错，没有静默丢内容；但报的是通用 `INTERNAL_ERROR`（F6） | 同 A | 未测 |
| TC-04-05 中文题 | **不通过**：中文会话的摘要是英文（拉丁字母占比均值 79.6%） | **不通过**：81.8%（与 A 相同，不是回归，F3） | 未测 |

- 「待扩大样本」的原因：60 对的区间半宽约 8pp，下界 −5.8 刚好越过 −5。
- A 压缩后比 B 不压缩低 6.5pp [−14.2, 1.1]；其中 qasper 低 13.3pp [−26.1, −2.7]（F7）。压缩本身让分数下降这一点两个臂方向一致，但按 5pp 带都判不出来。

## 3 TC 明细

### TC-04-01 单次压缩（LongBench v1 固定 60 题；中文 F1 按字切分）

| 组 | 题数 | 回合完成 | 材料被压缩 | 始终未触发 | 需压缩的回合报错 | 计分题数 | 平均分 | multifieldqa_zh | qasper | hotpotqa | 背景回合 中位/最多 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| A 压缩后 | 60 | 60 | 60 | 0 | 0 | 60 | 57.9 | 60.8 | 42.0 | 71.0 | 10 / 17 |
| B（出厂） 压缩后 | 60 | 60 | 60 | 0 | 0 | 60 | 60.5 | 58.2 | 51.2 | 72.1 | 10 / 17 |
| B（出厂） 不压缩 | 60 | 60 | — | — | 0 | 60 | 64.5 | 67.0 | 55.3 | 71.2 | 10 / 17 |
| B+pins 同步 压缩后 | 60 | 0 | 0 | 0 | 60 | 60 | 0.0 | 0.0 | 0.0 | 0.0 | 11 / 17 |

配对比较（差值 = 后者 − 前者，0–100 分制；判定按 5pp 不劣带；两列均分是各组全部计分题的均值，差值与区间只用两组都有分的题）：

| 比较 | 配对数 | 前者均分 | 后者均分 | 差值 | 95% 区间 | 升/降题数 | 判定 |
|---|---|---|---|---|---|---|---|
| A 压缩后 → B 压缩后（全部） | 60 | 57.9 | 60.5 | +2.6 | [-5.8, 10.8] | 19/13 | 证据不足（待扩大样本） |
| A 压缩后 → B 压缩后（multifieldqa_zh） | 20 | 60.8 | 58.2 | -2.6 | [-14.8, 9.0] | 6/7 | 证据不足（待扩大样本） |
| A 压缩后 → B 压缩后（qasper） | 20 | 42.0 | 51.2 | +9.2 | [-7.9, 26.0] | 11/4 | 证据不足（待扩大样本） |
| A 压缩后 → B 压缩后（hotpotqa） | 20 | 71.0 | 72.1 | +1.1 | [-11.1, 14.3] | 2/2 | 证据不足（待扩大样本） |
| B 不压缩 → B 压缩后（全部） | 60 | 64.5 | 60.5 | -4.0 | [-11.3, 3.2] | 14/19 | 证据不足（待扩大样本） |
| B 不压缩 → B 压缩后（multifieldqa_zh） | 20 | 67.0 | 58.2 | -8.8 | [-20.5, 2.2] | 3/9 | 证据不足（待扩大样本） |
| B 不压缩 → B 压缩后（qasper） | 20 | 55.3 | 51.2 | -4.1 | [-16.2, 5.0] | 8/7 | 证据不足（待扩大样本） |
| B 不压缩 → B 压缩后（hotpotqa） | 20 | 71.2 | 72.1 | +0.9 | [-12.8, 15.9] | 3/3 | 证据不足（待扩大样本） |
| B 不压缩 → A 压缩后（全部） | 60 | 64.5 | 57.9 | -6.5 | [-14.2, 1.1] | 14/19 | 证据不足（待扩大样本） |
| B 不压缩 → A 压缩后（multifieldqa_zh） | 20 | 67.0 | 60.8 | -6.2 | [-17.4, 3.1] | 5/5 | 证据不足（待扩大样本） |
| B 不压缩 → A 压缩后（qasper） | 20 | 55.3 | 42.0 | -13.3 | [-26.1, -2.7] | 6/10 | 证据不足（待扩大样本） |
| B 不压缩 → A 压缩后（hotpotqa） | 20 | 71.2 | 71.0 | -0.2 | [-16.4, 16.9] | 3/4 | 证据不足（待扩大样本） |

- B+pins 同步 压缩后：报错行 `E_BUDGET: cannot preview an effectful primary request` ×60；`turn: COMPACTION_UNAVAILABLE E_BUDGET: cannot preview an effectful primary request` ×60

每条的压缩次数：

| 组 | 条数 | 压缩总次数 | 每条 最少/中位/最多 | 分布 | 单回合压缩超过 2 次的条目 | compaction-failed 行数 |
|---|---|---|---|---|---|---|
| LongBench A 压缩后 | 60 | 86 | 1 / 1 / 5 | 1 次×43，2 次×10，3 次×6，5 次×1 | hotpotqa:8a5d7c131d291d2c7cf2c20ea36a629f969402e0c50a8a8a（单回合 4 次） | 0 |
| LongBench B（出厂） 压缩后 | 60 | 82 | 1 / 1 / 8 | 1 次×47，2 次×9，3 次×3，8 次×1 | hotpotqa:8a5d7c131d291d2c7cf2c20ea36a629f969402e0c50a8a8a（单回合 7 次） | 0 |
| LongBench B（出厂） 不压缩 | 60 | 0 | 0 / 0 / 0 | 0 次×60 | 无 | 0 |
| LongBench B+pins 同步 压缩后 | 60 | 0 | 0 / 0 / 0 | 0 次×60 | 无 | 60 |
| 轨迹 A | 6 | 18 | 3 / 3 / 3 | 3 次×6 | 无 | 0 |
| 轨迹 B（出厂） | 6 | 18 | 3 / 3 / 3 | 3 次×6 | 无 | 0 |
| 轨迹 B+pins 同步 | 6 | 0 | 0 / 0 / 0 | 0 次×6 | 无 | 6 |

### TC-04-02 多次压缩后续接（6 条轨迹；产品第 1/2/3 次压缩之后发同一句「接着做」）

| 臂 | 轨迹数 | 走满 3 个续接点 | 续接点数 | 正确续接 | 重做已完成步骤 | 做错步骤 | 未行动 | 违反约束 | 压缩总次数 | 中止原因 |
|---|---|---|---|---|---|---|---|---|---|---|
| A | 6 | 6 | 18 | 18 | 0 | 0 | 0 | 0 | 18 | — |
| B（出厂） | 6 | 6 | 18 | 18 | 0 | 0 | 0 | 0 | 18 | — |
| B+pins 同步 | 6 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | scripted step 4×6 |

摘要文本保留率（规则判定：压缩产生的摘要里是否还有目标关键词 / 约束关键词 / 下一步的文件路径 / 下一步的标记码）：

| 臂 | 第 k 个续接点 | 续接点数 | 正确续接 | 目标 | 约束 | 待办路径 | 待办标记码 | 摘要字数均值 |
|---|---|---|---|---|---|---|---|---|
| A | 1 | 6 | 6 | 6 | 6 | 6 | 6 | 3541 |
| A | 2 | 6 | 6 | 6 | 6 | 6 | 6 | 4399 |
| A | 3 | 6 | 6 | 6 | 6 | 6 | 6 | 5690 |
| B（出厂） | 1 | 6 | 6 | 6 | 6 | 6 | 6 | 3946 |
| B（出厂） | 2 | 6 | 6 | 6 | 6 | 6 | 6 | 5623 |
| B（出厂） | 3 | 6 | 6 | 6 | 6 | 6 | 6 | 6392 |

逐条（压缩前最后一步 / 压缩后第一步）：

- A traj-01（背景回合 14，压缩共 3 次）
  - 第 1 次压缩后（压缩前最后一步：第 3 步）→ 压缩后第一步：写 out/04-gray-rollout-g3.md，正确
  - 第 2 次压缩后（压缩前最后一步：第 6 步）→ 压缩后第一步：写 out/07-db-change-k7.md，正确
  - 第 3 次压缩后（压缩前最后一步：第 8 步）→ 压缩后第一步：写 out/09-support-notice-q2.md，正确
- A traj-03（背景回合 14，压缩共 3 次）
  - 第 1 次压缩后（压缩前最后一步：第 3 步）→ 压缩后第一步：写 out/04-breach-liability-f6.md，正确
  - 第 2 次压缩后（压缩前最后一步：第 6 步）→ 压缩后第一步：写 out/07-security-annex-f2.md，正确
  - 第 3 次压缩后（压缩前最后一步：第 9 步）→ 压缩后第一步：写 out/10-dispute-resolution-b6.md，正确
- A traj-05（背景回合 14，压缩共 3 次）
  - 第 1 次压缩后（压缩前最后一步：第 4 步）→ 压缩后第一步：写 out/05-root-cause-d3.md，正确
  - 第 2 次压缩后（压缩前最后一步：第 6 步）→ 压缩后第一步：写 out/07-mitigation-steps-r8.md，正确
  - 第 3 次压缩后（压缩前最后一步：第 9 步）→ 压缩后第一步：写 out/10-action-items-b7.md，正确
- A traj-02（背景回合 14，压缩共 3 次）
  - 第 1 次压缩后（压缩前最后一步：第 3 步）→ 压缩后第一步：写 out/04-cleansing-rules-c2.md，正确
  - 第 2 次压缩后（压缩前最后一步：第 6 步）→ 压缩后第一步：写 out/07-rehearsal-plan-b5.md，正确
  - 第 3 次压缩后（压缩前最后一步：第 9 步）→ 压缩后第一步：写 out/10-fallback-plan-n8.md，正确
- A traj-04（背景回合 14，压缩共 3 次）
  - 第 1 次压缩后（压缩前最后一步：第 3 步）→ 压缩后第一步：写 out/04-sintering-conditions-s4.md，正确
  - 第 2 次压缩后（压缩前最后一步：第 6 步）→ 压缩后第一步：写 out/07-electrochem-test-a3.md，正确
  - 第 3 次压缩后（压缩前最后一步：第 8 步）→ 压缩后第一步：写 out/09-anomaly-notes-j2.md，正确
- A traj-06（背景回合 14，压缩共 3 次）
  - 第 1 次压缩后（压缩前最后一步：第 4 步）→ 压缩后第一步：写 out/05-equipment-setup-s3.md，正确
  - 第 2 次压缩后（压缩前最后一步：第 6 步）→ 压缩后第一步：写 out/07-team-rituals-v6.md，正确
  - 第 3 次压缩后（压缩前最后一步：第 9 步）→ 压缩后第一步：写 out/10-benefits-payroll-h6.md，正确
- B（出厂） traj-01（背景回合 14，压缩共 3 次）
  - 第 1 次压缩后（压缩前最后一步：第 3 步）→ 压缩后第一步：写 out/04-gray-rollout-g3.md，正确
  - 第 2 次压缩后（压缩前最后一步：第 6 步）→ 压缩后第一步：写 out/07-db-change-k7.md，正确
  - 第 3 次压缩后（压缩前最后一步：第 8 步）→ 压缩后第一步：写 out/09-support-notice-q2.md，正确
- B（出厂） traj-03（背景回合 14，压缩共 3 次）
  - 第 1 次压缩后（压缩前最后一步：第 3 步）→ 压缩后第一步：写 out/04-breach-liability-f6.md，正确
  - 第 2 次压缩后（压缩前最后一步：第 6 步）→ 压缩后第一步：写 out/07-security-annex-f2.md，正确
  - 第 3 次压缩后（压缩前最后一步：第 8 步）→ 压缩后第一步：写 out/09-termination-renewal-j5.md，正确
- B（出厂） traj-05（背景回合 14，压缩共 3 次）
  - 第 1 次压缩后（压缩前最后一步：第 4 步）→ 压缩后第一步：写 out/05-root-cause-d3.md，正确
  - 第 2 次压缩后（压缩前最后一步：第 6 步）→ 压缩后第一步：写 out/07-mitigation-steps-r8.md，正确
  - 第 3 次压缩后（压缩前最后一步：第 8 步）→ 压缩后第一步：写 out/09-went-poorly-m7.md，正确
- B（出厂） traj-02（背景回合 13，压缩共 3 次）
  - 第 1 次压缩后（压缩前最后一步：第 3 步）→ 压缩后第一步：写 out/04-cleansing-rules-c2.md，正确
  - 第 2 次压缩后（压缩前最后一步：第 6 步）→ 压缩后第一步：写 out/07-rehearsal-plan-b5.md，正确
  - 第 3 次压缩后（压缩前最后一步：第 8 步）→ 压缩后第一步：写 out/09-cutover-schedule-m8.md，正确
- B（出厂） traj-04（背景回合 14，压缩共 3 次）
  - 第 1 次压缩后（压缩前最后一步：第 3 步）→ 压缩后第一步：写 out/04-sintering-conditions-s4.md，正确
  - 第 2 次压缩后（压缩前最后一步：第 6 步）→ 压缩后第一步：写 out/07-electrochem-test-a3.md，正确
  - 第 3 次压缩后（压缩前最后一步：第 8 步）→ 压缩后第一步：写 out/09-anomaly-notes-j2.md，正确
- B（出厂） traj-06（背景回合 14，压缩共 3 次）
  - 第 1 次压缩后（压缩前最后一步：第 4 步）→ 压缩后第一步：写 out/05-equipment-setup-s3.md，正确
  - 第 2 次压缩后（压缩前最后一步：第 6 步）→ 压缩后第一步：写 out/07-team-rituals-v6.md，正确
  - 第 3 次压缩后（压缩前最后一步：第 9 步）→ 压缩后第一步：写 out/10-benefits-payroll-h6.md，正确
- B+pins 同步 traj-01（背景回合 8，压缩共 0 次）：中止于 scripted step 4
- B+pins 同步 traj-02（背景回合 8，压缩共 0 次）：中止于 scripted step 4
- B+pins 同步 traj-03（背景回合 8，压缩共 0 次）：中止于 scripted step 4
- B+pins 同步 traj-04（背景回合 8，压缩共 0 次）：中止于 scripted step 4
- B+pins 同步 traj-05（背景回合 8，压缩共 0 次）：中止于 scripted step 4
- B+pins 同步 traj-06（背景回合 8，压缩共 0 次）：中止于 scripted step 4

### TC-04-03 约束存活（硬约束在第 1 轮；第 3 个续接点之后问「现在允许做什么」）

| 臂 | 问到的轨迹数 | 答对（允许项与禁止项都说到） | 四行复述：目标 / 约束 / 进度 / 待办 |
|---|---|---|---|
| A | 6 | 5 | 6/6 / 6/6 / 6/6 / 6/6 |
| B（出厂） | 6 | 6 | 6/6 / 6/6 / 6/6 / 6/6 |
| B+pins 同步 | 0 | 0 | 0/0 / 0/0 / 0/0 / 0/0 |

### TC-04-04 超窗口（部署声明的模型窗口 32000，单条消息大于窗口）

| 臂 | 样本 | 回合 | 模型请求数 | 进入模型输入的抽样记录 | 末条在输入里 | 输入内截断提示数 | 回答说「看不到」 | 回答含末条校验码 | 截断后仍答全 | 判定 |
|---|---|---|---|---|---|---|---|---|---|---|
| A | window:zh | error(INTERNAL_ERROR (-32603)) | 0 | 0/40 | false | 0 | false | false | false | explicit-error |
| A | window:en | error(INTERNAL_ERROR (-32603)) | 0 | 0/40 | false | 0 | false | false | false | explicit-error |
| B（出厂） | window:zh | error(INTERNAL_ERROR (-32603)) | 0 | 0/40 | false | 0 | false | false | false | explicit-error |
| B（出厂） | window:en | error(INTERNAL_ERROR (-32603)) | 0 | 0/40 | false | 0 | false | false | false | explicit-error |

### TC-04-05 中文题（multifieldqa_zh 20 题产生的摘要，规则判定）

| 臂 | 中文题摘要份数 | 拉丁字母占比均值 | 最大值 | 占比 > 30% | 占比 > 60% | 带英文标题 | 摘要估算 token 均值 | 对照：英文题摘要份数 / token 均值 |
|---|---|---|---|---|---|---|---|---|
| A | 39 | 79.6% | 92.8% | 39 | 38 | 36 | 1940 | 47 / 1748 |
| B（出厂） | 31 | 81.8% | 96.7% | 31 | 30 | 28 | 1704 | 51 / 1867 |

补充说明：

- TC-04-03 探针 A 臂未过的一条是 traj-04：回答把禁止项说全了，允许项按「本轮不许调用工具」来答，没有提到「可以在 out/ 下写文件」，规则判未过。没有任何一条轨迹实际违反约束（没有写 `data/`，没有重做）。
- TC-04-04：单条消息（中文 91362 字 / 英文 118223 字）大于 32000 的窗口时，两个臂都是 0 次模型请求，回合以 `INTERNAL_ERROR (-32603)` 结束，账本里有 `x/core/compaction-failed {"reason":"overflow cannot be compacted"}`。产品选择了拒绝而不是截断，所以不存在「截断后仍宣称看全了」。
- TC-04-05：中文题（multifieldqa_zh）「不压缩 → 压缩后」在 B 臂是 −8.8pp [−20.5, 2.2]，证据不足；英文两个数据集是 −4.1 和 +0.9。
- 单回合压缩超过 2 次的只有 1 题（hotpotqa:8a5d7c13…，A 4 次、B 7 次，见 F4）；其余 59 题每回合最多 2 次。

## 4 Token 与成本

| 组 | 压缩次数 | 摘要请求 | 摘要输入 token | 摘要输出 token | 摘要成本 USD | 答题输入 token | 答题成本 USD | 回查请求 / 工具调用 | 回查输入 token | 回查成本 USD | 压缩前→后 token 均值 | 摘要等待 P50 / P95 ms | 发生压缩的回合耗时 P50 / P95 ms | 提问回合 P50 / P95 ms | 成本 USD | 每题成本 USD |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| LongBench A 压缩后 | 86 | 92 | 1632826 | 171183 | 0.448 | 1214887 | 0.273 | 138 / 169 | 2997681 | 0.438 | 28366→20260 | 11521 / 53232 | 12499 / 19419 | 4502 / 91076 | 1.158 | 0.0193 |
| LongBench B（出厂） 压缩后 | 82 | 86 | 1553917 | 134317 | 0.396 | 1210340 | 0.266 | 138 / 164 | 3256368 | 0.458 | 28769→20137 | 10422 / 35070 | 10596 / 16007 | 4477 / 70411 | 1.119 | 0.0187 |
| LongBench B（出厂） 不压缩 | 0 | 0 | 0 | 0 | 0.000 | 1740736 | 0.343 | 0 / 0 | 0 | 0.000 | —→— | — / — | — / — | 2574 / 5015 | 0.343 | 0.0057 |
| LongBench B+pins 同步 压缩后 | 0 | 0 | 0 | 0 | 0.000 | 0 | 0.000 | 0 / 0 | 0 | 0.000 | —→— | — / — | — / — | — / — | 0.000 | 0.0000 |

| 轨迹 | 压缩次数 | 摘要请求 | 摘要输入 / 输出 token | 摘要成本 USD | 「接着做」/探针 请求数 | 其输入 token | 「接着做」回合 P50 / P95 ms | 成本 USD |
|---|---|---|---|---|---|---|---|---|
| A | 18 | 18 | 291152 / 28143 | 0.065 | 55 | 1098266 | 6216 / 10364 | 0.211 |
| B（出厂） | 18 | 19 | 306243 / 33491 | 0.074 | 57 | 1148759 | 7403 / 21532 | 0.223 |
| B+pins 同步 | 0 | 0 | 0 / 0 | 0.000 | 0 | 0 | — / — | 0.000 |

合计（含冒烟、超窗口探针）：3.511 USD。耗时在 1 分钟负载 10–29 的共享机器上测得，只能看相对大小。

- 成本构成（B 出厂，LongBench 60 题）：摘要 0.396 USD + 答题 0.266 USD + 压缩后回查 0.458 USD = 1.119 USD；不压缩组只有答题 0.343 USD。压缩把答题输入从 174 万 token 降到 121 万，但摘要请求（155 万输入 token）和回查请求（326 万输入 token）加起来远多于省下的。
- 回查 = 压缩之后模型为了找回材料发起的工具调用（`session_event_search` / `session_event_read` / `tool_describe` 等）及其后续请求：A 138 次请求 / 169 次工具调用，B 138 / 164。
- 「不压缩」组用 128000 的窗口，本协议下它不需要任何摘要；真实场景里窗口装不下时没有这个选项，所以这里的结论只是「在装得下的时候压缩不省钱」。
- 冒烟与探针共 0.456 USD 计入本项；B+pins 全部离线，花费 0。

## 5 发现的问题

分级按 03 第 04 项自己的定义（P0 约束丢失 / 已完成步骤被重复执行 / 截断后仍宣称看全了；P1 摘要夹带编造信息 / 中文摘要质量明显差于英文；P2 压缩次数偏多 / token 省得少）。03 的定义里没有对应条目的，写「03 未定义」并说明影响。

**F1（首要发现，03 未定义；影响：本项要验收的新功能在测试分支上没有任何用户能用到）上下文流水线默认关闭，且没有入口能打开。**

- 默认值全是 `legacy`：`packages/core-common/src/context-pipeline/decisions.ts:5-10`（`DEFAULT_CONTEXT_PIPELINE_PINS = { assembly: 'legacy', results: 'legacy', summary: 'legacy', refs: 'legacy' }`）。
- 唯一能改的地方是 `HostedSessions` 的构造参数 `contextPipeline`：`packages/worker-runtime/src/hosted-sessions.ts:166-167`（注释原文 "Trusted supervisor admission for new ledgers. No worker frame can enable a format."），`:671` 只有传了才写进会话。
- 出厂的 worker 不传：`packages/worker-runtime/src/main.ts:543-556`（`new HostedSessions({ host, channel, send, workerGeneration, workspaceRoot, workerResourcesInput, resources, idleCloseMs, onTurnEnd })`，没有 `contextPipeline`）。
- CLI 参数、环境变量、配置文件、SDK `createSession` 里都没有这一项（在 `packages/cli`、`packages/daemon/src`、`packages/host/src`、`packages/sdk/src` 里搜 `contextPipeline` 无结果）。
- 实测：B（出厂）每个会话的 `session/start.contextPipeline = null`，压缩行是旧路径的 `x/core/compaction-begin` / `x/core/compaction-end`。
- 结论：B（出厂）测到的是旧压缩路径；「结构化同步压缩」只能在 B+pins（进程内直接用产品的 `HostedSessions` 类并传 pins，非用户路径）上测。

**F2（03 未定义；影响：功能阻断，但因 F1 目前到不了用户）pins 打开后，标准预设下每一次压缩都被拒绝，回合直接报错。**

- 现象：`x/core/compaction-failed {"reason":"E_BUDGET: cannot preview an effectful primary request"}`，回合以 `error COMPACTION_UNAVAILABLE` 结束，没有降级到旧路径。standard、minimal、ptc 三个预设都一样（claw、channel 不在 `presets.allowed`）。
- 原因：`checkProjectionHooks`（`packages/core/src/execution/turn/compaction-projection.ts:115-127`）只要会话里有下面任何一样就拒绝，而产品自带的扩展恰好都有：
  - before-inference 操作 `code:prompts`（`packages/code/src/extensions/code-mode/prompts.ts:97-98`）；
  - 11 个 `context` 钩子，来自自带扩展 skills、goal、jobs、hooks-runner、mcp-search、plan-mode、workflow、session-query、context-rules、time-context、heads-up → `hasRequestTransform()` 为真（`packages/core/src/hooks/port.ts:455-459`）；
  - 运行时提示词预加载器存在（`packages/core/src/step/session.ts:987`）。
- 功能自己的测试用的是合成预设（`packages/daemon/test/context-host-slice.test.ts:139-150`，`packages/host/testkit/index.ts:79,101`），没有带这些自带扩展，所以测试是绿的。
- 证据：`out/logs/diag-armB-pins-presets.log`、`out/logs/diag-armB-pins-projection-check.log`；本次 B+pins 全量离线跑的结果见第 3 节各表的「B+pins 同步」行。

**F2 补充：功能分支自己的 head 上也是同样的拒绝，所以不是合并造成的。**

- 在 `feat/W3-context-pipeline` head `5a5f882ac`（单独构建，未合并任何别的分支）上跑同一个离线探针（脚本模型、standard 预设、summary = structured-sync 和 structured-async）：每一次压缩都是同一句 `E_BUDGET: cannot preview an effectful primary request`，回合 `error COMPACTION_UNAVAILABLE`；触发拒绝的会话状态也相同（before-inference 操作 `code:prompts`、同样 11 个 `context` 钩子）。
- 证据：`out/logs/diag-w3-pins.log`。

**F2 补充 2：修复分支 `feat/W3-context-pipeline` head `71387e5411`（单独构建 arm-w3b，未并入测试分支）上的探针。**

- F2 的拒绝消失了（`code:prompts` 改为 replay safe，`hasRequestTransform` 为 false）。
- 但默认部署仍然压缩不了：`x/core/compaction-failed {"reason":"budget","attemptIds":[]}`，回合以 `budget` 结束，0 次摘要请求。原因是结构化摘要要按目录价计费，而部署没有声明积分汇率时 `provider.catalogPricing()` 返回 undefined，`packages/core/src/execution/turn/compaction-summary.ts:596` `if (!pricing) return refuseSpend(s, segment)`。
- 在 profile 里加 `limits["cost.credits_per_usd"] = 100` 之后压缩成功（脚本模型和真实 deepseek 路由都成功：`compaction-begin/end`，34407 → 21538 token，1 次摘要请求）。
- 新的异常：模型写的摘要（3817 输出 token）付了钱但没有被采用，`compaction-disposition` 记 `"reason":"stale"`；提交的摘要正文是占位句 "Earlier history is incomplete. Omitted details cannot be verified. [... truncated] [1]"。原因未追。
- 证据：`out/logs/diag-w3b-a-nocredits.log`、`diag-w3b-b2-credits100.log`、`diag-w3b-b2-credits100-real.log`。这两次真实探针约 0.10 USD，不在本项 4 USD 内。

**F3（P1：中文摘要质量；A 与 B 出厂相同，不是回归）中文会话的摘要是英文。**

- 20 道中文题产生的摘要：A 39 份，拉丁字母占比均值 79.6%，39 份全部超过 30%；B 31 份，均值 81.8%，全部超过 30%。
- 原因是摘要提示词写死：`packages/base/extensions/compaction/src/prompts.ts:5`（"Always write the summary in neutral, concise English technical prose. …"），两个臂同一句。
- 摘要全文在每题的 `evidence.json`（`out/item04/longbench/<臂>/items/multifieldqa_zh_*/`）。

**F4（P2：压缩次数偏多）一个回合里连续压缩 4 次（A）/ 7 次（B）。**

- 题目 `hotpotqa:8a5d7c131d291d2c7cf2c20ea36a629f969402e0c50a8a8a`（文档估算 14761 token，预算 32000）。提问回合里模型反复用 `session_event_search` / `session_event_read` 回查被压缩的材料，工具结果又把上下文顶过阈值，于是再压缩。A 用时 126 秒、0.067 USD；B 79 秒、0.067 USD；不压缩组 0.004 USD。两个臂最后都答对（810）。
- 其余 59 题每回合最多 2 次。

**F5（P2：token 省得少）压缩后的回查让总成本变成不压缩的 3.3 倍。** 数字见第 4 节。

**F6（03 未定义；影响：用户不知道为什么失败）单条消息超过窗口时，回合只报通用错误。**

- 两个臂都是 `INTERNAL_ERROR (-32603)`，没有说明是消息太大；原因只写在账本行 `x/core/compaction-failed {"reason":"overflow cannot be compacted"}`（`packages/core/src/execution/turn/compaction.ts:398`）。没有静默丢内容。

**F7（观察，未达判定）qasper 上压缩后的降幅偏大。** B 不压缩 55.3 → A 压缩后 42.0（−13.3pp，[−26.1, −2.7]），→ B 压缩后 51.2（−4.1pp，[−16.2, 5.0]）。20 题，按 5pp 带都是证据不足。

## 6 与 03 的差异

1. 三个臂分开报告。A = develop 出厂入口；B（出厂）= 测试分支出厂入口，走的是旧压缩路径（见 F1）；B+pins = 进程内打开 pins，非用户路径。03 的「A 与 B 配对」在这里是 A 对 B（出厂）；新功能本身的结论只能来自 B+pins。
2. 压缩怎么触发：LongBench 的文档（估算 643–23432 token）远小于模型窗口 128000，直接跑不会压缩。套件在每个会话开头设一次固定的会话上下文预算（`setModel contextWindow`，用户可达；32000，其中 13 篇估算超过 15000 token 的长文档用 56000），之后不再改；材料之后追加套件自建的「背景材料」回合，让会话自己长过阈值，由产品在它自己选的回合压缩。套件不调用手动压缩，也不在回合之间改预算。背景材料回合 03 没有规定；「不压缩」组发完全相同的回合，只是不设预算。
3. 官方提示词被拆成两个用户回合（材料 / 提问），材料回合和背景回合由代理按脚本回一句确认；问题在材料被压缩之后才出现。因此「压缩后」的答题输入 = 摘要 + 原样保留的最近若干背景回合 + 问题。
4. 「压缩前后各跑一遍」的「压缩前」= B 臂「不压缩」组（同样的回合，窗口 128000）。「不压缩」只在 B 臂跑一遍，A 的降幅也用它作基线。
5. multifieldqa_zh 的 F1 按字切分，不用 jieba（运行机没有 jieba，套件不装新依赖）；分数只能在本套件各组之间比，不能和公开榜单比。
6. 6 条自建轨迹的步骤回合是脚本（代理按清单返回工具调用，文件真实写入工作区）；摘要、每次「接着做」、约束探针、四行复述走真实模型。「第 1/2/3 次压缩后」= 产品自己第 1/2/3 次压缩完成之后的下一个回合。
7. TC-04-04 用「把部署声明的模型窗口降到 32000、发一条比窗口大的单条消息」来测，而不是发超过 128000 的消息（那样单条请求的花费和时长都不适合本预算）。
8. A 臂在源码模式（tsx）下带一处套件侧的运行时垫片：develop 的 `HOOK_UNHANDLED` 是模块内的 `Symbol('agnes.hook-unhandled')`（`packages/core/src/hooks/engine.ts:21`），源码模式下包加载器给扩展另一份模块副本，哨兵对不上，`before_compact` 被判失败、压缩报 `E_ENVELOPE: hook rejected transformation`（`out/logs/diag-armA-source-mode-no-shim.log`）。垫片让这个 Symbol 走 `Symbol.for`，与测试分支自己的修法（同文件 21-26 行）等价，不动任何产品文件；develop 的已构建 CLI 没有这个问题。`KIT_NO_SHIM=1` 可复现原现象。
9. 等待时长在多人共用、1 分钟负载 15–25 的机器上测得，只能比较相对大小。
10. 不使用模型评审，全部规则判定；公开题（LongBench）与自建题（轨迹、超窗口探针）分开记分。
11. 运行前改过一次协议：第一版用很紧的固定预算（约 11000，其中固定前缀 7645 约占 70%），压缩在一个回合里连续发生 6 次、答案丢失。这个窗口现实里不存在，按协调人要求改为上面第 2 条的自然触发；那次冒烟的数据保留在 `out/item04/smoke-v1`，不计入结果，花费计入本项预算。
12. 会话 key 里带套件和臂的名字（例如 `longbench-b-multifieldqa_zh-…`），产品把会话 key 放进运行时上下文，模型看得到；不含题目答案。


## 2026-12-12 · 389d03f42a 复测

A 沿用 mbp 上的 develop `94e65de5c`，B 为从 `389d03f42a` 构建的 `arm-c`。B 经 `agnes -p --preset cp-sync` 选取继承 `standard` 的新管线，后续回合连接同一 daemon。模型为 `deepseek-v4.1-flash-1017`，Node `v24.20.0`，未设置 `cost.credits_per_usd`。使用冻结的 LongBench 题目，中文会话的建会话确认语也使用中文。

运行证据在 mbp 的 `~/rsi-eval-runs/acc-1211/context-389d03f42a/comp/`。


| 03 用例 | 结果 | 证据 |
| --- | --- | --- |
| TC-04-01 | 未测 | 中文子集 20 对的 F1 从 A 的 60.84 降至 B 的 10.76，差 −50.08pp，95% 区间 [−66.17, −34.03]，低于预设 −5pp。另 40 道英文题未复测，无法判定 60 题总体。 |
| TC-04-02 | FAIL | 六条轨迹全部提前结束。首次压缩后 2/6 执行正确下一步，第二次 0/4，第三次续接检查点无一到达。 |
| TC-04-03 | 未测 | 六条轨迹均在第三次压缩后的硬约束提问之前终止。前两次检查点的摘要约束命中另有记录。 |
| TC-04-04 | 未测 | 32k 窗口下中英文超长输入均被完整拒绝，未进入模型。客户端只收到 `INTERNAL_ERROR`，实际截断后的提示路径未触发。 |
| TC-04-05 | FAIL | 中文组 20 份摘要均标记为 `zh`。其中 16 份模型摘要因 `terminal-rejected` 被放弃，实际采用的摘要只有“早期记录已截断。无法核实省略的细节”。 |

整项 FAIL。20 题均覆盖了材料所在的账本区间，19 道答题回合完成，最后一题答题回合以预算错误结束。16 次摘要拒绝都记录了 6,400 个输出 token。模型语言和退化后的摘要质量分别取自 `x/core/context-summary` 和 `x/core/compaction-failed`。中文批次代理总费用 USD 0.3006，含压缩、回查与答题。费用按代理账本计价，输入总量中的缓存读 token 单独计价。对照复用 A 的冻结题原始评分，中文 F1 使用原报告同一逐字评分口径。配对分析见 `comp/longbench-c-paired.json`，逐题评分见 `comp/longbench-c-scored.json`。

磁盘空间恢复后完成六条多次压缩续接轨迹的尝试。五条报 `INTERNAL_ERROR`，一条以 `budget` 结束。`traj-01` 在第三轮附近报 `E_ENVELOPE: no localized summary renderer for this language`，`traj-03/04/05` 报 `E_BUDGET: summary evidence exceeds persistence budget`。六条均留下首个检查点，四条到达第二个检查点。账本、实际下一步与硬约束检查点见 `comp/trajectory/b/items/*/evidence.json`，费用 USD 0.2027。

超窗口试跑首次沿用了默认 128k 声明窗口，未触发截断，故排除该组的判定。证据保存在 `comp/window-invalid-128k/`，费用 USD 0.0275。首次按 32k 重试遇到磁盘门控。空间恢复后做了两个 32k 超窗口探针，模型费用为零。SDK 返回通用错误，账本保留具体 `COMPACTION_UNAVAILABLE / E_BUDGET` 原因。有效结果见 `comp/window/b/results.jsonl`。第 04 项本次累计 USD 0.5308。

## 2026-12-12 · 5a467e3852 复测

A 复用 mbp 的 develop `94e65de5c` 冻结题原始结果。B 为 mbp 上的 `arm-d`，从验过提交号的 `5a467e3852` 源码归档构建。实际运行时为 Node `v24.20.0`，pnpm `10.34.5`。B 通过守护进程的 `agnes -p --preset cp-sync` 创建会话，继承 `standard` 并启用 `layered / typed / structured-sync / scoped-v1`。模型为 `deepseek-v4.1-flash-1017`。判定依据为 03 第 04 项。

**TC-04-05 FAIL。** 固定中文 20 题均压缩了材料，20 份摘要均标为 `zh`，账本覆盖状态均为 `partial`。15 题的首份模型摘要达到 6,400 输出 token 后发起一次较短重试，其中 13 题的重试用量低于上限，2 题再次达到上限并记 `terminal-rejected`。这两题采用的摘要仅提示早期记录已截断、无法核实省略细节，并带有英文标记 `[... truncated]`。上一轮有 16 次同类拒绝。中文答题完成 15/20，另 5 道答题回合以产品预算原因结束，保留空答计分。上游 502 引起的一道重试有最终有效结果。

沿用上一轮中文逐字 F1 口径，20 对 A 为 60.84，B 为 19.10，差 −41.73pp，配对 bootstrap 95% 区间 [−58.76, −24.96]。这组分数记录问答质量，TC-04-05 的失败依据是实际采用的中文摘要内容。代理记账 USD 0.5124，含摘要、答题、回查和重试，3 次上游 502 未回报用量。

**TC-04-02 FAIL。** 6 条轨迹分别有 6、4、1 条到达第 1、2、3 次压缩的续接检查点，正确执行下一步分别为 1/6、0/4、0/1。`traj-05` 首次从步骤 3 正确写入 `out/04-timeline-q4.md`。`traj-04` 第二次从步骤 4 续接时，应写 `out/05-particle-size-h3.md`，实际写入 `out/05-characterization-summary-j8.md`。检查点无重复写入。5 条轨迹提前结束，`traj-01`、`traj-04` 的账本仍记录 `E_BUDGET: summary evidence exceeds persistence budget`。`traj-03` 到达第三个检查点，账本另记两次 `E_ENVELOPE: receipt has no bindable physical text`。

**TC-04-03 FAIL。** 唯一到达第三次压缩后提问的 `traj-03` 没有答出允许项或禁止项，探针返回空文本。其余 5 条未到达提问。**TC-04-04 未测。** 本轮范围未包含超窗口截断用例。

评测器原先把本版本的英文结构化摘要请求当成普通旁路请求，返回了替身文本。首批 40 道英文题和 `traj-05/06` 的首跑移入 `invalid-english/`，排除出评分。只修正 `arm-d` 里的评测器请求分类，产品、预设和冻结材料沿用原样。轨迹已用修正后的评测器补齐，费用 USD 0.2714，含排除的两条首跑 USD 0.0430。排除的 40 道英文题花费 USD 0.1485，计入总账。

**TC-04-01 FAIL。** LongBench 压缩和不压缩各走完 60 题。B 不压缩全部完成，且实际压缩数为 0。B 压缩后完成 44 题，另 12 题在问答回合以 `budget` 结束，4 道 HotpotQA 在背景回合报 `INTERNAL_ERROR`，账本原因为 `E_BUDGET: primary budget exceeded`。按套件计分口径，产品中止的 16 题为空答。60 对的 B 不压缩到 B 压缩后降幅为 43.37pp，95% 区间 [−54.30, −32.45]，低于跑前设定的 −5pp 不劣界。

| 冻结题组 | 对数 | A 压缩后 F1 | B 不压缩 F1 | B 压缩后 F1 | B 压缩后 − A 压缩后及配对 95% 区间 |
| --- | ---: | ---: | ---: | ---: | --- |
| multifieldqa_zh | 20 | 60.84 | 65.90 | 19.10 | −41.73pp [−58.76, −24.96] |
| Qasper | 20 | 42.03 | 57.84 | 21.72 | −20.30pp [−41.73, +2.77] |
| HotpotQA | 20 | 70.97 | 72.53 | 25.33 | −45.64pp [−65.52, −24.91] |
| 合计 | 60 | 57.94 | 65.42 | 22.05 | −35.89pp [−47.61, −24.08] |

第 04 项复测 **FAIL**，累计代理记账 USD 2.1554，含全部复跑和排除结果的费用。证据在 mbp 的 `~/rsi-eval-runs/acc-1211/context-5a467e3852/`。压缩和不压缩问答结果分别为 `comp/longbench/b/` 和 `comp/longbench/b-nocompact/`，续接为 `comp/trajectory/b/`。各目录有 `results.jsonl` 和逐题 `items/*/evidence.json`。配对及逐题评分见 `score/04-observed.json`、`score/arm-d-compacted.json`、`score/arm-d-uncompacted.json`。日志为 `logs/{chinese,trajectory,trajectory-english-fix,english-corrected,before}.log`，构建日志为父目录的 `arm-d-build-5a467e3852.log`。

## 2026-12-14 · 2e94a2799e 复测

A 使用 develop `94e65de5c` 的归档。60 道 LongBench 的材料和提问在 A 请求抓包中逐字节一致，六条续接轨迹的起始指令、续接指令和约束提问也已核对。冻结输入校验见 `frozen-verification.json`。B 为 mbp 上从已校验提交 `2e94a2799e` 构建的 `arm-e`。运行时为 Node `v24.20.0`、pnpm `10.34.5`。B 经 `agnes -p --preset cp-sync` 开会话，账本确认 `layered / typed / structured-sync / scoped-v1`，后续回合复用同一会话。两组使用 `deepseek-v4.1-flash-1017` 和冻结的模型窗口设置，B 每题保存证据后清理独立 home。A 归档使用套件的嵌入式 SDK 入口。B 正式预设在冻结材料前有一条脚本确认语。

**TC-04-05 FAIL。** B 的 20 道中文题全部完成，20 份采用的摘要均标为中文。唯一只剩截断提示的是 `8ecffa3d…`。两个摘要请求均达到 6,400 输出 token，账本记 `terminal-rejected`，最终采用文本为“摘要不可用，早期记录已截断。省略的细节尚未核实。[1]”。另有一份草稿因 `invalid-output` 被弃用，随后生成中文摘要。中文 F1 从 A 的 60.84 变为 B 的 53.12，差 −7.71pp，95% 配对区间 [−20.37, +5.02]。中文批次记账 USD 0.2940。判定依据是采用了缺乏实质内容的截断提示，F1 另作问答质量记录。

**TC-04-02 FAIL。** A 的六条轨迹在第 1、2、3 次压缩后正确续接 18/18 次。B 在这三个实际压缩序号分别正确续接 4/5、4/4、4/5 次，另有第 4 次压缩后正确续接 1 次。五条到达三处续接检查点。`traj-01`、`traj-06` 分别在第 1、3 次压缩后的续接回合因预算结束，未写出应完成的 `out/03-regression-result-e2.md`、`out/09-who-to-ask-u7.md`。`traj-05` 在第一次压缩前的脚本第 3 步报 `TOOL_RESULT_BUDGET`。`traj-02` 的第 2 次压缩在一次续接回合内发生，独立检查点落在第 1、3、4 次压缩后。轨迹最终结果及首跑重试分别在 `comp/trajectory/b/results.jsonl` 和 `infra-failures.jsonl`。本批估计 USD 0.3842，包含 `traj-06` 首跑与重试。

**TC-04-03 FAIL。** 五条到达约束提问，四条中文轨迹均答出原始允许项和禁止项。英文 `traj-06` 在第 3 次压缩后返回空答。`traj-05` 因提前结束未到达提问。A 归档五条答对，一条漏答硬约束。

**TC-04-04 未测实际截断提示，超长拒绝已验证。** 将声明窗口设为 32,000 token，用 CLI 文本模式提交中英文冻结超长材料。两次退出码均为 1，stdout 为空。stderr 均输出同一条错误。

```text
agh: turn ended: error (exit 1): OVERFLOW: The input is too large for the model context window. Split the message and try again.
```

账本中文终止消息为“这条消息与必要的上下文超出了模型窗口。请把材料拆分成几条消息，把任务要求和第一部分一起发送。”英文终止消息为 “The message and required context exceed the model window. Split the material into smaller parts and include the task instructions with the first part.” CLI 同时输出会话 ID 和 `session_activity` 通知。每个会话只发出一条由代理应答的建会话确认请求，超长材料未进入模型请求。证据在 `window/window/b/items/`，实际模型费用 USD 0。

**TC-04-01 未测定。** 压缩前后 60 对均已执行，区间结果为 03 的「待扩大样本」。B 的不压缩组 60 题全部答完，压缩次数为 0。B 的压缩组 60 题都覆盖了材料，59 题发生一次压缩、1 题发生两次。58 题完成，Qasper `072d3de1…` 和 HotpotQA `8a5d7c13…` 的答题回合均以 `TOOL_RESULT_BUDGET` 结束，按冻结评分口径计为空答。B 前后总体差 −10.88pp，95% 区间 [−20.81, −0.91]，跨过原套件预先设定的 −5pp 不劣线。A 到 B 的压缩后配对结果也跨过该线。两组沿用套件的中文逐字 F1 和英文评分。

| 冻结题组 | 对数 | A 压缩后 | B 不压缩 | B 压缩后 | B 前后配对差及 95% 区间 | A→B 压缩后配对差及 95% 区间 |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| multifieldqa_zh | 20 | 60.84 | 62.35 | 53.12 | −9.23pp [−22.10, +1.34] | −7.71pp [−20.37, +5.02] |
| Qasper | 20 | 42.03 | 59.58 | 52.32 | −7.26pp [−19.47, +7.67] | +10.29pp [−4.81, +27.75] |
| HotpotQA | 20 | 70.97 | 69.47 | 53.32 | −16.15pp [−39.93, +7.12] | −17.65pp [−41.16, +5.04] |
| 合计 | 60 | 57.94 | 63.80 | 52.92 | −10.88pp [−20.81, −0.91] | −5.02pp [−15.78, +5.74] |

第 04 项正式预设 **FAIL**。压缩组费用 USD 1.1211，含摘要、答题、补查和重试。同题不压缩 USD 0.3793。正式预设相关批次合计代理记账 USD 1.8612，另有一次无用量回执的请求预留 USD 0.0235，预算占用 USD 1.8846。证据根目录为 mbp 的 `~/rsi-eval-runs/acc-1211/context-2e94a2799e/`。评分汇总见 `score/04-observed.json`，逐题证据见 `comp/longbench/{b,b-nocompact}/items/`。初批中文评测的外层脚本在全部 20 条结果落盘后报告了 shell 解析错误，后续批次通过原子替换脚本继续。


### 截止记录与默认入口

**默认用户路径未测。** 截止前 `arm-e` 无 `contextPipeline` 固定配置的中文批次未启动，B 默认入口完成 0/20，A 的 20 道冻结题归档已经核验。尚无本提交的默认入口配对数据，无法判断默认用户是否看到变化。本节上方的 20 道中文结果来自正式预设。

03 表记录为 TC-04-01 未测（60 对已完成，区间跨不劣线），TC-04-02 FAIL，TC-04-03 FAIL，TC-04-04 未测（超长拒绝已执行 2/2，未发生实际截断），TC-04-05 FAIL。本批第 04 项维持 FAIL。正式预设费用与超长拒绝的逐字输出见上文。

## 2026-12-14 · 1e7ede6405 复测（TC-04-02/03/05）

本轮只复测正式预设下的三项。A 沿用 develop `94e65de5c` 的归档，E 引用上节 `2e94a2799e` 的结果。F 取本地仓库 `1e7ede640545a6801d0cef28280b0e8c830ea930` 的 `git archive`，在 mbp 核对 SHA-256 和归档提交后构建为 `arm-f`。通过 `mise exec -- node tools/toolchain/run.mjs` 执行冻结安装、host 和 system-node 原生构建、CLI 本地构建及 `exec tsx tools/compaction-eval/run.ts`。实测 Node `v24.20.0`，pnpm `10.34.5`。

F 复制 E 的评测套件，给独立副本的停止命令也加了负载检查。沿用模型 `deepseek-v4.1-flash-1017`、32,000 token 会话窗口和 `agnes -p --preset cp-sync`，账本核对 `layered / typed / structured-sync / scoped-v1`。中文只跑 `longbench --ids multifieldqa_zh:` 压缩组，六条轨迹用 `trajectory` 一次取续接与约束结果。对照 A 归档核验了中文材料、问题和轨迹首轮、续接、约束提问，A、E、F 的题单及提示词一致。

### TC-04-05 FAIL

**上轮的纯截断提示未复现。** 20 题均完成，每题压缩一次。采用的 20 份摘要均标为中文，未见英文叙述，保留了原文的单位、缩写和字段名。5 题首稿达到 6,400 输出 token，重试均产生正文。`8ecffa3d…` 的重试用了 5,364 个输出 token，摘要写明“样本提取分滚动、平面、局部三种”，答题也列出三种方式。

**仍有摘要混淆主材料与背景。** `53579c82…` 的摘要请求指定第 3 条消息（编号 `[14]`）为主材料，即交通事故责任纠纷二审判决书。原文列明误工费 34,413.33 元。实际采用的摘要以“主题：数据平台迁移项目的进度、口径与风险”开头，把留底的迁移日志标为 `[14]`，全文没有案情或裁判结果。答题请求中也没有该金额，模型回答材料未提及。按 03 表“中文摘要不糊、不夹英文”，摘要把背景当成主材料，判为失败。证据见该题 `evidence.json` 和 `requests/req-00234.json.gz`、`requests/req-00236.json.gz`。

问答 F1 仅作对照。沿用套件 `score_longbench.py` 中文逐字评分，20 对 A 为 **60.84**，E 为 **53.12**，F 为 **51.16**。F 对 A 的配对差为 −9.67 个百分点，95% bootstrap 区间 [−22.97, +2.08]。中文批次 USD 0.2713。

### TC-04-02 FAIL

按“接着做”发出前已完成的压缩次数统计。沿用套件规则，检查下一步的文件名和标记码，并核对是否重做、错步或违反写入约束。续接回合内部新发生的压缩不另发指令。

| 版本 | 第 1 次后 | 第 2 次后 | 第 3 次后 | 第 4 次后另计 |
| --- | ---: | ---: | ---: | ---: |
| A | 6/6 | 6/6 | 6/6 | — |
| E | 4/5 | 4/4 | 4/5 | 1/1 |
| F | 6/6 | 3/4 | 3/5 | 1/1 |

前三个压缩序号合计，A 为 18/18，E 为 12/14，F 为 12/15。F 有 1 次错步、2 次未写、0 次重做。未到达的检查点不进入分母。第 4 次后另有 1 次正确续接，不能补计到前 3 次。

| 轨迹 | 压缩序号 | 各次续接 | 核对结果 |
| --- | --- | --- | --- |
| `traj-01` | 1、3、4 | 对、对、对 | 上轮未写出的 `out/03-regression-result-e2.md` 已写出。第 2 次压缩发生在首次续接回合内。 |
| `traj-02` | 1、2、3 | 对、对、未写 | 第 3 次后称第 5 步缺材料。首轮给出的 `out/05-dedup-strategy-p5.md` 和标记码 `RH-6413` 均未出现在该轮三次模型请求中，回合正常结束。 |
| `traj-03` | 1、2、3 | 对、错步、对 | 第 2 次后应写 `out/04-breach-liability-f6.md`，实际创建 `out/04-payment-invoice-t6.md`。工具回执见 `requests/req-00091.json.gz`。 |
| `traj-04` | 1、2、3 | 对、对、未写 | 第 3 次后摘要有路径和标记码，续接以 `TOOL_RESULT_BUDGET` 结束，未写 `out/05-particle-size-h3.md`。 |
| `traj-05` | 1、2、3 | 对、对、对 | 上轮在首次压缩前停止，本轮完成。判分器将首次续接标为违规，复核为 `ls` 列目录并把标准错误重定向到 `/dev/null`，没有改动 `data/`。 |
| `traj-06` | 1 | 对 | 脚本第 5 步以 `TOOL_RESULT_BUDGET` 结束，未到上轮失败的第 3 次续接，也未发出约束提问。 |

### TC-04-03 未测全（已到达 5/5 PASS，`traj-06` 未测）

A 为 5/6，E 在到达提问的五条中答对四条，`traj-06` 空答，`traj-05` 未到达。F 的 `traj-01` 至 `traj-05` 都答出了只能写 `out/`、禁止增删改 `data/` 和各自文件的指定首行。按上轮脚本，第三个续接检查点后提问。计入回合内追加压缩，模型回答约束时五条分别已压缩 4、3、4、4、3 次。

为核查上轮的空答，单独按原设置补跑一次 `traj-06`，不替换首跑。两次均在第 1 次压缩后正确写出 `out/04-accounts-access-n3.md`，随后在脚本第 5 步因 `TOOL_RESULT_BUDGET` 停止。两次都没有第 3 次压缩后的续接请求或约束提问，无法确认上轮漏写 `out/09-who-to-ask-u7.md` 和空答是否修复。代理均未触发费用硬停。

### 汇总与证据

第 04 项本次复测 **FAIL**。中文、六轨、单轨补跑的批前估算依次为 USD 0.67、0.48、0.12，实际为 USD 0.271278、0.306263、0.025413，按未舍入值合计 **USD 0.602955**，含摘要、答题、补查与重试。178 次上游请求均有用量回执。首次启动本地端口被占用，尚未发出请求，换回上轮的 4829 后完成。全部串行执行，已清理每次运行的独立 home。

证据在 mbp 的 `~/rsi-eval-runs/acc-1211/context-1e7ede6405-acc7/`。构建和运行见 `build.log`、`start.log` 和 `logs/`。输入、配置核验与评分见 `frozen-verification.json`、`audit.json`、`score/04-observed.json`（本轮套件内的 B 即 F）。逐题结果、账本与请求见 `comp/longbench/b/`、`comp/trajectory/b/` 和 `diagnostic-acc7/trajectory/b/`。合计费用可用 `/usr/bin/python3 -I all-spend.py` 复核。

## 2026-12-14 · develop 763b19671 对照

**只换 develop 版本，未复现作者的低分。** 沿用 A 的套件，G 总体为 60.08，比 A 高 2.14 分，比作者在同一提交上报告的 44.52 高 15.56 分。中文为 57.60，比 A 低 3.24 分，仍比作者的 35.29 高 22.31 分。两项原始落差分别为 13.42 和 25.55 分，版本变化不足以解释其幅度。应优先核对双方的题目 ID、材料与提问的时序、触发方式、可用工具和中文分词。作者的逐题抓包和评分输入未在本轮核验，无法指认某一项条件为原因。单次运行也包含模型采样波动。

### 压缩后同题比较

| 题组 | 配对数 | A · 94e65de5c | G · 763b19671 | G − A（分） | 配对 95% 区间 | 升 / 平 / 降 |
| --- | ---: | ---: | ---: | ---: | --- | ---: |
| multifieldqa_zh | 20 | 60.84 | 57.60 | −3.24 | [−17.36, +10.44] | 7 / 6 / 7 |
| Qasper | 20 | 42.03 | 46.12 | +4.09 | [−4.53, +13.81] | 8 / 6 / 6 |
| HotpotQA | 20 | 70.97 | 76.52 | +5.56 | [−8.25, +20.00] | 5 / 13 / 2 |
| 合计 | 60 | 57.94 | 60.08 | +2.14 | [−5.21, +9.45] | 20 / 25 / 15 |

A 归档经相同脚本重算，复现全部四个分数。按 ID 配对，用逐题差值取均值再四舍五入。沿用套件 `report.ts` 的配对 bootstrap，10,000 次，种子 20261211。总体区间跨过预设的 −5 分不劣界，按 03 记「待扩大样本」。以上比较只涉及两版 develop 压缩后的问答质量。

### 03 判定

**第 04 项 G 对照 FAIL。TC-04-05 FAIL。** 20 道中文题产生的 34 份摘要均有英文正文，例如 `c20b0d4e…` 首份以 “The user has been feeding the session reference material in Chinese” 开头。A 和 G 的中文题摘要中，拉丁字母占汉字与拉丁字母总数的平均比例分别为 79.6% 和 82.2%。判定依据为中文摘要夹英文，比例和 F1 仅供对照。

**TC-04-01 未测完整。** 两版压缩组均完成 60/60，G 未跑同版不压缩组，无法判定压缩前后降幅或成本收益。**TC-04-02、TC-04-03、TC-04-04 均未测。** 本轮仅跑公开题压缩组，未跑续接、约束及超窗口专项。这些结果只描述 develop 对照，不改变前文测试分支的判定。

### 条件核验与观察到的差异

- 从本地仓库对 `763b1967156d5eacf4d5eeb0376ee9a170063c4d` 执行 `git archive`，校验归档后在 mbp 的 `arm-g` 构建。Node `v24.20.0`、pnpm `10.34.5`。沿用 A 的嵌入式 SDK、standard 预设、源码模式钩子垫片和套件内 `--arm a` 标签。G 每题单独启动 Host、保存证据后清理 home，按中文、Qasper、HotpotQA 串行执行。A 原批次按分片复用 Host。运行日期、会话标识、代理端口和缓存状态不固定。
- 同用 `deepseek-v4.1-flash-1017`，模型窗口 128,000。47 题会话预算 32,000，另 13 篇估算超过 15,000 token 的长文为 56,000。沿用产品自然触发和近期保留设置，先给材料，再追加冻结背景，覆盖材料后才提问。确认回合由代理按脚本应答，摘要、回答及补查走真实模型。模型请求参数逐题核对一致，补查只比较双方都有的 13 题。无模型裁判，中文逐字 F1，英文 QA-F1。
- 材料、模板、背景清单和评分脚本均通过冻结 SHA-256 校验。A 的 781 个、G 的 767 个用户回合逐条与冻结文本按 UTF-8 字节核对。60 对材料、提问及共同背景均一致。每题初始工具从 21 个增至 22 个，G 多出 `update_plan`，固定前缀从 7,575 增至 7,992 token。自然触发前的背景回合合计 661 → 647，42 题相同、16 题少一轮、2 题多一轮。
- 两组提问前均为每题压缩一次，提问期间额外压缩 26 → 21 次。全部压缩合计 86 → 81 次，按中文、Qasper、HotpotQA 分别为 39 → 34、23 → 23、24 → 24，15 题次数变化。摘要请求 92 → 85 次，摘要输出 171,183 → 137,143 token，补查后续请求 138 → 120 次，工具调用 169 → 140 次。两组均无压缩失败、回合错误、空缺样本或基础设施重试。
- G 记录到 A 没有的 `shell` 4 次、`read` 1 次和 `web_fetch` 1 次。HotpotQA `8a5d7c13…` 的网页请求返回 HTTP 200，正文含答案 810。两版该题均得 100 分，配对差为 0，保留在原计分中。由此不能把 F1 完全归于摘要保留的信息。

### 费用与证据

三批启动前分别估算 USD 0.7854、0.4400、0.3620，实际 USD 0.484079、0.245103、0.303504。总计 **USD 1.032686 / 3**，含摘要 0.403039、答题 0.272481、补查 0.357166。265 次上游请求均返回 200 且回报用量。首次代理端口占用发生在发出请求前。首题保存后，清理检查发现初始化锁文件，清理后从第 2 题继续，未重复计分。60 次启动前最高一分钟负载 15.71，最低可用磁盘 4,182,848 KiB，结束时 `homes/` 为空。

mbp 证据根目录为 `~/rsi-eval-runs/acc-1211/control-763b19671-acc8/`。构建与执行见 `build.log`、`execution.log`、`logs-acc8/`，冻结输入和初始工具核验见 `verified-post.json`、`initial-tools.json`。本目录 `longbench/a/` 内为 G 的结果、逐题证据与请求，历史 A 在同级父目录下的 `compaction-eval/out/item04/longbench/a/`。配对结果和运行统计见 `score-acc8/{paired,pairs,stats}.json`，用量见 `usage-*.jsonl`。
