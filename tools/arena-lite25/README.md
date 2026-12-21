# Arena Lite 25 运行说明

环境要求：**Linux x86_64**、Docker、Python 3.12+、`harbor>=0.24.0`（未安装可执行 `uv tool install "harbor>=0.24.0"`）。

## 1. 先跑 1 题自检（首次会自动打包，约 2~5 分钟）

```bash
export OPENAI_BASE_URL="https://your-gateway.example.com/v1"
export AGH_BENCH_API_KEY="<your-key>"
export MODEL="deepseek-v4.1-flash-1017"

bash tools/arena-lite25/run-lite25.sh smoke
```

末尾输出 `SMOKE OK` 即可进入下一步。

## 2. 跑全量 Lite 25（25 题 × 4 次 = 100 轮）

```bash
nohup bash tools/arena-lite25/run-lite25.sh full > lite25.log 2>&1 &
tail -f lite25.log
```

中途或跑完查看得分汇总：

```bash
bash tools/arena-lite25/run-lite25.sh summary jobs/<job目录名>
```

## 注意事项

- **不传 `effort`**：脚本已默认锁定 `lean` 预设且不发 `reasoning_effort`，只需确认所连**网关/反代没有在代理层硬编码注入 `reasoning_effort="max"`**。
- **常用参数**：并发默认 `CONCURRENCY="6"`（16G 机器建议改 `"4"`，64G+ 可改 `"8"`）；换其他默认思考模型直接改 `MODEL`（`glm-5.3-flash` / `glm-5.3` / `kimi-k3`）；拉新代码后重打包执行 `bash tools/arena-lite25/build.sh`。
- **特殊模型 / 别名**：测 Claude / GPT-5 等需显式开思考的模型加 `export FORCE_THINKING="true" THINKING="high"`；网关只认内部自定义模型别名时加 `export ALLOW_UNKNOWN_MODEL="true" THINKING_LEVELS="max"`。
- **Docker 子网耗尽**：并发若报 `all predefined address pools have been fully subnetted`，在 `/etc/docker/daemon.json` 加入 `"default-address-pools": [{"base": "10.200.0.0/14", "size": 24}]` 后执行 `sudo systemctl restart docker`。
