# OpenClaw Code Agent

## 这是什么

OpenClaw Code Agent 把 Claude Code、Codex、OpenCode 作为受管后台编码会话跑在聊天里。计划评审、会话生命周期、隔离 git worktree，以及合并或提 PR 的后续动作，都留在发起会话的同一个话题里。

本包为 AGH Harness 工作台注册五个会话工具：`agent_repo_policy`、`agent_report_outcome`、`agent_session_action`、`agent_stats`、`agent_worktree_status`。

## 安装

```bash
agh package add openclaw-code-agent
```

安装完成后重启工作台，工具才会注册并对智能体可见。

## 配置

在插件条目里配置 `openclaw-code-agent`：

- `defaultWorkdir`：最常用的 git 仓库根目录。
- `defaultHarness`：`claude-code`、`codex` 或 `opencode`。
- `defaultWorktreeStrategy`：`delegate`、`ask`、`off`、`manual`、`auto-merge` 或 `auto-pr`。

工作树隔离默认是 `delegate`，所以 `defaultWorkdir` 通常是 git 仓库。非 git 目录请把 `defaultWorktreeStrategy` 设为 `off`。

## 使用

从聊天里发起会话，然后用这五个工具：

- `agent_repo_policy`：查看、设置、重置单个仓库的合并与 PR 策略。
- `agent_report_outcome`：会话结束后记录带验证凭据的结构化任务结论。
- `agent_session_action`：对运行中的会话执行压缩、评审、引导或中断。
- `agent_stats`：给出时长、花费、token 与用量限额窗口。
- `agent_worktree_status`：给出工作树沙箱的生命周期状态。

清理已解决的工作树之前，先跑一次 `agent_worktree_status`。

## 权限与安全

插件会启动本地编码后端与 git 工具，启用前请确认它需要的后端与仓库访问范围。会话动作只作用于运行中的会话，已结束的会话需要显式恢复。任务结论会连同验证凭据一起记录，合并与提 PR 的后续动作受每仓库策略约束。

## 故障排查

- 安装后看不到工具：重启工作台，确认包已启用。
- `agent_session_action` 提示会话未运行：先恢复该会话。
- `agent_worktree_status` 报 `cleanup failed`：手动检查工作树后重试清理。
- 在非 git 目录发起会话失败：把工作树策略设为 `off`，或改在 git 仓库里发起。
