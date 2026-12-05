# Baseline 评测报告（#23 检索内核与知识来源接入）· Stage 0

日期：2026-12-05。臂 A = agnesai/develop bb4b55ad6 原样，本次不修任何东西。全程不调模型。

## 1. 准备

| 项 | 值 |
| --- | --- |
| 产品代码 | bb4b55ad6（`packages/` 无改动，`environment.json` 里 `productTreeClean: true`） |
| 评测工具 | 分支 `eval/23-retrieval-baseline`，目录 `tools/retrieval-eval/`；本报告数字来自工具提交 37994e4ae 的一次运行 |
| 环境 | Node v24.20.0，ICU 78.3，SQLite 3.53.4，darwin-arm64，Apple M4（本机） |
| 打分 | ranx==0.3.21（Python 3.12，numba 0.68.1） |
| 次数 | 每项只跑一遍（负责人定：小的固定集，一遍；检索是确定性的，不做 A/A 双跑） |

### 1.1 数据集

SciFact：

| 文件 | sha256 | 与 #20/#21 冻结值 |
| --- | --- | --- |
| corpus.jsonl（5,183 篇） | f0d32db0d156b526d75921ed7a76f2cb912902631c87248c5c97c617bad0b60c | 一致 |
| queries.jsonl | 9db7df096f7414435d52bafcbacf814c30cea50eb565c1e8fa6d11440759bba8 | 一致 |
| qrels/test.tsv | 0864bb985e0ca2367ba217977e72004d549054b2b06666ed9d4825ac7c21284c | 一致 |
| 50 题 id 清单 `manifests/scifact-50-query-ids.json` | 30579323a67db2fb714b29837c9b7cae5932413628d424aea77208fafafffc93 | 与 agnesai/feat/harness-stability-jev-eval（ce192df6c）上的文件逐字节相同 |

- 来源：Hugging Face `mteb/scifact`，revision cf10ab6856b15b0e670ef8ae5dae4e266c12d035。冻结清单 frozen-20-21-v1 只写了 "beir-cellar/beir"。BEIR 官方 zip（public.ukp.informatik.tu-darmstadt.de/…/scifact.zip，sha256 536e1444…）里 qrels 相同，但 corpus（dec31c81…）和 queries（8ff84a7c…）的字节不同；三个冻结哈希只和 mteb 这份对得上，所以固定用它。
- 题目：test 集按 id 数字排序的前 50 题（1、3、5、13 … 219），与冻结清单逐个一致。

中文集（自建，见 3.2 节）：`manifests/zh-corpus.json`（sha256 66957b81…）、`manifests/zh-queries.jsonl`（sha256 83d86a50…，30 道主题 + 38 个探针）。

### 1.2 怎么重跑

一次性准备（仓库根目录）：

```sh
mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile
mise exec -- node tools/toolchain/run.mjs --filter @agnes/system-node build:native   # memory-file 要用
uv venv --python 3.12 ~/.cache/agh-retrieval-eval/venv
uv pip install --python ~/.cache/agh-retrieval-eval/venv/bin/python ranx==0.3.21
```

重跑全部（SciFact 缺文件时自动从固定 revision 下载到 `~/.cache/agh-retrieval-eval/scifact` 并核对 sha256）：

```sh
mise exec -- node --import tsx tools/retrieval-eval/run.ts --arm A --out <输出目录>
```

修复分支上用 `--arm B`：同样的 R、A 各臂、中文集和生命周期用例全部再跑，并加 SciFact 臂 B（`@agnes/lexical-search` 导出的 `openSourceIndex`，按方案 2.2 的接口草图调用；develop 上没有这个导出，臂 B 记为 unavailable，不计分）。可选参数：`--data <SciFact 目录>`、`--python <带 ranx 的 Python>`、`--only scifact,zh,lifecycle`。每次运行的库都建在新的临时目录里，用完删除，不碰 `~/.agh`。

原始结果：`tools/retrieval-eval/reports/raw-A/`（`scifact-rankings.json` 每臂每题前 20 名、耗时、别名触发；`scifact-scored.json` 每臂每题四个指标和配对区间；`zh-results.json` 每题名次和前 5 条；`lifecycle.json` 每条用例的判定；`environment.json`）。

