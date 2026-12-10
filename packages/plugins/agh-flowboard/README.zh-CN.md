# FlowBoard

## 这是什么

FlowBoard 是面向智能体团队的本机项目工作台：包含项目、看板任务、项目规则分节，以及通过 loopback HTTP 提供这些内容的仪表盘。

本包把该仪表盘接入 AGH Harness 工作台，注册一个名为 `flowboard` 的工具。智能体可以在需要时读取工作区清单、单个智能体的任务状态，以及某个项目的规则分节。

## 安装

环境要求：

- Node.js 20 或更高版本；插件使用全局 `fetch`。
- 同一台机器上已运行的 FlowBoard 仪表盘，默认地址为 `http://127.0.0.1:18700`。

安装到工作台：

```bash
agh package add agh-flowboard
```

安装后重启工作台会话，让 Harness 加载插件入口并调用 `ctx.tools.register`。

## 配置

配置可以省略，默认值对应一台标准本机 FlowBoard。

| 字段 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `dashboardUrl` | string | `http://127.0.0.1:18700` | FlowBoard 仪表盘的基础地址，支持 `http` 与 `https`。 |
| `agentId` | string | 空 | `status` 动作使用的默认智能体 id。 |
| `timeoutMs` | number | `10000` | 单次请求超时，单位毫秒。 |

```json
{
  "plugins": {
    "agh-flowboard": {
      "dashboardUrl": "http://127.0.0.1:18700",
      "agentId": "claude",
      "timeoutMs": 10000
    }
  }
}
```

## 使用

工具名为 `flowboard`，只有一个必填字段 `action`。

| 动作 | 额外字段 | 返回内容 |
| --- | --- | --- |
| `info` | 无 | 来自 `GET /api/info` 的仪表盘清单：版本、端口与功能开关。 |
| `status` | `agentId`（已在配置中设置时可省略） | 来自 `GET /api/status` 的当前项目、认领与租约状态。 |
| `rules` | `project`、`section` | 来自 `GET /api/projects/:name/rules/:section` 的单个项目规则分节。 |

调用示例：

```json
{ "action": "info" }
{ "action": "status", "agentId": "claude" }
{ "action": "rules", "project": "flowboard", "section": "kanban" }
```

每次成功调用返回 `{ "ok": true, "action": "...", "data": ... }`，其中 `data` 是仪表盘返回的 JSON 文档。调用失败会抛出工具错误，消息中带有 HTTP 状态码。

## 权限与安全

- 每次调用都是对配置地址的只读 HTTP `GET` 请求；项目文件、shell 命令与任务数据库都在本插件的作用范围之外。
- 默认目标是 loopback（`127.0.0.1:18700`）。把 `dashboardUrl` 指向非 loopback 地址会让请求离开本机，此时应指向已经启用自身鉴权的仪表盘。
- 智能体 id 通过 `x-openclaw-agent-id` 请求头与 `agentId` 查询参数传递，用于仪表盘的归属标记，最终判定仍由仪表盘自身的策略负责。
- 插件拒绝跟随重定向，仪表盘的响应无法把请求转到其他主机。
- 工具 schema 拒绝未知字段，每个动作在发起请求前先校验自己的必填输入。

## 故障排查

**出现 `ECONNREFUSED` 或「FlowBoard request failed」** — 仪表盘没有监听配置的地址。启动 FlowBoard，或把 `dashboardUrl` 改成仪表盘实际使用的端口。

**出现 `401` 或 `403`** — 仪表盘要求调用来源通过鉴权。改用 loopback 地址，或完成仪表盘自身的登录流程后重试。

**出现「flowboard status needs an agent id」** — 在工具输入里传 `agentId`，或在插件配置中设置它。

**`action=rules` 返回 `404`** — 项目名或规则分节不存在。先调用 `action=info` 查看项目列表，再使用该项目实际提供的分节名。

**请求超时** — 提高 `timeoutMs`，或检查仪表盘进程是否健康；首次请求时冷启动可能较慢。
