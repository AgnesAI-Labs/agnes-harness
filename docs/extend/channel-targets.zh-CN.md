# 让插件服务接收渠道私聊

[English](channel-targets.md) | 简体中文

[插件作者工具包](README.zh-CN.md) · [插件托管会话](managed-sessions.zh-CN.md) · [编写 IM 渠道插件](channel-plugins.zh-CN.md)

作用域为 profile 的进程内托管服务，可以接收主人在私聊里发给渠道机器人的文字，并向这个私聊发回文字或按钮；主人点击这些按钮，点击会送回服务。服务本身不持有平台客户端或凭据：连接由已安装的渠道插件维持，Host 把一个已配对的私聊交给一个服务。主人使用本地管理 RPC 完成私聊配对后，服务才会收到消息。

## 声明

在 `capabilities.managedServices` 里给托管服务加上 `channelTargets: true`。信任审核会显示能力项 `channelTargets:profile:<id>`。能力哈希覆盖这个标记，新增它需要重新信任。没有这个标记时，`init.channels` 上的每个调用都以 `CAPABILITY_DENIED` 拒绝。

```json
{ "id": "desk", "scope": "profile", "artifact": { "kind": "in-process" }, "channelTargets": true, "...": "..." }
```

渠道插件无需改动：任何已安装的渠道都能承载配对。

## 配对私聊

1. 从经过身份验证的本地客户端调用 `_agnes/v1/channels.pairing`，传入 `action: "targets"`，查询可配对的服务。
2. 调用同一方法，传入 `action: "mint"`、渠道扩展和实例 ID、目标服务的所属方和服务名，以及操作 ID。完成原生审批后，使用同一个操作 ID 重试。配对码形如 `XXXX-XXXX`，只返回一次，一小时内有效。
3. 在要配对的私聊里把配对码发给机器人。机器人会在这个私聊里确认，发送者成为配对的主人。

一个服务最多一个配对；一个私聊要么绑定到 AGH 会话，要么配对给服务，不能同时两样。被随包插件整个认领的实例（例如某个应用的专用机器人）在认领期间不配对任何私聊、不记回执；已有配对的实例不能被整个认领，请给随包插件单独的机器人实例。没有等待中的配对码时，形似配对码的消息照常走会话路径。同一个机器人连续收到五次错误的配对码，它等待中的配对码全部作废。向同一个本地管理接口传入 `action: "revoke"` 和配对 ID，即可删除配对。

## 使用

`start(init)` 收到 `init.channels`，即 [ManagedChannelTargets](../../packages/extension-api/src/channel-targets.ts) 接口。

```ts
init.channels.onEvent(async (event) => {
  // event.origin 总是 'owner'：只有已配对发送者的文字和点击会送达。
  if (event.kind === 'action') {
    // event.messageId 是 send 返回的编号；核对 event.actionId 是否是那条消息给出的按钮。
    return
  }
  await init.channels.send(event.pairingId, {
    deliveryKey: `reply:${event.eventId}`,
    title: '已记下',
    text: event.text,
    actions: [
      { id: 'done', label: '完成', style: 'primary' },
      { id: 'later', label: '稍后' },
    ],
  })
})
init.channels.onPairingChange(async () => console.log(await init.channels.pairing()))
```

