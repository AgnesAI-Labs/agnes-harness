# Default context

English | [简体中文](context.zh-CN.md)

[Documentation](../README.md) · Skills · [Default tools](../reference/default-tools.md)

Open **Settings → Models → Run configuration → Context** to inspect repository rules for a registered workspace, configure the clock, or add trusted Skill directories. Code stays pinned to the session generation; these files are live resources.

The `agnes/context-rules` extension loads `$AGH_HOME/AGENTS.md`, then the nearest `.git` project root through the session working directory. In each directory it reads `AGENTS.md`, `CLAUDE.md`, `AGENTS.local.md`, and `CLAUDE.local.md` in that order. Trimmed identical siblings collapse to the first candidate. More specific directories and local overlays take precedence within their scope. Descendant rules load when tools reference files in that directory; touched scopes persist across resume. Rules refresh before every model request, including edits and deletions. The Context preview shows the selected workspace baseline.

Repository text is subordinate guidance and cannot grant tool permissions, modify authorization, or override the system contract. It arrives as readable Markdown with a path/scope header, once per file at baseline, then only when a file becomes applicable, changes or is removed. These durable tail notes preserve the system prefix. Project symlinks escaping the project root are skipped. A file is limited to 1 MiB, aggregate source reads to 4 MiB, and the complete rendered rules to 32 KiB by default. Unreadable or oversized files are skipped and reported in the preview.

The `agnes/time-context` extension keeps the display-zone rule in a stable prompt section. A short note at the end of a turn records the sampled local date and time, IANA zone and time since the previous turn ended. The first turn has no elapsed anchor. Clock anchors persist for resume. Each turn samples again and refreshes every ten minutes by default. When the user’s own zone matters and is unknown, ask for clarification.

Installation settings live in `$AGH_HOME/context.json` (default `~/.agh/context.json`). Repository files do not configure external Skill roots. For example:

```json
{
  "rulesEnabled": true,
  "instructionFiles": ["AGENTS.md", "CLAUDE.md"],
  "localInstructionFiles": ["AGENTS.local.md", "CLAUDE.local.md"],
  "maxBytes": 32768,
  "maxSourceBytes": 1048576,
  "timeEnabled": true,
  "timeZone": "Asia/Shanghai",
  "refreshIntervalMs": 600000,
  "customSkillRoots": []
}
```

Set `rulesEnabled` or `timeEnabled` to `false` to disable that contributor; `refreshIntervalMs: 0` samples every request. Invalid zones, relative custom roots, path-like instruction candidates and budgets above the supported caps are refused. Custom roots rescan automatically and retain the existing Skill trust, enable/disable, shadowing and revision rules. Only configure directories whose instructions you trust.

`ask_user_question` continues immediately by default. Set `timeoutMs` up to 60000 for a bounded wait. Its card appears while waiting, cancellation cleans up the wait, and late answers remain valid ordinary user input. Answers do not authorize tool execution. Invoke Skills with `/skill invoke NAME ARGUMENTS` in Web or TUI, or use the Context invocation form.

For extension authors, a `context` hook receives the session's context entries and may return `entries` to state or replace one. An entry is `{ name, text }`, and `name` is one of `workspace`, `platform`, `shell`, `model`, `date`, `sandbox`, `run`, `role`, or `file:<path>` for a project instruction file. Unknown names are refused. Return the complete current text of an entry each time; omit a `file:` entry to say the file is gone.

Core compares the entries with what the visible conversation already told the model and writes only the difference, as one `<harness kind="context">` message before the input that starts the turn. An unchanged entry is not sent again. After compaction removes the message that stated an entry, the next request states it again. A hook cannot add text to the system prompt.

`getSurface()` exposes `messageKind` to distinguish actual input from the harness's own `context` and `notice` messages. Compaction plans selecting user questions should skip those notes.

When compaction replaces conversation history, Core records bounded, verbatim spans for recognized recurring instructions in the user's own messages. It verifies the source before presenting a session constraint again. Quoted blocks, code fences, external references and tool results are excluded. A later direct revocation can withdraw a constraint before the next compaction. A direct update such as “Rule update: for this session reply in English” supersedes an earlier reply-language rule. Other constraints remain active. Recurring Chinese scopes such as “本会话” and “之后每次都” are also recognized. Recognized rules are limited to 32 entries of up to 400 characters each and share a prompt budget.

A separate read-only note lists reusable session approval scopes that still match the actor, lane, tool definition and policy. Core checks each call before execution. An unlisted or revoked scope can still require a new human decision. Older notes remain visible until their history is compacted.

## Opt-in context pipeline

A server-side preset can add `contextPipeline` to opt new sessions into layered assembly, typed tool results and scoped history references. Select the preset when starting a new session through the daemon. For example, add this field to a preset that extends `standard`.

```yaml
contextPipeline:
  assembly: layered
  results: typed
  summary: legacy
  refs: scoped-v1
```

`summary` accepts only `legacy`: compaction writes one plain-text summary, which the model reads as a harness message. Sessions keep the settings recorded when they were created, including on resume and fork. Presets that omit this field keep the legacy defaults for new sessions.

### Choosing tools and reading results

With layered assembly, a short reminder asks the model to check available tools and required inputs. The reminder reflects the tools on offer. A query may resolve a missing fact, while a delivery may require you to choose the recipient. It appears on a new request. It can appear again when discovery first reveals required inputs or a tool that can change state, even if another tool in the same batch finishes last. The reminder stays out of saved history. The model can answer directly, ask for missing information, or draft within the requested scope. Sending a draft needs a delivery instruction. For tools with declared action roles, default values cannot supply the user's choice of destination or exact text. Free-form tool descriptions alone provide no such guarantee.

When you resume a local writing plan after compaction, the model can draft the next authorized item from the brief. Optional background for earlier steps does not make another attachment mandatory. Requirements for sources, exact wording, confirmation and stopping points still apply.

Loading a tool definition grants no permission to run it. Describing a built-in history tool can make up to two related search or read definitions available on the next request, subject to the session's tool selection and available space. Changes to a group update its catalog entry. Execution still requires the current permissions.

With typed results, another authorized read of the same unchanged file range can return a short confirmation to the model while the full result is still visible. Both reads stay in the ledger. If compaction hides the earlier copy, the first remaining complete result is shown again. A different version, a partial result or a failed check cannot stand in for a successful matching read. To verify a current value, use an authorized read. Do not repeat a write to check whether it succeeded.
