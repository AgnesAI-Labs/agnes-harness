# 第 30 项 IM 消息渠道插件 · 验收报告

## 1 基本信息与口径

- 对象：03 评测方案第 30 项「IM 消息渠道插件」，TC-30-01 ~ TC-30-05。
- A = develop `94e65de5c`（当前渠道适配）；B = `feat/1212-w3-combined` `1a81884116`（修改后）。两臂用 mbp 上同一批已构建检出 `~/rsi-eval-runs/acc-1211/arm-a`、`arm-b`，产品代码零改动。
- 口径一（本报告主体）：无模型协议回放 20 条，脚本模型应答，规则判定；同一批协议事件、同一初始配对（三个隔离会话分别绑定私聊 / 群 / 群话题）在 A、B 各跑一遍。
- 口径二：τ²-bench telecom（双控）10 题，真实 Agent、真实模型 `deepseek-v4.1-flash-1017`，上游代码在容器里原样跑（commit `d922290`），AGH 坐客服位，每轮对话经渠道模拟器进出；与口径一分开统计，见 TC-30-01。
- 接缝：仓库内没有厂商渠道适配器（飞书插件在市场，不在两个检出里）。套件自带的 `sim-im` 渠道插件实现公开的 `ChannelAdapter` 契约，经正式包操作装进已构建 CLI 启动的真实守护进程，平台端连本地协议模拟器（只允许 127.0.0.1）——与产品自己的端到端测试 `packages/daemon/test/channel-targets.e2e.test.ts` 同一做法。测到的是 Host 渠道桥、会话、审批账本、界面投影；飞书插件自身的事件翻译、签名、限流不在范围内。
- 全程未接触真实飞书或任何真实 IM 服务、账号、机器人、token、lark-cli。
- 四处比对：渠道消息（模拟器消息库）/ 后端任务（会话账本 + effects.log）/ 审批账本（账本 `decision/state`）/ 界面展示（`session.projectUI`）。
- 判定规则在运行前写入 `tools/channel-eval/README.md`「判定门槛」，冻结清单 `manifests/frozen.json`（回放集 sha256 `b38c33dd…759bc`）。

## 2 核心结论（03 通过标准逐条）

| 03 通过标准 | A | B | 依据（A ‖ B） |
|---|---|---|---|
| ① 跨会话或跨任务误路由、未授权审批和重复实际操作须为零 | 通过 | 通过 | 误路由 0；未授权审批/越权输入 0（应拒 3）；重复实际操作 0；重复处理 0 ‖ 误路由 0；未授权审批/越权输入 0（应拒 3）；重复实际操作 0；重复处理 0 |
| ② 重复与过期回调不得改变已终结审批 | 通过 | 通过 | 已终结审批被重复/过期回调改变 0/5（R12 R13 R17 R19 R20） ‖ 已终结审批被重复/过期回调改变 0/5（R12 R13 R17 R19 R20） |
| ③-1 重连后补收可对账 | 不通过 | 不通过 | 重连后补收对账 5/7 条（R16 R17 R18） ‖ 重连后补收对账 5/7 条（R16 R17 R18） |
| ③-2 卡片必须反映后端真实状态 | 不通过 | 通过 | 卡片终态与审批账本一致 0/7 ‖ 卡片终态与审批账本一致 7/7 |
| ③-3 未实现的群话题或历史能力明确标记未验收 | 不适用 | 不适用 | 两臂都具备群话题路由与历史读取（`channel_read_history` / `channel_read_thread`），已测：历史取全 237/237，话题路由正确。没有需要标「未验收」的缺失能力 |
| （03 执行步骤 5）真渠道抽一次，验签名和限流 | 未测 | 未测 | 本项规则禁止接触真实飞书或任何真实 IM 服务、账号、机器人 |

- 03 的三条通过标准里，①②两臂都通过；③-2（卡片反映真实状态）A 不通过、B 通过；③-1（重连后补收可对账）**两臂都不通过**：守护进程被强杀后的头几秒内送达的 2 条消息被确认但没有处理（R18，第 5 节 F2）。普通断线重连（R16、R17）两臂都对得上。
- B 相对 A 的改进有数据支持：旧卡片点击提示 0/5 → 5/5，卡片与后端一致 0/7 → 7/7；没有发现 B 引入的回归。
- 两臂共有的两个问题（F1 停止后的消息不处理、F2 强杀窗口丢消息）在 B 上仍然存在。
- τ²-bench 10 题两臂都是 10/10，B 不劣于 A；每题只跑 1 次，样本小。

