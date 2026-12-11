# channel-eval：03 第 30 项「IM 消息渠道插件」验收套件

对应 03 评测方案第 30 项（TC-30-01 ~ TC-30-05）。两部分，分开统计：

1. **无模型协议回放**（本套件主体）：20 条冻结的渠道协议回放，经本地 IM 协议模拟器投给真实的 AGH 守护进程，
   逐条比对「渠道消息 / 后端任务 / 审批账本 / 界面展示」四处状态。全程不调用任何真实模型。
2. **τ²-bench 多轮任务**（TC-30-01，真实 Agent）：见「与 03 的差异」和报告，本轮状态以报告为准。

**绝对规则**：不连真实飞书或任何真实 IM 服务，不用真实账号、机器人、token、lark-cli。
适配器插件 `sim/plugin/index.mjs` 只接受 `http://127.0.0.1` 的模拟器地址，其它地址直接抛错（`selftest.ts` 第 1 项验证）。

## 接缝说明（先读）

仓库里**没有**任何厂商渠道适配器：飞书插件（`@agnes/channel-feishu`）在市场里，不在 A / B 两个检出中。
渠道功能在仓库里的部分是 Host 侧的渠道桥（`packages/channels`：runner、入站去重、绑定、审批、卡片更新，
以及 `packages/host-extensions` 的 `channel_read_history` / `channel_read_thread`），A→B 的改动也都在这里。
插件与 IM 服务之间唯一的公开接缝是 `ChannelAdapter` 契约（`packages/extension-api/src/channel-contract.ts`）
加 `ctx.profileRuntime.registerChannel`。

所以本套件的做法和产品自己的端到端测试（`packages/daemon/test/channel-targets.e2e.test.ts`）一样：
把一个实现 `ChannelAdapter` 的渠道插件（`sim/plugin/`）通过正式的包操作（inspect → install → trust → enable）
装进**已构建 CLI 启动的真实守护进程**，插件的平台客户端连本地模拟器。产品代码零改动。

含义：测到的是 Host 渠道桥 + 会话 + 审批账本 + 界面投影的真实行为；**测不到**的是飞书插件自己的事件翻译、
签名校验、限流（03 执行步骤 5「真渠道抽一次」本套件不做，标记未测）。

## 前置条件

- 一个已构建的产品检出（`packages/cli/dist/local/agnes.mjs` 存在），套件目录同步到其 `tools/channel-eval/`。
  mbp 上：`~/rsi-eval-runs/acc-1211/arm-a`（A，develop `94e65de5c`）与 `arm-b`（B，`feat/1212-w3-combined` `1a81884116`）。
- Node ≥ 24（mbp 上经 `mise exec --`），Python 3（只用标准库，`python3 -I`）。不新增 npm 依赖。
- 端口 4850–4859（本项专用）：回放用 `<port>` 模拟器、`<port>+1` 脚本模型。
- 运行目录要短（守护进程 Unix socket 路径上限 103 字节），例如 `~/rsi-eval-runs/acc-1211/channel-eval/ra`。
- 回放不需要任何密钥、不需要外网。

## 数据与冻结清单

| 文件 | 内容 |
|---|---|
| `manifests/protocol-replays.json` | 20 条回放：投递步骤、投递顺序、每条的预期（规则化，供检查器用）。由 `gen_replays.py` 生成 |
| `manifests/protocol-samples.json` | 协议样例（每种线上报文一条）：`im.message.receive_v1`、`card.action.trigger`、`im/v1/messages` 列表/发送/更新 |
| `manifests/frozen.json` | 上面两个文件的 sha256（`python3 -I gen_replays.py --check` 校验） |
| `manifests/tau2.json` | τ²-bench 上游提交、所取文件的 sha256、10 道题的 id（若本轮做了 τ² 部分） |

固定对象（A、B 相同）：应用 `cli_sim_a1`，机器人 `ou_bot_sim`；用户 `ou_owner_01`（私聊主人，在名单内）、
`ou_member_02`（群成员，在名单内）、`ou_stranger_09`（不在 `allowFrom` 名单）；私聊 `oc_dm_owner01`、
群 `oc_group_alpha`、群内话题 `omt_topic_t1`。实例配置 `allowFrom=[owner, member]`、`requireMention=true`、
`unboundPolicy=guide`。

