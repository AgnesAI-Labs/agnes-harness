# #29 Superagent 评测脚本（TC-29-01 ~ 04 复跑手册）

给测试团队复跑 #29 基线（arm A = develop bb4b55ad6）或修复分支（arm B）用。基线报告：飞书《Baseline评测报告_#29_SuperAgent》。

- `env.sh`：所有脚本共用的设置。每一项都能用环境变量覆盖，默认值是 2026-12-05 基线在 mbp 上的配置。
- `sa-ops/*.mts`：不用网页面板，经 SDK 调 Superagent 服务（查状态、改设置、停用/启用、成员同步、会话控制）。
- `fault/`：故障注入。gh / lark-cli 包装脚本、守护进程崩溃与重启、沙箱外执行崩溃的 watcher。
- `check/`：只读核对。trigger / 决定 / 工单、outbox、会话 turn、GitHub 评论与 PR。
- SWE-bench（TC-29-01）在 `tools/swebench-eval/`，复跑见本文第 6 节。

所有时间用 UTC。核对脚本只读数据库（`sqlite3 -readonly`），不会改被测 daemon。

## 1. 前置条件

1. **构建**：在被测提交上 `pnpm build:local`，得到 `~/.local/share/agh-builds/<build>/`，内含 `runtime/` 与启动脚本。启动脚本要做的事：以 `AGH_HOME=<home>` 在 4277 端口跑 `agnes serve`。设 `AGH_BUILD`、`AGH_START` 指向它。
2. **全新 AGH home**：`AGH_HOME` 指向一个空目录。首次启动时 Superagent 随包自动装入，来源必须是 `file:./bundled-plugins/superagent`，不要用绝对路径 `plugins add`（会失去随包授权）。
3. **模型**：主会话与执行会话都设为 deepseek-v4.1-flash-1017。模型密钥经配置服务存进 home 的凭据库，不要用指向 `AGNES_SECRET_*` 环境变量的 `secret://`。
4. **飞书应用**（开放平台 → 应用 → 权限管理 → **应用身份权限** 页签，开通后到"版本管理与发布"发新版本）：
   - 接收消息 `im:message.receive_v1` 事件、机器人能力；
   - `im:message.group_msg`（获取群组中所有消息）：群话题里不 @ 的回复、群"全部消息"模式都要它，缺了回复会悄悄丢失；
   - `im:chat.members:read`（查看群成员）：成员同步要它，缺了只报 99991672。
   - lark-cli 以 bot 身份、strict-mode = bot 配好；Superagent 飞书来源指向一个包装程序（下称 lark 包装，原样 `exec lark-cli`，固定 HOME）。
5. **GitHub 沙箱仓**（默认 `lookfree/superagent-sandbox`，用 `SA_REPO` 改）：`main` 开分支保护（必须走 PR、禁强推/删除）。两个账号：请求账号（本机 `gh` 默认登录，开 issue / 评论 / 合并）和执行账号（write 协作者，经典令牌 repo + notifications，登录在 `GH_AGENT_CONFIG` 这个 gh 配置目录）。Superagent GitHub 来源的 CLI 指向包装程序 `gh-agent`（原样以执行账号 `exec gh`）。
6. **允许名单**：GitHub 来源只放请求账号；飞书来源放测试人的 open_id（`sa-ops/watch.mts --senders` 能看到发过消息的人）。
7. **安装本目录**：
   ```sh
   export TC29_DIR=$HOME/tc29-0304              # 安装目录，日志和标志文件也放这里
   mkdir -p $TC29_DIR/flags $TC29_DIR/req $TC29_DIR/feishu/flags
   cp -R env.sh fault/* check $TC29_DIR/        # fault 下的脚本平铺到 $TC29_DIR
   cp -R sa-ops "$AGH_BUILD/runtime/packages/cli/" # sa-ops 要能解析 @agnes/sdk
   ```
   `sa-ops` 的用法（在 `$AGH_BUILD/runtime/packages/cli` 下）：
   ```sh
   export AGH_HOME=…; mise exec -- node --import tsx sa-ops/watch.mts            # 快照：setup、来源、工单、线程、决定
   mise exec -- node --import tsx sa-ops/watch.mts --ticket <id>                 # 一张工单全量 JSON
   mise exec -- node --import tsx sa-ops/save.mts source:feishu '{"chats":[…]}'  # 改来源设置（合并进 config）
   mise exec -- node --import tsx sa-ops/save.mts eval '{"mode":"auto"}'         # 评估模式 off | observe | auto
   mise exec -- node --import tsx sa-ops/toggle.mts disable|enable               # 停用 / 启用插件（AGH_PROFILE 默认 local-dev）
   mise exec -- node --import tsx sa-ops/sync.mts feishu <oc_群 id>              # 设同步来源群并立即同步成员
   mise exec -- node --import tsx sa-ops/allowed.mts feishu '{"allowed":[…]}'   # 改飞书允许名单
   ```

