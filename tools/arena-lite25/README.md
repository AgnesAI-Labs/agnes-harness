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

## 推理档位

默认不用设：脚本不发 `reasoning_effort`，由接口用自己的默认推理。只需确认所连网关/反代没有在代理层硬编码注入 `reasoning_effort="max"`。

要按指定档位跑（如官方榜的 max 口径），在第 1 步多设一行：

```bash
export FORCE_THINKING="true" THINKING="max"
```

不同档位的结果不能互相比较，报数时写明档位。
