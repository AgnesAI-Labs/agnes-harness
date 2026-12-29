# 发布检查

[English](release.md) | 简体中文

[文档导航](../README.zh-CN.md) · [版本管理](versioning.zh-CN.md) · [验证与复现](verification.zh-CN.md)

发布基于明确的源码 revision 和经过核对的发行树。源码公开、npm 包发布与预构建安装器分别验收。

## 封板提测与发布流程

每次正式发布前都在独立封板分支完成提测，测完签收后再合入 `main`。使用独立封板分支可避免冻结 `develop`，不阻塞下个版本的日常开发合入。

1. **按版本号切出封板分支。** 封板日（例如周四发版则周三封板）从 CI 绿灯的 `develop` 提交切出 `release/v<X.Y.Z>` 分支。向该分支提交准备 PR，更新 [release-version.mjs](../../packages/cli/tools/release-version.mjs) 中的 `PUBLIC_PACKAGE_VERSION` 与 [release-notes.json](../../packages/desktop/release-notes.json) 的中英文更新说明。
2. **产出提测安装包并跑全量检查。** 在 `release/v<X.Y.Z>` 手动触发 [Release Desktop](../../.github/workflows/release-desktop.yml)（`mode: qa`），将三端签名安装包与校验清单发布到私有 QA 仓库的 `qa-v<X.Y.Z>-<short_sha>` Prerelease（不上传公开 Actions Artifact，也不触碰公开仓 GitHub Releases）；同时手动触发 [ci](../../.github/workflows/ci.yml) 并勾选 `browsers: true` 跑全量 Web E2E。
3. **测试期仅在封板分支修 Bug。** `release/v<X.Y.Z>` 禁止合入新需求。QA 测出的问题直接提 PR 合入 `release/v<X.Y.Z>` 并等待 CI 通过；重要修复合入后重新触发 `Release Desktop`（`mode: qa`）产出新的回归安装包。
4. **QA 签收后合入 `main` 并打 Tag 发版。** 提测通过后，提 `release/v<X.Y.Z> -> main` 的发布 PR，附上提测结论与 CI 链接，沿用 **Squash and merge** 合入 `main` 以保持一版一条发布记录。待 `main` 上 `ci` 全部通过后，推送 `desktop-v<X.Y.Z>` Tag 触发 Draft Release，抽验无误后手动 Publish。
5. **回流 `develop` 并清理封板分支。** 合入 `main` 后立即执行两步收尾：先把 `release/v<X.Y.Z>` 普通合并回 `develop`（确保测试期 Bug 修复与版本号不会在下版复发），再执行 `chore: sync develop with main (#<PR>)` 对齐共同祖先（消除下次发版假冲突），最后删除已发布的 `release/v<X.Y.Z>` 分支。

建议为 `refs/heads/release/*` 配置 GitHub Ruleset，要求走 PR 审查、禁止强推，确保封板分支上的每次修复都经过 CI 与评审。

## 源码版本

- 从全新目录安装锁定依赖，构建 CLI/Web/daemon/worker，执行相关测试与本地进程验收。
- 运行文档校验、类型、lint、生成一致性和仓库 guards；记录真实失败与尚未覆盖的平台。
- 核对 README、支持范围、示例与实际代码一致；发布说明写清主要能力、安装方式和兼容变化。
- 核对待发布文件与 Git 引用，确认历史、附件和配置不包含非公开材料、凭据或私人数据。
- 保留 LICENSE、NOTICE、依赖来源及各组件随附声明；单独核对实际打包依赖、素材与二进制。

## 仓库入口

- 默认分支包含完整源码，克隆地址与 README 的步骤可用。
- Issues 接受普通反馈并显示问题/建议表单；PR 按当前项目政策限 Collaborators only。
- 受邀开发者权限、主分支审查和必需检查规则配置正确。
- 公开后启用并实测 Security → Advisories → Report a vulnerability，再按 [SECURITY.md](../../SECURITY.md) 更新报告入口状态。
- About、topics、文档入口与版本说明指向实际可用内容；演示素材来自真实运行。

## 桌面端安装包

每次发布桌面端使用以下固定文件名，保持 README 中的 `/releases/latest/download/` 下载链接与桌面端自动更新清单地址有效：

- `Agnes-Harness-macos-arm64.dmg`
- `Agnes-Harness-macos-x64.dmg`
- `Agnes-Harness-windows-x64-setup.exe`
- `SHA256SUMS.txt`，记录三个安装包的 SHA-256 校验值。
- `desktop-update.json`，包含单文件 Ed25519 签名更新清单信封。