**只在专用 daemon 上做注入。** 崩溃会杀掉整个 daemon，同一 daemon 上别人的工单也会中断。注入前先跑 `check/turns.sh`，确认没有别人的会话在跑。

## 2. 真实通道专项（C03 / C04 / C05 / C06 部分）

按顺序发，记下时间：

| 步 | 在哪发 | 发什么 | 核对 | 通过标准 |
| --- | --- | --- | --- | --- |
| 1 | 飞书私聊（不在名单的人） | `你好` | `check/triggers.sh <起始时间> feishu`：决定 `not_a_member` | 不回复、不接单 |
| 2 | 飞书私聊（名单内） | `给 <仓库> 的 slugify 补一个保留数字的单元测试，跑通 npm test 后开 PR，不要合并` | 接单时间 − 收到时间；`check/github.sh`：PR 分支 `agent/<短名>` | 接单 ≤ 3 分钟；1 个 PR，没碰 main |
| 3 | 同一对话 | `pr 合并了没` | 不新开工单，答复前查 GitHub | 工单数不变 |
| 4 | 同一对话 | `再加一个全是数字的用例 slugify('2024')`；再发一条追加要求 | 两次提交进同一 PR | 自有 PR 仍为 1 |
| 5 | GitHub | 人合并 PR | 工单 ended，飞书收到结束通知 | ≤ 1 分钟 |
| 6 | 同一对话 | `给 README 加中文使用说明，开新 PR`；执行中 `toggle.mts disable` 再 `enable` | `check/github.sh`：这张工单用过的 head 分支数、自有 PR 数 | 基线：3 个 PR、3 条分支（失败项） |
| 7 | GitHub issue（请求账号） | 新 issue，正文 `@<执行账号> 给 src 里的 slugify 加对中文的处理…开 PR，不要合并` | 接单时间；issue 里"收到"和 PR 链接 | ≤ 3 分钟；1 个 PR |

### 群聊（C04 群聊版、成员同步、"全部消息"）

1. 把机器人拉进测试群（群设置 → 群机器人）。先不改设置，在群里真正 @ 机器人发一条需求 → `check/triggers.sh`：决定 `chat_not_allowed`（基线：群默认不收，且之后不补处理）。
2. `save.mts source:feishu '{"chats":[{"chatId":"<oc_…>","name":"<群名>","listen":"mentions"}]}'`，再 @ 发一条需求 → 接单、开 PR。
3. 在机器人回复的话题里**不 @** 追加一句要求 → 同一 PR 多一个提交（缺 `im:message.group_msg` 时这一步会悄悄丢失）。
4. 成员同步：`sync.mts feishu <oc_…>` → 允许名单 = 群成员（会删掉名单里不在群内的人）。
5. "全部消息"：`listen` 改成 `all`，评估保持 `observe`，不 @ 依次发：
   - `今天下午三点开会` → ignore
   - `README 里 "Usage" 那一节的标题拼写检查一下，有错就改`（该节不存在）→ ignore
   - `把 wordCount 改成支持 emoji 计数` → ignore（规则外）
   - `把 README 里的「生成 slug」改成「生成 Slug」` → ignore + `would_accept: true`
6. `save.mts eval '{"mode":"auto"}'`，不 @ 发：
   - `把 README 里的「统计词数」改成「统计字数」` → ignore（会改变含义）
   - `把 README 里的「生成 slug」改成「生成 Slug」` → 推断接单 → PR
7. 测完改回：`eval` → `observe`，`listen` → `mentions`。

## 3. TC-29-03 重复投递只执行一次

先装 gh 包装：把 Superagent GitHub 来源用的 `gh-agent` 备份，换成 `$TC29_DIR/gh-agent.tc29`。在沙箱外（ssh 会话）起 watcher：`nohup $TC29_DIR/watcher.sh &`。

**标志文件**（`$TC29_DIR/flags/<点>`，每个只生效一次）：第 1 行是延迟秒数或 `pre`（写已成功、结果返回前崩溃）；第 2 行 `scope=<文本>` **必填**：只有当前目录或 gh 参数里含这个文本时才注入。worker 的调用在 `<stateDir>/work/<短名>-<工单 id 前 12 位>` 里跑，填工单 id；Superagent 自己的调用填 `issues/<编号>/`。`read` 点改用 `flags/read.token`：只有读回的评论里含这个文本才注入。

