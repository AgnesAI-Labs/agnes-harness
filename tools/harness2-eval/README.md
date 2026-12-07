# #26 Harness² × AGH 评测工具（Stage 0 runbook）

把 AGH 接成 Harness²（google-research/harness2，Apache-2.0）的第三个底座 `ag`，在 WorkBuddy-Bench 代码子集上跑；EvalPlus HumanEval+ 只查退步。设计见 #26 设计 v1.3；Stage 0 结果见 [baseline-report.md](baseline-report.md)；接手后续阶段先读 [HANDOFF.md](HANDOFF.md)，逐题汇总（去掉轨迹和本机路径）在 `reports/`。

## 版本与来源

| 项 | 值 |
|---|---|
| Harness² | `6868817`，本目录 `harness2-agh.patch` 是 fork 相对该提交的全部改动 |
| WorkBuddy-Bench | `b516950b`；Harbor `0.18.0`（WB 锁定） |
| AGH | `bb4b55ad6`，linux-arm64 SEA（`build-agh.sh`） |
| 数据 | `wb-bench-code-v1.0`（80 题）；HumanEval+ `v0.1.10`（sha256 `272720b9…`） |
| 模型 | `deepseek-v4.1-flash-1017`，`openai-completions`，见 `run-config.deepseek.json`（价格是 #20/#21 的假定价） |

`harness2-agh.patch` 里有 WorkBuddy 派生文件（`third_party/wb_runner/`、`third_party/patches/workbuddy-bench-agh.diff`），只用于 fork 内，遵守 WB 许可（不得在欧盟境内使用）。

## 文件

| 文件 | 作用 |
|---|---|
| `harness2-agh.patch` | fork 改动：`ag` 底座（`harness2/substrate/agh.py`）、`agh_home` 安装方式、网关路由（静态 URL/key 环境变量）、WB 安装式 agent `agh-harness`、冻结验收驱动 `harness2.cli.accept`、出网白名单脚本 |
| `build-agh.sh` | 在 `node:24.20.0-bullseye` 容器里按 CI 的 SEA 步骤构建 linux SEA，产出 `agnes-linux.tar.gz` + sha256 |
| `freeze_lists.py` | 从官方 `split_tasks.py`（seed 42）的切分里取验收 10 题（每 role 2 题）、dev 每 role 1 题，写 JSON + sha256 |
| `stub_model.py` | 不调模型的 OpenAI 兼容桩：一轮 shell 探测（出网、home 文件、改一行），一轮收尾；用于 demo |
| `budget-proxy.ts` | rsi-eval usage-proxy 外加美元上限：整份日志按价格累计，到上限后拒绝新请求（400 `budget_exhausted`） |
| `run-config.deepseek.json` | 模型、上游、keyEnv、价格、上下文与输出上限 |
| `evalplus_off.py` + `evalplus/` | EvalPlus off 臂：每题一个新 `python:3.12-slim` 容器跑 AGH SEA，判分用 `evalplus_grade.py`（官方规则）在断网容器里跑；`split.json` 是 frozen-transfer 的留出 30 题 |
| `stage0.sh` | Stage 0 一键入口：`proxy` / `smoke` / `rest` / `evalplus` / `spend` |

## 评测机准备（一次）

约定 `E26` 为评测机上的工作目录（默认 `~/eval-26-harness2`）。

1. 源码：`git clone https://github.com/google-research/harness2 $E26/harness2`，切到 `6868817`，`git apply harness2-agh.patch`；建 venv（py3.12）并 `pip install -e .`。
2. AGH：把 `bb4b55ad6` 的源码放到 `$E26/agh-src`（`pnpm install`，用于跑 `budget-proxy.ts`）；`build-agh.sh` 产出 SEA 包。M 系列 Mac 上任务镜像原生是 arm64，所以构建 `linux/arm64`（`PLATFORM=linux/arm64`）。
3. `$E26/harness2/.env`（不含密钥）：
   ```
   HARNESS2_SOLVER_MODEL=gw/deepseek-v4.1-flash-1017
   HARNESS2_JUDGE_MODEL=deepseek-v4.1-flash-1017
   HARNESS2_IMPROVER_MODEL=gw/deepseek-v4.1-flash-1017
   HARNESS2_WB_BACKEND_URL=http://127.0.0.1:4626/run/unset/chat/completions
   HARNESS2_AGH_TARBALL=<agnes-linux.tar.gz 的路径>
   HARNESS2_AGH_VERSION=bb4b55ad6
   HARNESS2_RUNS_DIR=<runs 目录>
   ```
4. `harness2-setup wb --subset code --substrate ag`：拉 WB、打补丁（含 `workbuddy-bench-agh.diff`）、拷 runner、写网关模型 YAML、解包 AGH 到 `dependencies/agh/dist`。然后 `harness2-check --bench wb --subset code --substrate ag` 应输出 `Ready: wb-code/ag; 80 tasks`。
5. 切分：`python -I scripts/split_tasks.py`（seed 42，39 train / 41 test），再 `python -I freeze_lists.py`；两个文件都记 sha256，验收驱动每题前核对。

## 运行