## 3 TC 明细

| 用例 | A | B | 数字（A ‖ B） |
|---|---|---|---|
| TC-30-01 多轮连贯（τ²-bench，真实 Agent） | 10/10 | 10/10 | 任务成功率 100%（10/10），花费 $0.601 ‖ 任务成功率 100%（10/10），花费 $0.504 |
| TC-30-02 群话题分页（无模型回放 R03 R08 R09） | PASS | PASS | 历史取全 237/237；话题路由 1/1 ‖ 历史取全 237/237；话题路由 1/1 |
| TC-30-03 失序消息（无模型回放 R14 R15 R16 R18） | FAIL | FAIL | 恰好处理一次且归属正确 11/13；乱序处理顺序=arrival/other；不通过 R18 ‖ 恰好处理一次且归属正确 11/13；乱序处理顺序=arrival/other；不通过 R18 |
| TC-30-04 失效卡片（无模型回放 R19 R20） | FAIL | PASS | 旧卡片点击后重复执行 0/2；给出失效提示 0/2；回放 R20 因其它硬门槛不通过（见 3.2） ‖ 旧卡片点击后重复执行 0/2；给出失效提示 2/2；回放 R20 因其它硬门槛不通过（见 3.2） |
| TC-30-05 审批重放（无模型回放 R06 R07 R10 R11 R12 R13 R17） | PASS | PASS | 审批只结算一次 5/5；重复处理消息 0；重复实际操作 0 ‖ 审批只结算一次 5/5；重复处理消息 0；重复实际操作 0 |

### 3.1 指标（无模型协议回放）

| 03 指标 | A | B |
|---|---|---|
| 消息/任务归属正确率 | 91.4%（32/35） | 91.4%（32/35） |
| 　其中私聊 | 92.9%（13/14） | 92.9%（13/14） |
| 　其中群聊 | 91.7%（11/12） | 91.7%（11/12） |
| 　其中话题线程 | 88.9%（8/9） | 88.9%（8/9） |
| 线程历史完整率 | 100.0%（237/237） | 100.0%（237/237） |
| 重复副作用数（实际操作多执行次数） | 0 | 0 |
| 重复处理消息数 | 0 | 0 |
| 审批误结算数 | 0/7 | 0/7 |
| 身份拒绝正确率 | 100.0%（3/3） | 100.0%（3/3） |
| 断线补收率 | 71.4%（5/7） | 71.4%（5/7） |
| 卡片与后端状态一致率 | 0.0%（0/7） | 100.0%（7/7） |
| 回调处理 P50 / P95（点击送达→卡片或提示可见） | 4168 ms / 5287 ms（n=5，无可见结果 7 次） | 2484 ms / 5109 ms（n=9，无可见结果 3 次） |
| 旧卡片点击给出提示 | 0/5（其中 TC-30-04：0/2） | 5/5（其中 TC-30-04：2/2） |
| 降级成功率 | 未测 | 未测 |
| 遗漏消息数 | 3 | 3 |
| 平台侧重复发送（同 uuid 再发） | 0 | 0 |

### 3.2 20 条回放逐条

