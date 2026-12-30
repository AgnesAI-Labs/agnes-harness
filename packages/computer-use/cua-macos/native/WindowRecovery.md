# macOS 原生窗口恢复和观察

普通工具入口通过同一活动租约执行。请求新实例须使用 `launchApp`，由 Desktop 对当前选择、操作和新实例用途单独签名。每个选择只有一次打开许可。恢复或启动结果不明时只读核验，禁止重发。

| 影响 | 原生接口 | 何时可以确认 |
| --- | --- | --- |
| L4 后台 | `DesktopInstallation.open` | 只有新 PID、内核启动时间、签名安装身份及前后台读回均匹配时才能绑定。显式新实例须独立授权。系统返回旧进程时报告 `ExistingInstance`，失联后只读复核 |
| L3 恢复 | `WindowOperation.restore` | 精确绑定的后台最小化窗口恢复，重查原 AX 对象、同进程兄弟窗口和当前屏幕绑定 |
| L3 恢复 | `WindowOperation.restoreElsewhere` | 仅恢复其他 Space 中后台应用的最小化窗口。AX 编号与窗口服务记录必须一致。检查前台和各显示器当前 Space 未变，原窗口已取消最小化并在其他 Space 重新显示 |
| L3 恢复 | `WindowRecovery` | 隐藏应用仅限一个已选、未最小化的普通窗口。无窗实例仅向已核实的 PID 发一次公开重开事件，要求系统已有许可。前台改变、窗口不唯一或新窗落点不明时不能确认 |
| L2 聚焦 | `activate` | 已在前台时只提升指定窗口。激活应用要求唯一窗口和已核实的接收窗。确认时同时检查前台应用和 AX 焦点 |

隐藏应用的多窗恢复会暴露其他窗口，故禁用。屏幕上缺少匹配项可能由其他 Space、Stage Manager 或动画造成。此时当前空间为 `unknown`。同进程相同边界、缺少兄弟窗几何或 CG 候选冲突时也不得按坐标认领屏幕窗口。禁止切换桌面、操作缩略架或把恢复升级成激活。派发后重新列窗、定位并观察。

## 窗口身份与 Space 证据

- 后台列窗绑定进程启动时间、原 AX 对象和标题，复核原始窗口集合、前台与接收窗。标题只供辨认。几何、显示器、最小化、隐藏、遮挡或屏幕编号发生变化时，重新列窗会签发新引用。匹配要求有效的单显示器边界，跨屏、镜像或旋转时不确认屏幕绑定。AX 对象本身可核实时仍可尝试只读语义观察。
- 仅用当前屏幕列表确定前后顺序。目标必须唯一且完全不透明，前方任一非透明窗口边界相交即保守标记为 `occluded`，不推断遮挡比例。另读 WindowServer 全部窗口元数据，仅保留目标进程的普通窗口作为反证。两份列表冲突、同边界的离屏兄弟窗、窗口号冲突均不能证明当前落点。未读取其他应用的正文或截图。
- `hidden` 表示应用隐藏，`minimized` 表示未隐藏应用的窗口最小化。离屏记录不证明具体 Space 或台前调度归属。无法核验时 `visibility` 或 `onCurrentSpace` 保持 `unknown`。原 AX 对象消失后不能按同名、同位置重选。若 AX 列表为空却仍有普通窗口记录，不签发重开依据。集合等待只报告成员变化，不断言关闭原因。
- 恢复最小化、取消隐藏或重开只派发一次。恢复后在一秒内至少连续两次核对同一落点、进程、AX 对象和接收窗状态。曾核实的原窗口号只能否决替换，不能单独授权。前台变化、撤权、用户接管、换窗或超时都不能确认恢复。旧目标、观察和计划随派发失效，调用方须重新列窗并采集。应用前台、应用内部接收窗和新窗位置分别核验。
- `wait(condition=state)` 可以从无法判定位置的 AX 窗口开始。只读等待同一窗口出现可证状态。缺少屏幕证据不算变化，持续未知会超时。原窗口丢失、冲突或撤权时终止，不能借等待获取可写目标。

## AX 局部观察与重取

`getState` 继续遵守请求中的深度和节点预算，上限为 12 层和 200 个节点。先验证本窗焦点路径，再按原树的层次和同级顺序返回。焦点落在列表、表格或大纲本身时，优先核对唯一选中子项。超出前缀时只把行索引作为探测提示，复读命中区间并检查父节点和所属窗口。没有可靠提示时每层最多再探测 64 段，每段最多 64 个节点，受原时间和调用预算限制。无法核实的分支不产生可写引用。

`wait(condition=tree)` 返回变化摘要。只有两次观察都完整、身份唯一且相容时，增删计数和重排才有证据。跨父节点移动和选中项改变可触发 `updated`。行标识缺失、重复或复用时，不能凭行号、标签或相同系统对象推断成员变化。局部比较仅报告可核实的共同节点更新。

**写入前必须重新获取 `getState`。** 等待开始即撤销原观察的写权限。完整且无变化时仍可用原引用只读比较。发生变化、局部结果或中断后重新采集。摘要没有新节点内容和插入位置，例如在列表中间或末尾插入一个节点都可能只返回 `added=1`。即使 `partial=false` 也不能根据摘要重建新树或用 `updated` 中的旧引用执行操作。

## 等待的调用条件

