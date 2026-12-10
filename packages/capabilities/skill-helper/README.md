# Skill Helper

## What this is

`skill-helper` is a harness capability that registers one read-only tool with the id `skill-helper`.

- With `skill` alone it returns the skill's `SKILL.md` front matter, the markdown files that skill ships, and the document body.
- With `skill` and `reference` it returns the text of one reference file inside that skill directory.

Every path is resolved against the configured skill roots, confined to the resolved skill directory, and capped in size.

## Installation

```bash
agh package add @agh/capability-skill-helper
```

The package declares its plugin entry in `agnes.plugins`; the AGH Harness workbench registers `skill-helper` under `ctx.tools` when the package loads. The entry declares `inject: ["tools"]`, so a scripted call from another package waits for the `tools` service before reading the tool.

## Configuration

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `skillsRoot` | string or string array | `skills`, `.agh/skills` | Directories searched for skill folders. Relative values resolve against `workspaceRoot`. |
| `workspaceRoot` | string | the workbench workspace root | Base directory for relative skill roots. |
| `maxBytes` | number | `262144` | Upper bound on any single file this tool returns. |

Set them in the workbench package configuration, or pass them to `apply(ctx, options)` when loading the entry yourself.

## Usage

Tool input:

```json
{ "skill": "mstar-artifacts", "reference": "references/plan-files-and-reports.md" }
```

Index result:

```json
{
  "ok": true,
  "capability": "tool:skill-helper",
  "skill": "mstar-artifacts",
  "root": "/workspace/skills",
  "files": ["SKILL.md", "references/plan-files-and-reports.md"],
  "frontmatter": { "name": "mstar-artifacts", "description": "Plan files and reports." },
  "content": "# mstar-artifacts"
}
```

A reference read returns `path` instead of `files` and `frontmatter`. A refusal returns `{ "ok": false, "code": "...", "message": "..." }`.

Programmatic use from another package:

```js
const tool = ctx.tools.get("skill-helper");
const index = await tool.handler({ skill: "mstar-artifacts" });
```

## Permissions and safety

- Read-only: the tool opens files and never writes, moves, or deletes them.
- Confinement: an absolute reference is refused, a `..` segment is refused, and the resolved real path must stay inside the real skill directory.
- Size: a file larger than `maxBytes` is refused with `file-too-large` instead of being truncated.
- No network access and no credential handling.

## Troubleshooting

- `skill-not-found` - no configured skill root contains `<skill>/SKILL.md`. Check `skillsRoot`.
- `invalid-skill-name` - `skill` must be a single directory name, not a path.
- `path-outside-skill` - the reference escapes the skill directory, directly or through a link.
- `reference-not-found` - the reference path does not exist inside the skill directory.
- `file-too-large` - raise `maxBytes`, or read a smaller reference.
- The tool id is absent - the package is not loaded, or the entry applied while the `tools` service was unavailable.
