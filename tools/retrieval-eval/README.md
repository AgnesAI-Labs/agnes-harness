# #23 检索内核评测（TC-23-01 ~ 05 复跑手册）

给测试团队复跑检索内核的 A/B 复测用：arm A = develop `94e65de5c`，arm B = 修复分支（含知识库插件的产品分支）。两臂用同一版评测工具（本目录），在同一台机器上跑。

- 检索是确定性的，不调模型，不需要 Key；每项跑一遍即可。
- 每次运行的库都建在新的临时目录里，用完删除，不碰 `~/.agh`。

## 1. 前置条件（仓库根目录，一次性）

```sh
mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile
mise exec -- node tools/toolchain/run.mjs --filter @agnes/system-node build:native   # memory-file 要用
uv venv --python 3.12 ~/.cache/agh-retrieval-eval/venv
uv pip install --python ~/.cache/agh-retrieval-eval/venv/bin/python ranx==0.3.21
```

数据：SciFact 用 Hugging Face `mteb/scifact`（revision cf10ab6856b15b0e670ef8ae5dae4e266c12d035）。缺文件时脚本自动下载到 `~/.cache/agh-retrieval-eval/scifact` 并核对 sha256（`manifests/scifact.json`）。50 题 id 固定在 `manifests/scifact-50-query-ids.json`（日常集）；每周集 100 题在 `manifests/scifact-100-query-ids.json`：没有现成的 100 题清单可复用（frozen-20-21-v1 只有 50 题），按同一规则自选——test 集按数字 id 排序的前 100 题，前 50 题就是日常集。中文集自建 30 题（记忆 15、历史会话 15）：`manifests/zh-corpus.json`、`manifests/zh-queries.jsonl`。

## 2. 复测步骤

评测工具只在评测分支上。两个检出各放一份同版本的工具，再各自按第 1 节装依赖、编译原生模块：

```sh
rsync -a --delete <评测分支检出>/tools/retrieval-eval/ <A 或 B 检出>/tools/retrieval-eval/
```

`--arm` 只是标签：两臂跑同一组用例，用的是工具所在检出的产品代码。B 臂的知识库用例（SciFact 臂 KB、来源用例）从该检出加载知识库插件；A 臂没有插件，这些项记为 unavailable / untested，不计 0 分。

```sh
# 1) A 臂（develop 94e65de5c 检出里）：全部用例，并留下给 B 用的索引（<A>/artifacts/）
mise exec -- node --import tsx tools/retrieval-eval/run.ts --arm A --out <A>
# 2) B 臂（修复分支检出里）：全部用例；--peer 让 B 的代码打开 A 建的记忆索引和 v4 历史索引
mise exec -- node --import tsx tools/retrieval-eval/run.ts --arm B --out <B> --peer <A>
# 3) A 臂代码打开 B 建的 v5 历史索引（一次性，只跑 cross）
mise exec -- node --import tsx tools/retrieval-eval/run.ts --arm A --out <A> --peer <B> --only cross
# 4) 比较（任一检出）：逐行打印验收表的 PASS / FAIL / INFO / UNTESTED，并写 <B>/compare.json
mise exec -- node --import tsx tools/retrieval-eval/compare.ts --a <A> --b <B>
# 可选：--only scifact,zh,lifecycle,full,sources,cross   --data <SciFact 目录>   --python <带 ranx 的 Python>
#       compare.ts --baseline <校准基线目录>（默认 reports/raw-A）  --out <文件>
```

校准：`compare.ts` 先比 A 臂的 SciFact 逐题前 20 和中文逐题名次与 `reports/raw-A` 是否一致（"Calibration" 行），不一致时后面的比较不可信。

在本机整套约 1.5 分钟（A 臂），不调模型、不需要 Key。

## 3. 产出

`<输出目录>/`：