桌面端发布使用严格三位 SemVer 标签（`desktop-v<X.Y.Z>`），且必须与 [release-version.mjs](../../packages/cli/tools/release-version.mjs) 中的 `PUBLIC_PACKAGE_VERSION` 一致。打标签前先在 [release-notes.json](../../packages/desktop/release-notes.json) 补充面向用户的中英文更新说明。

[Release Desktop](../../.github/workflows/release-desktop.yml) 流水线在 `macos-15`、`macos-15-intel` 和 `windows-latest` 上并行构建三个安装包，直接上传至 Draft Release，使用 [release-manifest.mjs](../../packages/desktop/scripts/release-manifest.mjs) 生成并自检验签 `desktop-update.json` 与 `SHA256SUMS.txt`，随后保持在 Draft 状态。维护者下载并完成实机冒烟测试后，再手动 Publish 并设为 Latest。开发人员的完整操作步骤见[打包与发布桌面端](desktop-release.zh-CN.md)。

签名密钥管理：

- 更新清单签名（`AGH_DESKTOP_UPDATE_SIGNING_KEY`）：在离线环境运行 `node packages/desktop/scripts/release-manifest.mjs --generate-keypair` 生成 Ed25519 密钥对，仅将 SPKI 公钥按 `keyId` 写入 [keys.mjs](../../packages/desktop/src/updater/keys.mjs)，仅将 PKCS#8 私钥存入 GitHub 仓库 Secret `AGH_DESKTOP_UPDATE_SIGNING_KEY` 及维护者离线备份。
- 固定 macOS 本地代码签名（`AGH_MACOS_LOCAL_SIGNING_BUNDLE`）：使用 [mac-local-signing-keys.mjs](../../packages/desktop/scripts/mac-local-signing-keys.mjs) 在仓库外离线生成并打包四个签名文件，将单行 base64 JSON 载体存入 GitHub 仓库 Secret `AGH_MACOS_LOCAL_SIGNING_BUNDLE` 并保留离线加密备份。跨版本复用同一证书指纹可在自动更新后保留 macOS 辅助功能与屏幕录制权限，不消除首次安装 Gatekeeper 弹窗，未来切换 Apple Developer ID 时需重新授权一次。步骤见[打包与发布桌面端](desktop-release.zh-CN.md#配置固定-macos-本地签名证书)。
- 严禁将任何私钥或签名载体提交进仓库。

## Desktop 的 Computer Use 验收

按[标准命令](../guide/install.zh-CN.md)打包。macOS arm64、x64 和 Windows x64 均要保留完整运行目录。macOS 发布构建应复用[签名密钥](../../packages/computer-use/README.md#desktop-packaging)，每次发布递增构建序号。生成磁盘映像时保留 Desktop 原签名，跳过原有的 `codesign --force --deep --sign -`，否则 Helper 会拒绝 Desktop 连接。

在干净的用户环境验证首次安装和升级。进入插件页，检查内置插件已启用且 Helper 已连接。macOS 为 AGH Computer Use 开启辅助功能和屏幕录制，Windows 使用已解锁的交互桌面。授权测试应用后验证一次只读操作。

## npm 分发门

以下条目由 [release-readiness guard](../../tools/guards/src/release-readiness.test.ts) 与[机器清单](../../tools/guards/release-readiness-todos.json)保持一致。它约束 npm 分发，源码许可按根 LICENSE 生效。

- [ ] `packages.private` — 选定公开包集合、赋予非占位版本，并仅对这些包移除 `private`；工具包继续保持私有发布标记。

按[首次 npm 发布清单](first-npm-release.zh-CN.md)准备；首次发布尚未完成。执行 `mise exec -- node tools/toolchain/run.mjs release:pack` 生成并审计宿主平台 tarball 集合。执行 `mise exec -- node tools/toolchain/run.mjs release:npx-smoke`，仅发布到临时本地 registry，在仓库外通过 npx 安装，检查版本、doctor、Web 健康/资源及干净停机，并记录安装体积和冷启动时间。执行 `mise exec -- node tools/toolchain/run.mjs release:external-examples --keep`，用打包后的公开 API 验证外部作者示例。这些 TypeScript 入口均使用锁定的 tsx。

npm 打包时将遥测分发渠道编译为 `npm`。tarball 审计要求三个运行时 bundle 齐全，并核对守护进程中编译后的渠道。

检查通过只能说明已执行的检查范围；真实模型、外部 MCP、跨平台、设备和安装器按各自环境验收。

捆绑插件和示例的交付内容变化时，必须修改其包版本。bundled-version 守卫比较 PR 基线（或上一提交加本地改动）；跨发行审计可用 `AGH_BUNDLED_VERSION_BASE` 指定已冻结的发行提交。仅测试和验收脚本变化不算交付内容变化。