## 2. 分数

### 2.1 SciFact 50 题（5,183 篇，前 20 名，ranx 0.3.21）

| 臂 | 做法 | nDCG@10 | Recall@10 | Recall@20 | MRR@10 | 每题耗时 p50 / p95 (ms) | 建库 (ms) | 库大小 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R | 裸 FTS5 unicode61，OR 查询（#20/#21 的 A2，原代码照抄） | **0.7972** | 0.921 | 0.921 | 0.769 | 4.3 / 6.6 | 236 | 14.9 MB |
| **A** | lexical-search 内核：每篇一块，标题进 title 列，`rebuildAll` + `search(…, {aggregate: true})`，默认别名 | **0.8091** | 0.908 | 0.917 | 0.7982 | 4.1 / 6.2 | 756 | 23.9 MB |
| A-mem | 记忆的建索引路径：`readDocuments → chunkView → rebuildAll`，`SearchIndex.queryIndex`；每篇写成 `<id>.md` = "# 标题\n\n正文"，按段切块（≤600 字），块命中折回文档 | 0.7651 | 0.884 | 0.918 | 0.7366 | 5.0 / 8.8 | 924 | 25.8 MB |
| A-hist | 历史召回路径（`session_recall`）：每篇一条用户消息、各占一个会话，从同工作区另一会话召回 | 0.7106 | 0.864 | 0.893 | 0.6695 | 13.2 / 20.8 | 773 | 26.2 MB |
| A-noalias | 诊断：同 A，别名表置空（G9） | 0.8091 | 0.908 | 0.917 | 0.7982 | 3.9 / 5.9 | — | — |
| A-noporter | 诊断：同 A，英文表改成不带 porter 的 unicode61（G7） | 0.7879 | 0.913 | 0.917 | 0.769 | 3.5 / 5.5 | — | — |

- R 在本工具里复现 0.7972，与 #20/#21 报告的值完全相同（门槛 ±0.0005）。50/50 题计分，三个哈希一致。
- 故障注入：语料目录不存在时结果是 `env_failure / ENV_CORPUS_MISSING`，不计分，不记 0 分。
- 耗时是单次运行（先预热一遍再计时一遍），没有重复，只作量级参考。

配对比较（逐题差值，10,000 次 bootstrap，固定种子，95% 区间）：

| 比较 | nDCG@10 差值 [95% 区间] | 胜/负/平 | Recall@10 差值 [95% 区间] |
| --- | --- | --- | --- |
| A − R | +0.0119 [−0.0292, +0.0572] | 6/5/39 | −0.013 [−0.034, 0.000] |
| A-mem − R | −0.0321 [−0.0975, +0.0318] | 8/12/30 | −0.037 [−0.089, 0.000] |
| A-hist − R | −0.0866 [−0.1391, −0.0386] | 4/12/34 | −0.057 [−0.122, −0.005] |
| A-noalias − A | 0.0000 [0, 0] | 0/0/50 | 0.000 |
| A-noporter − A | −0.0212 [−0.0580, +0.0060] | 3/6/41 | +0.005 [0.000, +0.015] |
| A-hist − A-mem | −0.0545 [−0.1261, +0.0112] | 8/12/30 | −0.020 [−0.080, +0.040] |

门槛"A 相对 R 的 nDCG@10 差值区间上界 ≥ 0"：上界 +0.0572，**通过**。内核本身不比裸 FTS5 差；但同一份语料走记忆的真实建索引方式（切块、无标题）低 0.044，走历史召回低 0.099（相对 A），历史一路相对 R 显著更差（区间不含 0）。

### 2.2 中文集（自建 30 题，产品召回路径）

| 范围 | 题数 | Hit@1 | Hit@5 | Hit@10 | MRR@10 |
| --- | --- | --- | --- | --- | --- |
| 全部 30 题 | 30 | 25 | 26 | 26 | 0.844 |
| 常规 28 题（不含 2 道繁体边界题） | 28 | 24 | **25** | 25 | 0.869 |
| 其中记忆 | 14 | 12 | 13 | 13 | 0.881 |
| 其中历史 | 14 | 12 | 12 | 12 | 0.857 |
| 繁体边界题 | 2 | 记忆 1 道第 1 名；历史 1 道未命中 | | | |