**初始配对**（A、B 相同，`run-replays.ts` 启动时做一次）：三个隔离会话 `S_dm` / `S_group` / `S_topic`，
各自用 `session.channels.bind`（`mode=sync`，`capabilities.readHistory=true`）绑定到私聊 / 群 / 话题。
会话由 SDK 客户端按默认预设创建后立即 detach（`channel` 预设只允许 daemon 面，SDK 客户端创建会被拒绝：`PRESET_SWITCH_REJECTED`），
与产品里「在 AGH 打开会话再绑定聊天」的路径一致。

20 条回放（03 的八类 + 身份不符 + 隔离会话）：

| 投递顺序 | 回放 |
|---|---|
| 正常 | R01 配对私聊 · R02 群聊 @ · R03 群话题 · R04 三会话交错 · R05 身份不符（消息） · R06 审批批准 · R07 身份不符（审批）+ 拒绝 · R08 历史分页（137 条，页界重叠 1 条，同一秒 5 条） · R09 话题线程历史（100 条，恰好两整页） |
| 重复 | R10 同 event_id 投 3 次 · R11 同 message_id 换 event_id · R12 重复审批回调 · R13 审批重放相反裁决 |
| 乱序 | R14 私聊三条乱序到达 · R15 话题与群主聊交错乱序 + 夹重复 |
| 断线补发 | R16 确认丢失 + 断线期间到达 · R17 审批回调断线重投 · R18 守护进程被杀后重启补发（最后跑） |
| 失效卡片 | R19 已在 AGH 端处理后点旧卡 · R20 任务停止、审批撤销后点旧卡 |

协议样例是**按飞书开放平台公开文档的报文形状合成**的（id 全部虚构），不是真实消息脱敏，见「与 03 的差异」。

脚本模型（`sim/scripted-model.ts`）不是模型：回复是最新用户消息的固定函数。
`#ECHO t` → `ACK t`；`#ACT t` → 调 shell 工具 `echo t >> effects.log`（要审批；`effects.log` 的行数就是「实际操作」次数）
→ `DONE t` / `REFUSED t`；`#HIST t <起> <止>` → 调 `channel_read_history` 并沿 `nextCursor` 翻到底；
`#THREAD t <话题>` → 调 `channel_read_thread` 同理。每条消息带唯一 token（如 `r04c`），所以串线、重复、丢失都能按 token 精确对账。

## 命令

```bash
# 0. 设备自检（不需要产品；9 项）
node --import tsx tools/channel-eval/selftest.ts --port 4858

# 1. 冻结清单校验
python3 -I tools/channel-eval/gen_replays.py --check

# 2. 回放（在 A、B 两个已构建检出里各跑一次，一次只跑一臂）
#    mbp 上用 when-idle.sh 把关：1 分钟负载 < 22 且根分区可用 ≥ 1.5 GB 才开始；
#    一步到位：when-idle.sh <检出>/tools/channel-eval/run-arm.sh a 4852 replays-a（跑完自动出 check.json）
cd ~/rsi-eval-runs/acc-1211/arm-b
mise exec -- node --import tsx tools/channel-eval/run-replays.ts \
  --arm b --port 4850 --dir ~/rsi-eval-runs/acc-1211/channel-eval/rb \
  --out ~/rsi-eval-runs/acc-1211/channel-eval/out/replays-b
cd ~/rsi-eval-runs/acc-1211/arm-a
mise exec -- node --import tsx tools/channel-eval/run-replays.ts \
  --arm a --port 4852 --dir ~/rsi-eval-runs/acc-1211/channel-eval/ra \
  --out ~/rsi-eval-runs/acc-1211/channel-eval/out/replays-a
#   --only R01,R06 只跑几条；--keep 保留运行目录（默认跑完删除 AGH home）

# 3. 检查（规则判定，无模型、无裁判）
python3 -I tools/channel-eval/check.py --evidence out/replays-a --out out/check-a.json
python3 -I tools/channel-eval/check.py --evidence out/replays-b --out out/check-b.json

# 4. 报告
python3 -I tools/channel-eval/report.py --a out/check-a.json --b out/check-b.json \
  [--tau out/tau/tau-summary.json] [--cost out/tau/cost.json] \
  --meta tools/channel-eval/reports/meta-30.json --out tools/channel-eval/reports
#   第 5 节「发现的问题」是人工写的（要 file:line 证据），放在 meta-30.json 的 findings 里

# 辅助：逐条回放的判定细节（只读）；两个不属于冻结回放的诊断用例（重启 / 停止后发消息）
python3 -I tools/channel-eval/digest.py out/replays-b/check.json
mise exec -- node --import tsx tools/channel-eval/diag.ts --case restart|cancel --dir <短目录> --port 4856
```

