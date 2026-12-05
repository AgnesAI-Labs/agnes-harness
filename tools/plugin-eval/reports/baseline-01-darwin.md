# #01 插件化机制 · Stage 0 基线（A 组 = develop bb4b55ad6，darwin）

本报告只测量现状，不含任何修复。所有代码行号都以 bb4b55ad6 为准。原始结果在同目录的 `baseline-01-darwin/`。

## 1. 运行设置

| 项 | 值 |
| --- | --- |
| 被测代码 | agnesai/develop bb4b55ad6。产品代码未改动（`git diff bb4b55ad6 -- . ':!tools/plugin-eval'` 为空；meta.json 中 `productDirty=false`） |
| 评测代码 | `tools/plugin-eval/`，分支 `eval/01-plugin-lifecycle`。正式轮使用 commit bd4224f83；meta.json 里记有每个评测文件的 sha256（冻结清单） |
| 系统 | macOS 26.3（darwin 25.3.0，arm64） |
| Node | v25.9.0（.node-version 为 24.20.0，按任务说明使用本机 node） |
| CLI | `packages/cli/dist/local/agnes.mjs`，由 `node tools/toolchain/run.mjs --filter @agnes/cli build:local` 构建 |
| 模型 | 只用离线 scripted 模型的 demo 路由（`@agnes/ai` scripted，`compat.demo`）。提示 `call <tool> {json}` 让模型调用该工具。没有真模型调用，也没有用任何 key |
| 会话 | preset `standard`，permission `full-access`，`unattended: true` |
| 隔离 | 每个场景用新根 `$TMPDIR/e1XXXXXX/rN`，其下 `AGH_HOME=<root>/home`、工作区 `<root>/ws`、`TMPDIR/TEMP/TMP=<root>/tmp`。每个场景独立启动和停止 daemon，结束时杀掉残留进程并删除根目录 |
| 重复次数 | k=1（负责人改口径）。A/A 只做一次：调试轮对比正式轮 |
| 规模 | 36 个 run：21 个矩阵场景（3 类 × 7 个操作，每个 run 末尾都做一次 restart 子检查，合计覆盖 24 格）和 15 个 TC run。正式轮总耗时约 55 分钟 |

复跑方法：

```bash
# 构建 CLI
node tools/toolchain/run.mjs --filter @agnes/cli build:local
# 全量（矩阵 + TC-01-01..05），已完成的 run 会跳过，所以可以断点续跑
node --import tsx tools/plugin-eval/run.ts --out <dir> --k 1
# 单个场景或子集（正则匹配 run id）
node --import tsx tools/plugin-eval/run.ts --out <dir> --only '^S-tool-upgrade-fail$' [--keep] [--force]
# 重新生成汇总；带第二个目录时做 A/A 对比
node --import tsx tools/plugin-eval/report.ts <dir> [<other-dir>]
# TC-01-02 的补充探针
RESTART=1 node --import tsx tools/plugin-eval/probes/revert-after-restart.ts
```

## 2. 计数器汇总（按插件类别，darwin，k=1）

| 类别 | run 数 | drift | wrongVersionCalls | lostResults | duplicateRegistrations | upgradeFailNotReverted | missingDependencyFalseSuccess | outsideWrites | infraFailures |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 工具 tool | 11 | 7 | 0 | 0 | 0 | 2 | 0 | 0 | 0 |
| 记忆 memory | 12 | 29 | 0 | 0 | 0 | 2 | 0 | 0 | 0 |
| 事件 event | 11 | 7 | 0 | 0 | 0 | 2 | 0 | 0 | 0 |
| 跨类（TC-01-01、TC-01-05ab） | 2 | 2 | 0 | 0 | 0 | 0 | 1 | 0 | 0 |