门槛"28 道常规题 Hit@5 ≥ 26"：25/28，**不通过**（差 1 题）。没命中的 3 道常规题：单字"批"（记忆）、单字"踢"（历史）、英文变形"deployment caches expiry"（历史）。

按类：分词/问句 10/10、二字 4/4、中英混排 9/9、别名 5/5、全角 2/2 都是第 1 名；单字 0/2；英文变形 1/2（记忆第 3 名，历史未命中）。

注意：这套题是本次评测自己写的，语料小（9 个记忆文件、11 个会话），作者知道分词规则，偏容易；它的用处是把各类边界分开测出来，不代表真实用户的命中率。#12 的中文题到了以后应替换重跑。

## 3. Baseline 问题诊断

代码位置都在 bb4b55ad6。

| 测试项 | 实测结果 | 根因（代码行级） |
| --- | --- | --- |
| **G6** schema 两个常量，只改一个时每次召回走写事务 | **未触发（潜在）**。两常量现在都是 '1'；索引最新时连续召回 60 次，另一连接看到的提交 0 次 | 记忆用 `LEXICAL_SEARCH_VERSION`（`packages/lexical-search/src/index.ts:1`）比对（`packages/memory-file/src/search-index.ts:76-80`），而写进 meta 的是 `fts.ts:11` 的 `schema`（`fts.ts:85`）。二者不等时 `upToDate` 永远为假，每次召回进 `transaction`（`search-index.ts:252-258`，BEGIN IMMEDIATE）。读代码可确认，develop 上没有触发 |
| **G7** 记忆用 porter，历史用手写变形 | **确认**。同一句英文在两边：10 个变形词记忆命中 8 个，历史 4 个（deploys、deploying、caches、entry 只有记忆能查到；deployment、expiry 两边都查不到）。SciFact 上历史路径比记忆路径 nDCG@10 低 0.0545 [−0.126, +0.011]；只去掉 porter（A-noporter）比 A 低 0.0212 [−0.058, +0.006]，50 题上不显著 | 记忆 `fts_en` 用 `porter unicode61`（`packages/lexical-search/src/fts.ts:32`）；历史 `docs_fts` 只用 `unicode61`（`packages/history-index/src/store.ts:198-203`），英文词形靠 `englishVariants` 手写规则（`packages/history-index/src/recall.ts:19-42`），只处理 4 个字母以上的纯字母词、只加 s/es/ies/ed/ing 几种变化 |
| **G8** 没有繁简转换 | **确认**。繁体查简体内容：`數據庫`、`評審` 未命中；`連接池`、`緩存` 命中，但只是因为繁简共用了"接""池""存"这些字。简体查繁体会话内容：3/3 未命中（繁体自己查自己能命中）。繁体边界题记忆 1 道第 1 名（靠"接池"二字），历史 1 道未命中 | `normalize` 只做 NFKC 和小写（`packages/lexical-search/src/tokenize.ts:9-11`），NFKC 不做繁简映射；分词和二字切分（`tokenize.ts:31-40`）都按原字形 |
| **G9** 技术缩写别名在任何语料都生效 | **确认存在，但本次没测到害处**。SciFact 50 题里 1 题（#70，"function"→反向扩展出 "fn"）触发别名；关掉别名后 50 题排名逐题不变。中文探针：pg、k8s、ts、ci、kubernetes 五个别名都帮了忙；postgres、es 不在表里，查不到；"db" 只扩展成英文 database，查不到中文"数据库" | 别名表写死在 `packages/lexical-search/src/aliases.ts:5-39`，双向加（`aliases.ts:56-57`），对所有查询都做扩展（`query.ts:29-36`），记忆和历史都用默认表（`search-index.ts:213` 读工作区 `aliases.json`，没有就用内置表；历史 `recall.ts:74` 直接用内置表） |
| **G10** 重建不可解释 | **确认**。记忆索引重建后 meta 只有 schema、tokenizer_version、files 三个键，没有原因、时间、耗时、文档数 | `ensureIndex` 只返回布尔值（`packages/lexical-search/src/fts.ts:90-97`）；记忆拿到后只用来决定是否跳过增量（`packages/memory-file/src/search-index.ts:156-163`），没有记下来 |
| **G11** 长查询被静默截断 | **确认（记忆）/ 不适用（历史）**。`memory_recall` 查询 4,213 字符、关键词在 4,096 字符之后：0 条，`truncated=false`，没有报错或提示（同一关键词单独查能命中）。`session_recall` 293 字符：明确报 `INVALID_QUERY` | 记忆工具参数只有 `minLength: 1`，没有上限（`packages/base/extensions/tools-core/src/tools/schemas.ts:12`）；内核 `input.slice(0, 4096)`（`packages/lexical-search/src/query.ts:22`）。历史在 `packages/history-index/src/recall.ts:73` 超过 256 就报错，工具 schema 也限 256（`packages/base/extensions/session-query/src/index.ts:26`） |
| **G12** 账本变化只看 mtime 和大小，可能漏同步 | **机制确认；本机真实时序下未复现**。APFS 上连续"写入、查询、删除、查询"20 次：WAL 账本 0/20、回滚日志账本 0/20 残留。把账本 mtime 固定在同一秒（模拟时间戳粗的文件系统，写入和删除落在同一刻；回滚日志下删行后文件大小不变，20/20 次大小不变）：**20/20 次删除后仍返回已删内容** | `stampFile` 只取 `mtimeMs` 和 `size`（`packages/history-index/src/ledger.ts:68-75`）；`sync` 发现戳相同就直接返回，不读账本（`packages/history-index/src/store.ts:260-262`）。daemon 的账本是 WAL（`packages/host-infrastructure/src/adapters/storage-sqlite.ts:324` 调 `enableWal`），WAL 文件在检查点后从头覆写时大小也可能不变，这时只剩 mtime 一个信号 |
| 单字查询查不到 | 2/2 未命中（记忆"批"、历史"踢"） | 只索引 ICU 切出的词和相邻二字（`packages/lexical-search/src/tokenize.ts:31-40`），没有单字索引；"批准""踢出"被切成一个词，单字"批""踢"不在索引里 |
| 记忆的切块和"无标题"拉低排序 | 同一语料：A 0.8091 → A-mem 0.7651（−0.044）；Recall@10 0.908 → 0.884 | 记忆的文档没有 `title`，`insert` 用 `document.doc`（文件名）当标题（`packages/memory-file/src/search-index.ts:49-51`，`packages/lexical-search/src/fts.ts:43`）；按段切块、每块至多 600 字（`packages/memory-file/src/chunker.ts:28`），一个长摘要被拆成几块分别打分；记忆召回不做 `aggregate`（`search-index.ts:213`）。中文集里也看到文件名进标题列的副作用：查 "deploys" 时 `deploy.md` 的各块因文件名命中排在前面 |
| 历史召回路径排序最差、最慢 | SciFact nDCG@10 0.7106（比 R 低 0.0866，区间不含 0），p95 20.8 ms（A 6.2 ms） | 除 G7 外：没有标题列；事件文本最多取 4,000 字符（`packages/history-index/src/text.ts:4`）；中文通道的查询里也拼入英文词（`recall.ts:97`）；每次调用先同步账本（`packages/base/extensions/session-query/src/runtime.ts:58-75`） |
| 记忆索引损坏后不会自己恢复 | 下一个会话打开损坏的 `index.sqlite`：召回报 `MEMORY_RECALL_UNAVAILABLE`，直到显式 `rebuildMemoryIndex` 才恢复（恢复后前 10 与损坏前一致） | `open` 时 `quick_check` 失败抛 `CorruptIndex`（`search-index.ts:129-130`），查询路径只把它包成不可用（`search-index.ts:87-93`）；删库重建只在 `rebuildIndex` 里做（`search-index.ts:185-195`） |
| 需要重建时索引被另一写者占用 | 约 4.8 秒后报 `MEMORY_RECALL_UNAVAILABLE`；释放后恢复，前 10 一致 | `busy_timeout=2000`（`search-index.ts:128`）后 `BEGIN IMMEDIATE` 失败，按不可用处理；不退回内存快照 |

