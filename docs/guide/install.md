# Installation and source builds

English | [简体中文](install.zh-CN.md)

<a id="安装与源码构建"></a>

[Documentation](../README.md) · Next: [Model configuration and first run](quickstart.md)

Already using AGH? Check [upgrade and data format guidance](install.md#data-format-and-upgrade) first. An isolated trial home is for a fresh setup.

A source build produces a local runtime directory containing the CLI, background services, and Web workbench. Prepare your environment, build the runtime, then follow the [quickstart](quickstart.md). For a preview of the expected results, see the [demo guide](demos.md).

Source builds remain the way to install from this repository. A release-candidate npm package is described below. It is not published to the registry yet.

<a id="npx"></a>

## One-line start (after the first npm release)

| Choice | Value |
| --- | --- |
| Public package | `@agnes/harness` |
| Command | `agh` |
| Version scheme | Semantic Versioning (current candidate is `0.1.1`) |
| Node.js | `>=24.10` |
| Platforms | macOS arm64 and x64, Linux arm64 and x64, Windows x64 |

`agh web` and `agh start` start the daemon, worker, and Web workbench. **After the first npm release only:** the following registry command is unavailable today. A clean machine will then be able to run:

```sh
npx @agnes/harness web
```

Do not run that command against the registry until the package is published. A packed tarball contains the native prebuild for the platform that built it (`dist/prebuilds/<platform>-<arch>/`), plus the bundled daemon, worker, Web assets, bundled plugins, LICENSE, and NOTICE. It has no workspace dependencies. Build the candidate from a source checkout with:

```sh
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli pack:npx
```

The command prints the directory to pass to `npm pack`. The workspace package name stays `@agnes/cli`.

<a id="获取源码"></a>

## Get the source

The public repository is [AgnesAI-Labs/agnes-harness](https://github.com/AgnesAI-Labs/agnes-harness). Copy its clone URL from the Code menu, or run:

```sh
git clone https://github.com/AgnesAI-Labs/agnes-harness.git
cd agnes-harness
```

If you already have a checkout, enter that directory. Run the following commands from the directory containing the root `package.json`.

<a id="环境"></a>

## Requirements

| Component | Requirement |
| --- | --- |
| Node.js | `>=24.10`; see [verification](../maintainers/verification.md) for recorded environments |
| pnpm | `10.34.5`, pinned by the root `packageManager`; it can be invoked through Corepack |
| macOS | Xcode Command Line Tools to build native helpers; command sandboxing uses Seatbelt |
| Linux | Command tools require bubblewrap and usable user namespaces; the presence of a bwrap binary alone is insufficient |
| Windows | Headers/import library matching Node, Visual Studio C++ Build Tools, and the Windows SDK; see the platform limits below |

Start with these commands at the repository root:

```sh
mise trust
mise install
mise exec -- node tools/toolchain/run.mjs
mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local
mise exec -- node agnes.mjs --help
```

Install mise and use the repository-local configuration above. The exact development Node patch is owned by [`.node-version`](../../.node-version); `engines.node` is the supported user runtime range. The entry verifies Node, pinned pnpm and a child runtime before each build/check, without changing your global shell or existing daemon. There is no root `pnpm build` script. The CLI package's `build:local` creates the complete local distribution.

Output is written to `packages/cli/dist/local/`, including `agnes.mjs`, daemon, worker, Web, and platform resources. Move the entire directory when relocating a build. `@agnes/web build` builds only the Web package and cannot replace the full local distribution.

On Linux, install bubblewrap through your system package manager, for example `apt install bubblewrap` on Debian/Ubuntu. If user namespaces are disabled, the default sandbox refuses command tools; see [troubleshooting](troubleshooting.md).

<a id="linux-build"></a>

## Build and verify on Linux

Use the pinned Node runtime with its matching headers, a host C/C++ compiler, Python 3 and Git. Docker is optional for development builds. On Debian/Ubuntu:

```sh
sudo apt-get update
sudo apt-get install -y build-essential python3 git bubblewrap
mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile
mise exec -- node tools/toolchain/run.mjs --filter @agnes/host build:native
mise exec -- node tools/toolchain/run.mjs --filter @agnes/system-node build:native
# Native outputs are ready for source tests.
```

Plain `build:native` uses the host compiler and matching Node headers without Docker. The addon resolves EVP SHA-256 from the loading Node runtime; no system OpenSSL development package or separate libcrypto is needed (see [native runtime dependencies](../../third-party/native-system-dependencies.md)). Above-baseline development output produces a warning and remains usable on its own host.

For CI, release, SEA or eval distribution builds, install Docker and explicitly select the glibc 2.28 builder:

```sh
AGNES_NATIVE_BUILDER=glibc228 mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local
node packages/cli/dist/local/agnes.mjs doctor
# Use the same environment option with build:native, build:sea or release:pack.
```

The Docker sysroot builds addons and PTY helpers independently of the host libc. Distribution staging always rejects GLIBC imports above 2.28, including host-built objects, and names `AGNES_NATIVE_BUILDER=glibc228` in the refusal. CI selects this option explicitly. Linux distributions require glibc 2.28 or later. Rebuild helpers after changing Node or architecture; an npm dependency install does not replace a native build.

Linux L1 command isolation uses bubblewrap with a verified filesystem, process and network boundary. A version check or an available Landlock ABI does not prove that boundary: Landlock is currently diagnostic only, not an AGH command backend. Restricted user namespaces (including container seccomp or distribution security policies) may prevent bubblewrap from working. The default refuses commands when L1 is unavailable. Choosing **full-access** explicitly runs commands without OS confinement. Do not bypass locks or change system security policy merely to suppress a diagnostic.

Credentials use private owned directories (`0700`) and files (`0600`); a desktop secret-service is not required. Native Computer Use is unavailable on Linux. PTY and the Web workbench do not require a desktop.

For the local Web gate, provision the pinned browser and libraries once, then run the offline fixture suite:

```sh
mise exec -- node tools/toolchain/run.mjs exec playwright install --with-deps chromium
mise exec -- node tools/toolchain/run.mjs e2e:web
```

Provisioning uses the network; the gate uses cached Chromium, a fresh isolated home and local synthetic services. There is no pixel gate on any OS: macOS and Linux run the functional, accessibility and layout assertions, and screenshots are evidence only. See the [maintained gate](../../tools/e2e-web/README.md).

<a id="windows-构建"></a>

## Build on Windows

Install dependencies first. Start a PowerShell with `mise exec -- powershell -NoProfile`, then run the following in that same shell so header preparation and the build use the pinned Node:

```powershell
$ErrorActionPreference = 'Stop'
& .\.github\scripts\prepare-windows-native.ps1 -CacheRoot "$env:LOCALAPPDATA\node-gyp\Cache"
if ($LASTEXITCODE -ne 0) { throw 'Node headers unavailable' }
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
node .\packages\cli\dist\local\agnes.mjs --help
```

Preparing headers requires network access and a Node installation that includes npm. Rebuild native helpers after upgrading Node. Windows build support and some acceptance code exist, but the PowerShell examples here have not been executed on a Windows machine in the recorded documentation verification. Symbolic links, restricted tokens, network sandboxing, installation, upgrades, and signing require separate validation. Recorded local process verification was performed on macOS.

<a id="desktop"></a>

## Desktop app on Windows, macOS and Linux

Install the workspace dependencies and prepare the native build for your platform as described above. For the Linux desktop distribution, set `AGNES_NATIVE_BUILDER=glibc228` for the build command. Build and run from the repository root:

```sh
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local --distribution desktop
mise exec -- node tools/toolchain/run.mjs --filter @agnes/desktop start
```

For desktop UI development, rebuild the desktop distribution after changing Web or web-ui sources. `@agnes/desktop start` launches the existing `packages/cli/dist/local` output; it does not rebuild it. Building only `@agnes/web` updates `packages/web/dist/web`, which the desktop launcher does not read. After rebuilding UI assets, reload the open workbench window (⌘R on macOS, Ctrl+R on Windows/Linux) to load the new resources.

The desktop app opens the existing Web workbench in its own window. After first-time setup, a fresh launch opens the new-conversation composer with its workspace picker. The development launcher uses the ignored `.agnes-scratch/desktop-user-data/` directory in this checkout. Packaged apps use the platform's `Agnes Harness` application data directory. Set `AGH_DESKTOP_USER_DATA` to an absolute private directory to use another location. For either launch method, use a filesystem that supports atomic rename within that directory.

If the local workbench takes longer to start, Desktop can show a small startup window and dismisses it as soon as the workbench opens. Closing the startup window cancels this launch. Startup errors appear in a separate dialog.

The local workbench defaults to `http://127.0.0.1:4182/`. If that port is occupied on first launch, set `AGH_DESKTOP_PORT` to a free port between 1024 and 65535 that Chromium allows. The app remembers the port after the workbench window loads successfully and uses it when the variable is unset. Web preferences and saved cloud connections are scoped to the port where they were created. Use the original port to access them.

Quitting the app stops its Web listener and leaves the daemon available for background tasks. Before changing ports, moving the bundle or upgrading its runtime, finish any running tasks and stop the desktop daemon. In a POSIX shell, run:

```sh
AGH_HOME="HOME_DIR" agh daemon stop --workspace "WORKSPACE_DIR" --profile local-dev
```

In Windows PowerShell, run:

```powershell
$env:AGH_HOME = 'HOME_DIR'
agh daemon stop --workspace 'WORKSPACE_DIR' --profile local-dev
```

Use the desktop app data's `harness` directory for `HOME_DIR` and its `workspace` directory for `WORKSPACE_DIR`.

Electron requires macOS 13 or Windows 10 and later. Linux also needs the system graphics libraries used by Chromium, including GTK and NSS/NSPR, and distribution support for its sandbox. Ubuntu 24.04 and later may require an [AppArmor profile](https://documentation.ubuntu.com/release-notes/24.04/#unprivileged-user-namespace-restrictions) for the application executable.

To package for the current OS and CPU architecture, run the following with the same official pinned Node distribution used for the native build:

```sh
mise exec -- node tools/toolchain/run.mjs --filter @agnes/desktop package
```

Open the `.app` on macOS or run the `Agnes Harness.exe` (Windows) or `Agnes Harness` (Linux) executable inside the platform folder in `packages/desktop/dist/bundles/`. Keep the bundle together. It includes the matching Node runtime and the local CLI, daemon, worker and Web assets. The package command produces a standalone bundle for local use. Publisher signing, notarization and installer distribution are separate release steps.

On macOS arm64/x64 and Windows x64, Desktop includes the [Computer Use plugin and native helper](../../packages/computer-use/README.md#desktop-packaging) by default. Keep the Windows desktop unlocked. On macOS, open **Plugins → Installed → Computer Use** and grant Accessibility and Screen Recording to **AGH Computer Use.app** in System Settings. Check the Desktop connection separately. If the identity check fails, rebuild Desktop and its helper from the same checkout. Select an application in a local conversation to review its access request. The plugin settings list both session and persistent grants.

To run the daemon stop command with the bundled CLI, enter the app's `Contents/Resources` folder on macOS or `resources` folder on Windows and Linux. Replace `agh` in the command above with `./node/node ./runtime/agnes.mjs` on macOS and Linux, or `.\node\node.exe .\runtime\agnes.mjs` in Windows PowerShell.

Packaged macOS and Windows desktop builds (`0.1.1` and later) check GitHub Releases for a signed `desktop-update.json` manifest (Ed25519), download matching installers in the background, and verify byte size and SHA-256 before offering **Install and restart** in the sidebar, **Settings → Advanced & diagnostics**, and native application menus:

- Before installing, the app checks the local daemon for active running or waiting tasks. If any task is active, installation is blocked until those tasks finish or are stopped; when idle, the app stops the local daemon cleanly without touching `<userData>/harness` or `<userData>/workspace`.
- On macOS, if the app runs from a read-only volume or App Translocation path, the updater opens the verified `.dmg` so you can drag `Agnes Harness.app` into `Applications`. While builds are unsigned without an Apple Developer ID certificate, macOS may reset privacy permissions (such as microphone access) after replacing the `.app` bundle.
- For `v0.1.0-desktop-preview.033863d38` and `v0.1.0-desktop.60c09e60b`, follow the [manual upgrade steps](install.md#data-format-and-upgrade).

<a id="独立试用目录"></a>

## Use an isolated trial directory

Use a separate absolute path for documentation experiments so you do not connect to an existing instance. In a POSIX shell:

```sh
export AGH_HOME="$(mktemp -d /tmp/agh-docs.XXXXXX)"
export AGH_HOME="$(cd "$AGH_HOME" && pwd -P)"
export AGNES_PROFILE=local-dev
node agnes.mjs daemon status
node agnes.mjs serve
```

In PowerShell:

```powershell
$env:AGH_HOME = Join-Path ([IO.Path]::GetTempPath()) ('agh-docs-' + [guid]::NewGuid().ToString('N'))
$env:AGNES_PROFILE = 'local-dev'
node .\packages\cli\dist\local\agnes.mjs serve
```

On Windows, let AGH create the new home so its directories, layout marker and initialization lock have private ACLs from creation. Startup checks existing initialization objects before business writes. Known older objects whose access is already private may have inheritance frozen without changing their grants or contents; broad permissions, links and unknown layouts are refused. Preserve a rejected home and choose a new unused path. The initializer does not recursively change session or memory files, or change existing parent-directory permissions. macOS and Linux retain their existing directory and file mode behavior.

For regular use, you may leave `AGH_HOME` unset; the default is `~/.agh`. A canonical AGH_HOME owns one daemon; profile and dataDir must match its running configuration. Different project directories do not automatically isolate accounts or background services. Keep experimental home paths short because Unix sockets have path limits. When the default socket path is too long, the daemon selects a short temporary directory after checking identity and permissions. An explicitly configured socket path that is too long is still rejected.

<a id="重建与版本切换"></a>

## Data format and upgrade

**Desktop 0.1.0 → 0.1.1** (preview and regular installers). Let tasks finish, quit the app and stop the old daemon as described above. Back up your data and install 0.1.1 manually once. Both versions use home layout 1 and data format 2. Keep the existing directory and check sessions, accounts and plugins after installation. Packaged macOS and Windows builds can check for and download updates from 0.1.1 onward. Update Linux and source builds manually.

**Installations predating the plugin kernel** need a separate home. Follow the [upgrade guide](upgrade-from-previous.md) to back up and start fresh.

The home-layout gate (`E_HOME_VERSION`) and SQLite data-directory gate are separate. An unsupported home layout requires a new empty private `AGH_HOME`; do not add a marker to an old folder.

For a supported home layout, SQLite checks the data format before opening storage:

- `E_DATA_DIR_STALE`: an older or unversioned format, retired tables, or package tables without their ledger. Stop AGH and back up the data directory named in the error. Delete only its `sessions.db`, `sessions.db-wal`, `sessions.db-shm` and `tables/`. Keep `profiles/`, including `<AGH_HOME>/profiles/` with model/account configuration. This reset loses sessions, schedules, workspace bindings and plugin settings; reinstall plugins you installed yourself.
- `E_DATA_DIR_NEWER`: a newer AGH wrote the directory. Upgrade AGH to a build that supports it; do not reset or downgrade its version stamp.

Both refusals leave saved data unchanged. A read-only version check runs before opening a writer, preserving the database and any pending write-ahead log without converting or resetting them. SQLite may maintain its disposable shared-memory cache during this read. The default ledger is `<AGH_HOME>/data/sessions.db`; a configured data-directory override changes the target, so use the exact paths in the error. Old session pins or trust metadata do not make an incompatible database reusable.

## Rebuild or switch versions

Do not overwrite a running distribution, particularly while Windows has a native DLL open. Build to a new output directory first.

Run from the source repository root. `--output-dir` must be absolute: pnpm's `--filter` changes the script's working directory, so a repository-relative path is invalid. In a POSIX shell, create a fresh output location each time:

```sh
AGH_BUILD_ROOT="$(mktemp -d /tmp/agh-build.XXXXXX)"
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local --output-dir "$AGH_BUILD_ROOT/runtime"
node "$AGH_BUILD_ROOT/runtime/agnes.mjs" --help
```

In PowerShell, also from the source repository root:

```powershell
$aghBuildRoot = Join-Path ([IO.Path]::GetTempPath()) ('agh-build-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $aghBuildRoot | Out-Null
$aghBuildOutput = Join-Path $aghBuildRoot 'runtime'
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local --output-dir $aghBuildOutput
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
node (Join-Path $aghBuildOutput 'agnes.mjs') --help
```

The POSIX build flow has versioned runtime evidence. The PowerShell example has only had its arguments and path construction reviewed. See [verification](../maintainers/verification.md) for environments and results.

After tasks finish in the old instance, run `daemon stop` through the old distribution, stop its Web service, and then launch the new distribution. Build locks, failed staging directories, and owner records are recovery evidence; deleting them is not a fix for build or daemon errors. Source builds require manual updates. AGH does not register itself to start at login.

Implementation: [toolchain](../../package.json), [local build](../../packages/cli/tools/build-local.ts), [npx package](../../tools/release/pack-npx.ts), [Windows headers](../../.github/scripts/prepare-windows-native.ps1).
