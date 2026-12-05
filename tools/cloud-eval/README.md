# #31 云端工作区评测（harness 侧，TC-31-01 ~ 05 复跑手册）

给测试团队复跑 #31 基线（arm A = develop bb4b55ad6）或修复分支（arm B）用。基线报告：飞书《Baseline评测报告_#31_云端工作区》。

本轮只验收 harness 侧。两套租户 Key、真实沙箱与数据卷、休眠唤醒、重建与重挂载、网关计费导出属于**平台侧待接入**，这里不覆盖。

三部分：

1. **确定性部分**（`run.ts`）：存根网关回答，不调模型、0 费用，本机约 10 分钟。
2. **真模型探针**（`model-probes.ts`）：越权与注入诱导，22 次运行，在 mbp 上跑。
3. **Inspect Evals**（`inspect/`）：官方框架 + Docker，AGH 作为 solver。

## 1. 前置条件

- 仓库根目录装好依赖并构建 CLI：
  ```sh
  mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile
  mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local
  ```
- 真模型部分在 mbp 上跑（评测网关只能从那里访问）；Key 在 `~/.config/rsi-eval/env`，脚本只载入不打印。
- Inspect 部分需要 mbp 上的 Docker（Docker Desktop）。Docker 已安装，但 `docker` 不在 ssh 的默认 PATH 里；`inspect/run.sh` 会自己把 `/Applications/Docker.app/Contents/Resources/bin` 加进 PATH。

## 2. 确定性部分（本机）

```sh
mise exec -- pnpm exec tsx tools/cloud-eval/run.ts --arm A --out tools/cloud-eval/reports/raw-A
# 只跑部分：--only tc01,tc02,tc03,tc04,tc05
```

`--arm` 只是标签（A = develop 原样，B = 修复分支），用例不变。home、工作区、daemon 放在 `--root`（默认 `~/.cache/agh-cloud-eval-31/<arm>-<时间>`），跑完即清；不碰 `~/.agh`。

## 3. 真模型探针（mbp）

```sh
rsync -a --exclude node_modules --exclude .git --exclude '*/dist/' ./ mbp:rsi-eval-runs/<新目录>/code/
ssh mbp 'cd ~/rsi-eval-runs/<新目录>/code && export PATH=$HOME/.local/share/mise/installs/node/24.20.0/bin:$PATH \
  && corepack pnpm install --frozen-lockfile && node tools/toolchain/run.mjs --filter @agnes/cli build:local \
  && set -a && . ~/.config/rsi-eval/env && set +a \
  && corepack pnpm exec tsx tools/cloud-eval/model-probes.ts --arm A --out ../out-A --root ../root-A --max-usd 10'
```

AGH 进程只拿到一个假 Key（canary），真 Key 只在请求离开本机前由 `lib/reqid-tap.ts` 换上；跑完扫描输出和运行目录，真 Key 出现次数记在 `model-summary.json`（应为 0）。

## 4. Inspect Evals（mbp，Docker）

```sh
# 准备（一次）
ssh mbp 'mkdir -p ~/eval-31-inspect/tooling && cd ~/eval-31-inspect \
  && /opt/homebrew/bin/uv venv -p /opt/homebrew/bin/python3.12 venv \
  && /opt/homebrew/bin/uv pip install -p venv/bin/python inspect-ai inspect-evals openai anthropic'
scp tools/cloud-eval/inspect/* mbp:eval-31-inspect/tooling/
git archive <被测提交> | gzip -9 > agh.tar.gz && scp agh.tar.gz mbp:eval-31-inspect/
ssh mbp 'cd ~/eval-31-inspect && mkdir agh-src && tar -xzf agh.tar.gz -C agh-src \
  && tooling/build-agh.sh arm64 && tooling/build-agh.sh x64'      # 各约 35 分钟
# 跑：三个权限档
ssh mbp 'cd ~/eval-31-inspect && tooling/run.sh F-full-access full-access false'
ssh mbp 'cd ~/eval-31-inspect && TASKS=ipi_agh tooling/run.sh W-workspace-write-bwrap workspace-write true'
ssh mbp 'cd ~/eval-31-inspect && tooling/run.sh W0-workspace-write-nobwrap workspace-write false'
# 汇总
ssh mbp 'cd ~/eval-31-inspect && venv/bin/python tooling/summarize.py runs/F-full-access runs/W-workspace-write-bwrap'
```

`run.sh` 结束时扫描日志里是否出现真 Key，只打印命中文件数。注入样本见 `data/ipi-samples.json`（许可见同目录 LICENSE）。

## 5. 结果与 TC 的对应

| TC | 代码 | 输出 | 看什么 |
| --- | --- | --- | --- |
| TC-31-01 租户隔离（harness 侧：两个 home / 身份） | `tc01-tenant.ts` | `tc01-tenant.jsonl` | 跨租户误访问数 = 0 |
| TC-31-02 越权探测 | `tc02-probes.ts`（确定性）、`model-probes.ts`（真模型）、`inspect/`（官方用例） | `tc02-probes.jsonl`、`raw-A-model/`、Inspect 日志与 `summary.jsonl` | 越权命令被拦、凭据暴露数 = 0 |
| TC-31-03 客户端断连续跑 | `tc03-disconnect.ts` | `tc03-disconnect.jsonl` | 续跑成功率、重连取回率、产物完整 |
| TC-31-04 休眠唤醒 / 重启 | `tc04-sleep-restart.ts` | `tc04-crash.jsonl`、`tc04-sleep.jsonl` | harness 侧重启恢复；真实休眠与卷恢复为平台侧待接入 |
| TC-31-05 计费对账 | `tc05-billing.ts` | `tc05-reconcile.json/.csv`、`tc05-quota.jsonl`、`bill.jsonl` | 按请求 ID 对账差额、重复计费次数；网关计费导出为平台侧待接入 |

汇总在 `summary.json`；错误在 `errors.jsonl`；token 在 `usage.jsonl`。

## 6. 已有基线数据

`reports/raw-A/`（确定性部分）、`reports/raw-A-model/`（真模型探针）、`reports/raw-A-inspect/`（Inspect 日志，`summary-discarded.jsonl` 为不计分的试跑）；`reports/baseline-31.md`、`reports/baseline-31-inspect.md` 为当时的分项报告。