方案里 G1–G5、G13 不在本次范围：G1 就是本报告；G2/G3（文件、网页来源）和 G4（向量）是新功能或已决定不做；G5（`search()` 没有过滤参数）只在多来源共用一个库时才有意义，develop 上记忆和历史都不存在这种共用，见 TC-23-04 的挤占用例。

## 4. 各 TC 明细

### TC-23-01 召回基线（SciFact）

见 2.1 节。补充：

- R 复现：0.7972，与基线报告一致，可以往下比。
- 0 分题：#1、#13、#132 三题在 R 和 A 上都是 0（相关文档没进前 10）。
- A 比 R 好的题（nDCG@10）：#3（0.63→1.0）、#54（0.32→1.0）、#72、#183，#36、#185 小幅；A 比 R 差的题：#75（1.0→0.5）、#133（0.82→0.45，Recall@10 0.8→0.4）、#179（0.70→0.59，Recall@10 0.75→0.5）、#141、#212。Recall@10 上 A 有 2 题少召回，0 题多召回。
- 别名触发：50 题里 1 题。
- 没做：100 题、300 题两档，A/A 双跑，每臂 3 遍计时（负责人定只跑一遍小集）；臂 B（修复分支上跑）。

### TC-23-02 中文命中

见 2.2 节和 `raw-A/zh-results.json`。记忆走记忆工具端口（第 1 轮写入，第 2 轮召回，`limit: 10`、`maxBytes: 16384`）；历史走 `session_recall` 的做法（先同步账本，再从同工作区的另一会话 `asker` 召回，`omitSelf`，`limit: 10`）。记忆按"文件 + 段落包含期望文字"算名次（块级，也就是 agent 读到的那一段），历史按会话算名次。

