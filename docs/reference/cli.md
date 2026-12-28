# CLI command reference

English | [简体中文](cli.zh-CN.md)

<a id="cli-命令参考"></a>

[Documentation](../README.md) · [Usage guide](../guide/cli.md)

Find commands by session execution, administration, or extensions. For an end-to-end sequence, read the [CLI / TUI guide](../guide/cli.md).

`agh` below is shorthand. In a source distribution, run `node agnes.mjs` instead. All entries assume this distribution method.

<a id="会话与运行"></a>

## Sessions and execution

| Syntax | Purpose / notes |
| --- | --- |
| `agh run --bundle ID_OR_PATH --input FILE_OR_DASH --json [--batch]` | Fresh headless sessions and versioned JSONL; see [headless runs](../guide/headless.md) |
| `agh batch start\|status\|follow\|results\|resume\|cancel\|list\|export ...` | Run and manage multi-item background batches (`agh batch --help` lists `--prompt`, `--budget`, `--item-budget`, `--schema`, `--concurrency`, `--item-timeout`, `--max-edge`, `--out`, and `--operation`) |
| `agh [prompt]` | TUI in a TTY; print outside a TTY |
| `agh [--worktree[=<name>]] [--add-dir <dir>]...` | New non-ACP sessions only (without a subcommand). `--worktree` opens an isolated git worktree (`--worktree=NAME` names it; refused with `--connect` or `AGNES_CONNECT`). `--add-dir` adds up to 8 extra directories (repeatable; must be absolute with `--connect` or `AGNES_CONNECT`) |
| `agh [--tools <a,b>] [--disallowed-tools <c,d>]` | Limit a new or resumed non-ACP session to (or remove) up to 128 exact comma-separated tool names (letters, digits, underscore; no wildcards). Each flag may appear once; a session can only be narrowed |
| `agh -p [prompt]` / `agh -p --prompt TEXT` | One-shot task with piped input support; each run starts a new session unless `--continue`, `--resume ID` or `--session ID` selects an existing one. `--prompt` takes the next argument verbatim, so a prompt may start with a dash; `--prompt-file PATH` reads the same text from a regular file (never a symlink), without its trailing newlines, and is an error together with `--prompt`; a dash-leading argument with a space before any `=` is prompt text too |
| `agh -p [--max-budget <credits>] [--max-turns <1-1000>] [--timeout <seconds>] [--output-file <file>] [--keep-background-jobs]` | Print-mode caps and lifetime flags (`-p` or `--mode text\|json\|stream-json`). `--max-budget` caps credits, `--max-turns` caps steps (1 to 1000), `--timeout` caps wall time up to `86400` seconds, and `--output-file` writes the final output to a file. `--keep-background-jobs` keeps background jobs running after exit: on the daemon the session stays open there; with `--standalone` every job that can outlive the process is let go, also when a limit ended the turn. It needs a print session and is refused with `--ephemeral` |
| `agh -p --standalone --permission full-access --allow-bulk-delete` | Run detected bulk deletions (`rm -rf build`, `rm *.o`) without a person's approval, which an unattended run cannot get. For a machine that is thrown away afterwards, such as a container. Refused in any other combination; hard-blocked commands stay refused. See [security](../guide/security.md) |
| `agh -p --output-schema FILE` | Ask for a final reply that is one JSON value matching the JSON Schema (2020-12) in `FILE` (up to 64 KiB) and check it; exit code 6 when it does not match, 2 when the file is unusable |
| `agh --mode text\|json\|stream-json` | Selects print automatically (`stream-json`: one event line per event, then the result line); ACP is separate |
| `agh --model primary=ROUTE/MODEL` | Explicit slot and route/model from the runtime catalog |
| `agh --profile NAME --preset NAME --permission LEVEL --cwd DIR` | Ordinary run options; not all forwarded subcommands accept them. `LEVEL` is `read-only`, `workspace-write`, `full-access` or `default` (the deployment default) for a new session. A local owner can also reduce permissions for one turn on a cold, idle session with `agh -p --resume ID --permission read-only` |
| `agh --append-system-prompt TEXT` / `--append-system-prompt-file PATH` | Appends owner text (1 to 8192 characters, file at most 8 KiB, never a symlink) to a new session's system prompt; an error with resume options or `--agent` |
| `agh --continue` / `agh --resume ID` | Mutually exclusive; resume recent/specified session. `--continue` prefers the session last used in this terminal pane (same directory, not archived); see the [CLI guide](../guide/cli.md) |
| `agh --no-alt-screen` | Interactive only: keep the shell screen and write finished turns into the terminal's own scrollback; see the [CLI guide](../guide/cli.md) for limits |
| `agh (--ephemeral\|--standalone) --ignore-rules` / `--safe-mode` | Private host only (refused with exit 2 on the shared daemon or `--connect`): skip custom slash commands / also switch off non-built-in plugins and disk Skills and mark the TUI status bar. Instruction files, hooks and MCP servers are not skipped yet; see the [CLI guide](../guide/cli.md) |
| TUI `/import [FILE [--from SOURCE]]` | Import a Claude Code, codex or pi session file, or pick a recent one of this workspace; shared local daemon connection only; see the [CLI guide](../guide/cli.md) |
| `agh resume ID [-p prompt]` | Resume entry point |
| `agh sessions [list --cwd DIR] [--archived] [--limit N] [--all] [--last] --json` / `agh sessions show ID` | List, one tab-separated row per session (id, last sequence, preset, `pinned` or `-`, last activity, cwd, title; text columns may change, so scripts should use `--json`). Returns one page of 50 unless `--limit N` (1-500) sets the page size; `--all` follows every page (`--limit` then caps the total), `--last` prints only the most recently active session, and a stderr hint says when more exist; `--archived` narrows results to archived sessions only; `--json` is the machine contract / details |
| `agh sessions pin\|unpin\|archive\|unarchive ID` / `rename ID TITLE...` | Session preferences; `--json` prints the stored preferences |
| `agh sessions deliverables ID [--json]` / `--save N\|ID [--out PATH] [--force]` | List the files a session delivered / download one: sha256 and size are checked, only the name's last path segment is used, an existing file is refused without `--force` |
| `agh sessions undo KEY [--turn N] [--yes] [--json]` | Print what undoing the last file-changing turn (or turn N) would do; with `--yes` apply it. Refused whole when a file changed after the turn, while a turn runs, for a non-owner or a read-only session; exits 1 when it refuses or a file could not be restored. |
| `agh approvals grants SESSION [--json]` / `agh approvals revoke SESSION GRANT [--json]` | List the approval grants in force for a session / revoke one (admin connection; a refusal is printed as the daemon sends it) |
| `agh approvals suggest [--days N] [--min-count N] [--limit N] [--json]` | Read past sessions and propose command prefixes you approved often (default 90 days, at least 2 times, 20 shown). Read-only: adopt a prefix on the approval card. Credentials are masked; without an admin connection it says it did not compare with existing grants |
| `agh schedules [list [--session KEY] [--archived]] / show ID [--json]` | List scheduled tasks (all by default) / one task with its recent runs |
| `agh schedules add --prompt TEXT (--every 30m\|--cron EXPR\|--at ISO\|--daily HH:MM\|--weekly mon,wed@HH:MM) [--tz ZONE] [--title T] [--session KEY \| --new-session [--cwd DIR]] [--unattended notify\|refuse]` / `edit ID [same flags]` | Create or change a task; `--every` runs from 60s to 366d, a task with neither `--session` nor `--new-session` opens a new session in the current directory, and `edit` changes only the flags given |
| `agh schedules pause\|resume\|run\|archive ID [--json]` | Pause, resume, run now, or archive a task (admin connection; a refusal prints its code and exits 1) |
| `agh triggers [list] [--json]` / `agh triggers remove RULE` | List webhook trigger rules and the listener configuration / delete a rule |
| `agh triggers add --file RULE.json\|-` / `edit RULE --file RULE.json\|-` / `configure --file CONFIG.json\|-` | Save a rule or the configuration from JSON (`-` reads stdin); the JSON is checked against the protocol schema before anything is sent |
| `agh triggers test RULE [--payload FILE\|-]` | Run a synthetic delivery through a rule; a delivery that is not accepted prints its status and exits 1. `deliver` is webhook-only and not offered |
| `agh settings [--json]` | List the settings sections with a one-line description |
| `agh settings SECTION [get] [--json]` | Print one section (`model-slots`, `child-engines`, `auto-review`, `system-prompt`, `memory`, `observability`, `telemetry`, `search`, `session-defaults`) as one line per value, or the daemon result with `--json`; `memory` uses `--cwd` |
| `agh settings SECTION set --file FILE\|-` | Save a section from JSON (`-` reads stdin); checked against the protocol schema before anything is sent. `system-prompt` also takes `--text TEXT` (replaces the whole prompt and needs `--yes`; empty removes it) |
| `agh settings search test --text QUERY [PROVIDER]` | Run one search on a provider (default: the default provider); a failed test prints the reason and exits 1 |
| `agh credentials [list] [--json]` / `agh credentials rename ID NAME...` | List generic credentials (id, name, kind, creation time, references; never a secret) / rename one |
| `agh credentials delete ID [--yes] [--force]` | Without `--yes`, show what would be deleted and send nothing; a credential still in use also needs `--force` |
| `agh agents [--all] [--json]` | Sessions with state (`paused`, `queued`, `open`, `closed`, `unknown`), queued inputs and last activity; the 50 most recent unarchived sessions unless `--all`; one read-only `session.controls` per session |
| `agh queue KEY [--steer] [--json] TEXT...\|-` | Send a follow-up (default, runs after the current turn) or, with `--steer`, a steer into an existing session through the SDK command path; `-` reads stdin; a refusal prints `refused: CODE: message` (exit 1); an unconfirmed outcome is reported and never resent |
| `agh api METHOD [--params JSON\|-] [--json]` | Call one protocol method with local params-schema checks; `agh api --help` lists callable methods and tiers; streaming, attach and command-class methods are refused (use `agh queue`); a daemon refusal goes to stderr (exit 1) |
| `agh sessions search QUERY... [--cwd DIR] --json` / `agh sessions groups` | Search history by session (admin connection; a refusal is printed as the daemon sends it) / session groups |
| `agh sessions verify ID [--json]` | Run a fresh full history audit; reports verified sequence/time or the failing sequence and exits nonzero on failure. |
| `agh export ID --format agnes\|sharegpt\|claude-code [-o FILE]` | Export; also supports `--html` and `--raw` |
| `agh import FILE --from claude-code\|codex\|pi\|auto [--key KEY]` | Convert and import |
| `agh --connect TARGET` | Connect only to that target; no fallback on failure |
| `agh --standalone` / `agh --ephemeral` | Embedded / temporary execution |
| `agh acp` / `agh --mode acp` | ACP protocol entry point |

