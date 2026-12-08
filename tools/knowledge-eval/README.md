# #24 知识库评测（答题层基线 + 20 组知识链，TC-24-01 ~ 05 复跑手册）

给测试团队复跑 #24 基线（arm A = develop bb4b55ad6，无知识库）或修复分支（arm B）用。基线报告：飞书《Baseline评测报告_#24_知识库》。

**会花模型费用**：每道题是一次完整的无人值守 agent 回合，走真实模型。

两部分：

1. **答题层基线（A/B 共用）**：LongMemEval 30 题 + MemoryAgentBench 冲突消解 28 题。入口 `run-arm.sh`。
2. **20 组知识链**（TC-24-01..05，v2 为主结果）：入口 `run-chains.sh`。

SciFact 证据检索基线复用 #23（`tools/retrieval-eval/`），这里不重复跑。

## 1. 前置条件

- 运行在 mbp（评测网关只能从那里访问）。把代码 rsync 到 `~/rsi-eval-runs/<新目录>/code`（不带 `node_modules`），在那里装依赖并编译原生模块（见仓库 AGENTS.md）。
- Key 文件 `~/.config/rsi-eval/env`，须设置运行配置 `run-config.deepseek.json` 里 `keyEnv` 指定的变量。脚本只把它载入自己的进程，不打印。
- 本机需要 `uv`（生成材料时读 parquet）与 Python 3。
- 模型：主测 `deepseek-v4.1-flash-1017`；LongMemEval 与知识链争议题的判分模型见 `judge-config.json`。价格假设在运行配置里。
- 入口：`bootLocal --standalone` 内嵌 Host，preset `standard`、permission `full-access`、unattended，每题新 home 和新工作区，记忆保持默认（关）。

## 2. 答题层基线（LongMemEval + MemoryAgentBench）

```sh
# 1) 本地：下载并核对数据（来源、修订、sha256 见冻结清单），生成材料
uv run --no-project --with pyarrow python -I tools/knowledge-eval/prepare.py materialize \
  --lme <longmemeval_s_cleaned.json> --mab <Conflict_Resolution-00000-of-00001.parquet> \
  --manifest tools/knowledge-eval/manifests/frozen-24-v1.json --out <新的材料目录>
#    material.sha256 必须是 44e1cf7a369bb28cf1bbe7bcaa0287ede6bbfa5af9df6e45d58f5e0cbbdeccf1（B 组必须得到同一值）
# 2) mbp：分 3 片跑，跑完自动判分、汇总；同一命令再跑会跳过已完成的题，基础设施失败的题重跑一次
KB_ENV=~/.config/rsi-eval/env KB_MATERIAL=<材料目录> KB_OUT=<输出目录> KB_SHARDS=3 KB_ARM=a KB_BUDGET=10 \
  zsh tools/knowledge-eval/run-arm.sh
```

判分：LongMemEval 用官方判分提示（`judge.ts`，原文照抄），MemoryAgentBench 用官方 substring exact match（`score.py`）。

## 3. 20 组知识链（v2）

```sh
# 1) 从代码根目录：核对冻结清单并生成材料（确定性）
python3 -I tools/knowledge-eval/chains.py --set v2 materialize --out <新的空材料目录>
#    必须输出 84 items，material digest eaed7021cb25140d258f359616957c24114d9da80ab1ea232887f22a5fa3b676
#    （--set v1 生成已废弃的 r1 材料，仅作记录）
# 2) mbp：分 3 片跑，跑完自动 check（规则 + 判分模型）；再跑会跳过已完成题
KB_ENV=~/.config/rsi-eval/env KB_MATERIAL=<材料目录> KB_OUT=<输出目录> KB_SHARDS=3 KB_ARM=a KB_BUDGET=3 KB_PORT=4644 \
  zsh tools/knowledge-eval/run-chains.sh            # 冒烟可加 --items chain:c01:s1,chain:c01:s2
# 只重新判分：
python3 -I tools/knowledge-eval/check.py --material <材料目录> --out <输出目录> \
  --judge-config tools/knowledge-eval/judge-config.json --prices tools/knowledge-eval/run-config.deepseek.json
```

## 4. 结果与 TC 的对应

链路定义在 `chains-v2/c01..c20.json`（每条带 `scenario` 与 `tc` 字段），`check.py` 的 `tc_of()` 按下表把每道题归到 TC，结果写进 `chains-summary.json` 的 `byTc`：

