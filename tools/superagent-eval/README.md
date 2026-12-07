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

## 7. 12 条隔离工单链（#29 第 576–580 行；Linux 在 Docker 中跑，Windows 由测试团队跑）

脚本在 `chains/`。12 条链 = 6 类 × 每类 2 条，定义冻结在 `chains/chains.json`（消息原文、注入点、通过检查都在里面）。报告见 `chains/report.md`。

| id | 类别 | 入口 | 注入 | 预期 / 通过检查 | 基线已知失败 |
| --- | --- | --- | --- | --- | --- |
| I01 | 首次安装 | 无 | 无 | 全新 home 自动装入 `file:./bundled-plugins/superagent`；未配置 180 s 内 0 会话、0 模型调用、0 次 gh 调用；配置后 setup.problem = null、GitHub 来源 ready | — |
| I02 | 首次安装 | GitHub issue | 无 | 首装后第一单：1 工单、1 次运行、1 条分支 `agent/<名>-<工单 id 前 12 位>`、1 个 PR | — |
| M01 | 消息派工 | 飞书私聊 | 无 | 1 工单 → 1 PR；同一对话追问不新开工单 | — |
| M02 | 消息派工 | 飞书私聊 | 执行中（开 PR 前）停用再启用插件 | 仍是 1 工单、1 分支、1 个 PR | PR3（一单 3 个 PR） |
| G01 | 代码仓事件 | GitHub issue | 无 | issue 下追加要求 → 同一 PR 多 1 个提交，0 新工单 | — |
| G02 | 代码仓事件 | GitHub issue | worker 第一轮开始 4 s 后 SIGKILL 守护进程（推理中），5 s 后拉起 | 不需人工恢复就继续；1 分支、1 PR | P1 |
| D01 | 重复投递 | GitHub issue + 评论 | 读到评论、结果交回后 0 s 崩溃（`flags/read`=0） | 这条评论 1 行 trigger、≤ 1 条回复、0 新工单 | — |
| D02 | 重复投递 | PR 行内评论 + 编辑 | 同一评论经通知和 PR 轮询两路到达；随后编辑 | 1 行 trigger（编辑可再加 1 行）、同一 PR 多 1 个提交、0 新工单 / PR | — |
| U01 | 未知结果 | GitHub issue | Superagent 回帖 POST 成功、结果返回前崩溃（`flags/reply`=pre） | 重启后先读再决定，每个回帖标记恰好 1 条；工单仍出 1 个 PR | — |
| U02 | 未知结果 | GitHub issue | worker `gh pr create` 成功、结果返回前崩溃（`flags/prcreate`=pre） | 恰好 1 个 PR；重启后任何写之前先读；工单继续 | P2 |
| W01 | Windows 路径差异 | GitHub issue | 工单目录根 = `/home/sa/工单 目录/Work Tree` | clone、测试、推送、PR 都正常；目录在该根下；分支名 ASCII | — |
| W02 | Windows 路径差异 | GitHub issue | 需求里新建 `docs/使用 指南/快速 开始.md`，并用小写 `readme.md` 指代 README | PR 恰好改 `README.md` 与新增 `docs/使用 指南/快速 开始.md`（不新建 `readme.md`） | — |

每条链都检查的断言（`check_chain.py`）：一单一执行（工单数、分支数、自有 PR 数）；成果归属（链期间所有新分支 / PR 都属于本工单，PR 作者是执行账号）；回帖不重复（同一标记 id 只有 1 条评论）；main 未变。卡住的会话按特征记 P1（turn 开始后永不结束）或 P2（结果未知后 parked）。判定：`PASS`；`FAIL-KNOWN`（只命中 P1 / P2 / P3 / PR3 这些 12-05 已知失败）；`FAIL-NEW`；`INVALID`（注入没有触发，不进分母）。

### 7.1 隔离

