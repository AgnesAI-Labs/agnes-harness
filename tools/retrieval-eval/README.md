# #23 检索内核评测（TC-23-01 ~ 05 复跑手册）

给测试团队复跑 #23 基线（arm A = develop bb4b55ad6）或修复分支（arm B）用。基线报告：飞书《Baseline评测报告_#23_检索内核与知识来源接入》。

- 检索是确定性的，不调模型，不需要 Key；每项跑一遍即可。
- 每次运行的库都建在新的临时目录里，用完删除，不碰 `~/.agh`。

## 1. 前置条件（仓库根目录，一次性）

```sh
mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile
mise exec -- node tools/toolchain/run.mjs --filter @agnes/system-node build:native   # memory-file 要用
uv venv --python 3.12 ~/.cache/agh-retrieval-eval/venv
uv pip install --python ~/.cache/agh-retrieval-eval/venv/bin/python ranx==0.3.21
```

数据：SciFact 用 Hugging Face `mteb/scifact`（revision cf10ab6856b15b0e670ef8ae5dae4e266c12d035）。缺文件时脚本自动下载到 `~/.cache/agh-retrieval-eval/scifact` 并核对 sha256（`manifests/scifact.json`）。50 题 id 固定在 `manifests/scifact-50-query-ids.json`。中文集自建 30 题（记忆 15、历史会话 15）：`manifests/zh-corpus.json`、`manifests/zh-queries.jsonl`。

## 2. 命令

```sh
# 全部（SciFact + 中文集 + 生命周期用例）
mise exec -- node --import tsx tools/retrieval-eval/run.ts --arm A --out <输出目录>
# 修复分支：多跑 SciFact 臂 B（新统一检索内核），与 A 成对比较
mise exec -- node --import tsx tools/retrieval-eval/run.ts --arm B --out <输出目录>
# 可选：--only scifact,zh,lifecycle   --data <SciFact 目录>   --python <带 ranx 的 Python>
```

develop 上没有臂 B 的导出，`--arm B` 在 develop 上会把臂 B 记为 unavailable、不计分。

## 3. 产出

`<输出目录>/`：

- `scifact-rankings.json`：每臂每题前 20 名、耗时、别名触发；
- `scifact-scored.json`：每臂每题 nDCG@10、Recall@10、Recall@100、MRR 及配对区间（`score.py`，ranx 官方实现）；
- `zh-results.json`：中文集每题名次与前 5 条；
- `lifecycle.json`：TC-23-03/04/05 每条用例的判定；
- `environment.json`：产品提交、`packages/` 是否干净、Node / SQLite 版本。

## 4. 结果与 TC 的对应

| TC | 运行部分 | 代码 | 看什么 |
| --- | --- | --- | --- |
| TC-23-01 召回基线 | `scifact`：50 题，臂 R / A / A-noalias / A-noporter / A-mem / A-hist（`--arm B` 加臂 B） | `lib/scifact.ts`、`score.py` | nDCG@10、Recall@10、MRR，P50/P95 延迟，bootstrap 配对区间；B 与 A 同 top-k 成对比较 |
| TC-23-02 中文检索 | `zh`：30 题（记忆 15、历史 15），经产品的记忆召回与 `session_recall` 路径 | `lib/zh.ts`、`lib/memory.ts`、`lib/history.ts` | 名次与 Hit@5 / Hit@10；中文单独达标 |
| TC-23-03 增量更新 | `lifecycle` | `lib/lifecycle.ts` | 新增后立刻可查 |
| TC-23-04 删除与权限 | `lifecycle` | `lib/lifecycle.ts` | 删除后残留召回数、未授权命中数（硬失败） |
| TC-23-05 索引版本变化 → 重建（arm A 口径） | `lifecycle` | `lib/rebuild.ts` | 重建前后结果一致率；向量模型切换等 arm B 有实现后再测 |

文件、网页快照来源只在 arm B 验收；arm A 不因没有这些来源记 0 分。

## 5. 已有基线数据

`reports/raw-A/`：2026-12-05 arm A 原始结果；`reports/baseline-23.md` 为当时的分项报告。