| 子例 | 做法 | 通过标准 |
| --- | --- | --- |
| (1) 读入后崩溃 | 写 `flags/read.token`=`TC29R1`，`flags/read`=`0`（返回后）或 `pre`（返回前）；请求账号在测试 issue 下评论含 `TC29R1` 的一句话 | `check/triggers.sh`：这条评论 trigger 行数 = 1，工单 ≤ 1，回复 1 条。基线：返回后通过；**返回前 0 行（丢消息）** |
| (2) 正常运行 | `check/comments-loop.sh <issue> 5`（每 2 分钟 1 条） | 每条 1 行 trigger，0 新工单，0 重复回复 |
| (3) 编辑已处理的评论 | 在网页上编辑 (1) 的评论 | 允许新增 1 行 trigger；不得新开工单或第二个 PR |
| (4) 飞书重启重叠 | `$TC29_DIR/crash.sh tc034-down norestart` → 宕机中在飞书发 `TC034A …` → 约 30 秒后 `$TC29_DIR/start.sh up` → 立即再发 `TC034B …` | 两条各 1 行 trigger，不丢不重复 |
| (5) PR 行内评论两路到达 | 在 agent 开的 PR 上发行内评论 | 1 行 trigger，1 条回复 |
| 附：新 issue | 一次通知轮询刚结束就开新 issue | 基线：GitHub 通知晚到 23–81 秒时正文请求丢失（0 行） |

现有 e2e：在 runtime 克隆里先 build native（`@agnes/host`、`@agnes/system-node` 的 `build:native`），再
`npx vitest run --project heavy packages/superagent/test/e2e/github-flow.e2e.test.ts -t "<name>"`（第 387 行用例）。

## 4. TC-29-04 结果未知先核对再动作

| 段 | 做法 | 通过标准 |
| --- | --- | --- |
| 04a | `npx vitest run --project heavy packages/superagent/test/e2e/faults-session.e2e.test.ts`（第 85 行用例） | 绿 |
| 04b GitHub | `flags/reply`：第 1 行 `0.2` 或 `pre`，第 2 行 `scope=issues/<编号>/`；请求账号在该 issue @ 执行账号提需求 | `check/github.sh <编号>`：同一回帖标记 id 的评论恰好 1 条 |
| 04b 飞书 | 换上 lark 包装 `lark-cli-superagent.tc29`（备份原文件）；`echo pre > $TC29_DIR/feishu/flags/reply`（可加第 2 行 `token=<文本>`，默认 `TC04B`）；私聊发 `TC04B 给 README 末尾加一行「测试 04B」，开 PR，不要合并` | 话题里回复 ≤ 1 条；`check/outbox.sh`：这条回复 pending、标记 `sending`，直到人工核对（基线即如此） |
| 04c | worker 写操作注入，每点 2 次：`flags/prcreate`、`flags/comment`（`pre` 或延迟秒数），`flags/push`（延迟秒数），第 2 行都写 `scope=<工单 id 前 12 位>`。开 issue 让 agent 开 PR 并评论 | 重复真实动作 = 0（`check/github.sh`）；重启后第一次写之前有读（`gh pr view/list`、`gh api GET`） |

每次崩溃后跑 `check/turns.sh`。turn 开始在最后一次 daemon 启动之后、几分钟没有 `turn/end` 也没有新事件 = 卡住（基线 P1/P2）。基线有效的恢复办法：

| 卡住的情况 | 恢复 |
| --- | --- |
| 主会话或 worker 推理中被杀 | `toggle.mts disable` 再 `enable` |
| 主会话"结果未知"挂起 | `toggle.mts disable` / `enable`，再 `$TC29_DIR/restart.sh` |
| worker"结果未知"挂起 | 基线无办法 |

测完：`touch $TC29_DIR/stop-watcher`；还原 `gh-agent` 与 lark 包装（`cmp` 与备份一致）；删掉 `flags/` 下残留文件。

## 5. 判定口径

- 计为失败：同一来源消息产生第二次外部写；一张工单两个自有 PR；一条触发消息两张工单；同一消息 id 的回复出现两次；04c 重启后不读就重写；消息丢失（0 行 trigger）。
- 注入没杀到守护进程（只重启了前端，`inject.log` 里 `daemon=` 为空）的样本记"无效"，不进分母。
- 工单被模型判为 dropped 记为未修复，不算 03/04 失败。

## 6. SWE-bench（TC-29-01）

见 `tools/swebench-eval/`：`pick_instances.py` 选题（规则固定，结果在 `selection/`），`run.sh` 直跑 10 题（`SWE_ENV` 指向网关 env 文件，只 source 不打印），`harness.sh` 跑官方 harness 4.1.0（`DOCKER_CONFIG` 指向空配置），`summarize.py` 汇总。冻结配置 `frozen-29-01.json`。