```
# 不花钱：桩模型 demo（1 题，验证容器、home、轨迹、判分、出网）
python3 -I stub_model.py --port 4627 --log demo/stub.jsonl &
HARNESS2_WB_BACKEND_URL=http://127.0.0.1:4627/v1/chat/completions HARNESS2_WB_BACKEND_KEY=stub \
  .venv/bin/python -m harness2.cli.accept --bench wb --subset code --substrate ag \
  --lists frozen/lists-26.json --list smoke --first 1 --arm demo-stub --out demo/accept

# Stage 0（模型走预算代理，上限 $5）
stage0.sh proxy        # 起代理（后台）
stage0.sh smoke        # 验收清单前 2 题（计入 A 组）；看 spend 外推，超 $5 就停
stage0.sh rest         # 其余 8 题，2 并发
stage0.sh evalplus     # EvalPlus off 臂 30 题
stage0.sh spend        # 按 run id 的 token 和美元
```

代理地址 = `http://<host>:4626/run/<runId>/` + 上游 `/v1` 之后的路径（上游已以 `/v1` 结尾，不要再拼 `/v1`，否则 404）。

Harness² 按 run id 复用已有 rollout：重跑同一 arm 前，先把 `$HARNESS2_RUNS_DIR/wb/code/rollouts/wb-code-ag-<arm>__*` 和对应的结果目录挪开，否则会静默复用旧的（包括失败的）rollout。

密钥只从 env 文件 `set -a; . <env>; set +a` 读入环境变量，不打印、不写入任何文件；WB 代理用 `HARNESS2_WB_BACKEND_KEY`，EvalPlus 容器用 `-e AGNES_SECRET_EVAL_KEY`（按名字传）。

## dev 改进与冻结验收（12-07）

```
dev.sh proxy                       # 代理换到 dev 日志，上限 $25（CAP_USD）
dev.sh sweep --workers 2           # 5 道 dev 题（split-dev-26.json），2 个 role 并发；日志 runs/dev/sweep-*.log
dev.sh spend                       # dev-exec（执行器）/ dev-improver（改进器）分开计
freeze_b.py --library … --order … --out frozen/B      # D6：每 role 最后一次采纳 → 只读 + frozen-manifest.json
leak_check.py …                    # TC-26-04（需要 py3.12，用 harness2 的 venv）
accept.sh proxy | lists | b | a | evalplus ROLE | spend
analyze_accept.ts --b … --a … --a-rerun … --lists … --leak … --out …
```

- **改进器路由（G5）**：改进器是 OpenCode，`OPENCODE_CONFIG=opencode-gw.json` 定义 `gw` provider（`@ai-sdk/openai-compatible`），`baseURL` 指向代理的 `dev-improver` run id，key 引用环境变量 `RSI_EVAL_API_KEY`（配置文件里不放 key）。`scrub_env` 是按名字删一组密钥变量，不是按前缀保留，所以这个变量能传到改进器。
- **stdin**：`opencode run` 在 stdin 没关时会一直等输入；ssh 或后台启动 sweep 必须 `< /dev/null`（`dev.sh` 已处理）。
- **改进器输出上限 32768**：deepseek 的推理 token 计在输出里，8192 的上限下改进会话的最后一轮常被截断（`finish_reason=length`），OpenCode 结束会话、改动丢失，Harness² 记为"保留 base"。冒烟里 INV、DOM 两个会话都是这样结束的（结果挪到 `runs/failed-outputcap-20261207/`）。只放宽改进器；执行器（AGH）保持 8192，和 Stage 0 / A 组一致。
- **sweep 身份**：命名空间的 `config.json` 记录题目列表、`--max-tasks`、`--only-domains`，换任何一个都会被拒（"belongs to different models or tasks"）。补题不能接在原命名空间后面：某 role 没采纳时，补题用单独的 `HARNESS2_RUNS_DIR`、只跑该 role（它的库本来就是空的，等价于接着跑）。

## 与设计 v1.3 不同的地方（实测）

- **架构**：设计按 x64 写；M4 上 WB 任务镜像原生构建为 arm64（18 s），镜像里写死的 x64 node 跑不起来（rosetta 报错），选中的 15 题全是 Python 仓库，不受影响。AGH SEA 因此构建 linux-arm64，agent 安装时按 `uname -m` 校验。
- **出网白名单（G6）**：Harbor 的 allowlist 需要 Docker 内核有 nftables `fib inet`（`CONFIG_NFT_FIB_INET`）；Docker Desktop 的内核没有，Harbor 直接拒绝任务。改为 agent 阶段在容器 `/etc/hosts` 里把 HF / GitHub 及镜像站解析到 0.0.0.0（root 写入，agent 以非 root 用户运行，结束后恢复）；`wb_agent_allowlist.py` 保留给 Linux 宿主。
- **profile 名**：打包版（SEA）只认 `local-dev` 这个 profile 名，其他名字报 `E_DEP_MISSING`（与 rsi-eval / TB 工具一致）。
- **c1**：打包版 `agh -p --standalone` 在 `bb4b55ad6` 上拒绝 `--append-system-prompt-file`（回读会话 system prompt 失败，报"daemon did not apply the appended system prompt"后不发提示）。c1 改为 home 里 AGENTS.md 的第一节 `## System instructions`。Stage 0 的 A 组 c1 为空，不受影响。
- **docker 构建器**：评测机默认 buildx 构建器是 docker-container 驱动，`docker build` 会挂起；不改全局设置。Harbor 走 `docker compose build`，用默认（docker 驱动）即可；单独 `docker build` 时加 `BUILDX_BUILDER=default`。
- **模型路由（G3/G4）**：网关模式下 WB 模型 YAML 写静态 `backend_url_env` / `backend_key_env`，WB 代理只走 `/v1/chat/completions`，deepseek 用 openai-completions，不需要 Responses API。