`--preset` selects the recipe (`standard`, `minimal`, `ptc` or another allowed preset) and `--permission` what the session may do; any allowed pair combines, for example `agh --preset standard --permission read-only` or just `agh --permission read-only`. Retired permission-as-preset aliases (`read-only`, `workspace-write`, `full-access`) are refused; use an explicit recipe and permission. Omitting permission or choosing `default` follows the deployment default. See [permissions and presets](../guide/security.md#permissions-and-presets).

Choose print output with `--mode text|json|stream-json`. Use `agh -p --session ID "prompt"` for a one-shot turn in a named session. Print mode explicitly refuses unanswered Core approvals even with `limits."approval.park"` enabled. The CLI accepts no plaintext API-key flag. See [CLI usage](../guide/cli.md) for exit codes.

<a id="控制面"></a>

## Control plane

| Syntax | Purpose |
| --- | --- |
| `agh config` | Interactive model/account configuration |
| `agh config dump [--profile NAME] [--preset NAME]` | Print resolved local composition and preset configuration as JSON (local profile only; refused with `--connect`) |
| `agh daemon start\|status\|stop` | Explicit daemon lifecycle |
| `agh serve\|web\|start [--home DIR] [--profile NAME] [--cwd DIR] [--data-dir DIR] [--port N]` | Local Web server (`web` and `start` are aliases for `serve`) |
| `agh home info [--json]` | Inspect the versioned home layout without writes (`AGH_HOME` selects the home) |
| `agh runtime reconcile <resource> --extension <row-id> [--operation <id>] [--answer allow\|reject]` | Reconcile a runtime resource extension row (also accepts `--profile` and `--json`) |
| `agh profile list` / `inspect NAME --resolved` / `trust DEPLOY_DIR` | Configuration inspection and deployment trust |
| `agh doctor [platform\|network\|provider\|storage\|credentials\|profile\|extensions\|daemon\|binary\|code-runtime] --json` | Diagnostics |
| `agh doctor credentials --json` | Read-only file metadata (target, mode and safety checks); never reads credential contents or changes permissions |
| `agh doctor provider --probe` | Explicit minimal inference; may incur charges |
| `agh doctor subagents [--repair] --json` | Subagent checks; repair changes state |
| `agh doctor windows-acl [confirm-replaced] --cwd <root> [--json] [--repair]` | Inspect AGH's Windows ACL grant on a workspace (`--repair` removes it; `confirm-replaced` trusts a replaced workspace directory) |
| `agh consent DISABLED\|LOCAL\|ANON\|FULL` | Save a telemetry consent level; does not establish all external collection has been verified |
| `agh completion bash\|zsh\|fish` | Print a shell completion script to stdout (see the [CLI guide](../guide/cli.md#shell-completion)); the hidden `agh __complete sessions [PREFIX]` is its helper and never starts a daemon |
| `agh stats cache [--session KEY] [--since ISO] [--json]` | Prompt cache statistics |
| `agh stats deviation --json` | Deviation statistics |
| `agh conformance gateway --json` | Gateway conformance entry point |

The forwarded commands (`daemon`, `mcp`, `resources`, `skills`, `serve`, `web`, `start`, `app`, `home`, `app-server`, `run`, `batch`, `runtime`, `plugin`, and `ext`) pass remaining arguments to their own parsers. Do not freely mix ordinary run options into them. In their own parsers, `serve`/`web`/`start` accept `--data-dir`, and `daemon` accepts `--home`, `--profile`, `--workspace`, and `--data-dir`.

<a id="包资源与-computer-use"></a>

## Packages, resources, and Computer Use

Packages: `package status|list|catalog|inspect|add|trust|enable|disable|rollback|remove|operation|cancel|source-policy` (the last prints the allowed package sources); `install SOURCE` aliases add, and `packages pins inspect|release` manages retained references. For an installed plugin, run `agh plugins add SOURCE` and review the change. Other update paths include Web, TUI `/package update ID SOURCE INTEGRITY`, or SDK. The TUI update submits the specified hash directly: inspect first, without assuming an extra preview/confirmation wizard.

Resources: `resources list|get|operation|cancel|enable|disable`; `skills list|refresh|trust` (`skills list [--workspace-id <id>] [--cursor <cursor>]`); `mcp list|get|add|update|remove|test|trust|enable|disable|status|reconnect|tools|login|logout` (`mcp add [<id>] --preset playwright [--sandbox-workspace <absolute-path>] [--yes]` adds the Playwright template, and `mcp login|logout <id>` signs an HTTP server in or out with OAuth). Writes commonly need expected revision and interactive confirmation. See [Skills](../guide/skills.md) and [MCP](../guide/mcp.md).

Permanent Skill deletion and priority actions use Web or the Node SDK. Shell/TUI Skills syntax remains the existing `list`/`refresh`/`trust` commands. Guessed `skills remove` and `skills priority` commands are invalid; see [Skills](../guide/skills.md).

Only the local macOS development build provides `agh computer-use install | status | permissions | start | demo | uninstall` and `agh doctor computer-use`. Use `status` for a read-only check. Installation, removal and permission setup require an explicit user action. Legacy driver controls have been retired.

In a macOS Desktop build with a paired helper, open **Plugins → Installed → Computer Use**. The plugin starts disabled. Confirm activation, then enable both Accessibility and Screen Recording for AGH Computer Use. Input Monitoring is unnecessary. If macOS asks you to restart, follow the prompt and check both permissions again.

Review the app name, identifier and scope on the in-chat approval card. **Allow** grants access for the session. **Always allow** saves access for a verifiable app. You can revoke saved grants in the plugin details. Step mode adds confirmation for actions that require review. Opening a stopped app and providing window images to the model require separate consent. Close sensitive windows before granting access.

For a first test, open a blank document and ask the agent to `In the new TextEdit document, type "Hello"`. Writing requires an unambiguous empty field. If the outcome is uncertain, check the target app before retrying.

Profiles under the same user can share an identical helper build. Check the removal prompt. Only the last profile removes the helper, and macOS retains its permission records. If the helper was moved away, run `agh computer-use install` from a registered profile to restore the same build. Installation refuses to overwrite a different app at the same path.

Authoritative syntax: [args/usage](../../packages/cli/src/args.ts), [package](../../packages/cli/src/commands/package.ts), [resources](../../packages/resource-control-cli/src/resources.ts), [TUI package](../../packages/cli-tui/src/package-controller.ts).

## Diagnostics

`agh diagnostics export [--session SESSION_ID] --out diagnostics.json` writes a redacted support bundle through the local owner connection. See [observability](../guide/observability.md) for its contents and limits.

## Plugin authoring and shared App Server

| Syntax | Purpose |
| --- | --- |
| `agh --new -p PROMPT` | Same as `agh -p PROMPT`: every print run already starts a fresh session; `--new` is accepted and changes nothing |
| `agh tools [--session KEY] [--json]` | Inspect admitted tools and capability provenance |
| `agh plugin test [folder] [-- <test-runner args>]` | Run package author tests in an isolated home with no inherited model keys and without starting a backend |
| `agh plugins add SOURCE [--yes]` / `pack FOLDER [OUTPUT]` / `trust\|enable <id> [--yes]` | Reviewed acquisition; pack a distributable without executing its code; trust or enable an installed plugin |
| `agh plugins skill-import prepare <source> [subdirectory]` / `commit <proposalId> <digest>` / `status\|cancel <proposalId>` | Prepare, commit, inspect, or cancel a skill-import proposal |
| `agh dev FOLDER` / `plugins reload [ID]` | Authorize local development / publish changed local code for new sessions |
| `agh plugins candidates list\|show\|approve\|reject` | Read and review agent-authored candidates; approval/rejection binds candidate and review hashes |
| `agh plugins provenance ID [--json]` | Read installation origin and trust evidence |
| `agh plugins config get ID [--json]` | Show a plugin's configuration rows: value, schema summary and validity. Secret and credential fields print as `[redacted]`, also in `--json` |
| `agh plugins config validate ID [ROW] --file VALUE.json\|-` / `set ID [ROW] --file VALUE.json\|-` | Validate a row value without saving / validate then save; an invalid value is listed and not saved (exit 1). ROW may be omitted when the plugin has one row |
| `agh plugins tree [list]` / `tree show` / `plugins generations [--json]` | Read the plugin tree (`show --json` includes the artifact) / the runtime generations |
| `agh plugins tree apply --file ARTIFACT.json\|- [--yes]` / `tree rollback [--yes]` | Apply a tree artifact / roll back to the previous one; without `--yes` only print what would happen and send nothing |
| `agh plugins publication-status [--json]` | Read per-container convergence results |
| `agh plugins grants [list [PACKAGE]]` / `grants grant\|revoke PACKAGE WORKSPACE [--json]` | List / grant / revoke the registered workspaces a plugin's [managed sessions](../extend/managed-sessions.md#authorize-a-workspace) may open in; owner only, never the plugin |
| `agh sessions migrate KEY [--json] [<pinned seam kind>...]` | Explicitly migrate a closed compatible session; optional seam kinds name pinned seam implementations to replace; refuses an open session |
| `agh app show [--json]` / `app preview PACKAGE#APP` | Show the current application and candidates / the consent preview before adopting |
| `agh app adopt PACKAGE#APP [--yes]` | Adopt an application; without `--yes` prints the preview and sends nothing |
| `agh app clear [--profile NAME] [--json]` | Clear the application and all explicit interface role choices before plugin boot; uses the shared configuration CAS |
| `agh app-server --stdio` / `schema --out DIR` | Bridge to the shared daemon / export its generated contract without starting it |
| `agh doctor --json` / `doctor --probe --json` | Local checks / explicit account probes, which may incur charges |

See [candidate review](../extend/agent-built-plugins.md), [hot reload](../extend/hot-reload.md), [App Server](app-server.md) and [first run](../guide/getting-started.md) for complete flags and authority boundaries.

## Create a session from an agent

`node agnes.mjs --agent '@acme/kit#review' -p 'Inspect this workspace'` asks the backend to resolve that Bundle's own `launch`, selecting an exact Loop, session Bundle and explicit preset. `--agent` cannot be combined with `--loop`, `--preset`, `--bundle`, `--permission` or resume options. Loop-only plugins can still use `--loop id@version`.

Use `--bundle PACKAGE#ID` once per session Bundle when creating a session. `--preset fusion-x` includes `@agnes/fusion-x#fusion-x` automatically, and `--bundle @agnes/fusion-x#fusion-x` selects `--preset fusion-x` automatically (refusing any other `--preset`). `--model` is refused with `--preset fusion-x`. Resumed sessions keep their pinned composition. This session option is separate from `agh run --bundle ID_OR_PATH`, which selects the headless runtime.

The target must be trusted, enabled and launch-ready. Invalid references, missing dependencies and unsatisfiable strict model/permission requirements refuse creation. Draft launch prompts are never sent automatically.