- 在同一授权租约和实例内保存最近一次完整枚举的 `WindowSnapshot`。窗口集合忽略重排。`windows` 通过 `instance` 和列表的 `snapshot` 等待新增或关闭。`state` 和 `focus` 通过 `target` 及同窗观察或列表快照，分别比较几何及可见性、前台及接收窗。窗口丢失时重选。
- `PixelBaseline` 仅由已授权观察生成。重采使用相同的单窗、大小、标注方式和遮罩范围，`pixels` 与 `stable` 的像素来源均单独请求两次读取许可，预扣两帧预算，最多取两帧。等待不会发布图像或签发可写引用。
- `WindowWait` 的稳定条件至少需要两次有效采样。安静时长从首次有效样本开始算。内容变动后重新计时。输入变化报告 `USER_BUSY`，停止控制。超时和稳定未变化分别用 `timedOut` 与 `matched` 表示。

## 隔离验证

从仓库根目录设置独立的 `AGH_HOME` 后运行以下命令。LaunchLab 用临时应用分别验证允许多开和声明单例时的进程身份，由测试窗自行报告当前 Space、键盘焦点和前台状态，再核对退出。用同一 PID、窗口编号与边界核对 WindowServer 落点。窗口尚未登记时只重读列表，仍无匹配时必须返回 unknown。该验证不证明 AX 接收窗或其他 Space 的行为。临时包必须被生产安装目录检查拒绝。

```sh
AGH_CUA_LAUNCH_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter 'DesktopApprovalTests|WindowDiscoveryTests|WindowWaitTests'
```

以下测试均使用临时窗口，不切换桌面。每种环境单独运行上面的 Swift 命令并替换环境变量和过滤器。

| 环境变量 | 过滤器 | 实测边界 |
| --- | --- | --- |
| `AGH_CUA_PLACEMENT_LAB=1` | `WindowDiscoveryTests.testLocalPlacement` | 进程内两扇同名 AppKit 窗口，核对遮挡、重合、移出及重新显示。仅比较本进程层次和键盘接收窗，检查前台未变 |
| `AGH_CUA_OFFSPACE_LAB=1` | `DesktopApprovalTests.testNaturallyOffSpace` | 仅用于后台新窗自然落在非活动 Space 的环境。临时应用自报 `isOnActiveSpace=false`，比对真实进程和窗口号、离屏记录、前台和键盘焦点。模拟 AX 列表为空时验证不能重开，不验证跨进程 AX 投递 |

默认 LaunchLab 要求新窗出现在活动 Space。非活动 Space 用例要求相反的真实落点。所选前提不成立时测试失败，不自动改用另一种断言。两者均不推断 Space 编号或台前调度分组。

仅在空闲且已有辅助功能和屏幕录制授权的隔离桌面加上 `AGH_CUA_WINDOW_LAB=1`。签名安装、Desktop 审批、跨 Space 的 AX 恢复和 Stage Manager 仍需独立实测。

## 单桌面窗口布局

`listWindows` 始终返回窗口数组。每项包含 `windowId`、`appName`、`title`、`bounds`、`isOnScreen` 和 `onCurrentSpace`。无法核验 Space 时返回 `null`。使用当前连接的应用和窗口引用。不可根据标题、PID 或屏幕位置猜测目标。以下为相互独立的请求示例，写入后需要重新观察。

```jsonl
{"method":"listWindows","params":{"appHandle":"a1"}}
{"method":"activate","params":{"appHandle":"a1"}}
{"method":"moveWindow","params":{"appHandle":"a1","windowId":"w1","x":80,"y":100}}
{"method":"resizeWindow","params":{"appHandle":"a1","windowId":"w1","width":540,"height":360}}
{"method":"minimizeWindow","params":{"appHandle":"a1","windowId":"w1"}}
{"method":"restoreWindow","params":{"appHandle":"a1","windowId":"w1"}}
{"method":"closeWindow","params":{"appHandle":"a1","windowId":"w1"}}
```

- 移动、缩放和恢复成功的回执包含 `bounds`。最小化和关闭的结果不含几何数据。原生回读与预期不符时先观察，禁止自动重发。
- 恢复需要原 AX 对象。关闭要求原窗口从 AX 和 WindowServer 消失且兄弟窗口仍在。保存提示、窗口替换、残留离屏记录和超时均不能确认关闭，不强制退出。
- 契约摘要变化后须结束旧租约，成套替换插件和 Helper，重新配对并选择目标。

### 回归

在仓库根目录设置独立的 `AGH_HOME`。默认单元测试运行 `WindowLayoutTests`。空闲桌面可加 `AGH_CUA_PLACEMENT_LAB=1`，由进程内 AppKit 临时窗自行移动、缩放、关闭和替换，验证 WindowServer 读回及同位置冲突。此测试不投递跨进程 AX 操作。

仅在已授权辅助功能和屏幕录制的空闲隔离桌面运行以下测试。临时 EditLab 使用真实 AX 及测试租约，依次切换两份文稿、写入并读回不同文本、调整几何、最小化和恢复、关闭一个窗口、验证旧引用失效及另一窗口的未保存提示。该测试不经过配对 Host 或真实审批 UI。

```sh
AGH_CUA_LAYOUT_LAB=1 mise exec -- node tools/toolchain/run.mjs exec swift test --package-path packages/computer-use/cua-macos/native --filter EditLabTests.testAuthorizedDocumentLayout
```
