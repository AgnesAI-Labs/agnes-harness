# 安装与源码构建

[English](install.md) | 简体中文

[文档导航](../README.zh-CN.md) · 下一步：[模型配置与首次运行](quickstart.zh-CN.md)

已有 AGH 环境？先查看[升级与数据格式](install.zh-CN.md#数据格式与升级)。下方的独立试用目录仅用于新环境。

从源码构建后，你会得到一套包含 CLI、后台和 Web 工作台的本地运行目录。按本页准备环境、完成构建，再进入[首次运行](quickstart.zh-CN.md)。想先看预期结果，可以阅读[演示指南](demos.zh-CN.md)。

从本仓库安装仍使用源码构建。下面的 npm 包是发布候选，还没有发布到注册表。

<a id="npx"></a>

## 一行启动（首次 npm 发布之后）

| 选择 | 取值 |
| --- | --- |
| 公共包名 | `@agnes/harness` |
| 命令 | `agh` |
| 版本方案 | 语义化版本（当前候选为 `0.1.1`） |
| Node.js | `>=24.10` |
| 平台 | macOS arm64 与 x64、Linux arm64 与 x64、Windows x64 |

`agh web` 和 `agh start` 会启动 daemon、worker 和 Web 工作台。**仅供首次 npm 发布之后使用：**下面的注册表命令当前不可用。届时干净的机器可以运行：

```sh
npx @agnes/harness web
```

在发布之前，不要对注册表执行这条命令。安装包带有打包平台的原生预编译文件（`dist/prebuilds/<platform>-<arch>/`），以及打好的 daemon、worker、Web 资源、内置插件、LICENSE 和 NOTICE，安装时没有 workspace 依赖。在源码目录中构建候选包：

```sh
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli pack:npx
```

命令会打印交给 `npm pack` 的目录。仓库里的工作区包名仍是 `@agnes/cli`。

## 获取源码

项目公开入口为 [AgnesAI-Labs/agnes-harness](https://github.com/AgnesAI-Labs/agnes-harness)。从该仓库的 Code 菜单复制克隆地址，或运行：

```sh
git clone https://github.com/AgnesAI-Labs/agnes-harness.git
cd agnes-harness
```

已有源码的开发者直接进入对应 checkout；下面命令均在包含根 `package.json` 的目录执行。

## 环境

| 项目 | 要求 |
| --- | --- |
| Node.js | `>=24.10`；已记录的验证环境见[验证记录](../maintainers/verification.zh-CN.md) |
| pnpm | `10.34.5`，见根 `packageManager`；可以通过 Corepack 调用 |
| macOS | 构建原生 helper 需要 Xcode Command Line Tools；命令沙箱使用 Seatbelt |
| Linux | 命令工具需要 bubblewrap 和可用的 user namespace；仅存在 bwrap 文件不代表可用 |
| Windows | Node 同版本 headers/import library、Visual Studio C++ Build Tools 与 Windows SDK；平台限制见后文 |

在仓库根先检查：

```sh
mise trust
mise install
mise exec -- node tools/toolchain/run.mjs
mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local
mise exec -- node agnes.mjs --help
```

安装 mise 并使用上述仓库本地配置。[`.node-version`](../../.node-version) 固定开发 Node 补丁版本，`engines.node` 表示用户运行时支持范围。入口在构建／检查前校验 Node、固定 pnpm 和子进程运行时，不改全局 shell 或已有 daemon。根目录没有 `pnpm build`；`@agnes/cli build:local` 生成完整本地分发。

输出位于 `packages/cli/dist/local/`，包括 `agnes.mjs`、daemon、worker、Web 与平台所需辅助资源。搬运时保持整个目录，不要只复制入口文件。`@agnes/web build` 仅构建 Web，不能替代完整本地分发。

Linux 可由系统包管理器安装 bubblewrap（例如 Debian/Ubuntu 的 `apt install bubblewrap`）；若运行环境禁用 user namespace，默认沙箱会拒绝命令工具，见[排错](troubleshooting.zh-CN.md)。

<a id="linux-build"></a>

## 在 Linux 构建与验证

准备固定版本的 Node 及匹配的头文件、宿主 C/C++ 编译器、Python 3 和 Git。开发构建不要求 Docker。Debian/Ubuntu 示例：

```sh
sudo apt-get update
sudo apt-get install -y build-essential python3 git bubblewrap
mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile
mise exec -- node tools/toolchain/run.mjs --filter @agnes/host build:native
mise exec -- node tools/toolchain/run.mjs --filter @agnes/system-node build:native
# 原生产物已可用于源码测试。
```

普通 `build:native` 使用宿主编译器和匹配的 Node 头文件，不需要 Docker。addon 从加载它的 Node runtime 解析 EVP SHA-256，不需要系统 OpenSSL 开发包或另一份 libcrypto（参见[原生运行时依赖](../../third-party/native-system-dependencies.md)）。开发产物导入高于基线的符号时只警告，仍可在本机使用。

CI、release、SEA 或 eval 分发构建需要先安装 Docker，再显式选择 glibc 2.28 builder：

```sh
AGNES_NATIVE_BUILDER=glibc228 mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local
node packages/cli/dist/local/agnes.mjs doctor
# build:native、build:sea 或 release:pack 使用同一个环境选项。
```

Docker sysroot 在不依赖宿主 libc 的环境中编译 addon 与 PTY 辅助程序。分发 staging 始终拒绝导入高于 GLIBC_2.28 的符号，包括宿主构建的对象，并提示 `AGNES_NATIVE_BUILDER=glibc228`。CI 显式设置该选项。Linux 发行包要求 glibc 2.28 或更新版本。更换 Node 或架构后须重建 helper；安装 npm 依赖不能替代原生构建。

Linux L1 命令隔离使用 bubblewrap，并验证文件、进程与网络的完整边界。版本检查或可用的 Landlock ABI 不能证明隔离有效：目前 Landlock 仅用于诊断，并非 AGH 命令后端。用户命名空间限制（包括容器 seccomp 或发行版安全策略）可能阻止 bubblewrap 运行。默认在 L1 不可用时拒绝命令；明确选择 **full-access** 后，命令不受操作系统隔离。不要为消除诊断而绕过锁或修改系统安全策略。

凭据使用归当前用户所有的私有目录（`0700`）与文件（`0600`），无需桌面 secret-service。新版 Computer Use 暂不支持 Linux。PTY 与 Web 工作台不依赖桌面。

本地 Web gate 首次使用前安装固定版本浏览器及系统库，再运行离线 fixture 套件：

```sh
mise exec -- node tools/toolchain/run.mjs exec playwright install --with-deps chromium
mise exec -- node tools/toolchain/run.mjs e2e:web
```

准备依赖时使用网络；gate 使用缓存 Chromium、全新隔离 home 和本地模拟服务。任何操作系统上都没有像素门禁：macOS 与 Linux 运行功能、无障碍与布局断言，截图只作为证据。详见[维护中的 gate](../../tools/e2e-web/README.md)。

## Windows 构建

先安装依赖，再用 `mise exec -- powershell -NoProfile` 启动 PowerShell，在该 shell 内运行以下命令，使 header 准备和构建使用同一固定 Node：

```powershell
$ErrorActionPreference = 'Stop'
& .\.github\scripts\prepare-windows-native.ps1 -CacheRoot "$env:LOCALAPPDATA\node-gyp\Cache"
if ($LASTEXITCODE -ne 0) { throw 'Node headers unavailable' }
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
node .\packages\cli\dist\local\agnes.mjs --help
```

headers 准备需要网络和包含 npm 的 Node 安装。升级 Node 后应重建原生 helper。Windows 已有构建与部分验收代码。文档中的 PowerShell 示例尚未在 Windows 实机执行；符号链接、受限 token、网络沙箱、安装升级及签名仍需分别验证。已记录的本地进程验证平台为 macOS。

<a id="desktop"></a>

## Windows、macOS 和 Linux 桌面端

先按上文安装工作区依赖并准备对应平台的原生构建环境。在 Linux 上构建桌面分发包时，为构建命令设置 `AGNES_NATIVE_BUILDER=glibc228`。在仓库根目录构建并启动：

```sh
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local --distribution desktop
mise exec -- node tools/toolchain/run.mjs --filter @agnes/desktop start
```

开发桌面 UI 时，修改 Web 或 web-ui 源码后需要重新构建 desktop 分发目录。`@agnes/desktop start` 只启动已有的 `packages/cli/dist/local` 产物，不会自动构建；单独构建 `@agnes/web` 仅更新 `packages/web/dist/web`，桌面启动器不会读取该目录。UI 资源构建完成后，在已打开的工作台窗口重新加载（macOS 为 ⌘R，Windows/Linux 为 Ctrl+R）以加载新资源。

桌面端在独立窗口打开现有 Web 工作台。完成首次设置后，启动桌面端会直接显示带工作区选择器的新对话输入框。开发预览使用当前检出目录下的 `.agnes-scratch/desktop-user-data/`，该目录由 Git 忽略。打包后的应用使用本平台的 `Agnes Harness` 应用数据目录。两种方式都可通过 `AGH_DESKTOP_USER_DATA` 指定另一个私有绝对路径，所在文件系统需支持同目录原子重命名。

本地工作台启动较慢时，桌面端可能会显示一个小型启动窗口，工作台一打开就会关闭该窗口。手动关闭启动窗口会取消本次启动。启动失败会通过单独的对话框提示。

工作台默认监听 `http://127.0.0.1:4182/`。如果首次启动时端口已占用，将 `AGH_DESKTOP_PORT` 设为 1024 至 65535 之间且 Chromium 允许的空闲端口。工作台窗口成功加载后，桌面端才会记住该端口，并在未设置该变量时沿用。工作台偏好和已保存的云端连接按端口存储，沿用原端口即可访问。

退出桌面端会关闭工作台监听器，daemon 可继续处理后台任务。更换端口、移动应用包或升级运行时之前，先等运行中的任务结束，再停止桌面 daemon。POSIX shell 下运行：

```sh
AGH_HOME="HOME_DIR" agh daemon stop --workspace "WORKSPACE_DIR" --profile local-dev
```

Windows PowerShell 下运行：

```powershell
$env:AGH_HOME = 'HOME_DIR'
agh daemon stop --workspace 'WORKSPACE_DIR' --profile local-dev
```

`HOME_DIR` 和 `WORKSPACE_DIR` 分别填写桌面应用数据中的 `harness` 和 `workspace` 目录。

Electron 要求 macOS 13 或 Windows 10 起。Linux 还需要 Chromium 使用的系统图形库（包括 GTK 和 NSS/NSPR）和沙箱支持。Ubuntu 24.04 及之后的版本可能需要给应用可执行文件配置 [AppArmor 策略](https://documentation.ubuntu.com/release-notes/24.04/#unprivileged-user-namespace-restrictions)。

使用与原生构建相同的官方固定版本 Node，可以为当前操作系统和 CPU 架构打包：

```sh
mise exec -- node tools/toolchain/run.mjs --filter @agnes/desktop package
```

在 `packages/desktop/dist/bundles/` 的对应平台目录中，打开 macOS 的 `.app`，或运行 Windows 的 `Agnes Harness.exe` 和 Linux 的 `Agnes Harness`。搬运时保留整个应用包，其中包含匹配的 Node 运行时以及本地 CLI、daemon、worker 和 Web 资源。打包命令生成供本地使用的独立应用，发布者签名、公证和安装器分发是独立的发布步骤。

macOS arm64、x64 和 Windows x64 打包时默认包含 [Computer Use 插件和原生组件](../../packages/computer-use/README.md#desktop-packaging)。首次启动后，在插件页确认已连接。macOS 需为 AGH Computer Use.app 开启辅助功能和屏幕录制，Windows 需保持交互桌面解锁。使用时在对话中授权目标应用。

也可用应用包内的 CLI 停止 daemon。macOS 进入应用的 `Contents/Resources` 目录，Windows 和 Linux 进入 `resources` 目录。把上述命令中的 `agh` 换成 `./node/node ./runtime/agnes.mjs`，Windows PowerShell 使用 `.\node\node.exe .\runtime\agnes.mjs`。

打包发布的 macOS 与 Windows 桌面端（`0.1.1` 及之后版本）会自动从 GitHub Releases 检查经过 Ed25519 签名的 `desktop-update.json` 更新清单，在后台下载对应平台的安装包并校验字节数与 SHA-256，完成后在侧边栏、**设置 → 高级与诊断**和原生应用菜单中提供**安装并重启**入口：

- 安装前桌面端会查询本地 daemon 是否存在运行中或等待审批/回答的活跃任务。若有活跃任务，更新会被拦截直至任务完成或手动停止；确认空闲后，桌面端会优雅停止本地 daemon，绝不改动 `<userData>/harness` 和 `<userData>/workspace`。
- 在 macOS 上，若应用运行在只读卷或系统 App Translocation 隔离路径，更新器会打开已校验的 `.dmg` 提示你手动将 `Agnes Harness.app` 拖入“应用程序”文件夹。在尚未配置 Apple Developer ID 签名证书的阶段，替换 `.app` 后 macOS 可能会重置隐私权限（如麦克风授权），需重新允许。
- 从 `v0.1.0-desktop-preview.033863d38` 或 `v0.1.0-desktop.60c09e60b` 升级时，按[手动升级步骤](install.zh-CN.md#数据格式与升级)操作。

## 独立试用目录

开始文档实验时用独立绝对路径，避免连接已有实例。POSIX shell：

```sh
export AGH_HOME="$(mktemp -d /tmp/agh-docs.XXXXXX)"
export AGH_HOME="$(cd "$AGH_HOME" && pwd -P)"
export AGNES_PROFILE=local-dev
node agnes.mjs daemon status
node agnes.mjs serve
```

PowerShell：

```powershell
$env:AGH_HOME = Join-Path ([IO.Path]::GetTempPath()) ('agh-docs-' + [guid]::NewGuid().ToString('N'))
$env:AGNES_PROFILE = 'local-dev'
node .\packages\cli\dist\local\agnes.mjs serve
```

Windows 下请让 AGH 创建新 home，确保目录、布局标记和初始化锁从创建时就具备私有 ACL。启动会在业务写入前检查已有初始化对象。已知旧对象若访问授权本来就私有，允许固定继承状态，保留原有授权和内容；宽权限、链接及未知布局仍拒绝。被拒绝时保留原目录，另选尚未使用的路径。初始化不会递归修改会话或记忆文件，也不会修改已有父目录权限；macOS 和 Linux 保持原有目录、文件 mode 行为。

普通长期使用可以不设置 `AGH_HOME`，默认是 `~/.agh`。每个规范化 AGH_HOME 只有一个后台；配置档和 dataDir 必须与运行实例一致。不同项目目录不是自动隔离的账号或后台。Unix socket 路径有限，实验 home 尽量短。默认 socket 路径过长时，后台会选择经过身份与权限校验的短临时目录；显式指定的 socket 路径过长时仍会拒绝启动。

## 数据格式与升级

**桌面版 0.1.0 → 0.1.1**（包括预览版和正式安装包）：等待任务结束，按上文步骤退出应用并停止旧后台，备份数据，再手动安装一次 0.1.1。两个版本使用相同的 home 布局（1）和数据格式（2），正常升级保留原目录。安装后核对历史会话、账号及插件状态。macOS 与 Windows 的打包桌面端从 0.1.1 起支持自动检查和下载更新，Linux 和源码构建需手动更新。

**插件内核推出前的旧环境**请按[旧版升级指南](upgrade-from-previous.zh-CN.md)备份并另建运行目录。

home 布局闸门（`E_HOME_VERSION`）与 SQLite 数据目录闸门相互独立。不支持的 home 布局必须改用新的私有空 `AGH_HOME`；不要给旧目录补写标记。

home 布局受支持时，SQLite 会在打开存储前检查数据格式：

- `E_DATA_DIR_STALE`：旧版或未标记格式、已退役的表，或只有插件表而没有账本。停止 AGH，备份错误指出的数据目录，只删除其中的 `sessions.db`、`sessions.db-wal`、`sessions.db-shm` 和 `tables/`。保留 `profiles/`，包括保存模型和账号配置的 `<AGH_HOME>/profiles/`。重置会丢失会话、日程、工作区绑定和插件设置；自行安装的插件需要重新安装。
- `E_DATA_DIR_NEWER`：目录由较新的 AGH 写入。升级到支持该格式的 AGH；不要重置目录或调低版本标记。

两种拒绝都不改动已保存的数据。打开写连接前先只读检查版本，保留主库和待写回的日志，不转换、不自动重置；SQLite 在读取期间可能维护可重建的临时共享内存缓存。默认账本为 `<AGH_HOME>/data/sessions.db`；配置 dataDir 覆盖后目标不同，应以错误中的精确路径为准。旧会话 pin 或信任元数据也不能使不兼容数据库继续使用。

## 重建与版本切换

不要覆盖正在运行的分发目录，尤其是 Windows 原生 DLL 被占用时。可以先在新的输出目录构建：

从源码仓库根目录执行。`--output-dir` 必须是绝对路径；pnpm 的 `--filter` 会改变脚本工作目录，不能传仓库相对路径。POSIX shell（每次创建新的输出位置）：

```sh
AGH_BUILD_ROOT="$(mktemp -d /tmp/agh-build.XXXXXX)"
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local --output-dir "$AGH_BUILD_ROOT/runtime"
node "$AGH_BUILD_ROOT/runtime/agnes.mjs" --help
```

PowerShell（同样从源码仓库根执行）：

```powershell
$aghBuildRoot = Join-Path ([IO.Path]::GetTempPath()) ('agh-build-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $aghBuildRoot | Out-Null
$aghBuildOutput = Join-Path $aghBuildRoot 'runtime'
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local --output-dir $aghBuildOutput
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
node (Join-Path $aghBuildOutput 'agnes.mjs') --help
```

上述 POSIX 构建流程已有按版本保存的运行证据；PowerShell 示例仅核对了参数与路径构造。环境与结果见[验证记录](../maintainers/verification.zh-CN.md)。

在原实例结束任务后，用原分发的入口显式 `daemon stop`，结束旧 Web 服务，再启动新分发。构建锁、失败暂存目录和 owner 记录属于恢复证据，不能用删除它们来掩盖构建或后台问题。源码构建需要手动更新。AGH 不会注册登录自启动。

实现依据：[工具链](../../package.json)、[本地构建](../../packages/cli/tools/build-local.ts)、[npx 包](../../tools/release/pack-npx.ts)、[Windows headers](../../.github/scripts/prepare-windows-native.ps1)。
