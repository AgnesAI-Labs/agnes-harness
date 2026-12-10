# ClawLens

Agent observability and guardrails for the AGH Harness workbench.

## What this is

ClawLens is a local plugin for the AGH Harness workbench. It records the tool calls an agent makes, scores each call for risk, and keeps the result in a local audit log so an operator can review it later. Guardrails created from real activity decide whether a matching call is blocked, paused for approval, or allowed with a local notification.

The plugin registers one tool with the harness: `approvalGrants.list`. It answers which approvals can still be reused right now: every `require_approval` guardrail an operator has already approved, together with its scope, its grant time and its expiry, so the same permission is not requested again on every call.

## Installation

```bash
agh package add @nk3750/agh-clawlens
```

Node.js 22 or newer is required.

## Configuration

| Setting | Default | What it controls |
|---|---|---|
| `approvalGrantsPath` | `~/.openclaw/clawlens/approval-grants.json` | Where approval grant records are read from. |

`approvalGrantsPath` is passed in through the plugin context; when it is unset the default path is used.

## Usage

Call `approvalGrants.list` with any of these inputs:

| Input | Type | Default | Meaning |
|---|---|---|---|
| `agentId` | string | none | Only return grants for this agent. |
| `toolName` | string | none | Only return grants matching this tool name. |
| `status` | string | `all` | One of `granted`, `expired`, `revoked`, `unknown`, `all`. |
| `limit` | integer | `100` | Maximum number of grants, capped at 500. |

Sample result:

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

Grants are ordered by status, with usable grants first, then unknown, expired and revoked; inside one status the nearest expiry comes first.

## Permissions and safety

- Read-only access to the local approval grant file, with the permissions of the user running the harness.
- Results carry the guardrail pattern and grant timestamps; raw tool parameters stay in the audit log.
- Revoking a grant happens in the ClawLens guardrail view, so the tool surface stays read-only.
- The audit log and the grant file live in the local profile directory; treat them like any other sensitive development log.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `total` is 0 and nothing failed | the grant file does not exist yet and is reported as an empty list | check that `approvalGrantsPath` points at the expected file |
| the error mentions JSON parsing | the grant file is corrupted | restore the file from a backup |
| a grant shows `unknown` | the record has no recognisable status field | approve the guardrail again from the ClawLens view so a status is written |
| the error mentions `ctx.tools.register` | the host did not provide the tool registration API | load the plugin in an AGH Harness that exposes tool capabilities |
