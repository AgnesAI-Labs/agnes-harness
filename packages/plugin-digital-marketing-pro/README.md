# Digital Marketing Pro

## What this is

Digital Marketing Pro is an AGH Harness plugin for marketing agencies and in-house teams. It organizes 164 skills and 24 specialist agents around one 12-Part Strategy Flow, so every brand runs the same auditable sequence: client intake, external research, strategy documents, channel plans, execution artefacts and a continuous improvement loop.

The plugin also ships a `skill-helper` tool. The model uses it to list bundled skills or fetch one skill's trigger description and markdown body by name at run time, instead of loading every skill body into context.

## Installation

```bash
agh package add digital-marketing-pro
```

After installation the plugin's skills are available to the harness and the `skill-helper` tool is registered automatically.

## Configuration

The plugin needs no extra configuration to run. Brand state lives in a workspace under the harness plugin data folder. Move or clear that folder before running the brand setup skill if you need a clean start.

Optional platform integrations (advertising, email, CRM and search-data services) read keys from the environment variables owned by those services; the plugin does not store them.

## Usage

Ask in plain words and the harness routes to the right skill. For example:

- "set up a new brand" — creates the brand profile every skill reads.
- "build the Q3 campaign plan" — a multi-channel plan with budget, timeline and KPIs.
- "why did our traffic drop" — a site-wide SEO audit ranked by priority.
- "check this before we publish" — a scored pre-publish quality gate.
- "how many visitors per variant" — an A/B test plan computed by script.

You can also call the `skill-helper` tool directly:

- `{ "action": "list" }` returns every skill with its id, name and description.
- `{ "action": "get", "name": "<skill-id>" }` returns that skill's metadata and markdown body.

## Permissions and safety

- Live writes require a single-use approval record and an explicit typed confirmation before the plugin acts.
- Connectors read credentials from environment variables and never ask for keys in chat.
- No MCP server is enabled by default; connecting a service is a deliberate user action.
- Access logs are read locally and are not uploaded.
- AI involvement is disclosed, with content provenance where the format supports it.

## Troubleshooting

- **Skills do not appear** — confirm `agh package add digital-marketing-pro` ran and the harness exposes `ctx.skills.register`.
- **`skill-helper` returns an unknown skill** — run `{ "action": "list" }` first and use the exact id it returns.
- **The brand folder is empty** — make sure the harness plugin data folder is writable, then run the brand setup skill again.
