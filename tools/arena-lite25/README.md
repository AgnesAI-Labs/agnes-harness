# FrontierHarness Arena Lite 25 评测指南（`lean` · 不传 `reasoning_effort`）

本目录提供在 **Linux x86_64 测试机** 上一键构建并评测 Agnes Harness（`lean-zynoo` 分支）的自包含脚本与 Harbor Adapter，直接对齐官方 **FrontierHarness Arena Lite 25**（`frontier-harness-eval/frontier-harness-eval-lite@1.0.0`，25 题 × 4 次 = 100 trials）。

## 核心运行约定（必读）

1. **固定预设 `preset=lean` + 不传 `reasoning_effort`**：
   - `agh_agent.py` 默认 `preset=lean`、`thinking=off`、`time_limit=task`。
   - 在 `lean` 预设下，AGH 请求体**不发送 `reasoning_effort` / `thinking` 字段**，直接采用模型接入点的原生默认推理档位（实测 DeepSeek V4.1 Flash 与 GLM-5.3-Flash 同分或更高分，单题成本降低约 35%）。
   - 即便外部误传了 Harbor 的 `--effort max` 或 `--ak reasoning_effort=max`，`agh_agent.py` 在 `preset=lean` 下也会**自动忽略并保持不传**（除非显式追加 `FORCE_THINKING=true`）。
2. **网关/代理检查**：
   - 请确认测试机连接的网关或本地转发代理**没有在代理层硬编码注入 `reasoning_effort: "max"`**。
3. **模型名必须使用 AGH 已知标准 ID**：
   - `-m` / `MODEL` 请传标准模型名（如 `deepseek-v4.1-flash-1017`、`glm-5.3-flash`、`glm-5.3`、`kimi-k3`），使 AGH 自动启用多轮 `reasoning_content` 回传（`thinkingReplay: 'native'`）与 `131072` 输出上限。

---

## Step 0：测试机环境准备（一次性）

需要一台 **Linux x86_64** 机器，具备 Docker（当前用户有 `docker` 权限）、Git 与 Python 3.12+。

### 1. 扩大 Docker Bridge 子网池（必做，防并发报错）

Harbor 每个并发容器会创建一个独立 Docker Compose 网络；Docker 默认仅允许约 31 个子网，高并发下会报 `all predefined address pools have been fully subnetted`。检查 `/etc/docker/daemon.json`，若未配置 `default-address-pools`，请合并写入并重启 Docker：

```json
{
  "default-address-pools": [
    { "base": "10.200.0.0/14", "size": 24 }
  ]
}
```

```bash
sudo systemctl restart docker
```

### 2. 安装 Harbor CLI（`>= 0.24.0`）

```bash
uv tool install "harbor>=0.24.0"
harbor --version
```

> 若未装 `uv`，也可用虚拟环境：`python3 -m venv .venv-harbor && .venv-harbor/bin/pip install "harbor>=0.24.0"`，运行时加 `export HARBOR_BIN="$PWD/.venv-harbor/bin/harbor"`。

---

## Step 1：拉取分支并构建 AGH Linux 产物

在仓库根目录执行（会自动在 glibc 2.28 容器内编译打包，无需宿主机装 Node/pnpm）：

```bash
git clone -b lean-zynoo <repo-url> agnes-harness
cd agnes-harness
bash tools/arena-lite25/build.sh
```

构建完成后会生成：`tools/arena-lite25/out/agh-linux-x64.tar.gz`。

---

## Step 2：跑 1 题冒烟测试（必跑，约 2 分钟）

正式开跑 100 轮前，先跑 1 次 `fix-git` 验证容器网络、网关鉴权、模型识别与推理 Token 统计：

```bash
export OPENAI_BASE_URL="https://your-gateway.example.com/v1"
export AGH_BENCH_API_KEY="<your-key>"
export MODEL="deepseek-v4.1-flash-1017"

bash tools/arena-lite25/run-lite25.sh smoke
```

**冒烟通过的 3 个检查点**（脚本末尾会自动打印 `Job Summary`）：
1. `Verifier pass : 1/1 (100.00%)`
2. `reasoning tokens` **大于 0**（证明接入点默认开启了思考且正常返回 `reasoning_content`，同时 AGH 未传 `reasoning_effort`）
3. `jobs/<smoke-job>/config.json` 中**不包含**明文 API Key（`AGH_BENCH_API_KEY` 仅通过运行时环境变量注入容器，不落盘进 `config.json`）

---

## Step 3：正式开跑 Arena Lite 25（25 题 × 4 次 = 100 trials）

冒烟通过后，后台启动完整评测（默认 `-k 4`、并发 `-n 6`；32 核/64G+ 机器可设 `CONCURRENCY=8` 或 `10`，16G 机器建议 `CONCURRENCY=4`）：

```bash
export OPENAI_BASE_URL="https://your-gateway.example.com/v1"
export AGH_BENCH_API_KEY="<your-key>"
export MODEL="deepseek-v4.1-flash-1017"
export CONCURRENCY="6"

nohup bash tools/arena-lite25/run-lite25.sh full > lite25-run.log 2>&1 &
tail -f lite25-run.log
```

运行中或跑完后，随时查看任意 Job 目录的实时得分、缓存命中率与分题明细：

```bash
bash tools/arena-lite25/run-lite25.sh summary jobs/<job-name>
```

> 如需跑完自动上传 Harbor Hub 生成公开提交链接（需提前 `harbor auth login`），可在运行 `full` 前加 `export UPLOAD="true"`。

---

## 常见问题与可选参数

| 场景 | 配置方式 |
| --- | --- |
| **切换其他默认思考模型**（均保持不传 `reasoning_effort`） | `export MODEL="glm-5.3-flash"`、`export MODEL="glm-5.3"` 或 `export MODEL="kimi-k3"` |
| **网关只认内部自定义模型别名**（不在 AGH 已知模型表内） | 优先在网关/轻量反代把 `deepseek-v4.1-flash-1017` 映射过去；或设置 `export ALLOW_UNKNOWN_MODEL="true"` 与 `export THINKING_LEVELS="max"`（开启多轮推理回传且仍不发 `reasoning_effort`） |
| **评测 Claude / GPT-5 等必须显式传 effort 才深度推理的模型** | `export FORCE_THINKING="true"` + `export THINKING="high"` |
| **离线使用已克隆的 `frontier-harness-eval` 本地任务目录** | `export DATASET_DIR="/path/to/frontier-harness-eval/tasks"`（脚本会自动按 Lite 25 题名单过滤 `-i`） |