| 调用 | 作用 |
| --- | --- |
| `pairing()` | 返回本服务的配对或 `undefined`：配对 id、实例、渠道、主人与私聊 id、标签、机器人是否在线，以及 `textChars`，即一次发送的 `text` 最多可带的字符数。 |
| `onEvent(handler)` | 接收主人事件：`message`（渠道报告了它回复或引用的消息时带 `quotedMessageId`），或点击产生的 `action`。服务未运行时到达的事件会保留：机器人告诉主人服务恢复后会自动转交（十分钟内最多提醒一次），服务注册处理函数时宿主再投递。处理函数抛错时，一次投递在约十秒内共尝试三次；之后宿主重投，累计五次投递失败后停放（见[回执](#回执)）。 |
| `onPairingChange(handler)` | 配对建立、撤销或删除后调用。 |
| `send(pairingId, { deliveryKey, text, title?, actions? })` | 向已配对私聊发一条消息，返回平台消息 id。`deliveryKey`（1–256 个字符）让重试安全：已送达的键直接返回同一个消息 id，不会重发。不带 `actions` 时发文字，`title` 作为加粗首行；带 `actions` 时发卡片，不支持卡片的渠道收到同样内容的编号文字。 |
| `watchSession(pairingId, sessionId)` | 5.15.0 新增。监听本服务所拥有会话的原生人工提问与审批。 |
| `update(pairingId, messageId, input)` | 5.15.0 新增。用 `{ text, title?, actions? }` 替换本服务已发送到当前配对的消息，不接受新的目标地址。 |
| `delivery(pairingId, deliveryKey)` | 返回 `delivered`（带消息 id）、发送进行中时的 `pending`，或没有确认结果时的 `unknown`：这个键从未发送、发送未获确认，或记录已超过七天。`failed` 是类型里为明确失败保留的状态，当前渠道桥不会返回。 |
| `unpair(pairingId)` | 解除配对。 |

## 回执

5.21.0 新增。宿主持久记下事件的来源与原文之后，事件会带上 `receiptId`（1–256 个字符）。只有配对到托管服务的事件才带回执。原文由宿主保管；把这个 id 作为 `ownerMessage` 传给[`admitInput`](managed-sessions.zh-CN.md#准入主人的输入)，不要传原文。

- `onEvent` 处理函数正常返回即确认该事件。处理函数抛错时，一次投递在约十秒内共尝试三次；仍然抛错则回执保持待处理，服务注册处理函数时以及每五分钟，宿主会用同一个 `receiptId` 再投同一事件。请按 `eventId` 或 `receiptId` 去重。累计五次投递失败后回执转为停放，主人在 Web 上能看到，并可重投或丢弃。
- 服务启动时也会重投，所以事件记下之后、你确认之前崩溃，不会丢事件。
- 已配对私聊里的卡片点击同样带回执。点击回执的原文是本服务发出时（或最近一次 `update` 替换后）该按钮的文字；像主人打字一样作为 `ownerMessage` 准入。宿主开始记录按钮之前发出的卡片，点击不产生回执，机器人会提示主人在最新的卡片上选择或到 Web 处理。
- 已确认的回执在三十天内仍可准入。超过期限，或主人重新配对后，`admitInput` 返回 `needsOwner`（`receiptUnknown` 或 `pairingChanged`），原文不会进会话。
- 一张回执只属于一个服务和一个配对，且只能准入一次。

宿主报告的 API 版本包含回执之前，事件不带 `receiptId`；服务未运行时到达的消息不保留（机器人提醒主人稍后重发），处理函数抛错共尝试三次。

## 按钮

- `textChars` 是渠道文字上限减去平台预留的 395 个字符，用来容纳平台自己加的内容：`title` 行，以及不支持卡片的渠道上的按钮列表。因此长度恰为 `textChars` 的 `text` 总能发出。
- `actions` 含 1–6 个按钮。每个 `id` 为 1–64 个 `A-Z a-z 0-9 : _ -` 字符，同一条消息内不重复；每个 `label` 为 1–40 个字符、不含换行；`style` 为 `primary`、`default` 或 `danger`。`title` 为 1–100 个字符、不含换行。
- 只有配对主人在已配对私聊里点击本服务七天内发出的消息，点击才以 `{ kind: 'action', messageId, actionId, ... }` 送达；其他点击被丢弃，也不会进入 AGH 会话。
- Host 记录每条已发消息的按钮，只用来给点击回执取文字。仍请核对 `actionId` 是被点消息给出的按钮之一；点击等同主人打字，不授予更多权限。

## 拒绝

被拒绝的调用以[插件托管会话](managed-sessions.zh-CN.md#拒绝)里描述的 JSON-RPC 错误形状 reject，`data.code` 说明原因：

- `NOT_PAIRED`：配对不存在，或属于另一个服务。
- `CHANNEL_UNAVAILABLE`：机器人当前未连接，或同一个键的发送还在进行。
- `TOO_LARGE`（错误为 `INVALID_PARAMS`）：`text` 超过 `textChars`，渠道实际收到的消息超过渠道文字上限，或在支持卡片的渠道上组好的卡片超过卡片大小上限。
- 不带其他代码的 `INVALID_PARAMS`：`title` 或 `actions` 超出“按钮”一节的限制。
- `OUTCOME_UNKNOWN`：平台没有确认这次发送；用同一个键重试之前先读 `delivery`。

## 生命周期

- 配对属于注册该服务的插件包和插件行，跨重启和升级保留。删除插件包会删除它的配对和送达记录；之后以同一 id 重新安装的包从未配对状态开始。
- 修改机器人的凭据引用或平台账号会结束它的配对。删除渠道插件也会结束它的配对。
- 服务停止或停用期间配对保留，期间到达的事件会持久记录为 `pending` 回执，待服务启动并注册 `onEvent` 后重新投递。