- `scifact-rankings.json`：每臂每题前 20 名、耗时（先预热一遍，再整组重复 20 遍，p50/p95 取全部样本）、别名触发；A-hist 的 `extra.singleChar` 是单字耗时探针（10 条罕见字、10 条各 8 个常见字，在 A-hist 库上经真实可见性条件跑）；
- `scifact-scored.json`：每臂每题 nDCG@10、Recall@10、Recall@20、MRR 及同一次运行内的配对区间（`score.py`，ranx 官方实现）；臂 `A-mem-300` 是记忆路径跑 test 集全部 300 题；名字以 `-100q` 结尾的臂（R、A、A-mem、A-hist、KB）跑每周集 100 题、排到第 100 名，另算 Recall@100（历史页最多 50 条、知识库一次最多 60 段，这两臂按实际返回算，`depth` 写明）；
- `zh-results.json`：中文集每题名次与前 5 条（记忆题经记忆 provider，历史题经 `session_recall`）；主集 30 题另带 `top10`（名次、路径与行号或会话与 seq、正文前 200 字）；
- `zh-top10.json`：主集 30 题的期望答案与 `top10`，供人工判相关性；
- A、A-mem、A-hist、KB 四臂（50 题）在 `scifact-rankings.json` 里另有 `returned`（每题交给模型的正文：A 取内核前 10 块；A-mem 按 `memory_recall` 默认 8 条、6,144 字节经 `fitHits` 截断；A-hist 取 `session_recall` 默认 8 条的摘要；KB 取 `knowledge_search` 默认 10 条段落；字符数均值/p95/最大，token 按字符数 ÷ 4 估）和 `update`（建库后改 10 篇的增量更新耗时：A 每篇 `upsertDoc`；A-mem `SearchIndex.committed`；A-hist 10 条新消息后 `session_recall` 前的同步；KB 为 KB-revised 的 518 篇第二版导入），在排名、耗时和库大小都取完之后才测，不影响这些数；
- `lifecycle.json`：增量、删除与权限、重建（含 G10 `last_rebuild` 原因）、G12 新鲜度（含 WAL 重用、侧表原地改主体，各 20 次）、内核 `where` 挤占；
- `kernel.json`：4,096 字符、2,048 个孤立单字查询不报错；
- `full/`：两臂逐字节比较的完整输出——`kernel-scifact.jsonl`（SciFact A 50 题 `search()` 的全部命中：id、doc、ord、行号、text、fingerprint、score）、`kernel-isolated-han.jsonl`（超过 8 个孤立单字的 3 条查询）、`history-search.jsonl`（15 道历史题和 10 个历史探针的 `session_search` 完整页）；
- `sources.json`：知识来源用例（`lib/sources.ts`，夹具 `manifests/sources.json`：20 篇中文文件、15 个离线 HTML、文件 5 题、网页 5 题），经插件自己的 `importSource` 导入（网页导入的 `fetchPublic` 换成返回离线 HTML 的实现）；插件不在时每项 `untested: knowledge plugin not present`；
- `cross.json` 与 `artifacts/`：本次代码建的记忆索引和历史索引；带 `--peer` 时用本次代码打开对方的索引（记忆旧索引升级后与新建索引的块相同、之后 60 次召回 0 次提交；B 打开 A 的 v4 历史库升级后前 10 与新建库一致；A 打开 B 的 v5 历史库报 `INDEX`、不删表）；
- `compare.json`（`compare.ts` 写在 B 的目录里）：验收表每行判定、各臂 B − A 的配对 bootstrap（10,000 次，固定种子，95% 区间）、逐条用例和逐题对照、`full/` 逐文件是否相同；
- `environment.json`：产品提交、`packages/` 是否干净、Node / ICU / SQLite 版本。

## 4. 结果与用例的对应

| 部分 | 代码 | 看什么 |
| --- | --- | --- |
| `scifact` | `lib/scifact.ts`、`lib/kb.ts`、`score.py` | 臂 R / A / A-noalias / A-noporter / A-mem / A-mem-300 / A-hist，知识库臂 KB / KB-chunks / KB-revised；nDCG@10、Recall@10、MRR，重复采样的 P50/P95 |
| `zh` | `lib/zh.ts`、`lib/memory.ts`、`lib/history.ts` | 中文 30 题与探针的名次、Hit@5 |
| `lifecycle` | `lib/lifecycle.ts`、`lib/rebuild.ts`、`lib/freshness.ts`、`lib/full.ts` | 增量、删除、权限（泄漏一票否决），重建记录，新鲜度，`where` 挤占 |
| `full` | `lib/full.ts` | 两臂逐字节相同 |
| `sources` | `lib/sources.ts`、`lib/kb.ts` | 文件 / 网页 Hit@5、导入后首查、删除、其他主体、挤占、派生索引重建 |
| `cross` | `lib/cross.ts` | 跨臂打开索引 |

G11（`memory_recall` 查询长度）的判定看 host 测试，本工具只记录直接调 provider 的现状；历史升级并发、交错同步、侧表读取失败看单元测试。

## 5. 已有基线数据

`reports/raw-A/`：2026-12-11 arm A 原始结果（校准基线）。历史夹具从这天起给每个会话写入创建行（`session/start`），所以基线重跑过；`scifact-rankings.json` 只留校准用的六个臂（R、A、A-noalias、A-noporter、A-mem、A-hist）。`reports/baseline-23.md` 是 12-05 的分项报告，其中历史路径的数字早于这次夹具修正。
