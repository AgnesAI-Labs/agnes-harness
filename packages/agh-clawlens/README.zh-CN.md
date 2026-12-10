# ClawLens

面向 AGH Harness 工作台的智能体可观测性与护栏插件。

## 这是什么

ClawLens 是运行在本机的 AGH Harness 工作台插件。它记录智能体发起的每一次工具调用，为调用评估风险，并把结果写进本机审计日志，方便操作者事后回看。由真实活动创建的护栏会决定匹配到的调用是被阻断、转人工审批，还是放行并留下本地通知。

插件向 Harness 注册一个工具：`approvalGrants.list`。它回答的是“现在还有哪些审批可以复用”：凡是操作者已经批准过的 `require_approval` 护栏，都会连同作用范围、批准时间和失效时间一起返回，同一件事不必每次调用都重新弹一遍审批。

## 安装

```bash
agh package add @nk3750/agh-clawlens
```

运行环境需要 Node.js 22 或更高版本。

## 配置

| 配置项 | 默认值 | 作用 |
|---|---|---|
| `approvalGrantsPath` | `~/.openclaw/clawlens/approval-grants.json` | 审批授权记录的读取路径。 |

`approvalGrantsPath` 通过插件上下文传入；留空时使用默认路径。

## 使用

调用 `approvalGrants.list` 时可以带以下入参：

| 入参 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `agentId` | 字符串 | 无 | 只返回该智能体的授权。 |
| `toolName` | 字符串 | 无 | 只返回匹配该工具名的授权。 |
| `status` | 字符串 | `all` | 取值为 `granted`、`expired`、`revoked`、`unknown`、`all`。 |
| `limit` | 整数 | `100` | 返回条数上限，最多 500 条。 |

返回示例：

```json
{
  "grants": [
    {
      "id": "ag_01",
      "ruleId": "gr_01",
      "agentId": "main",
      "toolName": "exec",
      "pattern": "git push *",
      "status": "granted",
      "grantedAt": "2026-05-01T09:00:00.000Z",
      "expiresAt": "2026-05-02T09:00:00.000Z",
      "grantedBy": "operator"
    }
  ],
  "total": 1,
  "returned": 1,
  "filters": { "agentId": "main", "toolName": null, "status": "all" },
  "storePath": "/home/me/.openclaw/clawlens/approval-grants.json",
  "generatedAt": "2026-05-01T10:00:00.000Z"
}
```

授权按状态排序：可用授权排在最前，其后是状态未知、已过期、已撤销；同一状态内按失效时间从近到远排列。

## 权限与安全

- 对本地审批授权文件只读访问，权限边界与运行 Harness 的系统用户一致。
- 返回内容只包含护栏匹配模式与授权时间戳，工具参数原文留在审计日志里。
- 吊销授权在 ClawLens 的护栏管理界面完成，工具面保持只读。
- 审计日志与授权文件都存放在本机用户目录，请按敏感开发日志对待。

## 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `total` 为 0 且没有报错 | 授权文件尚不存在，按空清单返回 | 确认 `approvalGrantsPath` 指向预期文件 |
| 报错信息提到 JSON 解析失败 | 授权文件内容损坏 | 用备份恢复该文件 |
| 某条授权状态显示 `unknown` | 记录里没有可识别的状态字段 | 在 ClawLens 护栏界面重新批准一次，写入带状态的记录 |
| 报错信息提到 `ctx.tools.register` | 宿主环境未提供工具注册接口 | 在支持工具能力的 AGH Harness 中加载插件 |
