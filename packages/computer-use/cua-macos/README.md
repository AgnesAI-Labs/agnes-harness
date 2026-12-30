# 在 macOS 上使用新版 Computer Use

安装 [Desktop 应用](../README.md#desktop-packaging) 后，首次启动会安装并启用内置插件及 `~/Library/Application Support/Agnes Harness/Computer Use/<SHA-256>/AGH Computer Use.app`。目录名是随包可执行文件的 SHA-256。升级时先验证新版本的签名和文件内容，完成自检后再登记。旧目录保留，不能绕过版本检查启动旧版。在插件页为该应用开启辅助功能与屏幕录制，再回到 AGH 检查连接。用户安装无需 Xcode 或 Python。

以下说明适用于仓库的本机开发构建。你可以在终端配对一个正在运行的应用，检查窗口和支持的控件，并在 Mac 上逐次确认写入。也可以在 AGH 的交互式对话中使用新版工具。终端配对只提供本机选定应用的结构化信息。Desktop 的应用授权包含单窗截图，仅供视觉模型临时使用。

## 验证桌面动画

同一轮内，宿主在后续操作开始时和每 100 毫秒尝试续期。Helper 在 650 毫秒内未收到续期时清除旧反馈。验证时让 Agent 在同一窗口依次操作多个控件，检查模型思考期间描边和已出现的虚拟指针是否持续显示。描边和指针分别有 60 秒和 30 秒的空闲上限，回合结束时应淡出。

在已解锁的 Mac 上从仓库根目录执行以下命令。测试只创建临时窗口，无需覆盖已安装的 Helper。

```sh
AGH_CUA_POINTER_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/computer-use/native/animator/macos
mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter 'FrameTests|PointerTests|AXHoverTests'
```

第一条命令检查窗口刷新、连续点击和拖拽时的指针像素与边框，以及结束后的清理。第二条命令检查坐标、授权与操作生命周期。给第二条命令也加上 `AGH_CUA_POINTER_LAB=1` 可以运行 AppKit 和 WebKit 本机输入测试，期间请保持鼠标静止。

虚拟指针仅显示在有已授权指针操作的窗口上。纯观察可以只显示边框，系统输入移动使用真实鼠标。窗口截图不包含虚拟指针。

## 构建与安装

**开发和升级 Helper 时固定使用同一张代码签名证书。** 先按[开发签名说明](../README.md#use-a-fixed-signing-identity-for-macos-development)配置 `AGH_CU_DEBUG_IDENTITY`，使用独立钥匙串时设置 `AGH_CU_DEBUG_KEYCHAIN`。构建内容有变化时递增 `AGH_CU_DEBUG_SEQUENCE`。缺少签名身份会触发临时签名，重建后可能要重新授予辅助功能和屏幕录制权限。找不到原证书时停止覆盖共享 Helper。

在已解锁的 Mac 上安装 Xcode、仓库指定的 Node 和 pnpm。用登录用户从仓库根目录运行，不要使用 sudo。使用 mise 的环境可以在构建命令前加上 `mise exec --`。

```sh
node tools/toolchain/run.mjs install --frozen-lockfile
: "${AGH_CU_DEBUG_IDENTITY:?请配置固定开发签名}" &&
  : "${AGH_CU_DEBUG_SEQUENCE:?请配置下一构建序号}" &&
  node tools/toolchain/run.mjs --filter @agnes/cli build:mac-cua &&
  node tools/toolchain/run.mjs --filter @agnes/cua-macos verify --configuration debug &&
  ./packages/cli/bin/agh computer-use install
./packages/cli/bin/agh computer-use status
```

- 只需构建一次。此构建把本机架构的调试应用、签名和验证材料打入工作树的 CLI。默认调试构建使用临时签名。需要跨版本保留授权时，按[签名说明](scripts/RELEASE.md)固定开发证书，每次更新递增构建序号。调试应用未做 Developer ID 签名和公证，请勿分发。
- 安装目标是登录用户的 `~/Library/Application Support/Agnes Harness/Computer Use/AGH Computer Use Dev.app`。发布文件时需要 Xcode 或命令行工具自带的 Python 3。安装和每次启动均核对签名和文件内容。同一版本可重复安装，只有通过来源、登记和版本校验的同签名升级才可替换已有副本。
- 请使用这份工作树的 `./packages/cli/bin/agh`。本机专用构建的 `computer-use` 和 `doctor computer-use` 直接使用新版。也可以显式写 `computer-use native status`。它不沿用旧版授权，失败后不会调用旧驱动。全局命令、其他构建及既有 profile 不受影响。
- `install`、`status`、`demo` 和 `doctor computer-use` 支持 `--json`。安装成功后仍需查看 `ready`。状态检查在未就绪时返回非零退出码。

## 首次授权

```sh
./packages/cli/bin/agh computer-use permissions
```

默认打开第一项尚未授予的权限设置。也可以双击已安装的应用，或运行 `./packages/cli/bin/agh computer-use permissions screenRecording` 单独配置屏幕录制。若系统列表已有当前应用，直接打开开关。否则将浮卡中的应用行拖入列表。点问号可查看手动添加、Finder 定位和系统提示等备用方式。关闭系统设置窗口可取消，不会撤销已有权限。

| 权限 | 用途 |
| --- | --- |
| 辅助功能 | 必需。读取窗口和控件，执行确认过的操作。 |
| 屏幕录制 | 必需。允许获取窗口画面，不启用音频采集。 |

后台 AX 路径无需“输入监控”权限。前台定向按键、粘贴和指针事件还要求系统允许投递和监听事件，任一预检失败即关闭相应能力。Helper 比较系统活动计数，并在派发前检查真实指针命中和按压状态。Desktop 按步骤审批期间，Helper 只监听鼠标左键按下，用经认证的 Desktop 进程和事件时间核对一次点击。不读取按键内容，不保存鼠标轨迹。拖入应用只完成添加，请以检测结果为准。若系统要求退出重开，关闭引导并重新运行 `status`。引导由 macOS 独立启动。状态页列出配套应用自己的权限，配对前还会检查执行进程能否使用辅助功能和屏幕录制。若两项已允许但执行组件不可用，请确认 Mac 已解锁、Desktop、CLI 和组件来自同一构建，再点“重新检查”。不要给 Electron 或终端额外授权。若设备受管理，请联系管理员。

同一登录用户的 Desktop 执行连接共享签名 Helper 进程。每条连接有独立的通道、租约和取消范围。操作串行执行，调度前复核目标与授权。一个连接退出不影响其他正常连接，最后一个连接关闭时结束服务。系统权限探测和终端诊断仍独立运行。

插件页显示最近一次短连接的检查结果。已连接时，前台详情页每 15 秒复核一次。结果 30 秒后过期，超时或过期时不沿用旧的权限标记和执行状态。切回 Desktop、重新检查或重新连接会建立新连接，操作不会自动重放。CLI 的 `status --json` 分别返回 `connection`、`permissions` 和 `ready`。只有 `verified` 表示本次握手成功，`timeout`、`version` 和 `unavailable` 分别表示超时、版本不一致和无法建立或验证连接。握手失败时两项权限均为 `null`（未确认），`ready` 为 `false`。此时先重新连接，无需重复授权。

应用启动后，若读取窗口列表时辅助功能接口返回暂时无法完成，`getApp` 在同一进程上最多补读两次。每次复核进程身份、会话和权限。缺失数据不会当成空窗口列表，也不会重新发送启动指令。

`listWindows` 和布局操作后的窗口列表核验也只对辅助功能接口的临时忙碌状态补读，最多两次。不会重新发送移动、最小化、恢复或关闭命令。关闭后若原窗口编号仍在系统列表中，按结果未知处理。

窗口元数据可用于列窗和只读截图；坐标输入仍需该窗口已交付的截图，并经校验后的窗口定向事件派发。离屏表面只有在未参与排序、空间列表明确为空且显示器空间有效时才可排除。仍属于某个空间或状态不明的窗口继续阻止重开。遇到 `WINDOW_NOT_EXPOSED` 可重新观察窗口清单。

### 系统设置中已开启，但仍显示“申请权限”

先按 macOS 提示退出并重新打开应用，在电脑控制详情页展开“系统设置中已开启？”并点击“重新检测权限”。如果引导仍在运行，页面会自动检测。

调试构建更新后，旧授权可能仍绑定之前的临时签名。若重新检测仍未生效，在“系统设置 → 隐私与安全性”中打开未生效的权限列表，选中旧的 AGH Computer Use 并点减号移除。点加号，按 ⇧⌘G 输入 `~/Library/Application Support/Agnes Harness/Computer Use/AGH Computer Use Dev.app`，添加当前版本并开启开关。只处理未生效的项目。Desktop 和 CLI 共用该授权，可运行 `./packages/cli/bin/agh computer-use status` 复核。

## 本机应用管理（仅开发版）

从本机交互终端执行。`app find` 仅按完整名称或 Bundle ID 查询单个应用的摘要，不弹配对框、不取得输入执行权。完整列表和控制命令仍须核对配对码并在 Mac 上确认一次。先按上文完成安装和权限检查。仅选择获准操作的测试应用。名称可含空格，使用引号包裹。

```sh
./packages/cli/bin/agh computer-use app list --json
./packages/cli/bin/agh computer-use app find "Example Editor"
./packages/cli/bin/agh computer-use app open org.example.Editor
./packages/cli/bin/agh computer-use app activate org.example.Editor
./packages/cli/bin/agh computer-use app hide org.example.Editor
./packages/cli/bin/agh computer-use app restore org.example.Editor
./packages/cli/bin/agh computer-use app quit org.example.Editor
```

- 将示例名称或 Bundle ID 替换为目标。按本地化名称、原名称或 Bundle ID 忽略大小写精确匹配。列表只含当前用户的普通应用。未运行的应用沿用已签名目录范围（系统、公共和用户应用目录及其 Utilities 子目录）。查不到或不在可信目录内返回 `APP_NOT_FOUND`。多项匹配返回 `AMBIGUOUS`。弱身份仅供查询。
- `open` 返回运行实例或在后台启动。比较 `started` 和 `app.instance` 核对复用。需要另开时使用 `app new <Bundle ID>`，必须单独确认。单例应用未创建独立进程返回 `UNSUPPORTED`。操作后若有多个同名实例，先在本机手动消除歧义。
- `activate` 核对实际前台进程，`restore` 只取消隐藏，不恢复最小化窗口。`quit` 只请求正常退出。若仍在等待保存或无法确认退出，返回 `UNKNOWN_OUTCOME`。请手动检查，不要自动重试。可用菜单栏“停止控制”、Ctrl+C 或 `agh computer-use stop-all` 停止，已送达的操作可能生效。
- 成功时 stdout 输出 JSON，`--json` 使用单行且允许重定向 stdout。配对码和错误走 stderr。stdin 和 stderr 须为交互终端，无终端时立即返回 `TTY_REQUIRED`。退出码为成功 0、拒绝或未确认 1、用法错误 2、取消 130。该入口不授予模型新权限。

## 自检与配对

先关闭引导，运行自检。它会创建两个临时窗口，在第一个窗口填入文字并切换复选框，检查第二个窗口有草稿，然后退出。自检期间请暂缓键鼠输入。

```sh
./packages/cli/bin/agh computer-use demo
./packages/cli/bin/agh computer-use start
```

在本机交互终端运行 start。请提前准备一个不含敏感信息、支持辅助功能的测试应用和空白文档。核对弹窗中的启动进程和终端配对码，选择该应用并允许本次连接。窗口标题和控件标签来自应用，终端可能保留滚动记录，请勿输入密码或敏感文字。

| 终端指令 | 操作 |
| --- | --- |
| `windows`、`use 1` | 列出窗口，选择编号 1。 |
| `inspect` | 重新读取所选窗口。以本次列出的控件编号为准。 |
| `fill 1 你好` | 填入编号 1 的空白多行文本框。已有文字时拒绝覆盖。 |
| `end 1`、`type 1 世界` | 移至文末，再在已核实的光标处插入。每次操作后请核对新编号。 |
| `select 1` | 选中该文本框内的文字。有选区时禁止直接替换。 |
| `press 2` | 切换编号 2 的复选框。 |
| `help`、`stop` | 显示帮助或结束本次配对。 |

每次写入都要在 Mac 弹窗单独确认，确认窗口约 7 秒后关闭。文本单行最多 512 个 UTF-8 字节。只支持可验证的 AXTextArea 和 AXCheckBox，应用也可能拒绝后台操作。支持菜单栏“停止控制”和终端 Ctrl+C。若操作超时、窗口变化或结果不确定，请先手动核对目标，再重新观察或配对。程序不会自动重试写入。

## 停止全部电脑操作

菜单栏的“停止控制”、终端配对中的 `stop` 和 Ctrl+C 只结束当前连接。要停止**当前登录桌面**上所有采用此版本协议的 Host、CLI 和 Desktop 操作，在另一个本机终端运行以下命令。无需打开页面、等待普通操作结束或向模型发送消息。

```sh
./packages/cli/bin/agh computer-use stop-all --json
```

使用已登记、与配套应用匹配的本机构建。若 Host 或 CLI 不可用，也可以直接运行已核实的配套应用中的 `"AGH Computer Use Dev.app/Contents/MacOS/AGH Computer Use" --stop-all`。此原生入口仅输出 JSON，请检查回执字段。不要从不可信路径运行同名程序。

- `stopped: true` 表示桌面控制代次已提高。旧配对、旧租约和队列不能继续派发。已经交给系统的操作可能仍生效，`inFlight` 与 `outcome` 保守返回 `unknown`，请核对现场，不要重放。
- 只有取到执行锁且没有未确认按下记录时才返回 `cleanup: "clear"`。锁仍被占用或无法确认释放时返回 `cleanup: "unknown"` 和 `isolated: true`，CLI 退出码为 1。检查按键和原进程。持锁期间无法重新配对，按下标记残留时同一登录桌面继续拒绝写入。不要删除锁文件或通过重启 Host 强行恢复。
- 未收到有效回执或遇到 `STOP_UNCONFIRMED` 时，不要假定已经停止或抬键。普通断开也不证明释放。
- 急停不会授予权限。为防其他 Host 的旧许可自动恢复，本次登录余下时间内每次 Desktop 配对均需明确授权。重新配对后先观察目标。
- 请配套更新 Host、CLI 与 Helper。新版本在登录用户临时目录按登录会话维护一个控制文件，每次急停追加一个字节。配对前固定文件身份和长度，在派发前再次比较。旧版 Helper 不识别此信号，升级或回退前请先停止所有旧连接并核对释放。不同登录会话之间不互相停止。

## 编辑占用与接管

Desktop 的共享服务持有当前登录会话的执行锁。等待应用授权时不占用操作执行槽。任务取消或连接断开后会清理所属输入与窗口反馈。没有清理证明时停止后续写入，先核对实际结果。

Desktop 发起 `handoff` 后，Host 先保存等待记录，关闭原执行租约，等待 Helper 退出。此时其他连接可以取得登录锁。在当前本机会话的运行中工具卡上选择暂停、继续检查、重新检查、延长或取消。等待时卡片不持有执行权限。默认等待 30 分钟，每次延长 30 分钟。原调用结束、会话失效或取消时，旧提示失效。请勿将密码、验证码或二维码发到对话中。

重查沿用原 Desktop 已认证连接。在确认返回、建立新租约和每次读取返回时，Host 核对原会话是否仍可见、插件是否启用、权限是否有效，以及急停实例和代次是否保持不变。切换会话后再切回也不能恢复旧交还。迟到的回复只触发清理。原协议 3 的普通调用保持兼容，无法响应交还核验的旧 Desktop 不能继续重查。

继续检查需要回到原 Desktop 会话确认。Host 重新发现原应用，用新的引用和租约验证相同身份的运行实例及其窗口。整个检查不启动应用、不读取控件值、不截图、不提交操作。目标不唯一或已失效时停止。

- `paused / reselect` 表示目标未确定。两次列窗都须有 Helper 对当前快照的完整枚举证据。窗口被过滤、旧 Helper 缺证、多窗、目标变化或旧引用重现时需重新选择。聚焦和标题不能消除歧义。
- `paused / manual` 表示在本次新授权内，两份不同的完整快照均指向当前空间同一可见单窗，且关闭代次与租约一致、清理完成、无在途动作。`target: rebound` 只记录此次窗口核对结果。租约已释放，页面、登录、账号、会话和联系人类型仍为 `unknown`，`canSend` 为 `false`。请自行核对实际效果并人工完成。
- 其他无法核实的情况返回 `unverified` 或停止。清理不确定时不会报告重绑成功。旧消息不能再次发起电脑操作，重启后仍然如此。若实际结果不明，请勿重复发送。

完整性证据 `privateWindowSnapshot` 仅随已认证的列窗响应交给 Host，不进入模型数据。更新时请配套替换 Host 与 Helper，旧 Host 会拒绝未知私有字段。

打包的本机 Desktop 通过 `macNativeAction` 第四参数 `session` 使用原配对连接。只有当前会话正在运行的工具节点挂载交还卡。隔离预加载脚本持有按钮，页面只接收显示信息。每个版本只能答复一次，切换会话、进入历史、撤权、超时和调用结束均使旧控件失效。卡片不能代答后续应用确认。普通网页和历史查看器没有这个控制入口。未指定查看器的独立本机调用仍使用原生提示窗。

macOS 的普通 AX 属性读取、动作和属性写入每次最多等待 3000 毫秒。请求剩余时间或局部读取预算更短时，采用较短的上限。写入失败时，Helper 在本机统一日志的 `ai.agnes.computer-use` 子系统、`input` 分类记录原始 `axCode`，不记录控件内容。快照上的 `invoke` 也会把未确认的 AX 返回码绑定到对应的私有失败回执。超时后不会自动重发操作。

共享 Helper 按实际动作判断输入冲突。普通后台启动、发现和读取不要求全桌面空闲。后台 AX 编辑允许鼠标悬停。用户在目标窗口输入或其他连接修改同窗后，旧引用和写入计划失效，必须重新观察。定向指针仍检查实际命中、遮挡、按钮状态和离开后的 500 毫秒静默期。

显示、恢复、取消隐藏和无窗重开需要键盘静默 500 毫秒，最多等 2 秒。激活、切换键盘焦点需要静默 1 秒，最多等 4 秒。等待时让出执行槽，回队沿用原期限，复核授权、目标与焦点。释放操作优先清理原连接持有的输入，释放未确认时拒绝继续写入。

普通重连和短暂忙碌保留仍有效的许可。仅可信控制状态要求恢复时，Desktop 才会显示“继续控制”审批卡。签名仍绑定 `agh-resume-v1|`。恢复后重新取得窗口和控件引用。停止、撤权和取消继续生效，已派发但无法确认时只核对结果，禁止重放。

## 无模型回归测试

从仓库根目录运行。先按[签名说明](scripts/RELEASE.md)配置调试签名，确认辅助功能与屏幕录制有效。首次运行或修改 Swift 后构建并打包。复用已打包的调试应用时跳过前两条命令。

```sh
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cua-macos build:native --configuration debug
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cua-macos stage --configuration debug
AGH_CUA_MACOS_ACTIONS=1 mise exec -- node tools/toolchain/run.mjs --filter @agnes/cua-macos test:document
AGH_CUA_MACOS_ACTIONS=1 mise exec -- node tools/toolchain/run.mjs --filter @agnes/cua-macos test:actions
```

两个测试入口先验证包，使用临时目录和独立的 AppKit 样例，不替换已安装的应用，不启动模型，也不写入真实备忘录。测试期间保持桌面解锁、停留在当前空间，暂缓键鼠输入。不要并发运行两套窗口测试。

- `test:document` 通过本机运行时和签名 Helper 只按一次新建按钮。核对新增窗口、重新观察、确认唯一的新空白编辑器，再写入随机标记。Helper 逐字读回后才返回成功。测试还会检查另一窗口仍有原草稿。
- `test:actions` 包含上述专项。通用矩阵通过内存中的模拟 Helper 覆盖全部 24 个动作的文本和视觉请求、审核、传输、撤权和重复许可拒绝。macOS 模型接口公开 24 个动作，执行条件由配对、审批和当前能力决定。下表区分真机样例和其他验证路径。

| 动作 | 验证范围 |
| --- | --- |
| `capabilities`、`listApps`、`findApps`、`getApp`、`listWindows` | 签名 Helper 的能力查询、查找、绑定已运行的样例和枚举窗口 |
| `getState`、`wait`、`listActions`、`getActionSchema` | AX、截图、控件标注、树变化、超时、取消、动作与参数查询 |
| `invoke`、`performAction`、`click`、`setValue`、`selectText`、`typeText`、`key`、`scroll` | 在真实 AppKit 控件上执行，核对原生回执。样例的新建快捷键通过菜单解析，滚动通过 AX 滚动条验证 |
| `show`、`activate` | 样例通道应拒绝。Swift 单测另测恢复、激活、提升和歧义分支。实际切换窗口需 Desktop 授权通道 |
| `handoff` | Host 接管并进入等待用户状态，不向 Helper 发送写指令 |
| `paste` | 仅 Desktop 每次单独批准后支持，调试样例拒绝。隔离剪贴板与编辑区验证见下文 |
| `mouseMove`、`drag` | Desktop 仅对满足前台、单窗和命中条件的目标开放。内置样例不提供此路线 |
| `launchApp` | 仅限签名可核实的唯一安装和独立单次审批，样例拒绝执行 |

Desktop 窗口验收从 `listWindows` 返回的 `target` 开始。计划的 `effects` 限定获准动作，实际变化以 Helper 核验后的 `receipt.window` 为准。该字段的 `target` 标识原窗口，无窗重开时标识原实例。恢复后的接收窗由 `receiverFocused` 单列。

- `onCurrentSpace: false` 表示窗口在其他桌面。后台操作无需先调用 `show` 或 `activate`。即使 `getState` 的元素树为空，视觉模式也可以用同一窗口的新截图核对控件，按图中坐标定向点击。核对目标窗口内的输入焦点后，使用应用级 `typeText` 或 `pressKey` 并重新观察结果。按键投递给应用当前的焦点，无法确认接收方时停止。不要自动转为系统输入。后台点击使用当前会话的事件源，事件仍然只投递给已核对的目标进程和窗口。左键点击先移动到目标点，等待 15 毫秒后再按下。
- 如果 `show` 核实窗口已在其桌面显示，界面显示“已满足”，不切换桌面或发送恢复指令。
- 对后台应用已最小化的窗口，辅助功能和窗口服务确认同一窗口后，`show` 可以在其所在桌面恢复一次。验证时检查前台应用、当前桌面和原窗口的显示状态。无法安全恢复时返回 `BACKGROUND_RESTORE_UNAVAILABLE`，先刷新列表并核对原窗口。如果仍能核实目标，可以在原授权内继续定向操作。
- `getApp` 仍请求后台启动。仅在策略允许且用户明确批准本次前台影响时，允许经核验的新进程自行前置。该审批不能用于另开实例。
- `show` 默认使用 L3。指定窗口的恢复不会改为重开。仅在空窗口重开的 L2 审批明确包含前台影响时，才接受同一目标进程自行前置并返回 `foregroundChanged: true`。后台应用经核实无窗口时，仅传应用句柄可申请单次重开，可能创建新内容。首次使用时 macOS 可能另行请求对该应用的自动化权限。拒绝或失去目标时停止。操作后重新列窗获取新引用。
- `activate` 使用 L2。Helper 在原租约中重新列窗，多窗时核对焦点、窗口成员和模态状态。激活不创建窗口，也不代表输入框已聚焦。
- `focusChanged` 比较操作前后的前台应用，同一目标应用内提升窗口时比较 AX 焦点窗口。不会读取其他应用的 AX 内容。`onCurrentSpace` 表示已核实目标位于当前空间。证据不足时相应字段为 `unknown`。
- 恢复或激活后，读取之前公开的窗口编号时，宿主可重新列窗核对同一编号。未找到原窗口时返回 `STALE_TARGET`，不会按标题或位置选择替代窗口。输入前重新获取控件或截图。未确认时只读核验，不重发。测试人工最小化时先用当前窗口请求 `handoff(user_action)`，继续核查后以新请求重新列窗。

部分 AppKit 窗口在最小化期间会显示为 `AXDialog`。仅当同一连接已验证该标准窗口，进程、窗口对象、标题、边界均未变，且明确为非模态、无附属表单时，才允许按最小化窗口处理。首次发现即为对话框时，请手动恢复后再列出窗口。恢复动画期间仅重读状态，不重复发送恢复指令。

无需模型即可单独验证原生窗口恢复。请在空闲的 macOS 图形会话运行，测试进程需要辅助功能和屏幕录制权限。测试编译并启动一个临时 AppKit 子进程，核对已满足时零派发、自动最小化、一次恢复和旧引用失效，再验证同名双窗和附属表单的拒绝路径。此项不经过 Desktop 的授权卡或签名 IPC，默认跳过。

```sh
AGH_CUA_WINDOW_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter WindowDiscoveryTests.testAppKitWindowRestoresOnceAfterMinimization
```

跨桌面输入测试需要主屏有两个普通桌面，且测试进程具有辅助功能与屏幕录制权限。测试将一个临时窗口放到另一个桌面，让另一个临时应用处于前台。通过原生截图、点击、中文输入和退格操作验证输入焦点、相邻字段、前台应用和当前桌面。仅在空闲的图形会话中运行。

```sh
AGH_CUA_WINDOW_LAB=1 AGH_CUA_SPACE_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter WindowDiscoveryTests.testDirectedInputOnAnotherSpace
```

双窗编辑专项在临时 AppKit 进程中创建两个窗口，每个窗口有同名的标题和正文控件。测试覆盖错窗、焦点变更、填入空框、重新观察后定位光标并插入、用户改字和另一窗草稿保护。它直接调用原生观察、准备和执行路径，不经过模型、Desktop 授权卡或签名 IPC。请仅在测试进程已有辅助功能与屏幕录制权限的空闲图形会话中运行。权限不足时跳过。

```sh
AGH_CUA_EDIT_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter EditLabTests
```

仅检查通用协议时无需 GUI 或调试包。

```sh
mise exec -- node tools/toolchain/run.mjs exec vitest run packages/computer-use/cua/test/action-matrix.test.ts --maxWorkers=1
```

### 手动确认的真实备忘录专项

**此命令会新建一条真实笔记，可能同步至 iCloud。** 仅在本人同意后单次执行。先在备忘录保留一个主窗口，选中一条有文字且无敏感内容的笔记。关闭其他含敏感信息的窗口。不要把环境变量持久化。

```sh
AGH_CUA_NOTES_WRITE=create-one mise exec -- node tools/toolchain/run.mjs exec vitest run packages/computer-use/cua-macos/test/install.e2e.test.ts -t '^creates one attended Notes document through the signed helper$' --maxWorkers=1
```

核对本机选择器中的启动进程，选择 `com.apple.Notes`。依次核对并确认新建和写入两次“允许一次”，每次约 7 秒内完成。此调试会话独立于 Desktop 对话授权。笔记内容为“AGH 电脑控制验收 ”加随机后缀，测试结束后保留。若出现 `CHECK_EFFECT` 或无法确定结果，先人工检查笔记，不要直接重跑。CI 禁用此项。

## 使用 Desktop 开发版

完成上面的本机构建后，从仓库根目录运行以下命令。

```sh
node tools/toolchain/run.mjs --filter @agnes/desktop start
```

1. 打开 **插件 → 已安装 → 电脑控制**。配有原生组件的 Desktop 默认启用内置插件。旧版预装但从未启用的插件会自动启用。手动停用后，重启会保留你的选择。
2. 在“系统权限”中为 AGH Computer Use Dev.app 分别申请辅助功能和屏幕录制。两项均为必需。点击对应的“申请权限”后，系统设置和单项浮卡会一起打开。检测到本项授权后浮卡自动关闭，插件页同步更新。已允许的项目只能通过齿轮管理。两项均生效后才能开始控制。
3. 配置支持工具调用的模型，新建本机对话并保持桌面解锁。请先关闭含有敏感信息的窗口。窗口标题和控件内容会交给当前模型。
4. 在会话审批区核对目标应用，选择拒绝、本次会话允许或始终允许。只有强身份且可用安全存储时才能始终允许。在插件详情页可以分别撤销会话和长期权限，并用“显示操作动画”同时控制目标窗口边框和虚拟鼠标。

工具只接受 `{ method, params }`。例如 `{"method":"listApps","params":{}}` 列出应用。使用 `findApps` 搜索时提供 `query`，使用 `getApp` 时将发现阶段签发的引用传给 `selector`。只读发现不会打开应用。选择已停止的应用可能需要启动许可。

只有明确要求独立新实例时才使用 `launchApp`，提供已取得的 `appHandle`，另行确认。应用启动结果不确定时先重新观察。

Desktop、Host 与 Helper 使用私有应用授权协议 v4，需配套更新。旧版许可不会转成新授权。

调试版仅接受由同一工作树启动的 Desktop。正式版通过系统提供的对端身份核对签名、应用标识和开发团队。应用授权仍由 Desktop 保护并保存在本地。旧版 Helper 存入钥匙串的配对记录不会再读取或自动删除。

Desktop 不再通过钥匙串保存长期授权。升级后需要为原先长期允许的应用重新确认一次，旧版授权文件保留但不会读取。新授权仅适用于通过强身份校验的应用，重启后仍有效，可在设置中撤销。请妥善保护 Desktop 数据目录下的 `harness/desktop-access-v4.bin` 和 `harness/desktop-access-v4.key`。能读取密钥并写入授权文件的同账户进程可以伪造授权。终端的独立 `start` 诊断流程不受影响。

默认按应用授权，授权范围内的操作（包括粘贴、关闭窗口、新开实例和发送内容）无需再次确认。按步骤授权时，修改内容和窗口操作需要逐次确认。两种模式都保留目标校验、敏感信息检查及明确的操作限制。切换模式清除旧授权。停用插件清除会话许可，保留长期许可。

工具公开请求及结果由 [protocol.ts](../cua/src/tool/protocol.ts) 定义，方法与结果的对应关系见 [actions.ts](../cua/src/tool/actions.ts)。下面说明的观察、许可和按键限制也涉及 Helper 内部机制。不得将内部字段、旧版封装或任意其他参数传给工具。

检查状态时，若桌面不可用，请解锁 Mac、退出安全输入并关闭其他配对或权限窗口，再重新检查。控制期间可点击菜单栏的“停止控制”结束当前操作。需要停用插件时，在“电脑控制”详情页关闭开关。配套应用和系统权限单独管理。

如果升级后提示插件运行时启动失败，请重启 Desktop 及其专用后台服务，再新建对话，发送“请用 computer_use 列出应用，等我选择”。在本机选择应用前，工具还没有访问目标应用，无需因此重置系统权限。如果本机连接中断，先核实目标应用是否已打开、操作是否已经发生，再决定是否继续。Desktop 和组件协议不一致时请成套更新。

测试前请关闭含敏感信息的窗口。应用可能自动保存和同步新建内容。新建命令返回 `dispatched: true` 仅表示已派发。模型需要判断结果时，可主动请求 `listWindows`、`getState` 或已获准的截图。Helper 不会等待新文稿出现。后续写入前须通过新的 `getState` 核实接收窗口、文稿身份及空白编辑器。无法核实时停止写入，不能重放新建命令。

在 Desktop 对话中，有效的 `app` 授权覆盖普通 `typeText` 和文本 `setValue`。`step` 每次展示正文并等待确认。两种模式都要求正文来自本次直接消息中的连续原文或同轮可见草稿的完整内容，且均检查敏感信息、授权代次及目标。AX 安全属性读取失败时会拒绝相关编辑，应用标识不能豁免检查。

- 切换桌面空间、锁屏或睡眠会中断控制。在同一空间重新发起应用查找。只读连接的 Helper 已确认退出时可以重新连接。如果此前已尝试写入且断开结果不明，先人工核对效果。
- 找不到窗口时，手动打开目标窗口，再让助手重新列出窗口。不要重复启动应用。
- 界面信息不完整时，可缩小观察范围或重新读取。截图无法证明编辑器可写。若无法确认新文档，请先在应用中检查有无新增内容。
- 操作已投递但未能验证时，先核对结果，不要重复下达新建或写入指令。若窗口或权限发生变化，请重新选择目标并确认授权。

Desktop 的开发环境使用本工作树下的 `.agnes-scratch/desktop-user-data/harness`，与命令行示例中的配置、模型账号和插件启用状态分开。两者共用当前用户安装的原生应用。此设置页仅用于本机开发构建，调试构建不能用于 Desktop 正式打包。

### 窗口、控件和输入

- `listWindows` 接受 `appHandle` 并返回窗口数组。使用其中的 `windowId` 与应用句柄请求 `getState`。窗口归属、可见性及空间变化可能使引用失效。详见[窗口恢复与观察](native/WindowRecovery.md)。
- 对当前观察中的控件调用 `listActions`。需要参数的动作先获取 `getActionSchema`。调用 `performAction` 前再次确认状态。只有接收控件支持目标操作，才能使用 `invoke`、`setValue` 或 `selectText`。
- `pressKey` 面向应用或窗口。可用键和修饰键仍由平台和现场证据限制。独立的 `sendKeyEvent` 和 `toggleMouse` 需要保持同一所有者。取消和断连后先核实释放结果。
- `click`、`mouseMove`、`scroll` 和 `drag` 按公开协议区分相对坐标与截图像素。像素定位需要已交付的当前帧。在仅允许后台操作、且只能通过辅助功能单击时，先用 `getState` 请求 `details: true`。单击目标必须在同一份有效观察中明确提供 `AXPress`，控件文字不作依据。显示器、接收窗口或目标变化后重新获取状态。
- 使用 `typeText` 前核实光标和目标编辑区。切换文稿、焦点变化或选区不确定时先停止。若派发后的实际效果不明，先读回。禁止更换输入机制重复提交。

## 在 AGH 命令行对话中使用

使用同一份本机构建和单独的 `local-dev` 环境。下面的示例使用新目录，便于保留已有环境。若已在此目录安装并信任了插件，只需设置相同的 `AGH_HOME` 并启动 AGH。添加时请核对来源和申请的能力，再决定是否信任。若安装后仍显示未信任，核对无误后再运行 `./packages/cli/bin/agh plugins trust @agnes/computer-use`。

```sh
export AGH_HOME="$HOME/.agh-mac-cua"
./packages/cli/bin/agh plugins add file:./bundled-plugins/computer-use
./packages/cli/bin/agh plugins provenance @agnes/computer-use
./packages/cli/bin/agh --new
```

1. 首次启动按引导配置支持工具调用的模型。演示模型只能按确定的命令运行。不要使用无人值守的 `-p`、跳过插件的临时环境或旧版 daemon。已有显式 Computer Use 配置的环境会阻止新版入口，工作区的禁用设置同样有效。
2. 手动打开不含敏感信息的测试应用，准备空白文档。发送“请使用 computer_use 列出应用，等我选择”。模型应先调用 `listApps`。只在自己刚发起请求时，核对 Mac 上的客户端进程并选择正在运行的测试应用。
3. 所选进程的窗口标题、控件标签和状态会送到当前模型，可能由外部服务处理。请先关闭所有含敏感信息的窗口。模型无法指定进程号或自行选择应用。
4. 写入要先在 AGH 允许一次，再在 Mac 弹窗核对应用、窗口、控件和文字。取消或超时后不要盲目重试。请明确窗口和字段，建议以“输入「正文」”结束消息。可选中已有文本或切换复选框。终端配对入口不支持截图、任意点击、粘贴、发消息或支付。
5. 点菜单栏“停止控制”断开。空闲两分钟后也会断开。要切换应用，先停止连接，再发起新请求。使用后可运行 `./packages/cli/bin/agh daemon stop` 关闭这个独立环境的服务。

若没有出现配对窗口，先执行 `./packages/cli/bin/agh doctor computer-use` 检查安装和权限，再运行 `./packages/cli/bin/agh tools --json` 确认包含 `computer_use`。请先关闭终端配对和权限引导。若异常退出后无法重新配对，先核对上一操作的实际结果，再停止该独立环境的 daemon 并重开 AGH。换过构建后，检查 daemon、插件和应用是否都来自同一份构建。

## 更新与移除

关闭引导和所有配对。在覆盖本地 CLI 构建之前，先用与应用匹配的那份 CLI 运行以下命令，并按终端提示输入 uninstall。

```sh
./packages/cli/bin/agh computer-use uninstall
```

卸载只移除已核对且未占用的应用。系统权限记录需在系统设置中自行撤销。用户目录中的安装锁不保存配对或授权内容。更新时重新构建、安装并检查权限。若已换过 CLI 而出现签名或内容不匹配，请先核对并保留已有应用，将其移出目标位置后再安装。不要删除来源不明的同名文件。

## 查询本轮能力

Command-N 派发前核对目标、焦点、菜单项及修饰键状态。有菜单时只调用唯一且已核验的新建命令。只有能证明没有菜单且定向按键资格有效时才可走按键路径。两种机制之间不重试。

Desktop 和 CLI 的配对聊天共用同一套工具。Host 按模型的图像输入能力同时选择参数和说明。纯文本模型只能用 `ax` 观察，可按控件或相对坐标定位。视觉模型仍需单独授权才能读取和分享像素。这个变化只影响模型看到的说明，旧版 Host 会沿用注册时的说明。执行协议、审批和禁止重放规则保持不变。

构建调试版后，可在仓库根目录单独运行下列只读测试。测试在临时用户目录安装配套应用，连续查询 20 次权限，中途验证未配对目标被拒，关闭后验证读写请求均被拒。它使用测试调用身份，不会操作应用窗口或调用外部模型。

```sh
AGH_CUA_MACOS_LIVE=1 node tools/toolchain/run.mjs exec vitest run packages/computer-use/computer-use/test/platforms/macos/summary.e2e.test.ts --maxWorkers=1
```

在有人参与的对话中调用 `{"method":"getCapabilities","params":{}}`，读取已核验的系统权限和桌面状态。此查询不会选择或启动目标应用、显示权限引导或取得执行租约。工具 Schema 展示平台和模型视图允许的请求形式。`methods` 还会按已核验的设备、权限和可信的结构化限制求交。改变指令措辞不会改变方法集，操作前另行核对应用授权、目标、观察和具体机制。

- 视觉视图包含 32 个方法。纯文本视图不包含 `screenshot`、像素等待或绝对像素点，仍可使用元素和相对坐标。当前 Desktop 只开放纯文本粘贴。
- 仅缺录屏时保留独立的 AX 读写。缺辅助功能或锁屏时只保留 `getCapabilities` 和有受信规则的 `getActionSchema`。管理命令的完整 `ready` 仍包含录屏检查。
- 共享 Helper 正常持锁、已有应用绑定和排队不改变方法集。实际隔离阻止新写入。缺少事件监听时不能发起拖拽或新增按住输入。原路释放仍需匹配原租约和授权。
- 探测超时或无法核验端点时，本次查询失败。恢复连接后重新查询，不沿用旧授权或据此推断缺少系统权限。
- 遇到 `STALE_TARGET` 时丢弃旧引用。收到 `VERIFY_REQUIRED` 时查证上次结果，禁止直接重发写入。
- [共享样例](../cua-testkit/vectors/methods.json) 用于校验请求。插件在本地处理 `getCapabilities`、`listApps`、`findApps`、`handoff`。其余 28 个方法通过原生调用契约传递。

## Desktop 纯文本粘贴

1. 使用 `listApps` 发现应用，通过 `getApp` 选择可核验的运行实例。按步骤授权时，每次粘贴都需要单独确认。
2. 仅在已有事件权限、布局能唯一解析 Command-V、前台窗口无遮挡且接收区光标已折叠时使用。macOS 15.4 起要求 Helper 的剪贴板访问已为“始终允许”，不会触发申请。仅接受已验证的新文稿编辑器，或完整 AX 观察中具有本地文件 URL 的单一文稿编辑区。网页、提交场景、秘密字段及未知后果均不开放。
3. 使用 `getState` 核对接收区。只能使用本次获准的文本。

```json
{"method":"paste","params":{"appHandle":"a","windowId":"w","text":"合成正文","format":"text"}}
```

临时正文对本机其他应用可见。独立进程持有登录会话剪贴板锁，只在内存保留能完整复制的原内容（最多 16 项，每项 32 种格式，合计 32 MiB）。拒绝敏感标记、文件承诺、不可读、格式缺失或超限的备份。原内容不发往 Host、模型或日志。派发前复核原文稿、编辑区、输入源和剪贴板归属。定向菜单路径要求唯一且启用的粘贴命令，前台按键路径单独核验。派发和回读原编辑区的完整预期文本与光标共用最多 1 秒，且不得超过调用期限。无法证明消费时只读查证，禁止重发。

仅在变更序号、随机标记和临时数据仍匹配时恢复。撤权或执行器退出后，保管进程仍按此条件清理。公开接口的最后一次检查与清空之间仍有并发写入窗口，保管进程也被强杀时不能保证恢复。遇到 `CLEANUP_FAILED` 停止操作并人工检查。不要向模型发送剪贴板内容。

用 `mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter Clipboard` 运行独立命名剪贴板回归。此试验不投递系统按键。升级或回退时一起替换 Desktop、Host、插件和 Helper，断开旧连接。无需迁移授权或保存备份文件。

## 键盘与插入

单次 `pressKey` 需提供当前目标和 `key`，按需传入 `modifiers`。下表列出 Helper 内部已有的接收条件。

| 请求 | 允许的目标与效果 | 核验 |
| --- | --- | --- |
| `key n` + `["meta"]`，background | 已核实的新建菜单，AXPress | 布局可唯一解析，派发前核对焦点与命令，后续编辑另验文稿身份 |
| `key a` + `["meta"]`，background | 已聚焦且光标折叠的非空多行框，AXSelectedTextRange | 全选同一字段，原文和文档未变 |
| `key ArrowUp` 或 `ArrowDown`，focus | Desktop 已授权、已在前台的本地文稿，AXSelectedTextRange | 从单一光标移到文首或文末，加 Shift 从光标扩选到对应边界。原窗、文稿、正文和 UTF-16 选区须精确读回 |
| `key ArrowLeft` 或 `ArrowRight`，focus | Desktop 已获准、已在最前且无遮挡的多行编辑区，CGEventToPid | 方向可用，按放回执匹配，单个字素的移动或选区变化符合预期 |
| `Space`、`Backspace`、`Delete`，focus，`[]` | 已验证的单一本地文稿光标 | 插入一个空格或删除前后一个字素，原字段全文和光标均匹配 |
| `Home`、`End`、`PageUp`、`PageDown`，focus，`[]` | 可核对可见字符范围的文稿 | 同文稿内容不变，读回边界或同方向可见范围变化 |
| `Tab`，focus，`[]` 或 `["shift"]` | 两个已核实普通文本框 | 焦点进入同窗唯一另一字段 |
| `b`、`f`，focus，`["ctrl"]` | 已验证的单一本地文稿光标 | 正文不变，光标向左或向右移动一个字素 |
| `typeText`，background | 通过本轮正文引用向同一光标插入，优先 AXSelectedText，无派发且原目标经复验时可使用定向 Unicode 输入 | 原窗口、字段和文档不变，逐 UTF-16 单元核对正文与插入点 |

共享 Helper 的两种授权模式均可请求经核实的定向快捷键。用一次完整 AX 观察中的 `target`、`observation` 和唯一 `element` 查询目标能力，需有同观察的 `CGEventToPid` 行，且完整组合名在 `limits` 中为 1。例如 `shift+Tab` 对应 `key: "Tab"` 和 `modifiers: ["shift"]`，不可拼接独立上限。新组合禁止 `holdMs`，逐次核实审批动作与后果。真实模型路径仅接受送达已认证 Desktop 的一次审批点击，焦点变化、额外输入和撤权都会中止。未确认时不得重发。裸复制、剪切、粘贴、Enter、Esc、系统切换及未列出的组合保持拒绝。

上下方向键可按行移动，左右方向键可按词或行边界移动。只有列出的组合支持 Shift 扩选。契约摘要包含新增组合，升级或回退须结束旧租约并成套更换 CLI、Desktop 运行时、插件和 Helper，重新配对。开发专用的应用管理命令不向模型暴露退出或隐藏权限。

文稿首尾快捷键仅接受 `["meta"]` 或 `["meta","shift"]`（顺序不限），不接受 `holdMs`。只使用当前观察的 focus 选区能力，核对字段和方向，按指定范围写入一次。不会投递原始 Command 事件，也不会回退到系统输入。只接受 AX 文稿属性为无主机名的本地文件 URL、完整控件树、单一可编辑多行区、无提交或歧义控件、已聚焦且无遮挡的窗口。不打开该文件。已有选区、已在目标边界、字素内部光标、布局变化或输入法模式均拒绝。只核实选区范围，不保证扩选的活动端。写后无法核实会暂停后续输入，不重试。

通过 AX 直接全选、移至文首或文末、扩选到文稿边界时，不发送按键，也不要求输入法提供物理键位映射。派发前仍核对原窗口、编辑区、焦点、选区和修饰键状态。实际投递按键、Unicode 事件和粘贴仍需核对键盘布局。

按单个字素移动时，左右方向键的 `modifiers` 仅接受 `[]` 或 `["shift"]`，Shift 仅作为本对事件的标志。可选 `holdMs` 为 1–1000 毫秒，无自动重复。仅在已有定向投递与回执观察权限时尝试，不申请输入监控。先按来源进程和动作随机标记过滤，随后只核对本次按放的方向、原始键码、完整修饰标志和重复位，不读取其他事件的按键内容。输入源必须是稳定的键盘布局，输入法模式、布局变化、受保护字段、提交键、剪贴板快捷键和系统输入均拒绝。不会隐式激活窗口或切换输入源。

探测时先试启同一签名代码的独立监护进程，无法安装目标 PID 的只读监听时不声明可用。执行时重新建立单次匿名通道并在登录会话锁上记录未释放状态。Helper 只负责按下，监护进程只负责一次释放。正常到期、急停、活动变化、撤权、断连、心跳中断或 Helper 被强杀时，监护进程仅在已观察到本次按下、目标进程实例仍在且用户未按住该键时投递抬键。

按下或回执阻塞不占用急停锁。回执缺失、错配、重复、乱序或超时均不能解除隔离。Helper 被强杀时即使监护进程尝试了释放，仍保留隔离标记。双进程同时退出、目标消失或系统未送达时无法保证抬键。遗留标记会阻止同一登录会话重新配对，普通审批无法清除。请停止操作、人工核对，必要时重新登录。按放已确认但读回不符时按 `UNKNOWN_OUTCOME` 查证，禁止补发。

无设备投递的试验可运行 `mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter 'KeyboardTests|KeyWatchTests'`。已有授权的隔离测试桌面可运行以下双窗试验。仅在此试验内激活临时 AppKit 窗口，保持鼠标位于窗外并让键盘空闲。

```sh
AGH_CUA_NAV_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter EditLabTests.testLocalDocumentNavigation
AGH_CUA_EDIT_LAB=1 AGH_CUA_KEY_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter EditLabTests
```

## 受控提交回归（仅调试样例）

调试构建的 Sample B 含独立按钮 `Submit Hello`，接收端只写入子进程内存，与旁边的受保护编辑框无关。样例固定使用账号 `sender`、个人收件人 `recipient-42`、正文 `Hello` 和版本 1。用户在本次直接消息中提供正文，无需使用固定句式。模型草稿和控件文字不能提供样例提交正文。账号、人员或群聊、收件人、正文及版本必须全部相符。只接受无附件的纯文本。真实应用和发行构建没有此接收端，不能用界面文字、普通按钮或截图推断提交已获准。

当前没有跨应用的独立登录、收件范围、完整草稿和回执证明。应用签名与交还后重新选择应用均不能证明登录。用户原文和工具参数都不能代替外发审批。样例的私有提交能力仅在已验证的调试会话内可用。普通路径收到样例私有证据时也会拒绝。用户需接手完成发送。

样例要求在同一租约、同一条直接指令下重新观察。新一轮即使文本相同也不能复用旧观察。引用、提及、输入法组合态等未纳入确认的扩展字段一律拒绝。原始消息标识在当前连接首次尝试派发前即被消费，改用新的工具调用或操作编号也不能重发。

| 路线 | 受控行为 |
| --- | --- |
| 本地复选框 | 样例中经原生校验的普通切换无需逐步确认 |
| `invoke`、单次左击 `click`、`performAction` | 同一个提交控件使用同一外发策略。有效 app 许可覆盖，step 需当次人工决定。独立调试样例默认 step |
| 提交快捷键、粘贴 | 拒绝提交快捷键及可能产生外发的粘贴。普通文稿的剪贴板许可不覆盖提交 |
| 查证 | 原租约、原窗口、原控件只读一次。只关联同一动作、效果、操作、消息标识与基线后的唯一记录 |

应用选择卡只展示 Helper 在签名校验成功后读取的叶证书通用名。名称、图标、Bundle ID 和网页内容不能证明发布者。没有有效证书名称时显示未知，弱身份仍只能按会话授权。发布者是 v3 应用候选清单的可选展示字段，随完整候选列表一起签名。

Sample B 的 Host 路径固定使用 step。调试 Desktop 必须启用电脑控制并显示当前本机会话。审批记录只保存摘要和引用。原始用户消息仍按会话规则保存。Host 经已配对连接向本机 Desktop 提供短期副本，绑定当前主体、会话、决定、修订及计划摘要。隔离预加载脚本在原卡内显示完整的账号、接收范围、纯文本、版本、附件数、提交方式和影响。请核对后左击一次“仅提交一次”。普通浏览器和 TUI 只可拒绝。副本缺失、过期、切换会话或撤权后不可批准。隔离预加载脚本记录该次决定，Host 仅在 Core 提供相同决定 ID 时消费一次。Helper 经独立连接验证 Desktop 进程，只接受从计划生成以来唯一一次送达该进程的左击，派发和原窗口核验使用同一计数。无来源、错误决定、键盘确认、额外输入或撤权均不能凭该点击继续。直接 Helper 的 app 测试不覆盖这个流程。

AX 投递不代表接收成功。`receipt.business` 为 `confirmed` 表示隔离接收端已接受，不能推断已读。`local_echo` 仅表示本地显示，`unverified` 表示未核实。只有明确终拒且不会延迟生效才能报告 `not_applied`。回执丢失时，业务证据不会解除清理隔离。断线、接管、锁屏或撤权后停止查证，不切换方式补发。

私有观测扩展使用已有协议的 `getState` 和 `listActions`，仅供 Host 校验，不改变模型参数。契约摘要变化后须成套重建 Helper 和 Host。可在仓库根目录运行以下隔离回归，无需登录。

```sh
mise exec -- node tools/toolchain/run.mjs exec vitest run packages/computer-use/computer-use/test/diagnostics/submission.test.ts packages/desktop/test/computer-review.test.ts packages/computer-use/computer-use/test/platforms/macos/review.test.ts packages/computer-use/computer-use/src/diagnostics/submission.test.ts packages/computer-use/cua-contract/test/wire.test.ts --maxWorkers=1
swift test --package-path packages/computer-use/cua-macos/native --scratch-path "$(mktemp -d)" --filter 'SubmissionTests|SubmissionActivityTests'
```

Host 用例使用模拟设备。Swift 的 SubmissionActivityTests 在进程内操作 AppKit 按钮。非 Debug 构建使用仅存在于测试目标中的离线接收端验证活动计数与读回，未经过真实 AX 采集或生产登录链路。已获辅助功能和屏幕录制权限的隔离 Mac 可另行运行 `desktop.e2e.test.ts` 的双窗验收。需要已暂存的 debug 构建。仅复测键鼠、写入和撤销时设置 `AGH_CUA_MACOS_AX_ONLY=1`，该路径不执行截图。完整验收设置 `AGH_CUA_MACOS_LIVE=1`，它优先于 AX 模式。完整验收会从临时应用启动单窗截图，macOS 可能再次显示屏幕访问提示。请勿在日常登录账户连续重跑。


## Desktop 单窗观察与临时截图

应用授权包含读取已选择窗口的权限。支持临时图像输入的视觉模型可以请求 `getState` 的 `vision` 或 `som` 模式。截图仅供本轮下一次推理使用，受模型和请求图片预算限制。未选中、过期、撤销或取消的帧会被丢弃。其他路由使用 AX。

- Helper 只从 ScreenCaptureKit 的单个窗口采集，按 AX 检查结果仅显示可核实的标准控件内部。密码、登录、未知控件、区域冲突、遮挡、最小化、跨屏或身份不唯一时拒绝采集。无全屏回退。
- `som` 还需 AX 授权，按 `marks` 将图上编号对应到本次观察的元素。窗口、几何、帧和焦点在本机核验。仅当可确认当前编辑焦点时提供 `focusRef`。编号和焦点引用本身不授予输入权限。
- 普通 Desktop `screenshot` 根据窗口 ID 和 PID 选择单窗，枚举一次 ScreenCaptureKit 内容。编码后复核进程、窗口、标题策略、尺寸和权限。PNG 最长边 1456 像素，超过 2 MiB 才逐级缩小。模型交付仍受独立的尺寸和字节预算限制。像素坐标使用最终图片。历史缩略图仍限制为 128 KiB。像素等待按普通截图的编码上限计算本地摘要，避免相同画面因缩放而失配。
- 仅普通大截图使用分片回复。Base64 超过 176 KiB 时，Helper 按 160 KiB 发送 `payload.result = { screenshotPart, index }`，从 0 开始，最后一帧保留普通结果结构，`data` 为非空剩余部分。各帧复用请求 ID 与 RPC 序号，各自使用独立递增的认证通道序号。单帧上限仍为 256 KiB。Host 仅为待处理的 macOS 截图组装连续分片，超限或乱序会断开连接。
- 「电脑控制 → 偏好设置 → 允许请求使用系统鼠标和键盘」默认关闭。开启后，已授权前台应用的 `mouseMove`（截图坐标）与 `pressKey` 可显式传 `useSystemInput: true`。系统鼠标需检查窗口可见性和用户活动。后台路径不会自动升级。按应用授权时，激活和已启用的系统输入无需逐次审批；按步骤模式仍逐次审核。切换开关断开控制连接。
- 临时图片仍按 Core 的 10 秒上限处理。传输层一次性消费图片后立即清空字节，推理未结束时仅延长交付回执的等待时间，仍核对会话、模型路由、窗口和授权。macOS 单次截图审核和坐标引用的总时限为 90 秒。模型消费图片并完成推理后，Host 最多再允许 30 秒的坐标操作，仍受总时限约束。读取 AX 树和重复回执不续期。只读列举仍能核对原窗口 ID 和相同位置、尺寸时保留原有期限。目标丢失、降级为元数据、写入、撤销权限或切换截图窗口后需重新截图。失效时返回 `STALE_SNAPSHOT`。激活后截图仍可按窗口读取 AX 树。系统悬停使用当前会话的鼠标事件，在派发前核对前台进程和落点窗口，派发成功不保证原生提示框已经显示。
- 原尺寸和缩放的窗口截图均在 Helper 中转换为 sRGB 再编码，避免携带显示器的压缩 ICC 配置。Host 报告 `IMAGE_VALIDATION_FAILED` 表示图片未通过尺寸、格式或安全校验，`IMAGE_DELIVERY_FAILED` 表示无法提交给临时图像通道。两种失败均不授予截图坐标操作权限。
- 启动 Host 前可设置 `AGH_CUA_SCREENSHOT_TIMEOUT_MS`（5000–8000，默认 8000），RPC 另留 2 秒传输。超时返回 `TIMEOUT`，系统回调尚未退出时返回 `RESOURCE_BUSY`，不自动重拍。枚举、取图、编码失败分别返回 `CAPTURE_ENUMERATION_FAILED`、`CAPTURE_FAILED`、`ENCODE_FAILED`。在 macOS 统一日志筛选子系统 `ai.agnes.computer-use`、类别 `screenshot`，开启调试级别查看分阶段耗时。系统错误只记录域和数值代码。
- 同一设备的会话共享滚动小时采集预算，Host 默认 120 次，长任务可在启动 Host 前设置 `AGH_CUA_HOURLY_CAPTURES`（0–1200，0 禁用采集）。Helper 另有每小时 1200 次硬上限。提高总量不会提高后台等待和历史写入上限。重连不重置 Host 计数，已扣费的失败尝试不返还，额度耗尽返回 `CAPTURE_LIMIT`。
- 新截图不写入会话附件、图证库或缩略图。旧版记录仍受原有留存与撤销规则约束。
- 契约变更后须成套重建 Host、插件和 Helper。以下命令从仓库根目录运行，使用隔离的 `AGH_HOME`。拒绝测试适用于缺少权限的调试构建。授权测试只在已有权限的隔离桌面运行，使用临时双窗样例，缺少权限时跳过。

```sh
export AGH_HOME="$(mktemp -d)"
node tools/toolchain/run.mjs --filter @agnes/cua-macos build:native --configuration debug
node tools/toolchain/run.mjs --filter @agnes/cua-macos stage --configuration debug
node tools/toolchain/run.mjs --filter @agnes/cua-macos verify --configuration debug
AGH_CUA_DENIED_LAB=1 node tools/toolchain/run.mjs exec vitest run packages/computer-use/cua-macos/test/desktop.e2e.test.ts
AGH_CUA_VISION_LAB=1 swift test --package-path packages/computer-use/cua-macos/native --scratch-path "$AGH_HOME/swift" --filter EditLabTests.testAuthorizedWindowVision
```


## 验证多应用授权和窗口反馈

在隔离的 macOS 测试账户中使用合成数据。以下命令从仓库根目录运行，编译两个独立的 AppKit 测试应用并打印所在目录。未签名构建仅供检查样例和弱身份路径。

```sh
export AGH_HOME="$(mktemp -d)"
mise exec -- node tools/toolchain/run.mjs exec node packages/computer-use/cua-macos/scripts/build-fixtures.mjs --unsigned
```

强身份验收需在测试机指定专用钥匙串路径 `AGH_CUA_FIXTURE_KEYCHAIN`，并用 `AGH_CUA_FIXTURE_IDENTITY_A` 和 `AGH_CUA_FIXTURE_IDENTITY_B` 指定两个不同的测试签名证书指纹。将上面的参数换为 `--signed`，分别启动两个测试应用。通过会话中的授权卡选择 A，确认移动、编辑和窗口边框只作用于 A。再选择 B，检查切换和撤销只影响对应的应用。测试应用不会进入 Helper 安装包。