- 上表是正式轮的计数，其中 TC-01-04 用的是旧的晚杀触发。换成立即杀（第 4 节已更正），TC-01-04 每类都是 drift=8、infraFailures=1：工具从 0 变成 8，事件从 0 变成 8，记忆从 5 变成 8。
- 计划门槛是所有计数器为 0。实测不为 0 的有三个：drift、upgradeFailNotReverted、missingDependencyFalseSuccess。
- 重复一致率：k=1，不适用。A/A 对比见第 6 节。
- 矩阵终态：21 个 run 中 11 个通过，10 个有不符。
  - 通过的 11 个：三类的 install 和 enable；三类的 upgrade；工具和事件的 disable。
  - 不符的 10 个：三类的 upgrade-fail、rollback、uninstall（共 9 个），以及记忆的 disable。
  - restart 子检查：21 个中 19 个前后一致。不一致的 2 个是 S-memory-disable 和 S-memory-upgrade-fail。

## 3. Baseline 问题诊断

"x/y" 中，y 是测到该项的 run 数，x 是达到计划期望的 run 数。

| 测试项 | 实测结果 (x/y) | 根因（代码行级） |
| --- | --- | --- |
| upgrade-fail：CLI 非零退出并说明已回到 v1（G3） | 退出非零 6/6；说明已回到 v1 0/6。stderr 只有一句通用的 `E_PACKAGE_STATE: the package cannot run this operation in its current state.` | daemon 侧操作记为 failed。CLI 在 `packages/cli-tui/src/package-admin.ts:100` 直接 `throw terminalError`，走不到 `packages/cli/src/commands/package.ts:135-138` 的 "roll back with …" 提示；错误文案被 `packages/cli/src/command-failure.ts:38` 的 E_PACKAGE_STATE 固定文本替换 |
| upgrade-fail：安装记录回到 v1（G3） | 0/6（3 个矩阵 run 加 3 个 TC-01-02，lock 和 status.version 都停在 v3，rollbackTarget=v1） | `packages/daemon-admin/src/packages/handler.ts:1543-1553`：PackageManager 先提交锁（`managerCommitted = true`），再 reconcile；reconcile 出错后进入 `activationFailed`（handler.ts:1994 起），只把操作标为 failed，不恢复锁。运行态由 `packages/daemon/src/supervisor/publication/composite-target-revert.ts:70-75` 回退 |
| upgrade-fail：新会话 B 实际用 v1（TC-01-02 的核心问题） | 2/6。未重启过的工具、事件矩阵 run 中 B 见 v1；工具和事件的 TC-01-02 中 B 根本没有该插件（"none"）；记忆的 2 个 run 中 B 打不开（E_PROVIDER_UNKNOWN）。补充探针：v1 安装后**重启过 daemon** 时 3/3 插件消失，没重启时 2/2 是 v1 | 回退目标本身是对的：tree show 里有 v1 行，审计 level=previous。但 B 被绑到一个当前 active、却不含该包的代际（`plugins generations` 中 packages=[]，boundSessions=1）。只有 v1 是在重启后由启动交付装进容器时才出现。疑似位置：`packages/daemon/src/supervisor/publication/composite-runtime-delivery.ts:124-148`（`bootFor` / `desiredAfterBoot` 认为启动交付的容器已在目标上，不再应用）与 `packages/cordis-loader/src/entry-tree.ts:546-559`（失败事务的补偿）的组合。**定位到模块，没有逐行证实** |
| upgrade-fail（记忆）：失败后再重启 | 0/1。重启后 C 和 A 都报 WORKER_BOOT_BLOCKED，整个 daemon 不可用，直到手工 rollback | 锁停在 v3（见 G3），重启时按 v3 装配，v3 抛错，选中的 provider 不存在（`packages/host-common/src/assemble/provider-registry.ts:213-222`）。worker 连续 3 次启动失败后被锁死（`packages/daemon/src/supervisor/worker-boot-failures.ts:50-66`） |
| rollback 一条命令完成（G4） | 0/3。`plugins rollback` 退出 1（通用 E_PACKAGE_STATE）。之后 lock=v1、trusted=false、desired=installed-disabled，但运行态仍是 v2（actualVersion=v2）。A 组三步流程（rollback → trust → enable）3/3 回到 v1、trusted、running | `packages/package-manager/src/manager.ts:1231`：回滚把条目置为 `trusted:null, enabled:false`。随后 reconcile 走 rollback 分支，`packages/daemon/src/supervisor/publication/composite-target-activation.ts:343-345` 中 lifecycleEligible 为 false，直接返回 failed |
| uninstall 一条命令完成（G6） | 0/3。直接 `plugins remove` 被拒，提示清楚："the package is still running. Run `agh package disable <id>`…"。disable 后 0.54–0.58 秒到 not-running，然后 remove 成功 3/3 | `packages/package-manager/src/manager.ts:1163`：`assertNoRuntimePins`（`runtime-snapshots.ts:678-686`）。提示文案在 `packages/cli/src/command-failure.ts:50-51` |
| 记忆 disable（profile 选着它的 provider） | 0/1（矩阵）。disable 退出 1；审计显示回退 previous 失败、回退 empty 也失败；包 actual=failed；新会话 E_PROVIDER_UNKNOWN；重启后所有会话 WORKER_BOOT_BLOCKED，A 也无法冷恢复。调试探针中，全部内置 @agnes/* 插件的 actual 也变成 failed | 引用检查只按包 id 匹配：`packages/package-manager/src/lifecycle.ts:97-103`（`named()`）、`:125-139`（profile 引用）。provider id `eval01-memory` 不等于包 id，所以 disable 不被拦，提交后容器装配失败。回退兜底在 `composite-target-revert.ts:70-71` 走到 empty 目标；worker 锁死在 `worker-boot-failures.ts:50-66` |
| TC-01-03b 记忆卸载（profile 已取消选择，会话 A 在取消前创建） | 0/1。disable 退出 1，包停在 failed；remove 两次都被拒（"still running"）；锁、状态行、包目录都还在 | 同上：A 的容器仍按创建时的选择需要 `eval01-memory`，新目标应用到该容器时 E_SEAM_INIT/E_PROVIDER_UNKNOWN（审计：applied to 1/2 containers）。lifecycle.ts:125-139 只看当前 profile.yaml，不看已绑定会话的选择 |
| G9：运行中改 profile 的 providers.memory | 0/1 生效（探针）。不重启时新会话仍用旧选择；重启后才生效。所以记忆类场景都多一次重启 | provider 选择只在装配时读取：`packages/host/src/runtime/assemble/context.ts:100-101`（`readProviderSelections`），之后在 `packages/host/src/runtime/assemble/kernel-stage.ts:157-164` 使用 |
| TC-01-04 崩溃变体：`plugins add v2` 中强杀 daemon（**已更正，2026-12-05**） | **事务中途（看到 journal 立即杀）0/3**（本机重跑，runner 5ae41334c）：三类都是 lock 停在 v1，`.agnes-package-transaction.json` 留着，`daemon start` 失败——工具、事件报 `E_PACKAGE_INTEGRITY: runtime source changed during snapshot read`，记忆报 `E_PACKAGE_INTEGRITY: @agh-eval01/memory installed package differs from agnes-lock.json`；之后所有会话失败，worker 不再拉起。Linux CI 同样 0/3。<br>~~工具和事件 2/2 通过~~：**测量假象**。旧 runner 看到 journal 后先列进程表（ps）再杀，杀落在 journal 阶段之后，测的不是事务中途崩溃。旧轮记忆 0/1（锁 v2，所有会话 WORKER_BOOT_BLOCKED）同属晚杀 | 强杀留下 `.agnes-package-transaction.json`。`packages/package-manager/src/runtime-source-read.ts:69-71` 只要文件存在就当成有写者在写，等待超时后在 `:148` 抛错；恢复只在包管理操作持锁时做（`manager.ts:379-381`），daemon 和 worker 启动路径走不到。三类都受影响，不只是记忆 |
| TC-01-05a 缺服务注入（G7） | 0/1 显示为 dependency-missing。实测：状态 failed / `blocked/activation-failed`，actualReason "Runtime activation failed."，25 秒内不变。新会话没有它的工具（符合）。CLI 退出 1，文案通用 | 注入缺失时行不收敛，容器只报通用文本 `Container did not converge; inspect ordinaryConvergence for row failures`（`packages/host/src/runtime/profile/composition-runtime.ts:454-455`），不带缺失的服务名。`packages/package-manager/src/plugin-state.ts:7-8` 的正则匹配不上，落到 "Runtime activation failed."。`packages/daemon-admin/src/packages/primary-status.ts:47-51` 需要 dependency 类 blocker 或这句固定文本，所以给出 activation-failed |
| TC-01-05b 缺 MCP：状态 | 1/1：安装不拦，状态为 ready/mcp-required，点名 `eval01-missing-mcp` | — |
| TC-01-05b 缺 MCP：启动 agent 被拒 | 0/1。`agh -p hello --agent @agh-eval01/needs-mcp#agent` 退出 0，会话正常跑完，没有 MCP，也没有提示（missingDependencyFalseSuccess=1） | MCP_UNAVAILABLE 只在 Web 管理页的 agent 启动流程里检查（`packages/daemon-admin/src/packages/agent-launches.ts:237-242`；全仓库只有这一处抛出）。CLI 的 `--agent` 经 `packages/cli/src/commands/run.ts:223` 直接建会话，绕过了检查 |
| TC-01-05c 缺记忆 provider | 拒绝建会话 1/1，没有静默退回 file 1/1。但错误码是 WORKER_BOOT_BLOCKED，不是计划期望的 E_PROVIDER_UNKNOWN（0/1）。11 个内置插件全部 not-running | daemon 启动时 worker 已因 E_PROVIDER_UNKNOWN 连续失败 3 次，之后的请求只返回锁死码（`worker-boot-failures.ts:50-66`），原始原因只在 `bootCode` 里 |
| inspect 失败原因不透明（搭 fixture 时发现） | 2/2 不透明：`agnes.provides` 写了不允许的值，或 bundle launch 少了 description。CLI 和 SDK 都只返回 E_PACKAGE_STATE，diagnostics 为空 | `packages/daemon-admin/src/packages/handler.ts:277-282`（`packageError`）把未知错误都归为 E_PACKAGE_STATE，丢掉原文；原文分别来自 `packages/package-manager/src/bundle-contract.ts:72` 和 `plugin-manifest.ts:302` |
| 根外写入（G11）：长根路径下的 socket 回退 | 根路径较长时 2/2 在 `/tmp/agnes-501-<hash>` 留下目录（daemon stop 后不删）。runner 改用短根后 0/36 | `packages/daemon/src/supervisor/socket-paths.ts:57-63`：`<data>/daemon/workers.sock` 超过 103 字节时改用 `/tmp/agnes-<uid>-<sha256(dataDir)>`。证据：`baseline-01-darwin/evidence/longpath-socket-S-tool-upgrade.json` |
| 根外写入（G11）：内置浏览器下载 | 每个新 HOME 都写入约 360 MB | `packages/package-manager/bundled-plugins/browser/src/launcher.mjs:46-53`：缓存放在系统缓存目录（darwin 为 `~/Library/Caches/Agnes/browser`），不在 AGH_HOME 下。runner 用共享的假 HOME，并把它列入白名单 |
| 根外写入（G11）：真实 `~/.agh/cache/compile` | 调试轮出现 1 次（node 25.9.0 编译缓存，4 MB）；正式轮 0/36 | 未定位。`packages/cli/launch/bootstrap.ts:27-37` 在没有 AGH_HOME 时退回 HOME 或 homedir()。但 runner 启动的进程都带 AGH_HOME，假 HOME 下也没有 .agh；本机同时有其他 agent 在跑 AGH，不能归因 |
| TC-01-01 版本隔离 | 1/1 通过。三个升级都在 A 的 15 秒在途调用期间完成。A 四轮都是 v1，包括在途那轮和重启后冷恢复那轮；B 两轮都是 v2；工具目录哈希前后相同 | — |
| TC-01-03a（三类）和 03b（工具、事件） | 5/5 通过 | — |
| 重复注册、丢结果、错版本调用 | 0/36 | — |

缺口结论（每条一句）：

- **G3 证实**：升级失败后运行态回退，但安装记录停在 v3，CLI 只给通用 E_PACKAGE_STATE，没有"已回到 v1"或"请 rollback"的提示。还有更严重的一点：重启过的 daemon 上，回退后新会话里插件消失（不是 v1），状态却显示 actualVersion=v1。
- **G4 证实**：`plugins rollback` 退出 1，把包置为未信任和停用，运行态仍是 v2；必须再 trust 和 enable 两步。
- **G6 证实**：运行中的插件直接 remove 被拒，提示清楚；disable 约 0.6 秒到 not-running，之后 remove 成功。
- **G7 证实（并定性）**：注入缺失时，状态是 failed / activation-failed，不是 dependency-missing，也不停在 starting；原因文字不提缺的服务。
- **G9 证实**：运行中改 profile 的记忆选择不生效，要重启。另外，当选择指向的 provider id 与包 id 不同时，disable 和 remove 不被拦，并会把整个 daemon 拖垮（上表"记忆 disable"一行）。
- **G11**：计数器为 0（36/36），条件是两条白名单和短根路径。实际发现三处根外写入：长路径 socket 回退、浏览器缓存、一次未归因的 `~/.agh` 编译缓存。
- **TC-01-04 崩溃恢复不成立（已更正）**：在 `plugins add` 事务进行中强杀 daemon，三类插件都会让 daemon 再也起不来（0/3，`E_PACKAGE_INTEGRITY`，lock 停在 v1，journal 留着），只能人工清理。原报告中"工具和事件能恢复"是晚杀造成的测量假象。
- **TC-01-02 问题的答案**：没重启过时，新会话确实在 v1；v1 安装后重启过 daemon 时，新会话里**插件不见了**，而 status、tree 和 generations 都报告 v1；记忆类则是新会话直接打不开。TC-01-02 每次都先重启（因为要选记忆），所以三类都没有回到 v1。

## 4. 各 TC 明细

### TC-01-01 版本隔离（通过）

- 三个 v1 都装好，profile 选 `eval01-memory`，然后重启（G9）。
- 会话 A 第 2 轮调用 `eval01_echo(sleepMs=15000)`；调用开始后，依次执行 `plugins add` tool、memory、event 的 v2。三个升级分别在开始后 3.2 秒、5.7 秒、7.9 秒完成，调用在 15 秒时结束。三个升级都退出 0。
- 观测：

  | 轮次 | 工具 | 记忆 | 事件 |
  | --- | --- | --- | --- |
  | A 1–3 轮 | v1 | v1 | v1 |
  | B 1 轮 | v2 | v2 | v2 |
  | 重启后 A 第 4 轮（冷恢复） | v1 | v1 | v1 |
  | 重启后 B 第 2 轮 | v2 | v2 | v2 |

- A 的工具目录哈希升级前后相同（`ddb59836ec545008`，`eval01_echo` 个数为 1）。A 的 tool/result 行数从 1 增加到 4。
- 脚本回复游标：demo 路由的回复由每次请求推出，没有游标（`packages/model-adapters/src/demo.ts:181`）。
- 调试轮用的是 5 秒调用，升级跨过了调用结束，结论相同。正式轮改成 15 秒，保证升级确实发生在调用进行中。

### TC-01-02 升级失败（三类都未通过）

| 类 | CLI | B 新会话 | lock / status | 运行态 | 审计 | 手动恢复（rollback → trust → enable） |
| --- | --- | --- | --- | --- | --- | --- |
| tool | 1，通用 E_PACKAGE_STATE | 没有工具（none）；记忆和事件 v1 | v3 / v3，actualVersion v1，primary blocked/not-running | 当前代际 v1，另有一个当前代际为空（B 在其中） | 1 条 reverted level=previous | 退出码 1 / 0 / 0，最后 v1 ready；新会话 C 见 v1 |
| event | 同上 | 没有事件观测；工具和记忆 v1 | 同上 | 同上 | 同上 | 同上 |
| memory | 同上 | 会话打不开（三类都记为 failed，属于连带） | 同上 | 同上 | 同上 | 同上 |

A 不受影响（3/3 仍是 v1）。补充探针 `probes/revert-after-restart.ts` 把差异缩到一个变量：v1 安装后是否重启过 daemon。证据在 `baseline-01-darwin/evidence/probes.txt`。

### TC-01-03 卸载

- 3a（无会话），三类 3/3 通过：
  - disable 后 0.54–0.56 秒到 not-running，remove 一次成功。
  - 等 65 秒后：锁里没有、状态没有、目录没有、运行目标没有、pins 没有、新会话 0 行。
- 3b（有会话 A）：
  - 工具和事件 2/2 通过。remove 后，该包在 generations 中只留在 A 的代际（draining，boundSessions=1）；A 再跑一轮仍是 v1，tool/result 不减；新会话 0 行。
  - 记忆 0/1，见第 3 节。
- outsideWrites 为 0（6/6）。

### TC-01-04 重启恢复

- 普通重启：作为每个矩阵 run 的 restart 子检查执行，21 个中 19 个前后导出一致。
  - S-memory-disable 不一致：A 重启后打不开。
  - S-memory-upgrade-fail 不一致：status.actual、actualVersion、当前代际都变了，A 打不开。
- 崩溃变体（**2026-12-05 更正**）：
  - **立即杀（runner 5ae41334c，看到 `.agnes-package-transaction.json` 就 `kill -9`，之后再查子进程）：0/3。** 本机重跑三类，触发点 0.92–0.96 秒。
    - CLI 报 `DAEMON_CONNECTION_CLOSED`。
    - 三类崩溃后 lock 都停在 v1，journal 留在原处（"transaction log cleared" 不通过），`.agnes-package-recovery.jsonl` 为空。
    - `daemon start` 失败：工具、事件为 `E_PACKAGE_INTEGRITY: runtime source changed during snapshot read`；记忆为 `E_PACKAGE_INTEGRITY: @agh-eval01/memory installed package differs from agnes-lock.json`。B、A、C 都打不开，worker 不再拉起。
    - Linux CI 同样 0/3（见 `baseline-01-linux-windows.md`）。证据：`raw-01-ci/darwin-tc0104-immediate/`。
  - ~~旧轮：三类崩溃后锁都是完整 v2；工具和事件重启后运行目标 v2，B 见 v2，A 冷恢复见 v1，通过；记忆未通过。~~ **测量假象**：旧 runner 看到 journal 后先调用 ps 列进程表，再杀 daemon，杀落在 journal 已删除、锁已提交 v2 之后，测到的不是事务中途崩溃。
- worker 变体（旧轮，晚杀；立即杀时 daemon 已起不来，没有 worker 可杀）：
  - 识别方法：owner.json 里 daemon pid 的子进程中，命令行运行 `dist/local/worker.mjs` 的那些。
  - 工具和事件：被杀后约 1.1 秒拉起新 worker，新会话见 v2。
  - 记忆：daemon 已不可用，没有 worker 可杀。
- duplicateRegistrations=0，lostResults=0。

### TC-01-05 缺依赖

- 05a、05b、05c 结果见第 3 节。
- 05c 没有静默退回 file 记忆，这一点符合计划。

## 5. 未能运行的部分

| 项目 | 原因 | 后续 |
| --- | --- | --- |
| TC-01-01 真模型确认跑（deepseek-v4.1-flash-1017 主测、doubao-seed-evolving 对照，各 k=3） | 本轮按要求只用 scripted 模型 | 待跑。把 `driver.ts` 中 `profileDocument` 的模型路由换成真模型即可 |
| Linux、Windows | 本机只有 darwin | 已在 CI 上跑完，见 `baseline-01-linux-windows.md` |
| k=3 和重复一致率 | 负责人改为每项只跑一次 | 用一次 A/A 代替（第 6 节） |
| G10（Windows 快照延后回收） | 只在 Windows 上出现 | 已随 Windows 跑，未复现（见 `baseline-01-linux-windows.md`） |
| TC-01-04 中工具/事件崩溃后 journal 是否还在 | 旧 runner 没有记录 | 已解决：立即杀时 journal 留着（三类都是）；runner 已检查 "transaction log cleared" |

## 6. A/A、噪声白名单与归一化规则

**A/A**：调试轮（12 个矩阵 run 和 15 个 TC run）对比正式轮的同名 run，结果在 `baseline-01-darwin/aa-compare.json`。

- 只比功能结果（检查项、每轮观测版本、除 outsideWrites 和 duplicateRegistrations 以外的计数器）：27 个中 25 个相同。
  - TC-01-05ab 不同：调试轮的 needs-mcp fixture 有错（bundle launch 缺 description），bd4224f83 已修。这是 runner 的变化，不是噪声。
  - TC-01-03b-memory 不同：调试轮中会话 A 在重启后第一次打开时报 `INTERNAL`，正式轮正常。disable 和 remove 的结论两轮相同。这是本轮看到的唯一一次偶发，记为待观察。
- outsideWrites 和 duplicateRegistrations 两轮不同，原因是这两项的计数方法在两轮之间改了：
  - outsideWrites：改为按哈希把 /tmp socket 目录归属到本 run。
  - duplicateRegistrations：改为按每轮记录的行数统计重复。
  - 改后的计数方法只在正式轮使用。

**噪声白名单**（`tools/plugin-eval/noise-whitelist.json` 和 runner 内置规则）：

1. `/tmp/agnes-<uid>-<hash>` 中，hash 不等于本根数据目录 realpath 的 sha256 前 32 位的，标为 `(other process)`，不计数。这类目录是本机其他 AGH 进程建的。正式轮在 5 个 run 中共出现 6 次，都不属于本次 run。
2. 假 HOME（`$TMPDIR/ae01-userhome`）下的 `Library/Caches/Agnes/browser` 标为 browser-cache，不计数。这是内置浏览器下载 Chromium 的位置（G11 发现之一）。
3. 系统临时目录只关注 `agnes-` 前缀。`agh-*` 名字（例如 `agh-retrieval-eval-*`）来自本机其他评测，不监视。

**归一化规则**（`export.ts`）：

- 版本只记 v1/v2/v3 标签。
- 路径去掉根前缀；会话 key 映射成 A/B/C；时间戳、pid、operationId 不比较。
- 运行目标按包统计行数，已停用的行单独计数（disabledRows）。
- 代际只比较当前代际的包版本集合，去重后比较（容器数会变）。
- 导出前先等运行目标稳定（`actual && !pending`，最多 30 秒），避免把"正在应用"当成漂移。
- 重启对比的字段：status、lock、tree rows、disabledRows、当前代际包集合。

## 7. 与计划的偏差

1. k=1，没有做 k=3；A/A 只做一次，用调试轮对比正式轮（负责人指示）。
2. fixture 的观测文件路径直接写进模块源码，没有做成 manifest config 默认值。
3. 记忆 fixture 不写 `agnes.provides`：该字段不允许 'memory' 或 'hook'（plugin-manifest.ts:302），写了就让 inspect 报不透明的 E_PACKAGE_STATE。
4. 记忆类每次选择或取消 provider 后都重启 daemon（G9）。
5. restart 没有单独作为第 8 个操作跑，而是并入每个矩阵 run 末尾：导出、stop/start、再导出比较、新会话 C、A 冷恢复。7 个操作 × 3 类 = 21 个 run，覆盖矩阵 24 格。
6. TC-01-02、TC-01-03、TC-01-04 按类别各跑一次，没有在一个 run 里同时处理三类，这样各类的失败互不牵连。TC-01-02 仍然先把三类 v1 全部装好。
7. 用共享的假 HOME 缓存浏览器下载（360 MB），否则每个场景都要下载一次。
8. 根路径用短名（`$TMPDIR/e1XXXXXX/rN`），避开 socket 路径回退到 /tmp。
9. 用 demo 路由（从请求推出回复），没有写 scripted 回复文件，所以不存在全局或会话级游标的问题。
10. TC-01-01 的在途调用从 5 秒改为 15 秒，确保三个升级都发生在调用进行中。之后（runner b6355b380）所有 OS 统一为 45 秒，因为 Windows 上三个升级要到 25 秒才全部完成；本报告的 darwin 数据仍是 15 秒那一轮。
11. 05b 用 CLI `--agent` 启动 agent，而计划依据的检查只在 Web 管理页的启动流程里（第 3 节）。所以 05b 的不通过反映的是"CLI 入口没有这项检查"。
