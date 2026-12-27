# 打包与发布桌面端

[English](desktop-release.md) | 简体中文

[发布检查](release.zh-CN.md) · [版本管理](versioning.zh-CN.md) · [桌面端安装](../guide/install.zh-CN.md#desktop)

将 `develop` 合并到 `main` 只会触发常规 [ci](../../.github/workflows/ci.yml) 检查，不会自动打包或发布桌面端安装包。本文说明开发人员如何准备新版本、触发云端打包、抽检草稿发布以及正式推送更新给用户。

## 前置条件

开始发布前，先确认满足以下条件：

- 你在 `AgnesAI-Labs/agnes-harness` 拥有推送 Tag、运行 GitHub Actions 以及发布 GitHub Release 的权限。
- GitHub 仓库 Secret `AGH_DESKTOP_UPDATE_SIGNING_KEY` 已配置 Ed25519 PKCS#8 私钥，且与 [keys.mjs](../../packages/desktop/src/updater/keys.mjs) 中 `DEFAULT_KEY_ID` 对应的 SPKI 公钥配对。
- 如需在本地构建或运行端到端测试，先在仓库根目录执行 `mise trust` 和 `mise install`，确保 Node 与 `.node-version` 一致、pnpm 与 `package.json` 一致。
- 如需在 Windows 本地生成 `.exe` 安装程序，需安装 Inno Setup 6（`ISCC.exe`）或配置 `ISCC_PATH`。

## 在 `main` 上准备新版本

首版 `0.1.1` 的版本号和更新说明已经写入 [release-version.mjs](../../packages/cli/tools/release-version.mjs) 与 [release-notes.json](../../packages/desktop/release-notes.json)，发布 `0.1.1` 时无需再次修改代码。后续每次发新版本时，先完成以下步骤：

1. 在 [release-version.mjs](../../packages/cli/tools/release-version.mjs) 中将 `PUBLIC_PACKAGE_VERSION` 修改为新的严格三位 SemVer 版本号（例如 `'0.1.2'`）。
2. 在 [release-notes.json](../../packages/desktop/release-notes.json) 中以相同版本号为键，补充面向用户的 `en` 和 `zh-CN` 更新说明列表。
3. 在本地运行文档与桌面端检查，提交 PR 合入 `develop` 并等待 CI 全部通过。
4. 将 `develop` 合并到 `main`，等待 `main` 上的 `ci` 流水线全部通过。

## 先执行一次无害演练（Dry Run）

首次发版前，或修改过 [release-desktop.yml](../../.github/workflows/release-desktop.yml) 及打包脚本后，建议先执行一次演练。演练会真实构建三平台安装包并自校验签名清单，但不会创建或修改 GitHub Release。

1. 打开仓库的 GitHub **Actions**，选择 **Release Desktop**，点击 **Run workflow**。
2. 分支选择 `main`，保持 **dry_run** 为 `true`，**version** 留空以默认使用 `PUBLIC_PACKAGE_VERSION`。
3. 等待五个任务全部通过：`preflight`、`build-macos-arm64`、`build-macos-x64`、`build-windows-x64` 与 `publish-manifest`。
4. 确认 `publish-manifest` 在 `--require-builtin-key` 模式下通过，这说明仓库 Secret `AGH_DESKTOP_UPDATE_SIGNING_KEY` 与代码内置公钥完全配对。

## 推送 Tag 触发云端打包草稿

[Release Desktop](../../.github/workflows/release-desktop.yml) 只在推送 `desktop-v<X.Y.Z>` 格式 Tag，或手动触发时将 **dry_run** 设为 `false` 才会创建真实的 Draft Release（草稿发布）。

1. 拉取最新的 `main` 提交，确认 `PUBLIC_PACKAGE_VERSION` 与即将推送的 Tag 版本号一致：

```sh
git fetch origin main
git checkout origin/main
node -e "import('./packages/cli/tools/release-version.mjs').then(m => console.log(m.PUBLIC_PACKAGE_VERSION))"
```

2. 打并推送同名 Tag（将 `0.1.1` 替换为目标版本号）：

```sh
git tag desktop-v0.1.1
git push origin desktop-v0.1.1
```

3. 在 GitHub **Actions** 中查看 **Release Desktop** 运行进度。流水线会自动完成以下全部工作：
	- `preflight` 校验三位 SemVer 格式，核对 Tag 版本号严格等于 `PUBLIC_PACKAGE_VERSION`，若该 Tag 已有已发布的正式 Release 则直接报错拒绝覆盖，否则创建 GitHub Draft Release。
	- `build-macos-arm64`（`macos-15`）、`build-macos-x64`（`macos-15-intel`）和 `build-windows-x64`（`windows-latest`）并行构建原生扩展、打包桌面运行时、生成各平台安装包并上传至该 Draft Release。
	- `publish-manifest` 读取 `AGH_DESKTOP_UPDATE_SIGNING_KEY` 签出并自检验签 `desktop-update.json` 与 `SHA256SUMS.txt`，随后上传至该 Draft Release。

## 抽检草稿并手动正式发布

流水线结束后 Release 保持在 Draft 状态，线上用户此时看不到新版本。

1. 打开 GitHub **Releases** 中的 Draft Release，核对五个固定产物文件齐全：
	- `Agnes-Harness-macos-arm64.dmg`
	- `Agnes-Harness-macos-x64.dmg`
	- `Agnes-Harness-windows-x64-setup.exe`
	- `SHA256SUMS.txt`
	- `desktop-update.json`
2. 从草稿下载对应平台安装包做实机冒烟测试，核对正常启动、**设置**里的**诊断页**（Diagnostics）展示的版本号与短提交，以及[桌面端 Computer Use 验收项](release.zh-CN.md#desktop-的-computer-use-验收)。
3. 抽检无误后，在 Draft Release 页面核对发布说明，勾选 **Set as the latest release**，点击 **Publish release** 正式对外发布。

发布为 Latest 后，已安装 `0.1.1` 及以上版本的客户端会在启动 15 秒后以及之后每 6 小时检查 `https://github.com/AgnesAI-Labs/agnes-harness/releases/latest/download/desktop-update.json`，完成内置 Ed25519 公钥验签、后台下载对应平台安装包与 SHA-256 校验，并在侧边栏弹出安装提示。旧版 `0.1.0` 尚未内置自动更新器，用户需手动下载安装一次 `0.1.1`。

## 本地打包与测试

所有仓库命令均从仓库根目录通过 `mise exec -- node tools/toolchain/run.mjs` 执行。

### macOS 本地打包与生成 DMG

按当前 Mac 架构（`arm64` 或 `x64`）构建桌面端与 DMG 安装镜像：

```sh
mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile --ignore-scripts
mise exec -- node tools/toolchain/run.mjs --filter @agnes/host build:native
mise exec -- node tools/toolchain/run.mjs --filter @agnes/system-node build:native
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local --distribution desktop --version 0.1.1
mise exec -- node tools/toolchain/run.mjs --filter @agnes/desktop package
mise exec -- node packages/desktop/scripts/installer-macos.mjs --arch arm64
```

生成的 DMG 位于 `packages/desktop/dist/installers/Agnes-Harness-macos-<arch>.dmg`。

### Windows 本地打包与生成 Inno Setup 安装程序

在 Windows PowerShell 中执行：

```pwsh
mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile --ignore-scripts
./.github/scripts/prepare-windows-native.ps1 -CacheRoot "$env:TEMP/agnes-node-headers"
mise exec -- node tools/toolchain/run.mjs --filter @agnes/host build:native
mise exec -- node tools/toolchain/run.mjs --filter @agnes/system-node build:native
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local --distribution desktop --version 0.1.1
mise exec -- node tools/toolchain/run.mjs --filter @agnes/desktop package
mise exec -- node packages/desktop/scripts/installer-windows.mjs --version 0.1.1
```

生成的安装程序位于 `packages/desktop/dist/installers/Agnes-Harness-windows-x64-setup.exe`。

### macOS 自动更新端到端验证

运行真实打包的端到端测试脚本，它会在隔离临时目录构建 `0.1.1` 与 `0.1.2` 包，依次校验 1 字节篡改拒绝、Ed25519 验签与 SHA-256 校验、活跃任务拦截、AppTranslocation 降级手动安装以及 `.app` 原子替换与用户数据保留：

```sh
mise exec -- node packages/desktop/scripts/test-update-e2e.mjs
```

### 本地模拟更新源联调环境变量

如需在本地用回环 HTTP 服务联调更新界面（不触碰线上 GitHub Release），可在启动打包后的桌面二进制时传入以下环境变量：

| 环境变量 | 说明 |
| --- | --- |
| `AGH_DESKTOP_UPDATE_FEED_URL` | 精确的 `http://127.0.0.1:<port>/desktop-update.json` 地址。非回环地址会被拒绝。 |
| `AGH_DESKTOP_UPDATE_PUBLIC_KEY` | 与本地测试更新源匹配的临时 Ed25519 SPKI PEM 或 32 字节原始 base64 公钥。 |
| `AGH_DESKTOP_USER_DATA` | 隔离的临时用户数据目录绝对路径。 |
| `AGH_DESKTOP_PORT` | `1024` 到 `65535` 之间的空闲端口，避免与正在运行的桌面实例冲突。 |

## 轮换 Ed25519 签名密钥

轮换密钥时使用两版过渡流程，确保现有客户端先收到新公钥再切换签名：

1. 在离线环境使用新的 `keyId` 生成密钥对：

```sh
node packages/desktop/scripts/release-manifest.mjs --generate-keypair --key-id agh-desktop-ed25519-2026-02
```

2. 将新的 SPKI 公钥追加到 [keys.mjs](../../packages/desktop/src/updater/keys.mjs) 的 `DESKTOP_UPDATE_PUBLIC_KEYS` 中，先保留旧公钥与原有 `DEFAULT_KEY_ID` 不变。
3. 使用旧私钥发布一个过渡版本，让客户端拿到包含新公钥的版本。
4. 将 [keys.mjs](../../packages/desktop/src/updater/keys.mjs) 中的 `DEFAULT_KEY_ID` 切换到新标识，将仓库 Secret `AGH_DESKTOP_UPDATE_SIGNING_KEY` 替换为新 PKCS#8 私钥，并在过渡完成前妥善保留旧私钥的离线备份。严禁将任何私钥提交到仓库。

## 常见发布失败排查

| 报错现象 | 处理方式 |
| --- | --- |
| Tag 版本号与 `PUBLIC_PACKAGE_VERSION` 不一致 | 在 `main` 上更新 [release-version.mjs](../../packages/cli/tools/release-version.mjs) 中的 `PUBLIC_PACKAGE_VERSION`，或删除打错的 Tag 后重新推送与之一致的 Tag。 |
| 提示 Release 已正式发布 | `preflight` 会拒绝覆盖已发布的线上包。请将 `PUBLIC_PACKAGE_VERSION` 递增到下一个修订号并推送新 Tag。 |
| 提示缺少 `AGH_DESKTOP_UPDATE_SIGNING_KEY` 或验签不匹配 | 更新仓库 Secret 后先在 `main` 上运行一次 Dry Run，确认 `publish-manifest` 在 `--require-builtin-key` 模式下通过。 |
| macOS 自动更新降级为手动安装 | 当应用直接从 `/Volumes/`、macOS AppTranslocation 路径或只读目录启动时属于预期保护。将 `Agnes Harness.app` 移动到 `/Applications` 等可写目录后重试。 |
