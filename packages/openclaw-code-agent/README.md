# OpenClaw Code Agent

## What this is

OpenClaw Code Agent runs Claude Code, Codex, and OpenCode as managed background coding sessions from chat. Plan review, session lifecycle, isolated git worktrees, and merge or pull-request follow-through all stay in the originating thread.

This package registers five session tools for the AGH Harness workbench: `agent_repo_policy`, `agent_report_outcome`, `agent_session_action`, `agent_stats`, and `agent_worktree_status`.

## Installation

```bash
agh package add openclaw-code-agent
```

Restart the workbench after installation so the tools are registered and visible to the agent.

## Configuration

Configure the plugin entry for `openclaw-code-agent`:

- `defaultWorkdir`: the git repository root you use most often.
- `defaultHarness`: `claude-code`, `codex`, or `opencode`.
- `defaultWorktreeStrategy`: `delegate`, `ask`, `off`, `manual`, `auto-merge`, or `auto-pr`.

Worktree isolation defaults to `delegate`, so `defaultWorkdir` is normally a git repository. For non-git directories set `defaultWorktreeStrategy` to `off`.

## Usage

Start a session from chat, then work with the five tools:

- `agent_repo_policy` shows, sets, or resets the merge and pull-request policy of one repository.
- `agent_report_outcome` records a structured task outcome with verification receipts after a session ends.
- `agent_session_action` compacts, reviews, steers, or interrupts a running session.
- `agent_stats` reports duration, cost, tokens, and usage-limit windows.
- `agent_worktree_status` reports the lifecycle state of a worktree sandbox.

Run `agent_worktree_status` before cleaning up resolved sandboxes.

## Permissions and safety

The plugin launches local coding harnesses and git tooling, so review the harness and repository access it needs before enabling it. Session actions apply only to running sessions; finished sessions are resumed explicitly. Task outcomes are recorded with verification receipts, and merge or pull-request follow-through is governed by the per-repository policy.

## Troubleshooting

- Tools are missing after installation: restart the workbench and confirm the package is enabled.
- `agent_session_action` reports that the session is not running: resume the session first.
- `agent_worktree_status` reports `cleanup failed`: inspect the worktree manually before retrying cleanup.
- A launch outside a git repository fails: set the worktree strategy to `off` or run from a git repository.