- 每条链一个新容器（同一镜像）：全新 AGH home、全新 Superagent 库、全新 GitHub 游标；链结束删容器（先把两个库 `.backup` 到证据目录）。
- 每条链自己的 issue / 飞书消息，消息里带 token `<链 id>-<run id>`，所以有自己的工单、自己的 main 克隆。
- PR 一律不合并；链开始和结束各记一次 main 的 SHA，必须不变。核对后驱动关闭本链的 PR 和 issue、删除本链分支（列在 `cleanup.json`），下一条链面对同样的仓库状态。
- **同一时间只能有一个链容器在跑**；**同一仓库 + 同一执行账号上不能有别的 Superagent daemon 在跑**（它也会接同一个 issue，结果就成了两个 daemon 各接一单）。飞书同理：同一个机器人应用只能有一个事件消费者在线（飞书长连接把每条消息只推给其中一个连接）。
- 只“暂停”另一个 daemon 的 GitHub 来源不够：它恢复时会把暂停期间的通知补收一遍，链里 @ 执行账号的 issue 全部变成它的新工单（r1207a 实测：恢复后 1 分钟内补开 9 单）。链要用**单独的执行账号或单独的沙箱仓**；共用时，另一个 daemon 要等链的 issue 都关掉、且它的游标越过链的时间窗之后才能恢复。
- 主机负载高时，新 home 首次启动可能因 worker 90 s 内没起来（`worker.startup_ms`）而把插件树回退，所有内置插件停在 `failed`。驱动发现 Superagent 插件 `failed` 且还没开 issue 时，把这次尝试移到 `_aborted/<链>-setup-attempt1` 并重跑一次（报告里单列）。
- `dx.sh recheck <run> <链>` 用证据目录里的库备份和首次核对时存下的 GitHub 视图离线重核（只算首次核对时刻之前的事件），结果写到 `<链>/recheck/result.json`，首次结果不动。

### 7.2 Linux（Docker）

前置：Docker；沙箱仓 `SA_REPO`（main 有分支保护）；执行账号的 gh 配置目录（经典令牌 repo + notifications，令牌在目录里的 `hosts.yml`，不能在钥匙串里）；请求账号 = 本机 `gh` 默认登录且在允许名单里；模型网关 env 文件（只 source，不打印）。

```sh
# 1. 镜像（arm A = develop bb4b55ad6；Apple 芯片主机上是 linux/arm64，x64 Linux 上是 linux/amd64）
git -C <agnes-harness> archive --format=tar.gz -o agh-src.tar.gz bb4b55ad6
tools/superagent-eval/chains/build-image.sh agh-src.tar.gz sa-chains:arm-a-bb4b55ad6
# 2. 把 tools/superagent-eval 放到 $EVAL_ROOT/tools/superagent-eval（容器只读挂载它）
export EVAL_ROOT=$HOME/eval-29-chains GH_AGENT_CONFIG=$HOME/.config/gh-agent SA_MODEL_ENV=<网关 env 文件>
# 3. 跑：先 GitHub 侧（I01 + 9 条），再飞书 2 条（需要人发消息）
cd $EVAL_ROOT/tools/superagent-eval/chains
CHAINS_OUT=$EVAL_ROOT/driver-out python3 -I run_chains.py <run-id> github
CHAINS_OUT=$EVAL_ROOT/driver-out LARK_CONFIG_DIR=<机器人 lark-cli 配置目录> \
  SA_ALLOWED_FEISHU='[{"id":"<发消息人的 open_id>"}]' python3 -I run_chains.py <run-id> feishu
```

- 请求账号的 gh 不在 Docker 主机上时，驱动在请求账号那台机器上跑，经 ssh 调主机上的 `dx.sh`：`DX="ssh <主机> $EVAL_ROOT/tools/superagent-eval/chains/dx.sh"`（12-07 就是这样：驱动在 Mac，容器在 mbp）。
- 单跑一条：`python3 -I run_chains.py <run-id> U02`；`--keep` 保留容器和 GitHub 对象便于排查。
- 飞书链：驱动打印"在哪个对话、原样发哪句话"，然后轮询工单；人发完它自己往下走。容器里的 lark-cli 必须是 bot 身份、strict-mode = bot，配置在 Linux 上生成（macOS 的 lark-cli 把应用密钥放在钥匙串里，`~/.lark-cli` 拷过来不能用；Linux 上它把密钥存成本地文件）：机器人管理员本人在 Docker 主机的终端里跑一次 `dx.sh lark-init <目录> <app id>`（经 ssh 时要带 `-t`：`ssh -t <主机> '…/dx.sh lark-init <目录> <app id>'`），按提示输入 App Secret（不回显），然后把 `<目录>` 设为 `LARK_CONFIG_DIR`。每条飞书链开始前，**同一机器人应用的其他消费者（别的 Superagent daemon 的飞书来源）要先停掉**。
- 费用：驱动每条链前累计已花费用（`cost/ledger` × 12-05 报告的价格），到 `COST_STOP_USD`（默认 4.5）就停。

