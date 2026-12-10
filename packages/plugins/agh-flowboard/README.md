# FlowBoard

## What this is

FlowBoard is a local project workspace for agent teams: projects, a Kanban task board, project rule sections, and a dashboard that serves all of it over HTTP on loopback.

This package connects that dashboard to the AGH Harness workbench. It registers one tool, `flowboard`, so an agent can read the workspace manifest, one agent's assignment state, and a project rule section at the moment it needs them.

## Installation

Requirements:

- Node.js 20 or newer; the plugin uses the global `fetch`.
- A FlowBoard dashboard running on the same machine, by default at `http://127.0.0.1:18700`.

Install the package into the workbench:

```bash
agh package add agh-flowboard
```

Restart the workbench session after installation so the harness loads the plugin entry and calls `ctx.tools.register`.

## Configuration

Configuration is optional; the defaults target a stock local FlowBoard install.

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `dashboardUrl` | string | `http://127.0.0.1:18700` | Base URL of the FlowBoard dashboard. `http` and `https` are accepted. |
| `agentId` | string | unset | Default agent id for the `status` action. |
| `timeoutMs` | number | `10000` | Per-request timeout in milliseconds. |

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

## Usage

The tool is named `flowboard` and takes one required field, `action`.

| Action | Extra fields | Returns |
| --- | --- | --- |
| `info` | none | The dashboard manifest from `GET /api/info`: version, ports, and feature flags. |
| `status` | `agentId` (optional when configured) | The agent's current project, claim, and lease state from `GET /api/status`. |
| `rules` | `project`, `section` | One project rule section from `GET /api/projects/:name/rules/:section`. |

Example calls:

```json
{ "action": "info" }
{ "action": "status", "agentId": "claude" }
{ "action": "rules", "project": "flowboard", "section": "kanban" }
```

Every successful call returns `{ "ok": true, "action": "...", "data": ... }`, where `data` is the JSON document the dashboard returned. A failed call raises a tool error that carries the HTTP status in its message.

## Permissions and safety

- Every call is a read-only HTTP `GET` against the configured dashboard URL; project files, shell commands, and the task database stay outside this plugin.
- The default target is loopback (`127.0.0.1:18700`). A non-loopback `dashboardUrl` sends the request off the machine, so point it at a dashboard that already enforces its own authentication.
- The agent id travels as the `x-openclaw-agent-id` header and as the `agentId` query parameter. It is attribution for the dashboard, and the dashboard's own policy remains the authority.
- Redirects are refused, so a dashboard response cannot bounce the request to another host.
- The tool schema rejects unknown fields, and each action validates its required inputs before any request is sent.

## Troubleshooting

**`ECONNREFUSED` or "FlowBoard request failed"** — the dashboard is not listening on the configured URL. Start FlowBoard, or set `dashboardUrl` to the port the dashboard actually uses.

**`401` or `403`** — the dashboard requires authentication for the caller's origin. Use a loopback URL, or complete the dashboard's own sign-in flow and retry.

**"flowboard status needs an agent id"** — pass `agentId` in the tool input or set it in the plugin configuration.

**`404` on `action=rules`** — the project name or the rule section does not exist. Call `action=info` first, check the project list, then use a section name the project serves.

**Requests time out** — raise `timeoutMs`, or check that the dashboard process is healthy; a cold start can be slow on the first request.
