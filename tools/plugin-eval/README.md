# #01 插件生命周期评测（TC-01-01 ~ 05 复跑手册）

给测试团队复跑 #01 基线（当前验收 arm A = develop 94e65de5c）或修复分支（arm B）用。基线报告：飞书《Baseline评测报告_#01_插件生命周期》。

- 只用离线 demo 模型（脚本化适配器），不调网络模型，不需要任何 Key、账号或 GPU。
- 每个 run 在系统临时目录下建一个全新测试根和独立 daemon，跑完停 daemon、删目录（出错或带 `--keep` 时保留）。不碰 `~/.agh`。
- 3 类最小插件（tool / memory / event）各有 v1、v2 两版（`fixtures.ts`），调用时返回带版本的固定标识。

## 1. 前置条件

1. Node 与 pnpm 按仓库 `.node-version` 和 `mise` 配置（首次运行会在假 HOME 下载内置浏览器，约 360 MB）；仓库根目录装好依赖：
   ```sh
   mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile
   ```
2. 构建 CLI（每个检出一次）：
   ```sh
   node tools/toolchain/run.mjs --filter @agnes/cli build:local
   ```
3. macOS 本机直接跑。Linux / Windows 走 CI（见第 3 节）；在 Linux 本机跑时先对 `@agnes/host`、`@agnes/system-node` 跑 `build:native` 并设 `AGNES_NATIVE_BUILDER=glibc228`，Windows 先跑 `prepare-windows-native.ps1`（与 `ci/diag-eval01.yml` 一致）。

## 2. 命令（本机 / macOS）

```sh
# 全量：21 个矩阵 run + TC-01-01..05；已完成的 run 会跳过，可断点续跑
node --import tsx tools/plugin-eval/run.ts --out <输出目录> --k 1
# 单个场景或子集（正则匹配 run id）；--keep 保留测试根，--force 重跑已完成的
node --import tsx tools/plugin-eval/run.ts --out <输出目录> --only '^S-tool-upgrade-fail$' [--keep] [--force]
# 重新生成汇总；带第二个目录时做 A/A 对比
node --import tsx tools/plugin-eval/report.ts <输出目录> [<另一个输出目录>]
# TC-01-02 的补充探针（重启后是否回到 v1）
RESTART=1 node --import tsx tools/plugin-eval/probes/revert-after-restart.ts
```

产出：`<输出目录>/runs/<id>.k<n>.json`（每个 run 一份）、`summary.json`、`summary.md`、`raw-exports.json.gz`（注册表导出与目录快照）。

## 3. Linux / Windows（CI）

`ci/diag-eval01.yml` 是临时 workflow，放在仓库外的位置，本分支不会自动触发。用法：

1. 从本分支切一条 `diag/eval01-<名字>` 分支，把文件复制到 `.github/workflows/diag-eval01.yml` 并推送；
2. 矩阵跑 ubuntu-latest 和 windows-latest 两个 job，产物里是与本机相同的 `runs/`、`summary.*`；
3. 下载产物后**删掉这条 diag 分支**。

### A/B runner

A and B use independently prepared product checkouts. Use the same runner checkout and its declared toolchain for both.

```sh
node tools/plugin-eval/build-arm.mjs ../arm-a
node tools/plugin-eval/build-arm.mjs ../arm-b
AGNES_EVAL01_PRODUCT=../arm-a node --import tsx tools/plugin-eval/run.ts --out out/a --k 1
AGNES_EVAL01_PRODUCT=../arm-b node --import tsx tools/plugin-eval/run.ts --out out/b --k 1
node --import tsx tools/plugin-eval/acceptance.ts out/a out/b out/acceptance.md
```

These binaries are for isolated evaluation. The build helper temporarily inserts the single-session
close hook, restores the source after building, and leaves the hook only in the local build output.
The hook accepts a request for one registered session in the test daemon's private home. In the
memory scenario it confirms that the selected provider leaves the same worker before retrying disable.
The coverage and evidence for each arm are kept in separate output directories.

## 4. 结果与 TC 的对应

| run id | 对应 | 看什么 |
| --- | --- | --- |
| `S-<tool\|memory\|event>-<op>`，op = install / enable / disable / upgrade / upgrade-fail / rollback / uninstall | 3 类 × 7 个动作 = 21 个矩阵场景；"重启恢复"作为每个场景的 restart 子检查 | 终态与计划期望逐项比对，不符计 drift |
| `TC-01-01` | TC-01-01 版本隔离 | 旧会话发起一次 45 秒的在途调用，升级在调用进行中完成；旧会话应一直用 v1，新会话取 v2。按 12-05 调整，回滚、卸载也应放进在途调用，当前脚本尚未覆盖 |
| `TC-01-02-<kind>` | TC-01-02 升级失败 | v2 初始化抛异常后应回到 v1 可用，并给出失败原因 |
| `TC-01-03a-<kind>` / `TC-01-03b-<kind>` | TC-01-03 卸载残留 | a = 无会话，b = 有会话调用过；注册表、订阅、运行实例三处清零，测试目录外无写入 |
| `TC-01-04-<kind>` | TC-01-04 重启恢复 | 事务日志出现后立即杀 daemon 再拉起；状态应与杀前一致、无重复注册 |
| `TC-01-05ab`、`TC-01-05c` | TC-01-05 缺依赖 | 缺依赖时应报"缺依赖"而不是装成功（05c 为缺记忆 provider） |

`summary.json` 中的计数器对应飞书指标：

| 计数器 | 指标 | 门槛 |
| --- | --- | --- |
| `drift` | 版本漂移 / 状态漂移 | 0 |
| `wrongVersionCalls` | 错调新旧版本（版本正确率的分子来自它） | 0 |
| `lostResults` | 产物丢失数 | 0 |
| `duplicateRegistrations` | 重复注册数 | 0 |
| `upgradeFailNotReverted` | 升级失败回不来 | 0 |
| `missingDependencyFalseSuccess` | 缺依赖却报成功 | 0 |
| `outsideWrites` | 测试目录外写入 / 残留 | 0 |
| `infraFailures` | 基础设施失败（不计入产品结论，需重跑） | — |

`noise-whitelist.json` 是目录快照里不算残留的系统噪声（如浏览器下载缓存）。

## 5. 已有基线数据

- `reports/baseline-01-darwin/`：2026-12-05 macOS（k=1）全量结果与 A/A 对比；`reports/baseline-01-darwin.md` 为当时的分项报告。
- `reports/raw-01-ci/`：Linux / Windows CI 产物（`linux/`、`windows/` 正式轮，`windows-run5/` 补跑，`tc0104-rerun/` TC-01-04 立即杀重跑，`attempts/` 作废的首次尝试），以及 macOS 的 `darwin-tc0101-45s/`（45 秒在途调用版 TC-01-01）和 `darwin-tc0104-immediate/`（立即杀版 TC-01-04）。CI run 与 diag 分支已删除，这里是唯一副本。