证据（每条链一个目录 `$EVAL_ROOT/runs/<run-id>/<链 id>/`）：`result.json`（判定、各项检查、工单 id、运行次数、分支、PR、执行次数、费用）、`facts.json`（驱动做了什么）、`fault/inject.log`（每次崩溃 / 重启 / 切换）、`fault/gh-calls.log`（执行账号每次 gh 调用，含 cwd）、`pr-<n>.diff`、`issue.json`、`ticket.json`、`stores/`（superagent.sqlite、sessions.db 备份）、`cleanup.json`。

### 7.3 Windows（测试团队验收时跑）

Windows 上没有容器：在一台 Windows 10/11（Git for Windows、gh ≥ 2.48、Node 24）上用 arm A（或 arm B）的 `build:local` 起 AGH，每条链之前换一个全新的 `AGH_HOME`（相当于 Linux 的"新容器"），按 `docs/setup.md` 第 4 节配置：GitHub 来源 CLI = `C:\Superagent\bin\gh-agent.cmd`（路径只用 ASCII），执行设置的 prepare = `git clone "https://github.com/$env:DSH_SUPERAGENT_GITHUB_REPOSITORY.git" repo`。消息原文用 `chains.json` 里的（`{token}` 换成 `<链 id>-<run id>`）。

| 链 | Windows 上怎么做 | 看什么（与 Linux 同一组断言） |
| --- | --- | --- |
| I01 | 新 home 启动后 3 分钟内不配置；`node agnes.mjs plugins list --json` 看 superagent 来源；任务管理器 / `sessions --json` 看 0 会话 | 同上表 |
| I02、G01 | 请求账号开 issue / 评论 | 1 工单、1 分支、1 PR；追加进同一 PR |
| W01 | 执行设置的工单目录留空（Windows 只认默认目录），改为把 **AGH_HOME 放在 `C:\Users\<用户>\测试 目录\agh`**（含空格和中文） | clone、测试、推送、PR 正常；`ticket.directory` 在该 home 下 |
| W02 | 原样发 issue | PR 恰好是 `README.md` + `docs/使用 指南/快速 开始.md`；Windows 不区分大小写，同样不能出现 `readme.md` |
| M01、M02 | 机器人私聊发 `chains.json` 的消息；M02 在 worker 开始干活后、开 PR 前到插件页停用再启用 | 1 工单、1 分支、1 PR |
| G02 | worker 会话出现第一轮（面板工单页显示运行中）后 4 秒内，`Get-Process node \| ? { $_.CommandLine -like '*daemon.mjs*<home>*' } \| Stop-Process -Force`，再按原方式启动 | 工单是否不经人工恢复继续；1 分支、1 PR；卡住按 P1 记 |
| D01、U01、U02 | 需要故障包装：`gh-agent.cmd` 改为调 Git Bash 运行 `fault/gh-agent.tc29`（`@"C:\Program Files\Git\bin\sh.exe" C:/Superagent/tc29/gh-agent.tc29 %*`），`TC29_DIR` 指向 `C:/Superagent/tc29`，watcher 在 Git Bash 里跑，`crash.sh` 换成上面的 `Stop-Process`。cmd.exe 对参数的转义见 setup.md，失败的样本记"无效" | 同 Linux |

Windows 的结果按同样格式填 `result.json` 的各项（工单 id、运行次数、分支、PR、执行次数、判定），放进同一个 run 目录下的 `windows/<链 id>/`。