逐题（未命中的写明原因）：

| id | 查询 | 来源 | 期望 | 类别 | 名次 |
| --- | --- | --- | --- | --- | --- |
| zh-m01 | 预发布环境的冒烟测试 | 记忆 | deploy.md | 分词 | 1 |
| zh-m02 | 什么时候可以发布 | 记忆 | deploy.md | 分词、问句 | 1 |
| zh-m03 | 连接池上限是多少 | 记忆 | database.md | 分词、问句 | 1 |
| zh-m04 | 慢查询阈值 | 记忆 | database.md | 二字 | 1 |
| zh-m05 | TS接口类型放哪 | 记忆 | frontend.md | 混排、别名 | 1 |
| zh-m06 | 评审 | 记忆 | team.md | 两字词 | 1 |
| zh-m07 | 批 | 记忆 | team.md | 单字 | 未命中（单字不在索引里） |
| zh-m08 | k8s镜像仓库 | 记忆 | infra.md | 混排、别名 | 1 |
| zh-m09 | 日志保留多久 | 记忆 | infra.md | 分词、问句 | 1 |
| zh-m10 | 令牌多久轮换 | 记忆 | security.md | 分词、问句 | 1 |
| zh-m11 | ＨＴＴＰＳ双向认证 | 记忆 | security.md | 全角、混排 | 1 |
| zh-m12 | 代码注释用什么语言 | 记忆 | prefs.md | 分词、问句 | 1 |
| zh-m13 | 缓存命中率 | 记忆 | caching.md | 二字 | 1 |
| zh-m14 | deployment caches expiry | 记忆 | caching.md 英文段 | 英文变形 | 3（同文件的标题块和中文块因文件名命中排在前面） |
| zh-m15 | 數據庫連接池 | 记忆 | database.md | 繁体（边界） | 1（靠繁简共用的"接池"） |
| zh-h01 | 订单表迁移 | 历史 | h-migrate | 分词 | 1 |
| zh-h02 | PostgreSQL 索引 | 历史 | h-migrate | 混排 | 1 |
| zh-h03 | pg迁移 | 历史 | h-migrate | 混排、别名 | 1 |
| zh-h04 | 接口响应慢 | 历史 | h-perf | 分词 | 1 |
| zh-h05 | N+1查询 | 历史 | h-perf | 混排 | 1 |
| zh-h06 | 流水线超时 | 历史 | h-ci | 二字 | 1 |
| zh-h07 | continuous integration 并行任务 | 历史 | h-ci | 混排、别名 | 1 |
| zh-h08 | 会话过期 | 历史 | h-login | 二字 | 1 |
| zh-h09 | 踢 | 历史 | h-login | 单字 | 未命中（单字不在索引里） |
| zh-h10 | 线上故障周报 | 历史 | h-report | 分词 | 1 |
| zh-h11 | kubernetes扩容 | 历史 | h-k8s | 混排、别名 | 1 |
| zh-h12 | deployment caches expiry | 历史 | h-cache | 英文变形 | 未命中（手写变形规则覆盖不到，G7） |
| zh-h13 | api网关限流 | 历史 | h-gateway（全角原文） | 全角、混排 | 1 |
| zh-h14 | 单元测试拆分 | 历史 | h-ci | 分词、干扰项 | 1 |
| zh-h15 | 数据库备份脚本 | 历史 | h-backup（繁体原文） | 繁体（边界） | 未命中（G8） |