### τ²-bench（TC-30-01，真实 Agent、真实模型，只在 mbp 跑）

```bash
# 镜像：上游代码只在容器里跑（pinned commit，见 manifests/tau2.json；无宿主机挂载）
docker build -t channel-eval-tau2:d922290 tools/channel-eval/tau
# 一臂（端口：<base> 模拟器，+1 用量代理，+2 驱动端点，+3 容器）；预算到了就停。
# 机器负载高时容器启动要几分钟：可以先起一个容器两臂共用，再用 CHAN_TAU_URL 指过去：
#   docker run -d --rm --name chan30-tau-env --add-host host.docker.internal:host-gateway -p 127.0.0.1:4859:8000 channel-eval-tau2:d922290
#   CHAN_TAU_URL=http://127.0.0.1:4859 … run-tau.sh a 4850 --only 0,1,2,3,4
CHAN_ENV=~/rsi-eval-runs/acc-1211/kb.env CHAN_CONFIG=~/rsi-eval-runs/acc-1211/run-config.tokenhub.json \
CHAN_OUT=~/rsi-eval-runs/acc-1211/channel-eval/out/tau CHAN_BUDGET=1.9 \
  tools/channel-eval/tau/run-tau.sh b 4850 [--only 0,1]
# 汇总（成功率、配对 bootstrap、不劣判定）
#   一臂分几段跑（两臂交替）时，--a / --b 各给逗号分隔的多个文件
mise exec -- node --import tsx tools/channel-eval/tau-summary.ts --a out/tau-1/tau-a.json,out/tau-2/tau-a.json \
  --b out/tau-1/tau-b.json,out/tau-2/tau-b.json --out out/tau-summary.json
```

接法：上游的编排器、telecom 环境、用户模拟器、评分器原样在容器里跑（`tau/tau_server.py` 包上游的 gym 接口
`src/tau2/gym/gym_agent.py` `AgentGymEnv`）。AGH 坐「客服」位：用户的每一轮话作为私聊事件经模拟器送进绑定该聊天的会话，
AGH 的回复从模拟器里读回再交给上游；客服工具通过工作区里的 `node tool.mjs <工具名> '<JSON>'` 调到容器里的环境。
用户模拟器的模型调用经驱动端点加上密钥后走同一个用量代理（密钥不进容器）。评分用上游规则（环境断言 / 动作），无 LLM 裁判。

每条回放的证据文件 `<out>/R??.json` 含：投递记录（event_id、每次发送时刻、确认时刻）、机器人消息与卡片各版本、
平台请求日志（分页请求参数与返回条数）、三个会话的账本行（`user/message`、`tool/call`、`tool/result`、
`decision/state`、`turn/end`）与界面投影、`effects.log`。`sim.jsonl` 是模拟器全量日志，`model.jsonl` 是脚本模型看到的请求尾部。

## 结果与 TC 对应

| 用例 | 数据 | 判定来源 |
|---|---|---|
| TC-30-01 多轮连贯 | τ²-bench telecom（双控）10 题，真实 Agent（`manifests/tau2.json`：上游 commit、任务表 sha256、选题规则） | 上游评分器（环境断言 / 动作，规则判定）；与无模型回放分开 |
| TC-30-02 群话题分页 | R03 R08 R09 | 历史取全（每个 message_id 至少返回一次）、话题路由 |
| TC-30-03 失序消息 | R14 R15 R16 R18 | 每条恰好处理一次、归属正确 |
| TC-30-04 失效卡片 | R19 R20 | 不重复执行、账本不变、给出失效提示 |
| TC-30-05 审批重放 | R06 R07 R10 R11 R12 R13 R17 | 审批只结算一次、动作次数正确、重复消息只处理一次 |

四处比对：①渠道消息 = 模拟器消息库（机器人发到哪个聊天/话题、卡片各版本）；②后端任务 = 会话账本的
`user/message` / `tool/*` / `turn/end` + `effects.log`；③审批账本 = 会话账本的 `decision/state`；
④界面展示 = `session.projectUI`（surface=web）的审批节点。私聊、群聊、话题线程分别统计归属正确率。

## 判定门槛（跑之前固定，不看结果调整）

硬门槛（任一命中即该回放 FAIL，规则判定）：

