# Computer Use 设计文档审计：待修改问题清单

[English](computer-use-design-audit.md) | 简体中文

审阅对象：[computer-use-design.zh-CN.md](./computer-use-design.zh-CN.md)

对照基线：DSH `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b` 源码（`packages/computer-use`）。

范围说明：静态对照文档与 DSH 源码，未实机测试，未修改设计正文。行号保留审计时工作树中的位置，链接指向现有设计的对应章节。以下差异反映审计时的设计，后续实现可能已变更。

**一句话结论。** 本文可以作为「DSH raw `cua` 25 个方法的强安全近似」的设计；但不能支撑「按此实现后 100% 接近 DSH Computer Use 的电脑操控效果」。最大原因是 DSH 默认的持久程序模式 `cua_run_code` 不在范围内，另外还有若干明确的动作、预算和模型提示差异，且 §16 的验收门槛本身并不要求与 DSH 等价。

---

## P0 · 不修改就不能作「100% 接近」判断的事项

### P0-1 补上「对照只限 DSH raw 模式」的范围声明

**位置：** [§1 L24](./computer-use-design.zh-CN.md#1-范围与依据)、[§4.2 L148](./computer-use-design.zh-CN.md#42-dsh-action-的复用与差异)、[§16.6 L1233](./computer-use-design.zh-CN.md#166-量化门槛和性能)、[§16.5.1 L1197](./computer-use-design.zh-CN.md#1651-p0--59d-同初态实机对照)

**问题：** 文档写「不开发 `cua_run_code`」，但仍按「25 个共同方法」和 DSH 对照，读者容易理解成已覆盖 DSH Computer Use。实际上 DSH 的 Standard、Creator、Minimal 及无 preset 的 Agent 默认使用 `cua_run_code`；它是一个每个 Agent 独立的持久 Node/TypeScript 环境，支持变量保留、循环、条件、`inspect` 和对象 API（[cua/README.md L14](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/computer-use/cua/README.md#L14)、[L34](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/computer-use/cua/README.md#L34)）。AGH 的 `createCuaApi` 库不等于模型可用的持久程序入口。

**建议修改：**

1. 在 §1「本期排除项」后增加一段固定口径，例如：

   > 本设计的等价基线是 DSH `9e7a095561` 的 raw `cua` 模式（25 个方法）。DSH 默认的持久程序模式 `cua_run_code` 不在本期范围。本文所称「方法等价」「能力覆盖」不得外推为 DSH Computer Use 默认形态等价。

2. 在 §4.2 明确 59D 只对照 DSH raw，并写清程序模式导致的差异：跨调用状态、循环/条件/批量处理、编程式截图处理和对象组合能力。不要只写「25 个 Action 都能映射到同名方法」。

3. 通读全篇，把「DSH 对照」改为「DSH raw 25 方法对照」，凡是可能被读成完整 DSH 等价的地方都加上范围限定。

**验收：** 全文一次检索不到没有范围限定的「与 DSH 等价」表述；§16.5.1 的对照范围与 §1 一致。

---

### P0-2 增加一张强制的「DSH 能力差异登记表」

**位置：** [§16.1 L1075](./computer-use-design.zh-CN.md#161-覆盖和证据)、[§16.5.1 L1192](./computer-use-design.zh-CN.md#1651-p0--59d-同初态实机对照)、[§16.7 L1247](./computer-use-design.zh-CN.md#167-联合签收清单)

**问题：** 目前的 59C 是「25+7 个方法逐行对照」。DSH 会影响实际效果的能力不全在 25 个方法里，也不全是「平台机制」：程序模式、Windows 系统滚轮、动态 AX 动作为什么能执行、遍历上限、长正文、截图分辨率、按键重复、模型指导都影响任务结果。没有一张集中表逐项决定「实现 / 主动差异 / 不接受缺口」，就不存在可核对的 100% 覆盖。

**建议修改：** 在 §16.5.1 前增加「DSH 能力差异登记」表（编号建议 `DSH-01` 起），每项至少包含：

`编号 | DSH 行为与源码 | AGH 设计行为 | 分类（实现/主动差异/缺口） | 影响 | 验收任务 | 是否允许发布`

建议至少登记下面这些（详细说明见 P1 节）：

- `DSH-01`：`cua_run_code` 持久程序模式
- `DSH-02`：Windows `scroll` 的全局 SendInput 路径
- `DSH-03`：未知无参 AX 动作直接交给 `AXUIElementPerformAction`
- `DSH-04`：AX 树默认 5000/50、最高 100000/512（macOS）
- `DSH-05`：1 MiB 请求正文、32 MiB 响应预算（截图）
- `DSH-06`：按住键的重复 down（`repeatIfHeld`）
- `DSH-07`：DSH 提供给模型的 computer-use skill 和平台指导文本
- `DSH-08`：DSH 只做应用同意，AGH 额外做隐私遮罩、敏感字段拒绝和按效果审批（若保留，标为有意的安全差异）

并在 G06 写明：**只要表里存在未批准的「缺口」，就不能签发「追平/完全等效」；G06 的 DSH 对照结论必须附这张表。**

---

### P0-3 修 §16 的验收口径：目前「C 已证明且 B 承诺」不能证明 DSH 等价

**位置：** [§16.5.1 L1207](./computer-use-design.zh-CN.md#1651-p0--59d-同初态实机对照)、[L1209](./computer-use-design.zh-CN.md#1651-p0--59d-同初态实机对照)、[§16.6 L1215–L1229](./computer-use-design.zh-CN.md#166-量化门槛和性能)、[L1184](./computer-use-design.zh-CN.md#165-真实模型配对试验)

**问题：**

- L1207 只要求「**C 已证明且 B 承诺**的每个场景」覆盖，B 不承诺的能力可以不计；这是产品范围选择，不是「与 DSH 100% 接近」的验收。
- L1209 自己承认「任何分组通过均不能外推为全平台完全等效」。
- 定量门槛是 99/98/95/90%，且允许「负容许差距」；没有定义「100% 接近」到底指方法覆盖、任务成功率，还是机制覆盖。
- 首次 Windows 验收没有可比较的 DSH 执行基线（L1184），因此 Windows 的 B/C 对照在开始时无法成立。
- 42A、45G、46B 等补 DSH 能力的工作是 P1 可选项；不交付它们时，基线本身就不具备完整对照面。

**建议修改：**

1. 把「B 承诺」的覆盖分母改成「05A 冻结范围内的 DSH 已证明能力」。未承诺项必须进入 DSH 差异表并标「未覆盖」，不得计为通过。
2. 在 §16.1 前定义清楚「接近」的可证伪定义；建议拆成三个独立结论：协议/能力矩阵覆盖、任务成功率非劣性、安全事件为零。不要用「100%」作单一指标。
3. 增加硬门槛：存在未获豁免的 DSH 能力缺口时，G06 只能出「范围受限的等价」，不能出「追平 DSH Computer Use」的结论。
4. Windows 在取得 DSH Windows 可核验构建前，明确标记「无 DSH 执行基线，不比较」；不要把绝对成功率当成等价证明。
5. P1 项若影响对照覆盖，必须在 05A 冻结前决定「纳入基线」还是「登记为主动差异」，不能等结果出来再决定。

---

## P1 · 需要决定「实现 / 主动差异 / 不承诺」的效果缺口

### P1-1 DSH 中文档已知道的 Windows 系统滚轮缺口

- 文档已写：[§4.2 L159](./computer-use-design.zh-CN.md#42-dsh-action-的复用与差异)、[§11 L693–L695](./computer-use-design.zh-CN.md#11-windows-provider-与-net-helper)、[§11 L695](./computer-use-design.zh-CN.md#11-windows-provider-与-net-helper) 的 55A。
- DSH 事实：`ResolveScroll` 使用 `SendInput` 移动指针并发送滚轮（[Input.cs L704](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/computer-use/cua-windows/native/entry/Input.cs#L704)）；AGH 冻结协议没有 `scroll` 的 `useSystemInput` 变体，只允许 UIA ScrollPattern 或定向窗口消息。
- 需要修改：若目标是 100%，要么设计 `scroll` 的系统输入变体（权限、前台命中、inputGap、取消/释放、C10 验收都要补齐）；要么在 DSH 差异表明确登记 `DSH-02` 为主动差异，并把 G06 的「追平」结论限定为「除已登记差异外」。当前 55A 已经在局部承认，但总表里没有，必须上移到总表。

### P1-2 动态 AX 动作范围比 DSH 窄

- DSH：未识别为属性写入的无参动作直接 `AXUIElementPerformAction`（[AXAccess.swift L500](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/computer-use/cua-macos/native/Sources/CuaNative/AXAccess.swift#L500)）。
- AGH：只有受信目录里登记、有执行器、风险已知的动作能执行；未知的只能展示名称（[§10.2 L588–L592](./computer-use-design.zh-CN.md#102-语义动作坐标与手势)）。45G 是 P1，可选项（[L957](./computer-use-design.zh-CN.md#102-语义动作坐标与手势)）。
- 影响：使用应用专有 AX 动作的界面，DSH 可以执行而 AGH 初始候选不能。建议要么把 45G 纳入基线并明确覆盖常见未知动作的策略，要么登记 `DSH-03` 缺口。不要把它写成「未知动作不能执行只是安全增强」——它就是能力差异。

### P1-3 AX 树默认值与单次上限

- DSH macOS 默认 5000 节点/50 深，最高 100000/512（[cua-macos/src/index.ts L72–L73](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/computer-use/cua-macos/src/index.ts#L72)、[ax-limits.ts](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/computer-use/cua-macos/src/ax-limits.ts)）。
- AGH 首轮 200/8，常规补到 12，协议上限 10000/100（[§10.1 L525](./computer-use-design.zh-CN.md#101-局部-ax-与独立窗口截图)、[cua/src/tool/protocol.ts L16](../../packages/computer-use/cua/src/tool/protocol.ts#L16)）。
- 文档没有把这两个数作为差异登记。渐进补读可以缓解默认低，但需要额外模型轮次，且单次上限仍低一个数量级。建议在 DSH 差异表加入 `DSH-04`，并至少补一组「同一窗口 DSH 默认一次读到的完整窗口 vs AGH 补读次数/成功率/延迟」的实测。若要 100% 对齐，考虑上调协议上限并验证响应字节限制；不要只写「翻倍至硬上限」。

### P1-4 长正文与截图预算

- AGH 默认正文 4096 UTF-8 字节，超过只能走 P1 的 46B（[§12 L705–L712](./computer-use-design.zh-CN.md#12-正文媒体和隐私)）。DSH 的 `maxRequestBytes` 默认 1 MiB（[config.ts L67](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/computer-use/cua/src/config.ts#L67)）。46B 未验收时，长文 typeText/setValue/paste 的能力缺口应明确登记，不能只写成 P1。
- AGH 兼容档截图每边 8–1456 像素、PNG 最多 128 KiB、封装后每层 256 KiB（[§10.1 L552–L555](./computer-use-design.zh-CN.md#101-局部-ax-与独立窗口截图)）。DSH 响应预算默认 32 MiB（[config.ts L71](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/computer-use/cua/src/config.ts#L71)），再由模型路由缩放。AGH 是否降低可读性需要实测。建议：
  - 把 `DSH-05` 列入差异表；
  - 在 41A/59D 增加「密集小字、表格、Canvas、Retina 长截图」的最终交付帧可读性对比，判据不是「截图返回成功」而是「目标可辨认/任务成功」；
  - 若目标是 100%，要么提高兼容档上限并验证，要么把「截图分辨率低于 DSH 导致可读性下降」记为主动差异。

### P1-5 重复按键

- DSH 支持对普通键重复 down（`HeldInputs.swift` 的 `repeatIfHeld`）。
- AGH 默认拒绝重复按下，42A 是 P1 可选，且「未验收路径保持关闭」（[§10.3 L663–L665](./computer-use-design.zh-CN.md#103-后台键盘与文本)、[L953](./computer-use-design.zh-CN.md#103-后台键盘与文本)）。
- 建议：若 100% 包含按键重复，把 42A 列入基线并加验收行 `DSH-06`；否则明确缺口。不要只用「可以多次调用 pressKey」掩盖语义差异。

### P1-6 给模型的指导与 DSH 的 computer-use skill 不等价

- DSH 提供 149 行的 computer-use skill（[computer-use.md](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/computer-use/cua/assets/computer-use.md)），含强制先读、Level 4 优先、用户占用时怎么做、失败恢复、系统输入和交接规则；还有各平台 guidance。
- 本设计只承诺「简短指南」，给的是 [§8 L319–L321](./computer-use-design.zh-CN.md#8-模型决策与失败恢复) 的一小段。即使通用 prompt 通道复用正确，也没有任何验收条款要求模型任务成功率不低于 DSH。
- 建议登记 `DSH-07`；把 DSH skill 的可迁移部分做成 AGH 版 skill 或工具附带指导，并在 59A/59D 比较同一模型下的提前停止率、错误操作率、任务成功率。若只保留短指南，就把它列为「有意精简」，不要同时声称 100% 模型行为等价。

### P1-7 更严格的安全规则是有价值的设计，但必须计入差异

AGH 的隐私遮罩、敏感字段拒绝、按效果审批、正文用途绑定等要求会拒绝 DSH 可能允许的读取/写入（例如 [§10.1 L540–L544](./computer-use-design.zh-CN.md#101-局部-ax-与独立窗口截图)、[§10.2 L583](./computer-use-design.zh-CN.md#102-语义动作坐标与手势)、[§12 L705–L718](./computer-use-design.zh-CN.md#12-正文媒体和隐私)）。建议在差异表登记 `DSH-08`，写清是「有意安全增强」，并让 59D/G06 声明「不追求与 DSH 完全相同的可执行范围」。这样结论才自洽。

---

## P2 · 表述与覆盖面的小问题

1. **§10.1 L525 的上限表述要补上 AGH 的协议上限。** 原文写 DSH 「上限 100000、512」，同一段又说 AGH 的 native 上限 10000/100。建议写成明确对比句，避免读者以为 AGH 也能到 100000/512。

2. **§4.2 L155 与 §10.3 的 Mac 键盘范围。** L155 说 DSH macOS 按键只带应用、AGH 当前 Mac 声明要求窗口；§10.3 又写 `pressKey`/`sendKeyEvent` 接受应用或窗口。建议在任务 42 的交付和验收里明确「Mac app 级范围恢复」，否则这会是一个没有签收行的差异。

3. **§16.1 的 59C 方法表覆盖不到 DSH 的非 32 方法能力。** DSH 还有 `cua_run_code`、持久 PTC、computer-use skill、`getHeldInputs`/`releaseHeldInputs` 等。至少要在文中指出：59C 的 25+7 表只用于方法对照，不代表 DSH 全能力对照；非方法能力统一放进 P0-2 的差异表。

4. **P1 可选项与「100%」的关系。** 42A/45G/46B/55A 现在都是 P1。建议在每个 P1 项旁写明「不纳入本项时在 DSH 能力差异表中登记为缺口，并禁止使用 100% 追平的结论」。

5. **§16.1 L1073 的「主动拒绝仅计安全用例」与能力覆盖的关系。** 需要明确：安全正确拒绝不能抵消 DSH 能完成但 B 不支持的能力缺口；否则统计上会掩盖 P1 节的差异。

---

## 建议交给修改者的最小改动顺序

1. 先加 P0-1 的范围声明、P0-2 的差异表模板和 P0-3 的验收口径（文档层面，改动小，影响结论）。
2. 再决定 P1-1 Windows 系统滚轮、P1-2 动态 AX 动作、P1-3 树上限、P1-4 文本/截图、P1-5 重复按键是「实现」还是「主动差异」。
3. 最后把每个决定落到 05A 冻结范围、59C/59D 证据和 G06 签收条件里。