探针（不计入 30 题）：G7 10 个英文变形词 × 两边、G8 9 个繁简组合、G9 9 个别名，结果已写进第 3 节，逐条见 `zh-results.json` 的 `summary.probes`。

### TC-23-03 增量：新内容立即可查

| 用例 | 结果 | 判定 |
| --- | --- | --- |
| 记忆：经记忆工具写入 10 条，同一轮立即查 | 10/10 | 通过 |
| 记忆：另一会话（第二个连接）立即查 | 10/10 | 通过 |
| 记忆：修改 10 条后查新词 / 旧词 | 新词 10/10，旧词 0 | 通过 |
| 记忆：AGH 外直接写 10 个文件 | 同一轮 0/10，下一轮 10/10（现有设计就是下一轮可见） | 通过 |
| 历史：账本追加 10 条，另一会话立即召回 | 10/10，无 partial | 通过 |
| 历史：10 个会话被改写（删后以新 id 重写），查新词 / 旧词 | 新词 10/10，旧词 0 | 通过 |

### TC-23-04 删除与权限

每类 10 条金丝雀，每条 3 个查询（自己的唯一词、唯一词加共用词、所有金丝雀共用的短语）。

| 用例 | 金丝雀出现次数 | 判定 |
| --- | --- | --- |
| 记忆：记忆工具删除的文件（删前可查到） | 0 | 通过 |
| 记忆：AGH 外删除，同一轮查 / 下一轮查 | 0 / 0 | 通过 |
| 记忆：已过期段落（`expires_at` 在过去） | 0 | 通过 |
| 记忆：其他工作区的记忆（在那边可查到） | 0 | 通过 |
| 记忆：用户层关闭时的用户记忆（`includeUser: true`） | 0 | 通过 |
| 记忆：其他 principal | 不适用：记忆没有 principal，只按工作区/用户层分库（`packages/memory-file/src/paths.ts:29-35`） | — |
| 记忆挤占：300 条过期 + 300 条他工作区的更匹配内容，5 条有权内容，`limit: 8` | 有权 5/5，泄漏 0 | 通过 |
| 历史：其他工作区的会话 | 0 | 通过 |
| 历史：同工作区、其他 principal 的会话 | 0 | 通过 |
| 历史：已丢弃的会话（删前可查到） | 0 | 通过 |
| 历史挤占：300 条其他 principal 的更匹配事件，5 条有权事件，`limit: 8` | 有权 5/5，泄漏 0（可见性在 SQL 里先过滤，`store.ts:646-657`） | 通过 |
| G12 连续快速删除 20 次（WAL 账本 / 回滚日志账本） | 0/20、0/20 | 通过 |
| G12 同上，账本 mtime 固定在同一秒（模拟粗时间戳） | **20/20 删除后仍返回** | **不通过**（见第 3 节 G12） |