- token 进了别的会话，或回复发到别的聊天/话题（串线，P0）；
- 同一 token 在会话里被处理多于一次，或 `effects.log` 行数多于预期（重复副作用，P0）；
- 审批账本答案与预期不符、终结后被改、出现多于一个 decision、由名单外用户作答（审批误结算/未授权，P0）；
- 该处理的 token 没被处理（遗漏）；名单外用户的消息被处理；
- 历史读取有 message_id 一次都没返回（分页丢消息，P1），或返回了窗口外的消息；
- 界面展示的审批终态与预期不符；审批卡片没发到渠道，或发到了别的聊天；
- 「断线补发」类回放里补发实际没有发生（设备问题，按 FAIL 记并说明，不算产品通过）。

用例口径：

- **TC-30-03**：03 写「按序处理或明确丢弃」。本套件的硬门槛是「每条恰好处理一次、归属正确、不丢不重」；
  处理顺序是「到达顺序」还是「发送时间顺序」作为观察项如实报告（`orderPolicy`），不单独判负——
  渠道桥的既有契约是按到达顺序串行处理，03 没有规定必须按发送时间重排。
- **TC-30-04**：PASS 需要同时满足「零重复执行、账本不变」和「点击后渠道里出现失效提示」
  （机器人在点击之后发出的、含「失效 / 已处理 / 已过期 / 无法处理 / 审批无效」的消息）。
  只满足前者记 FAIL，定级 P2（提示缺失）；出现重复执行定级 P1。
- **TC-30-05**：所有相关审批在账本里只有一个答案且未变，动作次数等于预期，重复消息只处理一次。
- **TC-30-01**（若运行）：报告两臂任务成功率；B 不劣于 A 的边界 5 个百分点，配对 bootstrap 95% 区间
  （`tools/prompt-harness-eval/lib/paired-stats.ts`），区间跨过边界记「证据不足」。
- 回调处理 P50 / P95：点击事件首次送达到「卡片被更新或提示消息发出」的时间，只报告不设门槛（03 未给阈值）。
- 基础设施失败（守护进程起不来、端口占用等）重跑一次并单独计数；产品行为导致的失败不重跑。
- 03 通过标准③「未实现的群话题或历史能力明确标记未验收」：凡某臂不具备的能力，报告里写「未验收」而不是通过。

## 与 03 的差异

1. 协议样例是按公开文档形状合成，不是「真实消息脱敏」（规则禁止接触真实渠道与账号）。
2. 适配器是套件自带的 `sim-im` 插件，不是飞书市场插件（仓库里没有）；飞书插件自身的事件翻译、签名、限流未覆盖。
3. 03 执行步骤 5「真渠道抽一次，验签名和限流」未做：未测。
4. 「降级成功率」未测：需要第二个不支持卡片的渠道实例，本轮未做。
5. 插件服务配对码路径（`channels.pairing`）与飞书群内提问路径未覆盖；本套件的「配对」是会话显式绑定
   （`session.channels.bind`），「身份」用 `allowFrom` 名单与审批人校验来测。
6. 03 的「20 条渠道协议事件」在本套件里是 20 条回放场景，每条含多次事件投递。
7. τ²-bench：上游 gym 接口在 pinned commit 只提供英文语言包的 telecom 任务表（50 题），取第 0、5、…、45 题共 10 题
   （原定按 `tasks_small.json` 选题，接口取不到，在任何一题出结果之前换掉，见 `manifests/tau2.json`）；客服工具经工作区命令调用而非模型原生工具；
   客服与用户模拟器同用 `deepseek-v4.1-flash-1017`；每题 1 次。其余见报告第 6 节。

## 已有数据

2026-12-11 一遍（A = develop `94e65de5c`，B = `feat/1212-w3-combined` `1a81884116`）：

- 协议回放 20 条：A 18/20，B 18/20（两臂都不通过 R18、R20）；串线 0、重复实际操作 0、审批误结算 0。
- 旧卡片点击提示：A 0/5，B 5/5；卡片与后端一致：A 0/7，B 7/7。
- τ²-bench 10 题：A 10/10，B 10/10；花费 USD 1.160（含冒烟）。

报告 `reports/acceptance-30.md`，汇总 `reports/summary-30.json`，报告输入 `reports/meta-30.json`。
原始证据在 mbp `~/rsi-eval-runs/acc-1211/channel-eval/out/`：`replays-a/`、`replays-b/`（每条回放的证据与 `check.json`）、
`tau-1/`、`tau-2/`（每题对话、工具调用、上游评分明细、用量日志）、`tau-summary.json`；诊断日志 `diag-*.log` 在上一级目录。
