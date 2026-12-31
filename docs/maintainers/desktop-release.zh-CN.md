# 打包与发布桌面端

[English](desktop-release.md) | 简体中文

[发布检查](release.zh-CN.md) · [版本管理](versioning.zh-CN.md) · [桌面端安装](../guide/install.zh-CN.md#desktop)

将封板分支合并到 `main` 只会触发常规 [ci](../../.github/workflows/ci.yml) 检查，不会自动打包或发布桌面端安装包。本文说明开发人员如何切出 `release/v<X.Y.Z>` 封板分支、将签名提测包发布到私有 QA 仓库、QA 签收后合入 `main`、触发草稿发布、正式推送更新并回流 `develop`。

## 前置条件

开始发布前，先确认满足以下条件：

- 你在 `AgnesAI-Labs/agnes-harness` 拥有推送 Tag、运行 GitHub Actions 以及发布 GitHub Release 的权限。
- GitHub 仓库 Secret `AGH_DESKTOP_UPDATE_SIGNING_KEY` 已配置 Ed25519 PKCS#8 私钥，用于签发 `desktop-update.json`，且与 [keys.mjs](../../packages/desktop/src/updater/keys.mjs) 中 `DEFAULT_KEY_ID` 对应的 SPKI 公钥配对。
- 使用以下任一仓库 Secret 配置 macOS 签名（两者均独立于 `AGH_DESKTOP_UPDATE_SIGNING_KEY`）：
	- **推荐（`release` 模式）**：`AGH_MACOS_RELEASE_SIGNING_BUNDLE` 保存单行 base64 JSON 载体，内含 Apple Developer ID Application `.p12` 证书与私钥、密码、叶证书 PEM、Ed25519 清单密钥对以及 Apple 公证凭证（App Store Connect API Key `.p8` 或 Apple ID 专用密码）。
	- **回退（`fixed` 模式）**：`AGH_MACOS_LOCAL_SIGNING_BUNDLE` 保存单行 base64 JSON 载体，内含固定 macOS 本地签名所需的四个自签名文件（`code.pem`、`cert.pem`、`manifest.pem`、`manifest.pub`），适用于尚未配备 Apple Developer 账号的环境。
	- **优先级与 fail-closed 规则**：`release-desktop.yml` 按 `release` > `fixed` > `ephemeral`（仅 `dry-run` 模式）依次选择。`release` 与 `qa` 模式均要求配置 `AGH_MACOS_RELEASE_SIGNING_BUNDLE` 或 `AGH_MACOS_LOCAL_SIGNING_BUNDLE`。如果已配置 `AGH_MACOS_RELEASE_SIGNING_BUNDLE` 但内容非法或证书过期，`preflight` 会直接报错退出，绝不静默降级到 `fixed` 或 `ephemeral`。
- 如需运行私有提测分发（`mode: qa`），需配置指向专用 **Private** GitHub 仓库的两个仓库 Secret：
	- `AGH_QA_RELEASE_REPO`：私有 QA 仓库的 `<owner>/<repo>` 标识。先在默认分支提交至少一个初始提交（以便发布 Tag 正常挂载），使用仓库 Secret 保存以在公开日志中自动脱敏，并在该私有仓保持关闭 Immutable Releases，以便同提交重跑 `--clobber` 与自动清理任务替换或删除旧资产。
	- `AGH_QA_RELEASE_TOKEN`：仅授权该单个私有仓库的 Fine-Grained PAT 或单仓 GitHub App Token，权限严格限定为 `Contents: Read and write` 与 `Metadata: Read-only`。QA 人员只需该私有仓库的 `Read` 权限即可下载提测包。
- 如需在私有 QA Release 发布完成后发送可选的飞书/Lark 通知（`mode: qa`），可配置以下仓库 Secret：
	- `AGH_QA_FEISHU_WEBHOOK_URL`（可选）：飞书/Lark 自定义群机器人 Webhook 地址，用于在私有 QA Release 发布完成后自动发送成功卡片；未配置时自动跳过且不影响工作流结果。
	- `AGH_QA_FEISHU_WEBHOOK_SECRET`（可选）：飞书/Lark 自定义机器人签名校验密钥；配置 `AGH_QA_FEISHU_WEBHOOK_URL` 时建议开启签名校验并配置此密钥。
- 如需在 macOS 上打包签名载体或做加密备份，先通过 Homebrew 安装 OpenSSL 3（`brew install openssl@3`）；macOS 自带的 `/usr/bin/openssl` 为 LibreSSL，不支持 Ed25519 生成与 `-pbkdf2`。
- 如需在本地构建或运行端到端测试，先在仓库根目录执行 `mise trust` 和 `mise install`，确保 Node 与 `.node-version` 一致、pnpm 与 `package.json` 一致。
- 如需在 Windows 本地生成 `.exe` 安装程序，需安装 Inno Setup 6（`ISCC.exe`）或配置 `ISCC_PATH`。

## 配置 Apple Developer ID 正式签名与公证（推荐）

正式版 macOS 发布使用 Apple **Developer ID Application** 证书（`AGH_CU_BUILD=release`）签发 `AGH Computer Use.app`、`Agnes Harness.app` 和 `Agnes-Harness-macos-<arch>.dmg`，将辅助进程、主应用与 DMG 提交至 Apple 公证，装订（staple）公证票据并通过 Gatekeeper（`spctl`）核验。

该方案可消除 macOS 首次安装时的 Gatekeeper 弹窗，并在后续自动更新中保持辅助功能与屏幕录制权限稳定。老用户从早期自签名版本升级到首个 Developer ID 公证版时需重新授权一次系统权限。

由仓库管理员在可信 macOS 机器上、仓库目录之外完成一次性配置：

1. 在 Apple Developer 后台签发 **Developer ID Application** 证书，导入钥匙串访问（Keychain Access）后将证书连同私钥导出为仓库外的 `.p12` 文件（例如 `$HOME/.local/share/agnes-apple-release-v1/dev-id.p12`），并将 `.p12` 密码写入仓库外的 `0600` 权限文件。
2. 准备以下任一种 Apple 公证凭证：
	- **App Store Connect API Key（推荐）**：在 App Store Connect 创建 API Key，将 `.p8` 私钥保存到仓库外的 `0600` 路径，并记录 **Key ID** 与 **Issuer ID**（UUID）。
	- **Apple ID App 专用密码**：在 `account.apple.com` 生成 App 专用密码，写入仓库外的 `0600` 文件。
3. 在仓库外的私有目录生成 Ed25519 清单密钥对（`manifest.pem` 与 `manifest.pub`）：

```sh
node packages/desktop/scripts/mac-release-signing.mjs --generate-manifest-key \
	--out-dir "$HOME/.local/share/agnes-apple-release-v1"
```

4. 将所有材料打包为仓库外的单行 base64 JSON 载体文件（权限自动设为 `0600`），并记录终端输出的 `teamId`、`fingerprint` 与 `validTo`。

使用 App Store Connect API Key（推荐）：

```sh
node packages/desktop/scripts/mac-release-signing.mjs --pack \
	--p12 "$HOME/.local/share/agnes-apple-release-v1/dev-id.p12" \
	--p12-password-file "$HOME/.local/share/agnes-apple-release-v1/p12.pass" \
	--manifest-dir "$HOME/.local/share/agnes-apple-release-v1" \
	--notary-key-file "$HOME/.local/share/agnes-apple-release-v1/AuthKey.p8" \
	--notary-key-id "<KEY_ID>" \
	--notary-issuer-id "<ISSUER_UUID>" \
	--out-file "$HOME/.local/share/agnes-apple-release-v1.b64"
```

或使用 Apple ID 与 App 专用密码：

```sh
node packages/desktop/scripts/mac-release-signing.mjs --pack \
	--p12 "$HOME/.local/share/agnes-apple-release-v1/dev-id.p12" \
	--p12-password-file "$HOME/.local/share/agnes-apple-release-v1/p12.pass" \
	--manifest-dir "$HOME/.local/share/agnes-apple-release-v1" \
	--apple-id "<APPLE_ID_EMAIL>" \
	--apple-password-file "$HOME/.local/share/agnes-apple-release-v1/apple.pass" \
	--out-file "$HOME/.local/share/agnes-apple-release-v1.b64"
```

5. 将载体写入仓库 Secret `AGH_MACOS_RELEASE_SIGNING_BUNDLE`，然后立即删除临时明文载体文件：

```sh
gh secret set AGH_MACOS_RELEASE_SIGNING_BUNDLE --repo AgnesAI-Labs/agnes-harness < "$HOME/.local/share/agnes-apple-release-v1.b64"
rm -f "$HOME/.local/share/agnes-apple-release-v1.b64"
```

6. 使用 OpenSSL 3 对签名目录做加密离线备份，并将密文归档、Team ID 与 SHA-1 指纹存入维护者密码库：

```sh
COPYFILE_DISABLE=1 tar -C "$HOME/.local/share" -cf - agnes-apple-release-v1 | \
	"$(brew --prefix openssl@3)/bin/openssl" enc -aes-256-cbc -pbkdf2 -salt -out "$HOME/.local/share/agnes-apple-release-v1.tar.enc"
```

严禁将 `.p12`、`.p8`、`.pem`、密码文件、`.b64` 载体或 `.tar.enc` 备份提交到仓库。

## 配置固定 macOS 本地签名证书

未配置 `AGH_MACOS_RELEASE_SIGNING_BUNDLE` 时，云端桌面端发布回退到 `AGH_MACOS_LOCAL_SIGNING_BUNDLE`，在 `arm64`、`x64` 和后续版本间复用同一套 5 年有效期自签名证书。保持相同的证书叶 SHA-1 指纹可让 macOS 用户在自动更新后保留已授予的辅助功能和屏幕录制权限，但不会消除首次安装时的 Gatekeeper 弹窗。

由仓库管理员在可信 macOS 机器上、仓库目录之外完成一次性配置：

1. 在仓库外的私有目录生成四个签名文件，并记录终端输出的 40 位 SHA-1 指纹与有效期：

```sh
node packages/desktop/scripts/mac-local-signing-keys.mjs --generate \
	--out-dir "$HOME/.local/share/agnes-release-signing-v1"
```

2. 将四个文件打包为仓库外的单行 base64 JSON 载体文件（权限自动设为 `0600`）：

```sh
node packages/desktop/scripts/mac-local-signing-keys.mjs --pack \
	--dir "$HOME/.local/share/agnes-release-signing-v1" \
	--out-file "$HOME/.local/share/agnes-release-signing-v1.b64"
```

3. 将载体写入仓库 Secret `AGH_MACOS_LOCAL_SIGNING_BUNDLE`，然后立即删除临时明文载体文件：

```sh
gh secret set AGH_MACOS_LOCAL_SIGNING_BUNDLE --repo AgnesAI-Labs/agnes-harness < "$HOME/.local/share/agnes-release-signing-v1.b64"
rm -f "$HOME/.local/share/agnes-release-signing-v1.b64"
```

4. 使用 OpenSSL 3 对四个签名文件做加密归档，并将密文归档与 SHA-1 指纹存入维护者离线密码库：

```sh
COPYFILE_DISABLE=1 tar -C "$HOME/.local/share" -cf - agnes-release-signing-v1 | \
	"$(brew --prefix openssl@3)/bin/openssl" enc -aes-256-cbc -pbkdf2 -salt -out "$HOME/.local/share/agnes-release-signing-v1.tar.enc"
```

严禁将任何签名私钥、`.b64` 载体文件或 `.tar.enc` 备份提交到仓库。

## 切出封板分支并准备新版本

每次发版均在独立封板分支 `release/v<X.Y.Z>` 上锁范围提测，避免冻结 `develop`。提测前完成以下步骤：

1. 拉取最新 `develop`，从 CI 绿灯的提交切出 `release/v<X.Y.Z>`（例如 `release/v0.1.2`）：

```sh
git fetch origin develop
git checkout -b release/v0.1.2 origin/develop
git push -u origin release/v0.1.2
```

2. 向 `release/v<X.Y.Z>` 提交准备 PR：将 [release-version.mjs](../../packages/cli/tools/release-version.mjs) 中的 `PUBLIC_PACKAGE_VERSION` 修改为新的严格三位 SemVer 版本号（例如 `'0.1.2'`），并在 [release-notes.json](../../packages/desktop/release-notes.json) 中以相同版本号为键补充 `en` 和 `zh-CN` 更新说明。
3. 等待 CI 通过后将该准备 PR 合入 `release/v<X.Y.Z>`。

## 构建提测安装包与演练（Dry Run）

手动触发 [release-desktop.yml](../../.github/workflows/release-desktop.yml) 时，`mode` 提供三个互斥选项：

- `qa`（默认）：要求配置正式 macOS 签名与 `AGH_DESKTOP_UPDATE_SIGNING_KEY`，核验 `AGH_QA_RELEASE_REPO` 指向的仓库为私有仓库，将五个发布文件上传至该私有仓的 Draft Prerelease `qa-v<X.Y.Z>-<short_sha>`，并在全部三端构建与清单验签通过后原子取消 Draft 开放给私有仓成员。不会上传公开 Actions Artifact，也不会触碰公开仓 GitHub Releases。
- `dry-run`：真实构建三端安装包并完成签名与清单自检，零上传（不上传公开 Actions Artifact，也不创建任何 Release）。未配置正式密钥时允许回退临时 macOS 与 Ed25519 密钥，适合修改 workflow 或 fork 演练。
- `release`：等价于推送 `desktop-v<X.Y.Z>` Tag，要求 `version` 严格等于 `PUBLIC_PACKAGE_VERSION`，并创建或更新公开仓的 Draft Release。

封板分支准备好后，按以下步骤向 QA 交付签名提测包：

1. 打开仓库的 GitHub **Actions**，选择 **Release Desktop**，点击 **Run workflow**。
2. 分支选择 `release/v<X.Y.Z>`，保持 **mode** 为 `qa`（零上传演练时选择 `dry-run`），**version** 留空以默认使用 `PUBLIC_PACKAGE_VERSION`。
3. 同时在 `release/v<X.Y.Z>` 手动触发 **ci** 工作流并勾选 **browsers**，覆盖全量 Web E2E 检查。
4. 等待五个桌面打包任务全部通过：`preflight`、`build-macos-arm64`、`build-macos-x64`、`build-windows-x64` 与 `publish-manifest`。
5. 确认 `preflight` 核验目标 QA 仓库为私有仓库、校验 `AGH_DESKTOP_UPDATE_SIGNING_KEY` 已配置，并输出 `macos_signing_mode=release` 及预期的 `teamId` 和 40 位 SHA-1 指纹（使用自签名回退方案时输出 `macos_signing_mode=fixed`）。
6. 确认 `build-macos-arm64`、`build-macos-x64` 与 `publish-manifest` 校验到一致的 `teamId` 与 SHA-1 指纹，且在 `release` 签名模式下同时通过 `.app` 与 `.dmg` 的 `codesign`、`stapler validate` 和 `spctl` 校验。
7. 确认 `publish-manifest` 在 `--require-builtin-key` 模式下通过，这说明仓库 Secret `AGH_DESKTOP_UPDATE_SIGNING_KEY` 与代码内置公钥完全配对。`qa` 模式生成的 `desktop-update.json` 用于按 `desktop-v<X.Y.Z>` 核验正式清单格式与签名密钥对；如需在本地联调自动更新界面，仍使用[本地模拟更新源联调环境变量](#本地模拟更新源联调环境变量)中的回环 `AGH_DESKTOP_UPDATE_FEED_URL`。
8. 前往私有 QA 仓库的 `qa-v<X.Y.Z>-<short_sha>` Prerelease 下载全部五个文件（全部上传并验签通过后才会从 Draft 转为 Prerelease）：
	- `Agnes-Harness-macos-arm64.dmg`
	- `Agnes-Harness-macos-x64.dmg`
	- `Agnes-Harness-windows-x64-setup.exe`
	- `SHA256SUMS.txt`
	- `desktop-update.json`
9. 提测期间发现的 Bug 直接提 PR 合入 `release/v<X.Y.Z>`（不合入新需求），需要回归安装包时重新触发 `mode: qa`。同提交重跑会先将 `qa-v<X.Y.Z>-<short_sha>` 切回 Draft、用 `--clobber` 覆盖上传，全部通过后再重新开放。

## QA 签收后合入 `main`

1. 提测通过后，提交 `release/v<X.Y.Z> -> main` 的发布 PR，并在描述中附上提测签收结论、私有 QA 标签（`qa-v<X.Y.Z>-<short_sha>`）、工作流运行链接与全量 CI 链接。
2. 审核通过后使用 **Squash and merge** 合入 `main`（保持 `main` 一版一条发布记录），等待 `main` 上的 `ci` 流水线全部通过。

## 推送 Tag 触发云端打包草稿

[Release Desktop](../../.github/workflows/release-desktop.yml) 只在推送 `desktop-v<X.Y.Z>` 格式 Tag，或手动触发时将 **mode** 设为 `release` 才会创建真实的公开 Draft Release（草稿发布）。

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
	- `preflight` 校验三位 SemVer 格式，核对 Tag 版本号严格等于 `PUBLIC_PACKAGE_VERSION`，生成跨架构共享的递增 `macos_release_sequence`，校验 `AGH_MACOS_RELEASE_SIGNING_BUNDLE`（仅在未设置正式 Secret 时回退校验 `AGH_MACOS_LOCAL_SIGNING_BUNDLE`），校验 `AGH_DESKTOP_UPDATE_SIGNING_KEY` 已配置，若该 Tag 已有已发布的正式 Release 则直接报错拒绝覆盖，否则创建 GitHub Draft Release。
	- `build-macos-arm64`（`macos-15`）、`build-macos-x64`（`macos-15-intel`）和 `build-windows-x64`（`windows-latest`）并行构建原生扩展、打包桌面运行时、生成各平台安装包并上传至该 Draft Release。在 `release` 模式下，两个 macOS 任务会将凭证还原至 `$RUNNER_TEMP/agh-release-signing`，通过 [package-release-cu.sh](../../packages/desktop/scripts/package-release-cu.sh) 在隔离临时钥匙串中完成辅助进程、主应用与 DMG 的签名与公证，再由 [mac-release-signing.mjs](../../packages/desktop/scripts/mac-release-signing.mjs) 复核 `.app` 与 `.dmg`，并在结束时清理临时目录。
	- `publish-manifest` 核对两个 macOS 任务产出的 Team ID 与 SHA-1 指纹完全一致，再读取 `AGH_DESKTOP_UPDATE_SIGNING_KEY` 签出并自检验签 `desktop-update.json` 与 `SHA256SUMS.txt`，随后上传至该 Draft Release。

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

## 发布后回流与对齐 `develop`

合入 `main` 并完成发布后，立即执行以下收尾步骤，避免测试期修复在下版复发或下次发版出现假冲突：

1. 先拉取最新远端引用，确保 `origin/main` 指向刚合入的新版本提交：

```sh
git fetch origin main develop release/v<X.Y.Z>
```

2. 将 `release/v<X.Y.Z>` 以普通合并合回 `develop`，把测试期 Bug 修复、`PUBLIC_PACKAGE_VERSION` 与 `release-notes.json` 带回 `develop`。
3. 核对 `git diff origin/release/v<X.Y.Z>..origin/main`：若输出为空，说明 `main` 没有额外热修，执行 `git merge -s ours origin/main -m "chore: sync develop with main (#<PR>)"` 对齐共同祖先；若输出非空，则执行常规 `git merge origin/main` 保留热修。
4. 删除已发布的 `release/v<X.Y.Z>` 分支（`desktop-v<X.Y.Z>` Tag 会永久保留发布快照）。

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
| 提示缺少 `AGH_DESKTOP_UPDATE_SIGNING_KEY` 或验签不匹配 | 更新仓库 Secret 后先在 `main` 上运行一次 `mode: dry-run`，确认 `publish-manifest` 在 `--require-builtin-key` 模式下通过。 |
| 提示 `AGH_QA_RELEASE_REPO` 缺失、格式错误或目标仓库非私有 | `mode` 为 `qa` 时 `preflight` 会在构建前直接失败。将 `AGH_QA_RELEASE_REPO` 设为 `<owner>/<repo>` 且指向 **Private** GitHub 仓库（严禁指向公开仓），核对仓库可见性后重跑 `mode: qa`。 |
| 提示 `AGH_QA_RELEASE_TOKEN` 缺失、无效或权限不足 | 签发仅授权该单个私有 QA 仓库的 Fine-Grained PAT 或单仓 GitHub App Token（`Contents: Read and write` 与 `Metadata: Read-only`），更新 `AGH_QA_RELEASE_TOKEN` 后重跑 `mode: qa`。 |
| 提示 `AGH_MACOS_RELEASE_SIGNING_BUNDLE` 格式错误或证书已过期 | `preflight` 会直接报错退出且绝不降级到 `fixed`。使用 `mac-release-signing.mjs --pack` 重新打包有效的 Developer ID `.p12`、清单密钥对与公证凭证，更新仓库 Secret 后重跑 `mode: dry-run` 确认 `macos_signing_mode=release`。 |
| 提示缺少 `AGH_MACOS_LOCAL_SIGNING_BUNDLE`、格式错误或证书已过期 | `preflight` 会在创建 Release 前直接失败。请配置 `AGH_MACOS_RELEASE_SIGNING_BUNDLE`，或用 `mac-local-signing-keys.mjs --pack` 重新打包有效的回退密钥后重跑 `mode: dry-run`。 |
| Apple 公证失败或超时 | 在 macOS 任务日志中查看 `notarytool` 提交 ID，通过 `xcrun notarytool log <id>` 排查缺失 hardened runtime 或时间戳等问题，确认 App Store Connect API Key 或 Apple ID 凭证未失效后重跑流水线。 |
| 提示 macOS 签名证书剩余有效期不足 90 天 | `preflight` 输出告警但不阻断当次发布。请在到期前续期 Developer ID Application 证书（或自签名证书）并重新打包 Secret。 |
| 提示 macOS `arm64` 与 `x64` 的 Team ID 或签名指纹不一致 | 确认运行期间未修改 macOS 签名 Secret，检查两个 macOS 任务的签名核验日志后重跑流水线。 |
| macOS 自动更新降级为手动安装 | 当应用直接从 `/Volumes/`、macOS AppTranslocation 路径或只读目录启动时属于预期保护。将 `Agnes Harness.app` 移动到 `/Applications` 等可写目录后重试。 |