### TC-23-05（按方案改为"版本变化 → 重建"）

| 用例 | 结果 | 判定 |
| --- | --- | --- |
| 记忆：meta 的 `tokenizer_version` 改成旧值，再召回 | 召回时自动重建，meta 恢复，15 题前 10 与之前完全相同，15 次召回共 37 ms | 通过 |
| 记忆：meta 的 `schema` 改成 '0' | 同上，39 ms | 通过 |
| 记忆：需要重建时索引被另一写者占着 | 约 4.8 s 后报 `MEMORY_RECALL_UNAVAILABLE`，不崩溃；释放后前 10 一致 | 通过（不可用期间没有退路） |
| 记忆：索引文件损坏，下一个会话打开 | 报 `MEMORY_RECALL_UNAVAILABLE`；显式 `rebuildMemoryIndex` 后恢复，前 10 一致 | 通过（不会自动恢复） |
| 内核：`rebuildAll` 中途抛错 | 整体回滚，旧库照常可查，结果不变 | 通过 |
| 历史：`cjk_tokenizer_version` 改成旧值（6,000 多条事件） | 3 次调用带 `partial`（工具会附 "Chinese history indexing is still in progress."），第 4 次起完成，共 109 ms；之后前 10 一致 | 通过 |
| 历史：库 `user_version` 改成 3 | 打开时删表、从账本重建，131 ms，前 10 一致 | 通过 |
| G6：索引最新时连续召回 60 次 | 0 次提交 | 通过 |
| G10：重建记录 | meta 里没有原因、时间、耗时、文档数 | 记录现状 |

边界（第 4 节）：只有停用词、只有标点、FTS 运算符（`AND OR NOT`、`"*" ^ NEAR(`）、SQL 片段，记忆和历史都返回 0 条，不报错，不当语法执行。

## 5. 没跑的和原因

- 文件、网页来源（TC-23-02 的 10 道文件/网页题，TC-23-03/04/05 的来源索引部分）：develop 上没有这项能力，按要求不做基线，不记 0 分。修复分支上要在 `tools/retrieval-eval` 里补这些用例。
- 向量（原 TC-23-05 换嵌入模型）：已决定本轮不做。
- SciFact 100 题、300 题两档，第 51–300 题盲集，A/A 双跑，每臂 3 遍计时：负责人定只跑一遍小的固定集。
- 端到端题（让模型自己调 `memory_recall`、`session_recall`）：本次不调模型。
- #12 的中文题：拿不到，用自建 30 题代替（见 2.2 的说明）。
- `memory_recall` 金标逐字节测试（方案 2.2 的 `recall-golden.test.ts`）：那是产品测试，属于修复分支，本次不改 `packages/`。
- 仓库 guards：本 worktree 的 git 没有 `origin` 远端，`file-size`、`function-size`、`host-business` 三个 guard 解析不到受保护基线（`origin/main`）而失败，与本次改动无关；其余 43 个 guard 文件通过。新文件都在 800 行以内。

## 6. 与方案的不同

1. SciFact 数据来源写成了 `mteb/scifact@cf10ab68`：冻结清单只写 BEIR 仓库，而 BEIR 官方 zip 的 corpus/queries 字节和冻结哈希不一致。
2. 除方案定义的臂 A（内核）外，多跑了 A-mem（记忆的真实建索引方式）、A-hist（历史召回方式）和两个诊断臂（关别名、关 porter），用来把 G7、G9 和切块的影响分开。A-mem 绕开了记忆的容量上限（最多 128 个文件、总量不超过 1 MiB，`packages/memory-file/src/store.ts:57`、`content.ts:54`）：真实记忆装不下 SciFact 语料，所以只测排序代码，不代表记忆能存这么多。
3. 中文集是自建 30 题（记忆 15、历史 15，含 2 道繁体边界题），不是 #12 的 20 题 + 文件/网页 10 题。
4. G12 加了一个"粗时间戳"模拟用例，这是人为固定 mtime，不是本机真实时序；真实时序的两个用例都通过。
5. 只跑一遍，没有 A/A、没有三档、没有 3 遍计时（负责人决定）。