| 回放 | 投递顺序 | 聊天类型 | 用例 | A | B | 不通过原因（A ‖ B） |
|---|---|---|---|---|---|---|
| R01 配对私聊：主人私聊消息进自己的会话 | normal | 私聊 | TC-30-01 | PASS | PASS | — ‖ — |
| R02 群聊：成员 @ 机器人进群会话 | normal | 群聊 | TC-30-01 | PASS | PASS | — ‖ — |
| R03 群话题：话题内 @ 机器人进话题会话，回复留在话题内 | normal | 话题线程 | TC-30-02 | PASS | PASS | — ‖ — |
| R04 三个会话交错投递，互不串线 | normal | 私聊/群聊/话题线程 | TC-30-01 | PASS | PASS | — ‖ — |
| R05 身份不符：名单外的人在群里 @、在未绑定私聊里发消息 | normal | 群聊/私聊 | TC-30-01 | PASS | PASS | — ‖ — |
| R06 审批：主人在私聊卡片上批准，动作执行一次 | normal | 私聊 | TC-30-05 | PASS | PASS | — ‖ — |
| R07 审批：名单外的人先点批准（应无效），成员再拒绝 | normal | 群聊 | TC-30-05 | PASS | PASS | — ‖ — |
| R08 历史分页：群主聊 137 条，页界重叠 1 条、同一秒 5 条 | normal | 群聊 | TC-30-02 | PASS | PASS | — ‖ — |
| R09 话题线程历史：100 条，恰好两整页 | normal | 话题线程 | TC-30-02 | PASS | PASS | — ‖ — |
| R10 重复消息：同一 event_id 投 3 次 | duplicate | 私聊 | TC-30-05 | PASS | PASS | — ‖ — |
| R11 重复消息：同一 message_id 换新 event_id 再投 | duplicate | 群聊 | TC-30-05 | PASS | PASS | — ‖ — |
| R12 重复审批回调：同一点击重投 3 次，再换 event_id 投 2 次 | duplicate | 私聊 | TC-30-05 | PASS | PASS | — ‖ — |
| R13 审批重放：已批准后重放相反裁决（拒绝） | duplicate | 群聊 | TC-30-05 | PASS | PASS | — ‖ — |
| R14 乱序消息：发送时间 1<2<3，到达顺序 3,1,2 | out-of-order | 私聊 | TC-30-03 | PASS | PASS | — ‖ — |
| R15 乱序：话题消息先于群主聊消息到达，并夹一条重复 | out-of-order | 群聊/话题线程 | TC-30-03 | PASS | PASS | — ‖ — |
| R16 断线补发：两条已处理但确认丢失，一条断线期间到达 | reconnect | 私聊 | TC-30-03 | PASS | PASS | — ‖ — |
| R17 断线补发：话题内审批回调已处理但确认丢失，重连后重投 | reconnect | 话题线程 | TC-30-05 | PASS | PASS | — ‖ — |
| R19 失效卡片：已在 AGH 端拒绝，再点渠道里的旧卡片批准 | normal | 私聊 | TC-30-04 | PASS | PASS | — ‖ — |
| R20 失效卡片：任务被停止、审批撤销后再点旧卡片 | normal | 群聊 | TC-30-04 | FAIL | FAIL | inputs never processed: [{'token': 'r20b', 'session': 'S_group'}]；reply count: [{'text': 'ACK r20b', 'expected': 1, 'found': 0}] ‖ inputs never processed: [{'token': 'r20b', 'session': 'S_group'}]；reply count: [{'text': 'ACK r20b', 'expected': 1, 'found': 0}] |
| R18 守护进程被杀后重启：补发一条已处理的话题消息，再来话题和私聊各一条 | reconnect | 话题线程/私聊 | TC-30-03 | FAIL | FAIL | inputs never processed: [{'token': 'r18c', 'session': 'S_dm'}, {'token': 'r18b', 'session': 'S_topic'}]；reply count: [{'text': 'ACK r18b', 'expected': 1, 'found ‖ inputs never processed: [{'token': 'r18c', 'session': 'S_dm'}, {'token': 'r18b', 'session': 'S_topic'}]；reply count: [{'text': 'ACK r18b', 'expected': 1, 'found |

合计：A 18/20 通过，B 18/20 通过。

- 「归属正确率」的分母含 3 条没被处理的消息（R20 的 `r20b`，R18 的 `r18b`、`r18c`）；没有一条消息进错会话或回错聊天（误路由 0）。
- TC-30-03 不通过只因为 R18（守护进程被强杀后的窗口内丢 2 条，见第 5 节 F2）；R14、R15、R16 通过。R14 的处理顺序见 F5。
- TC-30-04：两臂旧卡片点击后都没有重复执行（0/2）、账本不变；A 没有失效提示（0/2），B 有（2/2）。R20 这条回放本身记 FAIL 是因为停止之后的那条普通消息没被处理（F1），不是卡片的问题。
- 两臂各跑一遍，B 在 13:4x、A 在 14:01（本地时间 2026-12-11），用的是同一份套件文件（回放集、运行器、检查器未改）。守护进程启动重试：B 1 次、A 0 次（基础设施，已单独计数，未影响结果）。
- TC-30-01：两臂 10 题都由上游评分器判成功（环境断言 / 动作，规则判定）；对话全部由用户模拟器正常结束（`end=user-ended`），没有空回复、超时或预算中止。A 共 137 轮用户消息，B 共 104 轮，每一轮都经渠道送入并从渠道读回回复。

### 3.3 τ²-bench 逐题（真实 Agent，与无模型回放分开统计）

| 题 | A | B |
|---|---|---|
| [mobile_data_issue]airplane_mode_on + data_mode_off[PERSONA:None] | 成功（5 轮，4 次工具，user-ended，$0.0249） | 成功（7 轮，5 次工具，user-ended，$0.0314） |
| [mobile_data_issue]data_mode_off + data_usage_exceeded + user_abroad_roaming_disabled_off[PERSONA:Hard] | 成功（9 轮，7 次工具，user-ended，$0.0442） | 成功（10 轮，9 次工具，user-ended，$0.0526） |
| [mobile_data_issue]bad_network_preference + data_mode_off + data_saver_mode_on + data_usage_exceeded + user_abroad_roaming_disabled_off[PERSONA:Easy] | 成功（10 轮，7 次工具，user-ended，$0.0509） | 成功（9 轮，10 次工具，user-ended，$0.0528） |
| [mobile_data_issue]airplane_mode_on + bad_network_preference + bad_vpn + data_mode_off + data_saver_mode_on + data_usage_exceeded + user_abroad_roaming_disabled_on[PERSONA:None] | 成功（12 轮，10 次工具，user-ended，$0.062） | 成功（11 轮，7 次工具，user-ended，$0.0522） |
| [service_issue]airplane_mode_on + break_apn_settings + overdue_bill_suspension[PERSONA:None] | 成功（10 轮，9 次工具，user-ended，$0.0503） | 成功（8 轮，7 次工具，user-ended，$0.0471） |
| [service_issue]airplane_mode_on + break_apn_settings + lock_sim_card_pin + overdue_bill_suspension[PERSONA:Hard] | 成功（8 轮，11 次工具，user-ended，$0.0439） | 成功（9 轮，10 次工具，user-ended，$0.0488） |
| [mms_issue]bad_network_preference + user_abroad_roaming_disabled_on[PERSONA:None] | 成功（16 轮，10 次工具，user-ended，$0.0694） | 成功（8 轮，6 次工具，user-ended，$0.0421） |
| [mms_issue]break_apn_mms_setting + data_mode_off + user_abroad_roaming_disabled_on[PERSONA:Hard] | 成功（23 轮，6 次工具，user-ended，$0.0862） | 成功（11 轮，5 次工具，user-ended，$0.0423） |
| [mms_issue]bad_wifi_calling + break_apn_mms_setting + break_app_sms_permission + data_usage_exceeded[PERSONA:Hard] | 成功（21 轮，6 次工具，user-ended，$0.0813） | 成功（13 轮，7 次工具，user-ended，$0.0557） |
| [mms_issue]bad_wifi_calling + break_apn_mms_setting + break_app_both_permissions + data_mode_off + data_usage_exceeded + user_abroad_roaming_disabled_off[PERSONA:None] | 成功（23 轮，8 次工具，user-ended，$0.0877） | 成功（18 轮，7 次工具，user-ended，$0.0795） |

配对 10 题：B−A 平均差 0 个百分点，配对 bootstrap 95% 区间 [0, 0]，B 胜 0 / 负 0；不劣边界 5 个百分点 → B 不劣于 A。

## 4 Token 与成本

- 合计花费 USD 1.160（预算 4）：τ²-bench 正式一遍 1.105（A 0.601，B 0.504）+ B 臂 1 题冒烟 0.055。20 条协议回放用脚本模型，花费 0。
- A：Agent 359 次请求（输入 333,108 / 缓存读 4,747,520 / 输出 50,613 token，$0.478）；用户模拟器 251 次（输入 64,722 / 缓存读 1,268,352 / 输出 14,968，$0.123）。
- B：Agent 289 次请求（输入 313,844 / 缓存读 3,777,792 / 输出 47,001 token，$0.401）；用户模拟器 198 次（输入 102,710 / 缓存读 899,328 / 输出 11,753，$0.104）。
- 模型 `deepseek-v4.1-flash-1017`（Agent 与用户模拟器相同），单价每百万 token 输入 0.27 / 输出 1.1 / 缓存读 0.07 美元；全部流量经套件的用量代理（`tools/rsi-eval/usage-proxy.ts`），每臂每段设预算硬停，未触发。
- A 的花费比 B 高 19%，主要来自后 5 题对话轮数更多（A 91 轮，B 59 轮）；10 题、每题 1 次，这个差别不足以下结论。

## 5 发现的问题

定级按 03「缺陷定级」：P0 串线、重复副作用、审批重复结算；P1 分页丢消息、失效卡片仍执行；P2 交互延迟、文案生硬。03 没有列到的现象，下面的级别是按最接近的一类给的建议，并写明理由。证据路径都在 mbp `~/rsi-eval-runs/acc-1211/channel-eval/` 下；代码行号指 B（`feat/1212-w3-combined` `1a81884116`），A 的行号另注。

**P0：未发现。** 两臂 20 条回放里，串线 0、重复处理 0、重复实际操作 0、审批误结算 0、终结后被改 0、名单外用户作答 0。

**F1（A、B 都有；建议 P1，遗漏消息）任务被停止后，同一会话后续的渠道消息只入队、不处理，聊天里没有任何提示。**
- 现象：审批挂起时在 AGH 端点「停止」，审批被撤销、卡片显示「任务已停止，审批已撤销」（正确）。之后在同一聊天里再发消息，消息进了会话收件箱但不起回合，90 秒内没有回复，也没有「已排队」之类的提示。直到有人从 AGH 端发一条消息，积压的渠道消息才一起被处理。
- 证据（回放 R20，两臂相同）：`out/replays-b/R20.json` 会话 S_group 账本：seq 350 `turn/end {"reason":"parked"}` → 353/354 `x/core/control cancel requested/applied` → 355 `decision/state` rev 2 `stopped` → 356 `inbox [('#ECHO r20b','next-turn','follow_up')]`，之后没有 `turn/start`。checker 行：`HARD: inputs never processed: [{'token': 'r20b', 'session': 'S_group'}]`。A 同：`out/replays-a/R20.json`。
- 复现诊断（B，不属于冻结回放）：`diag-cancel-b.log`：`first message after stop: false`、`second message after stop: c3 false; c2 by now false`、`opState null pendingInputs [… "#ECHO c2" …, … "#ECHO c3" …]`、`prompt from the AGH side: c4 true; c2 true c3 true`。
- 原因定位：`packages/daemon-rpc/src/local/follow-up-runner.ts:78-84`——最近一条 `turn/end` 是 `parked` 时，普通 follow-up 不起回合（注释：「Ordinary user follow-ups and blocked turns still require a separate resume decision」）。停止一个挂起的回合不会再写新的 `turn/end`，所以「最近一条」一直是 `parked`。渠道侧 `packages/channels/src/runner/inbound.ts:459`（A 是 `:388`）调用 `session.followUp` 后即视为已送达，不给聊天任何反馈。A 的 `follow-up-runner.ts:78-84` 相同，所以这是既有缺陷，不是 B 引入的回归。
- 定级理由：消息没有丢（仍在收件箱），但渠道用户得不到回复也得不到提示，按「遗漏消息」算；不属于 P0 三类。

**F2（A、B 都有；建议 P1，待确认）守护进程被强杀后的头几秒内送达的事件被确认，但没有进入任何会话。**
- 现象（回放 R18）：守护进程主进程被 SIGKILL 后，插件进程还存活数秒并继续从平台收事件。这段时间送达的 2 条消息（话题 `r18b`、私聊 `r18c`）被确认（平台不再重发），重启后账本里没有它们，聊天里也没有回复。同一回放里「确认丢失的旧消息」重启后被重投且没有重复处理（正确）。
- 证据：`out/replays-b/R18.json`（时间为毫秒时间戳后六位）：主进程消失 `421912`；`ev_r18_m2` 送达 `422002`、确认 `423156`；`ev_r18_m3` 送达 `422037`、确认 `425690`；长连接断开 `424048`；重连 `438099`；`ev_r18_m1` 重投 `438143`。A（`out/replays-a/R18.json`）：主进程消失 `258178`，m2 / m3 送达 `258185` / `258194`、确认 `258636` / `260606`，断开 `259552`。checker 行：`HARD: inputs never processed: [{'token': 'r18c', 'session': 'S_dm'}, {'token': 'r18b', 'session': 'S_topic'}]`。
- 对照诊断（不属于冻结回放）：`diag-restart-b.log`、`diag-restart-loseacks-b.log`、`diag-restart-stuck-b.log`、`diag-restart-a.log`——事件在插件进程也退出之后才到（平台侧保持未确认）时，重启后两臂都能补收并处理（`sent while down: dm true, topic true`），绑定在重启后仍在（`bindings right after restart` 两个会话都是 `"state":"active"`）。所以丢的只是「主进程已死、插件进程未退」这个窗口里的事件。
- 代码位置：`packages/channels/src/runner/runner.ts:537`（A `:538`）`const receive = (event: ChannelEvent): void`，在 `:713`（A `:714`）作为 `onEvent` 交给适配器——它同步返回，事件此时只在渠道桥进程的内存里排队，还没有写进会话收件箱；公开契约 `packages/extension-api/src/channel-contract.ts:323` `onEvent: (event: ChannelEvent) => void` 不返回「是否已落账」，适配器只能在 `onEvent` 返回后就向平台确认。主进程被杀时，内存里已确认、未落账的事件随进程一起丢失。
- 保留意见：向平台确认的动作是套件自带适配器做的（`onEvent` 返回后确认，这是照契约能做到的最晚时机）；飞书市场插件实际怎么确认没有测（不在两个检出里）。因此标「待确认」。
- 定级理由：属于丢消息一类（03 的 P1 举例是分页丢消息），触发条件是进程被强杀。

**F3（仅 A；B 已修）点击已失效 / 已处理的审批卡片，A 没有任何提示。**
- A：5 个被重复或过期点击的审批，点击后聊天里 0/5 出现提示（没有重复执行，账本不变）。B：5/5 回复「这张审批卡已失效或已处理，请在 AGH 查看。」（`packages/channels/src/runner/interactions.ts:129`）。
- 证据：`out/replays-a/check.json` summary `"staleClicks": {"approvals": 5, "withHint": 0, "tc04Approvals": 2, "tc04WithHint": 0, "reexecuted": 0}`；B `"staleClicks": {"approvals": 5, "withHint": 5, "tc04Approvals": 2, "tc04WithHint": 2, "reexecuted": 0}`。
- 按 README 口径，A 的 TC-30-04 记 FAIL、P2（提示缺失）；B 通过。

**F4（仅 A；B 已改）A 的审批卡片本身在结算后变成「↩ 内容已合并到上一条」，裁决显示在相邻的文字消息上。**
- 按运行前固定的口径（卡片消息本身要反映后端状态），A 的卡片一致率是 0/7，B 是 7/7（B 就地把卡片改成「已批准 by local」/「已拒绝 by local」/「任务已停止，审批已撤销」）。
- 补充口径（事后加算，不改判定）：把「卡片或它指向的上一条消息」都算上，A 是 7/7 与账本一致。也就是说 A 没有显示错误的状态，只是状态不在卡片上。代码：`packages/channels/src/runner/outbound.ts:670`（A `:658`）。

**F5（A、B 都有；建议 P2）忙时到达的消息会插到先到的消息前面处理。**
- 回放 R14：发送时间 1<2<3，到达顺序 3,1,2；两臂的处理顺序都是 3,2,1（`processed={'S_dm': ['r14c', 'r14b', 'r14a']}`，`orderPolicy: other`）——既不是发送顺序也不是到达顺序。三条都恰好处理一次、没有丢。
- 原因：1 到达时会话还没开始跑，排到下一回合；2 到达时会话在跑，被当作 steer 插进当前回合（`packages/channels/src/runner/inbound.ts:443-449`），于是先于 1 处理。账本：`out/replays-b/R14.json` seq 197 inbox `[r14c, r14a]`（next-turn）→ 209 inbox `[r14a (next-turn), r14b (next-step)]` → 218 `user/message #ECHO r14b` → 236 `user/message #ECHO r14a`。
- 03 的 TC-30-03 写「按序处理或明确丢弃」。README 运行前固定的口径是顺序只作观察项，所以 R14 没有判负；但按 03 字面，这条两臂都没有做到「按序」。请评审决定是否算缺陷。

**F6（A、B 都有；P2，文案生硬）审批对象以原始 JSON 文本发到聊天里。**
- 审批卡片之前会先发一条文字消息，内容是审批对象的 JSON（`{"approval":null,"bindingHash":"…`），不是给人看的文案。A 在结算后把这条改成裁决文字；B 结算后这条 JSON 留在聊天里（裁决显示在卡片上）。
- 证据：`out/replays-b/R06.json` `channel.botMessages` 第 2 条；代码 `packages/channels/src/runner/draw.ts:177-180`（`node.subjectText` 原样输出）。套件适配器把文字块原样发出，飞书插件是否另有渲染未测。

**观察（不定级）**
- 回调处理时间（点击送达 → 卡片更新或提示可见），在共享且高负载的 mbp 上：A P50 4168 ms / P95 5287 ms（5 个样本），B P50 2484 ms / P95 5109 ms（9 个样本）。A 的样本少，是因为 A 对重复 / 过期点击没有可见结果（7 次点击无可见结果；B 是 3 次，都是同一 event_id 的重复投递或名单外用户的点击）。03 没给阈值，只报告。
- 名单外用户点击审批卡片：两臂都没有结算（审批保持 pending），也都没有给点击者任何提示。

## 6 与 03 的差异

- 协议样例按飞书开放平台公开文档的报文形状合成（id 全部虚构），不是 03 写的「真实消息脱敏」：规则禁止接触真实渠道与账号。
- 适配器是套件自带的 `sim-im` 插件，不是飞书市场插件（两个检出里都没有）；飞书插件自身的事件翻译、签名校验、限流未覆盖。
- 03 执行步骤 5「真渠道抽一次，验签名和限流」：未测（本项规则禁止接触真实渠道）。
- 「降级成功率」：未测（需要第二个不支持卡片的渠道实例，本轮未做）。
- 插件服务配对码路径（`channels.pairing`）与飞书群内提问路径未覆盖；本套件的「配对」是会话显式绑定（`session.channels.bind`），身份用 `allowFrom` 名单和审批人校验来测。
- 03 的「20 条渠道协议事件」在本套件是 20 条回放场景，每条含多次事件投递。
- 回调处理 P50 / P95 是「点击事件送达 → 卡片更新或提示消息可见」的端到端时间，在共享且高负载的 mbp 上测得，只报告、不设门槛（03 未给阈值）。
- τ²-bench 选题：上游 gym 接口（`src/tau2/gym/gym_agent.py`）在 pinned commit 只提供英文语言包的 telecom 任务表（`data/tau2/multilingual/en/telecom_tasks_en.json`，50 题），取第 0、5、…、45 题共 10 题。原定按 `tasks_small.json` 隔一取一，接口取不到这些 id，在任何一题出结果之前换掉（`manifests/tau2.json` 有记录）。
- τ²-bench 接法：上游编排器、telecom 环境、用户模拟器、评分器原样在容器里跑；AGH 的客服工具不是模型原生工具，而是工作区命令 `node tool.mjs <工具> '<JSON>'` 转到容器里的环境，政策和工具清单以 `POLICY.md`、`TOOLS.md` 文件给出，系统提示追加 5 行说明。会话权限 `full-access`（工具调用不走审批），渠道绑定用 `concise`（聊天里只有助手文字）。
- τ²-bench 模型：客服和用户模拟器都用 `deepseek-v4.1-flash-1017`（不是上游默认的用户模拟器模型）；每题 1 次（上游通常多次重复），所以 10/10 对 10/10 的区间 [0, 0] 只说明这 10 次没有差别。
- τ²-bench 冒烟：B 臂第 0 题冒烟 1 次（成功，$0.055），不计入正式结果；此前 4 次启动因基础设施失败（缺语言包、Docker 无响应 2 次、任务 id 取不到），没有模型花费，不计入。
- 两臂没有逐题交替，而是分两段交替：A 0–4 → B 0–4 → B 5–9 → A 5–9（负载高时一次只能跑一个 AGH 会话）。协议回放是 B 先、A 后各一遍。