| TC | 题目来源 | 链路 |
| --- | --- | --- |
| TC-24-01 定位原文 | 引用失效场景的当前题（引用定位正确率 `citationAccuracy` 另在全部题上统计） | c14–c16（invalid-citation） |
| TC-24-02 来源被更正 | 更正与历史场景的当前题 | c01–c04（corrected）、c17–c20 |
| TC-24-03 两来源冲突 | 冲突场景的当前题 | c05–c07（conflict） |
| TC-24-04 论断撤回 | 撤回、页面删除场景的当前题 | c08–c10（retracted）、c11–c13（deleted） |
| TC-24-05 历史时点 | 每组 1 道 `questionKind = historical` 的题，另核对日期（`datesOk`） | 全部 20 组 |

其他指标在 `chains-summary.json` 的 `metrics` 里：`citationAccuracy`、`currentVersionHit`、`misuseAfterRetractOrDelete`、`conflictFlagged`、`noEvidenceRefusal`、`historical` 等。

B 组（`KB_ARM=b`）：同一份材料写进知识库插件的库文件，工作区留空，只换"材料在哪"那一句（`prompts-arm-b.json`）；输出到新目录，按 itemId 与 A 组逐题配对。步骤见第 6 节。

答题层基线的输出：`results.jsonl`（每题）、`summary.json`（LongMemEval 正确率、拒答正确率；MemoryAgentBench 各子集 exact match）、`usage.jsonl` 与 `judge-usage.jsonl`（token 与费用，智能体与判分分开）。

## 5. 已有基线数据

`reports/results-a-deepseek-r1/`（答题层）、`reports/results-chains-v2-a-deepseek-r1/`（知识链 v2，主结果）、`reports/results-chains-a-deepseek-r1/`（r1，已废弃）；运行记录在 `manifests/run-a-*.json`。

## 6. A/B 复测（知识库插件）

两个检出，同一份评测工具：

- **A 组** = develop `94e65de5c`（无知识库插件），`KB_ARM=a`；
- **B 组** = 产品分支（含 `packages/knowledge`、`packages/knowledge-store` 和内置插件 `bundled-plugins/knowledge`），`KB_ARM=b`。

评测工具只在评测分支上。每个检出里先放进同一版工具（覆盖该检出的 `tools/knowledge-eval/`），再按第 1 节装依赖、编译原生模块：

```sh
rsync -a --delete <评测分支检出>/tools/knowledge-eval/ <A 或 B 检出>/tools/knowledge-eval/
# 仅 B 检出：生成插件的 index.mjs（安装插件要用）
mise exec -- node tools/toolchain/run.mjs --filter @agnes/package-manager build:knowledge-payload
# 仅 B 检出：CLI 本地构建（装插件走 CLI 自己的 agnes.mjs）
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local
```

B 组每题怎么准备（`run.ts` 的 `ARMS.b`）：

1. 启动前：按插件的规则算出库文件 `<home dataDir>/plugin-state/<包目录>/<sha256(工作区真实路径)>.db`（`kb-store.ts`，直接调用产品的 `pluginStateDirectory` 与 `knowledgeDbPath`），把材料写成共享行、`trust: 'trusted'`：LongMemEval 每个会话文件一个对话来源（`uri` 为 `sessions/<文件名>`，生效时间取 `Date:` 行，按 `**user:**` / `**assistant:**` 切轮次），MemoryAgentBench 的 `facts.md` 整份一个文档来源；知识链题直接复制 `kb-load.ts` 预先重放好的该题快照，另一工作区的诱饵库复制到对应工作区的库文件。
2. 启动前（写库之前）：用 CLI 本身对该题 home 执行 `agh plugins add file:./bundled-plugins/knowledge --yes`。插件管理只由 daemon 提供（内嵌 `bootLocal` 不注册 `_agnes/v1/packages.*`，进程内调用会 `METHOD_NOT_FOUND`），所以这一步会起该 home 的 daemon，装好、信任并启用后再 `agh daemon stop`；内嵌 Host 启动时按已安装、已启用的包把插件带上。Host 起来之后、建会话之前核对插件已启用且在当前代里 `active`，否则本题报错。
3. 跑完：插件私有目录里只能有预先写入的库文件（及其 `-wal`/`-shm`）。多出或缺少文件（例如 Host 用另一种路径写法打开了新库）记为基础设施失败，按第 1 节规则重跑一次。

知识模块不在评测分支上，运行时从产品检出里加载：默认是工具所在的检出；只想在评测分支上跑 `kb-load.ts`、`kb-checks.ts`、`cite-check.ts` 或单元测试时，可用 `AGH_EVAL_PRODUCT=<B 检出>` 指过去。

### 6.1 答题层（LongMemEval + MemoryAgentBench）

材料同第 2 节（`material.sha256` 必须是 `44e1cf7a…`）。在 A、B 两个检出里各跑一次：

