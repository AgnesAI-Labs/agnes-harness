# 侧栏入口能力（tool:sidebar）

## 这是什么

`tool:sidebar` 是 AGH Harness 工作台提供给插件的能力面。插件可以往工作台左侧栏注册入口，入口带标题、图标、排序、分组、角标和面板地址；用户点击入口后，宿主在主区域打开对应面板，并把该入口标记为激活状态。

这一面把「插件具备的能力」和「用户在界面上找得到这个能力」接起来。以记忆插件为例：记忆读写通过 `ctx.tools.register` 暴露成模型可调用的工具，记忆星云面板通过本能力挂到侧栏，两条注册互不影响。

入口在运行时可变：插件可以更新标题与角标、按条件隐藏、或注销入口；隐藏与注销立即生效，已打开的面板随之收起。

## 安装

本能力内置于 AGH Harness 工作台，升级工作台即获得，插件侧随工作台升级自动可用。

安装使用本能力的插件：

```bash
agh package add nebula-memory
```

插件在 `agnes.plugins[]` 里声明 `export` 与 `apply(ctx)`，宿主加载插件时把 `ctx.sidebar` 注入进来。

## 配置

`ctx.sidebar.register(entry)` 的入口字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 入口唯一标识，重复注册直接报错 |
| `title` | `string` | 是 | 侧栏显示名称 |
| `titleLocales` | `Record<string, string>` | 否 | 多语言标题，键是语言标签，如 `zh-CN` |
| `icon` | `string` | 否 | 图标名或同源图片地址 |
| `order` | `number` | 否 | 排序值，越小越靠前，默认 `100` |
| `group` | `string` | 否 | 分组名，同组入口相邻显示 |
| `url` | `string` | 否 | 面板地址，同源路径或 `https://` 地址 |
| `badge` | 函数 | 否 | 返回角标文本；返回空值时不显示 |
| `visible` | 函数 | 否 | 返回布尔值；返回 `false` 时隐藏入口并收起面板 |
| `metadata` | `Record<string, unknown>` | 否 | 插件自用元数据，宿主原样透传 |

`url` 与 `render` 至少提供一个，宿主优先按 `url` 内嵌渲染面板。

## 使用

注册入口，并在插件卸载时注销：

```js
export function apply(ctx) {
  const dispose = ctx.sidebar.register({
    id: 'nebula-memory',
    title: 'Memory Nebula',
    titleLocales: { 'zh-CN': '记忆星云', en: 'Memory Nebula' },
    icon: 'sparkles',
    order: 40,
    url: '/plugins/nebula-memory/panel',
    badge: () => ctx.memory?.pending?.() ?? undefined,
  })

  ctx.on('dispose', dispose)
}
```

常用调用：

| 调用 | 作用 |
| --- | --- |
| `ctx.sidebar.register(entry)` | 注册入口，返回注销函数 |
| `ctx.sidebar.update(id, patch)` | 局部更新入口，例如换标题或角标 |
| `ctx.sidebar.remove(id)` | 注销入口 |
| `ctx.sidebar.list()` | 按 `order` 排序返回当前入口 |
| `ctx.sidebar.open(id)` | 以代码方式打开入口面板 |
| `ctx.sidebar.close()` | 收起当前面板 |
| `ctx.sidebar.getActive()` | 读取当前激活入口的 `id` |
| `ctx.sidebar.subscribe(listener)` | 订阅入口快照变化，返回取消订阅函数 |

## 权限与安全

- 入口 `url` 只接受同源路径与 `https://` 地址，其余协议在注册时被拒绝。
- 面板内容在宿主沙箱内渲染，不继承插件的运行权限。
- `badge` 与 `visible` 在宿主渲染循环里调用，保持轻量与无副作用。
- 入口 `id` 以插件包名作前缀，避免多个插件相互覆盖。
- 注销函数与 `ctx.on('dispose')` 绑定，插件卸载后不留残留入口。
- 单个订阅者抛错会被隔离，不影响其他订阅者与侧栏渲染。

## 故障排查

| 现象 | 排查方向 |
| --- | --- |
| 装上插件后侧栏没有入口 | 检查 `apply(ctx)` 里是否真的调用了 `ctx.sidebar.register`，以及注册是否落在未执行的异步分支里 |
| 注册时报 id 重复 | 同一次会话里同一个 `id` 注册了两次，改用包名加业务名的组合 |
| 入口在但点了没反应 | 检查 `url` 是否同源、宿主是否能访问该路径 |
| 入口突然消失 | `visible` 返回了 `false`，或插件触发了 `remove` |
| 角标不更新 | `badge` 依赖的状态变化后调用 `ctx.sidebar.update(id, {})`，或把状态接入 `subscribe` 通知范围 |
