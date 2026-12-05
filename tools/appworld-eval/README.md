# #29 SuperAgent 评测：AppWorld 15 题（运行手册）

对应测试组「03 评测方案详表」#29 主 benchmark 之一：AppWorld 15 题，判分 = 官方 evaluator 的任务完成率
（task_goal_completion）。A 臂 = develop `bb4b55ad6`（当前打包插件版本）；B 臂用同一份冻结配置、同样的题和参数重跑。
AGH 的驱动方式、模型、网关、preset 与 SWE-bench 那条腿（`tools/swebench-eval/`）完全一致。

## 文件

| 文件 | 作用 |
|---|---|
| `env.sh` | 所有路径和参数的默认值，全部可用环境变量覆盖 |
| `setup.sh` | 建 AppWorld venv（Python 3.11，`appworld==0.1.3.post1`），`appworld install`，`appworld download data`；磁盘不足 15 GB 时停止 |
| `pick_tasks.py` | 固定选题（只需一次，结果已提交在 `selection/`） |
| `run.sh` / `run.ts` | 逐题跑 AGH（无人值守，k=1），记录结果、transcript、token 与费用 |
| `world_server.py` | 每题一个 AppWorld 世界，只在 127.0.0.1 暴露 `POST /execute` |
| `aw-exec` | agent 在 shell 里调用的小 CLI：把 Python 代码发给世界执行并打印输出 |
| `score.sh` / `summarize.py` | 官方 evaluator 判分，再与运行结果合并成 `summary.json` 和表格 |
| `frozen-29-appworld.json` | 冻结配置：题目、模型、参数、AGH commit、判分方式 |

## 怎么接入（尽量薄）

```
run.ts ──起──> world_server.py  (AppWorld(task_id, experiment_name)，库默认参数)
   │                ▲  POST /execute {"code": ...}
   │                │
   └─起 AGH 会话──> agent 的 shell ──> ./aw-exec <<'EOF' ... EOF
```

- 每题：新 AGH home，新空工作目录（只有 `aw-exec`），新世界。世界的状态在每次 execute 后由 AppWorld 自己存到
  `$AW_ROOT/experiments/outputs/<experiment>/tasks/<task_id>/`，官方 evaluator 直接读这里。
- 世界服务只开 `/execute`，没有 evaluate、ground truth、任务元数据接口；只绑 127.0.0.1。
- prompt 给出任务原文、supervisor 信息、世界时间、`aw-exec` 用法和 AppWorld 的常规做法（查 API 文档、
  `apis.supervisor.show_account_passwords()`、翻页、最后 `apis.supervisor.complete_task(answer=...)`）。全文在 `run.ts` 的 `PROMPT`，sha256 记入 run-manifest。
- AGH：`bootLocal --standalone`，preset `standard`，permission `full-access`，unattended，模型配置就是
  `tools/swebench-eval/run-config.deepseek.json`（同一个文件，只把代理端口 +50）。
- 去掉 web 工具：会话建好后、发 prompt 前调用 `session.setToolFilter({deny: ['web_fetch','web_search']})`
  （产品自带的会话工具过滤，等同 CLI 的 `--disallowed-tools`），结果记在每题 `result.json` 的 `toolFilter`。
- 网络：runner 和 SWE-bench 一样在宿主进程里设了死代理变量（`NETWORK_ENV`），但 AGH 的 shell 工具只给子进程
  一组固定变量（PATH、HOME、LANG、TMPDIR 等，见 `packages/host-infrastructure/src/adapters/exec.ts` 的
  `INHERITED_ENV`），所以**死代理到不了 agent 的 shell 命令**；`aw-exec` 的地址也因此写进 agent 那份副本里，
  而不是靠环境变量。shell 里的 curl 仍能上网，靠 `webCalls` 审计。
- 审计：`data/tasks/<id>/ground_truth/` 是明文答案，agent 的 shell 能读整个磁盘，所以只能靠 prompt 约束加审计。
  每题 `result.json` 的 `suspectCalls` 列出参数里出现 AppWorld 根目录、`ground_truth`、`answer.json`、
  appworld 包或本地端口的工具调用；`webCalls` 列出 web 调用。运行输出目录放在 `$AW_HOME` 之外。

## 复跑步骤（mbp）

前提：AGH 代码副本（`git archive` + `pnpm install --frozen-lockfile` + 两个 `build:native`，见 AGENTS.md），
`mise`、`uv`、`python3.11`；网关 key 在 `~/.config/rsi-eval/env`（只 source，不打印）。

```sh
cd $AW_CODE                         # 默认 ~/eval-29-swebench/code 的同类副本；本次基线用 ~/eval-29-superagent/code

# 0. 安装 AppWorld 和数据（一次）
tools/appworld-eval/setup.sh

# 1. 选题（已提交，不必重跑；重跑结果必须与 selection/tasks.txt 一致）
/usr/bin/python3 -I tools/appworld-eval/pick_tasks.py --appworld-root $AW_ROOT --out /tmp/check && diff /tmp/check/tasks.txt tools/appworld-eval/selection/tasks.txt

# 2. smoke：前 2 题，看费用预估（每题费用 × 15 不得超过 $3）
tools/appworld-eval/run.sh --ids ccf4b82_2,cef9191_1

# 3. 其余 13 题（同一输出目录，已完成的自动跳过；预算按整个目录累计，含 smoke）
tools/appworld-eval/run.sh

# 4. 官方判分 + 汇总
tools/appworld-eval/score.sh        # -> $AW_OUT/summary.json，$AW_ROOT/experiments/outputs/$AW_EXPERIMENT/evaluations/
```

B 臂：换代码副本（`AW_CODE`）、换实验名和输出目录，其余不动：

```sh
AW_EXPERIMENT=agh29-appworld-B tools/appworld-eval/run.sh   # AW_OUT 默认随实验名变化
AW_EXPERIMENT=agh29-appworld-B tools/appworld-eval/score.sh
```

## 输出

`$AW_OUT`（默认 `~/eval-29-superagent/aw-runs/<experiment>/`）：
- `run-manifest-*.json`：代码 commit、配置/题目/prompt 的 sha256、preset、工具过滤、价格
- `usage-*.jsonl`、`errors.jsonl`：usage proxy 逐请求 token（不含 key、不含请求体）
- `<task_id>/result.json`：结束原因、耗时、请求数、token、费用、工具统计、`webCalls`、`suspectCalls`
- `<task_id>/transcript.json`、`prompt.txt`、`world.json`（任务卡）、`world.log`
- `summary.json`、`evaluate.log`

`$AW_ROOT/experiments/outputs/<experiment>/`：AppWorld 自己的输出（每题 dbs、logs 含 environment_io 和 api_calls）
以及 `evaluations/agh29_15.{json,txt}`（官方报告）。

## 注意

- 世界服务端口默认 4790，代理端口 4781（SWE-bench 的 4731 + 50）。分片时各自 +i-1。
- 同一实验名重跑会覆盖该题的 AppWorld 输出；正式结果请换新的 `AW_EXPERIMENT`/`AW_OUT`。
- `appworld download data` 从 AppWorld 的 S3 下载约 34 MB，mbp 上很慢（约 20 分钟）。
- `appworld install` 会把测试代码解到 `~/.appworld/tests`。
- maxTokens 8192 与 SWE-bench 一致（冻结参数）。SWE-bench 里见过 `reasoning:false` 被忽略、输出全是 reasoning
  而触到 OUTPUT_LIMIT；这里同样按“基础设施/主机错误重跑一次”处理，并在报告里单列。