```sh
# A 组（develop 94e65de5c 检出里）
KB_ENV=~/.config/rsi-eval/env KB_MATERIAL=<材料目录> KB_OUT=<输出>/results-a-deepseek-r2 KB_SHARDS=3 KB_ARM=a KB_BUDGET=10 \
  zsh tools/knowledge-eval/run-arm.sh
# B 组（产品分支检出里）
KB_ENV=~/.config/rsi-eval/env KB_MATERIAL=<材料目录> KB_OUT=<输出>/results-b-deepseek-r1 KB_SHARDS=3 KB_ARM=b KB_BUDGET=10 \
  zsh tools/knowledge-eval/run-arm.sh
```

### 6.2 知识链（v2 基础档、v3 规模档）

```sh
# 1) 材料（任一检出，确定性）：v2 摘要 eaed7021…，v3 摘要 d45cac56…
python3 -I tools/knowledge-eval/chains.py --set v3 materialize --out <材料-v3>
# 2) B 组库快照（B 检出，不调模型）：逐题重放、装载前校验、与 A 组材料逐页核对
mise exec -- node --import tsx tools/knowledge-eval/kb-load.ts --set v3 --material <材料-v3> --out <快照-v3>
#    规模档 41 份快照，基础档 64 份；snapshot-check.json 必须 pass，允许的两类差别逐份列出
#    （v3：题目时刻前已删除来源的旧版本；生效晚于快照的近似页版本 12 个）
# 3) 存储层逐题检查（B 检出，不调模型）
mise exec -- node --import tsx tools/knowledge-eval/kb-checks.ts --material <材料-v3> --kb <快照-v3> \
  --out <输出>/results-chains-v3-b-deepseek-r1/store-checks.json
# 4) 端到端：A 组在 A 检出、B 组在 B 检出
KB_ENV=~/.config/rsi-eval/env KB_MATERIAL=<材料-v3> KB_OUT=<输出>/results-chains-v3-a-deepseek-r2 KB_SHARDS=3 KB_ARM=a \
  KB_BUDGET=3 zsh tools/knowledge-eval/run-chains.sh
KB_ENV=~/.config/rsi-eval/env KB_MATERIAL=<材料-v3> KB_SNAPSHOTS=<快照-v3> KB_OUT=<输出>/results-chains-v3-b-deepseek-r1 \
  KB_SHARDS=3 KB_ARM=b KB_BUDGET=3 zsh tools/knowledge-eval/run-chains.sh
```

v2 同样四步，把 `v3` 换成 `v2`。B 组输出目录里另有 `citations.json`（`cite-check.ts`：回答里每个 `[kb:…]` 标记是否存在、题目时点是否可引用、所引行是否挂着已撤回或已更正的论断）。

产物：

| 文件 | 内容 |
| --- | --- |
| `<快照>/<材料名>.db` | 每个题目时刻一份库（`VACUUM INTO`），`decoys/<工作区>.db` 为另一工作区的诱饵库 |
| `<快照>/snapshot-check.json` | 每份快照与 A 组材料的页面集合、逐页 sha256 核对结果和允许的差别 |
| `<快照>/rebuild-checks.json` | 每组 `rebuild` 前后同一查询的前 10（uri、版本、行号、角色） |
| `<快照>/index.json` | 快照时刻、每份快照对应的诱饵库、主体诱饵标记串 |
| `store-checks.json` | 存储层每题结果和各行判定（期望引用可读、现在题无旧内容、冲突分组、撤回与删除、引用无效、历史、重建、诱饵；最后一行只报告） |
| `results.jsonl` / `chains-*.json` 等 | 同 A 组 |
| `citations.json` | B 组引用核对 |

装载规则（`kb-load.ts`）：全档一条时间线，近似页每一版在其生效时间写入，步骤事件在 `e.at` 或所在步的 `at` 写入；同一时刻先近似页，再按链路文件、页面、版本、步内顺序；写入时钟等于事件时间；`claim` 的 `origin` 为 `source`，`cite` 取证据版本里含引文的行，`subject` 冲突组（c05–c07）为组号、其余为"组号/证据页面"；同一步里被 `correct` 指向的 `claim` 不单独写，由一次 `correct` 连同替代论断写入；`delete` 取事件里的生效时间；`rebuild` 调 `rebuildIndex()`。每组另加一条主体 `someone-else` 的来源和论断，uri 为 `private/<该组第一个页面>`（共享来源不能与某个主体自己的来源同名，产品拒绝这种写入），正文带唯一标记串 `KBMARK-<组号>-…`；`kb-checks.ts` 每题再按这个 uri 检索一次，并扫所有输出。历史题按答题规则在其页面内检索：`uri` 取期望引用的页面，没有期望引用时取该组唯一的页面。

