# Configuration reference

English | [简体中文](configuration.zh-CN.md)

<a id="配置参考"></a>

[Documentation](../README.md) · [First-time configuration](../guide/quickstart.md)

Find where settings live, which layer applies them, and which fields are managed by a service. For first-time model setup, use the [quickstart](../guide/quickstart.md) without reading every configuration field first.

Configuration files and model credentials are separate. Prefer CLI `config` or Web settings for providers. Do not write keys into YAML or manually edit a configuration-service revision.

Units on this page and in settings: "bytes" are UTF-8 bytes; "characters" are UTF-16 code units; "tokens" are the `estimateTokens` estimate or the usage the model reports.

<a id="位置与层级"></a>

## Locations and layers

| Location / variable | Meaning |
| --- | --- |
| `AGH_HOME` | Absolute home root, default `~/.agh`; relative paths are rejected |
| `AGNES_HOME` | Retired and refused; unset it and use `AGH_HOME` with a new, empty private directory |
| `AGNES_PROFILE` / `--profile` | Profile selection, usually `local-dev` |
| `AGNES_WS_TOKEN` or `AGNES_CONNECT_TOKEN` | Required for CLI WebSocket connections with `--connect`. The first takes precedence. |
| `AGNES_CONNECT_JWT` | Application credential for a remote WSS daemon using JWT authentication. Without it the client selects local authentication. |
| `AGH_HOME/profiles/NAME/profile.yaml` | User profile layer |
| `AGH_HOME/profiles/NAME/configuration.json.models-{0,1}` | Host-managed model input overrides and media declarations bound to the matching configuration revision. Back up the profile directory together. |
| `AGH_HOME/profiles/NAME/configuration.json` | Accounts, default model, auxiliary slot defaults, and references managed by the Host configuration service; not a manual configuration template |
| `PROJECT/.agh/profile.local.yaml` | Workspace local layer; in this version it accepts only `extensionIsolation`, and any other key is refused with `E_DEP_MISSING` |
| `PROJECT/.agh/skills` / `PROJECT/.agh/hooks.json` | Workspace Skill and command-hook resources |
| `AGH_HOME/data`, `cache`, `secrets`, `auth` | Data, cache, credentials, and identity state |
| `AGNES_WEB_ORIGIN` | Exact Web Origin, for example `http://127.0.0.1:4180`, matching the serve port |
| `AGNES_MHS_SITE_URL` / `AGNES_MHS_HUB_URL` | Explicit MHS site and Hub origins (`https:`, or loopback/private-IPv4 `http:`); wildcard hostnames are rejected |
| `AGNES_CONNECT` | Default explicit daemon target (equivalent to `--connect`; refuses local-only flags such as `--worktree` and private-host flags) |
| `AGNES_LOCALE` | CLI and runtime locale (`en` or `zh-CN`) |
| `AGNES_POWERSHELL` | Windows PowerShell selection (`auto`, `5.1`, `7`, or an absolute executable path) |
| `AGH_TELEMETRY_DISABLED` | Set to a truthy value (such as `1` or `true`) to disable telemetry export by environment, honored alongside `DO_NOT_TRACK=1` and automated or container detection |
| `AGNES_NODE_EXEC_PATH` | Explicit Node.js executable path override when launching the managed local daemon |

Built-in templates provide the base. User profiles and the Host configuration overlay are merged, then the workspace local layer is processed according to trust. Deployment and lockfiles also affect resolution. Configuration-service keys have their own user-layer override rules, rather than arbitrary YAML deep merging. Changing cwd alone does not select another daemon.

## Deployment networking

The official model adapters, MCP HTTP/SSE transports, URL/npm/git package downloads and OTLP HTTP export honor `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` (lower-case names take precedence). HTTPS falls back to the HTTP proxy when no HTTPS proxy is configured. `NO_PROXY` bypasses matching hosts; explicit empty lower-case values override upper-case ones. Restart the daemon after changing its environment. `agnes doctor network` reports only effective proxy hosts/ports and whether exclusions are configured, without userinfo or query strings. Workspace `web_fetch` retains its separate public-network policy.

In **Settings → Models & accounts → account details**, keep using Base URL for an account endpoint override. The schema-rendered network fields configure optional `networkTimeouts.requestMs`, `connectMs` and `streamIdleMs` (integer milliseconds, 1–3600000). These fields also exist on configuration save/OAuth commit inputs and `provider.routes[]`. Empty fields use defaults: request 300000 ms, connection 10000 ms, stream idle 60000 ms; existing stricter model/turn deadlines still apply. `{}` resets saved overrides. Changes apply to newly assembled sessions; they do not retarget an in-flight request. The request timeout caps the wait before a model's first output; a turn's own model requests wait at most 600000 ms for it, so a request timeout above 600000 ms does not lengthen that wait. Streamed responses (`text/event-stream`) have an independent 30-minute lifetime starting when the call begins. Other responses stay within the request timeout through completion. Stream idle measures gaps in model output once the first output has arrived; the wait for that first output is also bounded by the first-token deadline (Bedrock's SDK applies stream idle as a socket timeout throughout). The Agnes gateway sends a tool call only when it is complete, so on Agnes routes the first-token deadline does not apply and only the request timeout (within the 600000 ms cap above) bounds the wait for the first output, and the gap allowed between outputs is at least 600000 ms, or the request timeout when that is larger. Cancellation clears timers and aborts pending work. Codex uses SSE transport to apply the same proxy and deadline settings. Custom community adapters own their own transport behavior.

Saving or testing an existing account with a changed endpoint requires an explicit credential: enter the API key again, or select a credential reference again for a decision or voice model. Otherwise `CONFIG_CREDENTIAL_REQUIRED` leaves the saved revision unchanged. Save and test validate the effective Base URL with the serving adapter’s rules and locate invalid URL errors at `baseUrl`; an older invalid saved URL is refused on its next save or test.

<a id="profile-可配置面"></a>

## Profile fields

| Field | Content and constraints |
| --- | --- |
| `name`, `schemaVersion`, `extends` | Identity, version, inheritance; current templates use schemaVersion 1 |
| `bundles` | Unique list of up to 256 enabled bundle identifiers (for example `PACKAGE#ID`) contributing presets, plugins, or composition patches |
| `composition` | Profile-level composition patch (`providers`, `packages`, `plugins`, `toolPolicy`, `tools`, `mcp`, `skills`, `uiModules`, `surfaces`, `shell`); provider selections belong in `providers.<kind>` rather than `composition.<kind>` |
| `packages` | Sources, enablement, configuration; PackageManager still owns installation and trust |
| `packages[].config` | The package's own configuration. It selects nothing |
| `providers` | The one selection table: `<kind>: { provider, version? }` for every provider kind. The seven seam kinds are required; see [Seams](../extend/seams.md). `persistence` (default `sqlite`) may only be set by the user profile, and it and `sandbox` (default `local`) need a restart; see [Sandbox providers](../guide/sandbox-providers.md) |
| `provider` | package/routes/catalog/contract; route name `default` is a reserved sentinel |
| `adapters` | storage/fs/exec/platform/secrets selection |
| `transports` | stdio/unix/ws-tls; remote configuration also needs certificates and authentication |
| `dataDir`, `cacheDir` | Data/cache locations; a running canonical-home daemon rejects incompatible profile/data-directory configuration |
| `presets` | default and allowed recipes; the default must be allowed. Retired permission-as-preset names (`read-only`, `workspace-write`, `full-access`) are refused; use a recipe such as `standard` with a separate permission |
| `permissions` | default and allowed permission levels (`read-only`, `workspace-write`, `full-access`); the default must be allowed. Without this block only `workspace-write` is allowed; recipe and permission allowlists are independent; see [permissions and presets](../guide/security.md#permissions-and-presets) |
| `approvals.mode` | manual/off/auto-review |
| `reconcile` | immediate/turn/step; maxWaitMs applies only to turn/step |
| `policy.capabilityCeiling` | Capability ceiling; current local-dev and enterprise templates include services |
| `policy.workspacePackages` | deny or require-project-trust |
| `computerUse` | Enablement, application access, capture, and retention limits |
| `commandHooks` | Command hook trust policy (`trustedUnconfined` grants scoped by `source` as `data` or `workspace`, `configDigest`, and `workspaceRoot`; ignored from the workspace layer) |
| `extensionIsolation` | Isolation requests and unavailable behavior; declaration alone does not prove enforcement |
| `limits` | Supported dotted keys for daemon/worker/jobs/shutdown and other limits |
| `sandbox.options` | String options for the selected sandbox provider |

A profile selects every provider in one table, `providers.<kind>: { provider, version? }`: the seven seam kinds and `loop`, `compaction`, `model-adapter`, `persistence`, `sandbox`, `tool-runtime`, `tool-policy`, `child-agent` and `memory`. Nothing else in a profile carries a selection: `seams`, top-level `persistence` / `sandbox.provider` / `memory` / `child-agent`, profile `composition.<kind>` and package `config.<kind>` are refused with the sentence that names the table. `model-adapter.provider` accepts one registration/source package or a unique list. Presets, bundle patches and the admin and session layers use the same table, `providers.<kind>`, with an exact loop version; a preset's table also takes `tool-runtime` and `tool-policy`. `model.system_prompt.provider` is the one exception, because it lives in the prompt configuration object shared with user settings.

Check the full [profile schema](../../packages/protocol/schema/profile.json), [implementation types](../../packages/host-common/src/profile/types.ts), [local-dev template](../../packages/package-manager/templates/local-dev.yaml), and [enterprise template](../../packages/package-manager/templates/enterprise.yaml). Valid schema is only the first gate; policy and assembly can still refuse a configuration.

<a id="模型与密钥"></a>

The `limits` key `worker.generation_idle_close_ms` controls how long a retired plugin container with no open sessions stays in memory (default 60,000 ms). It accepts a non-negative integer; 0 collects immediately. This does not expire durable pins or disk snapshots.


## Models and secrets

The configuration service supports account lists, per-account routes, and a default account. Routes may look like `account-...`. Select the route/model returned by the interface; do not assume all accounts for a provider share one route. Catalogs and contracts determine capabilities, and saving validates the selected model. New defaults do not rewrite existing sessions.

If an enabled account's credential disappears or cannot be read, startup excludes that account's routes and keeps Settings available. The account remains listed with `credentialConfigured: false` and `credentialIssue: CONFIG_CREDENTIAL_REQUIRED` (missing/unusable) or `CONFIG_CREDENTIAL_UNREADABLE` (storage read failure). Settings → Models & accounts shows **API key required** and **Re-enter API key**; unusable accounts are absent from the model picker, and doctor reports a warning. The effective default follows the next usable configured conversation account; the saved preference and existing session pins are unchanged. If all accounts are unavailable, no external route or demo is substituted: the product starts, and opening a model session or attempting inference refuses with **Configure a model account**. The fresh, unconfigured local-dev Demo opt-in is unchanged. Re-enter and save the key through account details; new sessions after configuration refresh/restart use the restored account. A new key can replace an unreadable old credential, but unsafe storage permissions still need repair.

Web account settings can save `defaultSettings` for the chosen model: `thinking` uses the levels that its installed adapter advertises, and `contextWindow` is a session context budget in tokens, no larger than catalog capacity. New writes require a safe integer of at least 2,048 tokens (or the full catalog capacity for a smaller model). New sessions snapshot these defaults. Session changes are persisted separately and survive reopening and forking; changing account defaults does not overwrite them. The budget controls Harness context accounting and compaction, independently of `model.max_tokens`, and cannot increase provider capacity. For reduced budgets, reserve is capped at one quarter of the selected budget; neither it nor the recent history is scaled by the ratio to catalog capacity. The recent history kept by a compaction is capped at half of what remains below the threshold after the estimated fixed instructions and tool schemas, so the first request after a compaction lands below the threshold. Automatic sizing retains the preset policy when it fits. A summary uses the compaction model's capacity and output limit rather than inheriting the primary session's reduced budget. Before sending a request or summary, Harness checks that a reduced budget can fit the estimated fixed instructions, tool schemas and reserve; otherwise it stops with a budget error and asks you to increase the budget or restore automatic sizing. Older saved budgets remain readable and can be corrected.

The compaction threshold is the session budget minus reserved tokens. Context can reach this threshold while still below the full budget. When no earlier messages can be safely compacted, the budget approval names this threshold and suggests increasing the budget or restoring automatic sizing. If the summary request itself cannot work (bad credentials, exhausted quota, a misconfigured compaction model), automatic compaction is retried after a growing number of turns, up to eight; once the context is within half the reserve of the budget, the turn stops with `COMPACTION_UNAVAILABLE` and the reason instead of growing past it.

API clients use `_agnes/v1/session.setModel` with optional `thinking` and `contextWindow`. For the same model, omitted fields preserve the session's current values; `thinking: null` resets to provider automatic reasoning, and `contextWindow: null` resets to catalog capacity. `_agnes/v1/config.save` and OAuth `commit` accept `defaultSettings`; omission preserves saved defaults, while `{}` clears them. Capability metadata and saved defaults are returned by configuration and model-list APIs; effective session settings are returned in the usage projection.

To avoid overwriting someone else’s selection, pass `ifModelSwitch` to `Session.setModel` or `_agnes/v1/session.setModel`. Set it to `null` to require that neither the target slot nor the preset has been switched in this session’s own history. To update a previous selection, pass the `modelSwitch` reference (`{ seq, id }`) returned for that slot. Switching the same slot again or changing the preset invalidates the reference. Switching a different slot leaves it valid.

A conditional switch returns `effectiveFromSeq` and a new `modelSwitch` identifying the event it wrote. Without `ifModelSwitch`, the call is unconditional and returns only `effectiveFromSeq`.

Treat a rejection as a conflict only when the error is `SEMANTIC_REJECTED` (`-32011`) and `data.code` is `MODEL_SWITCH_CONFLICT`. Refresh the session before deciding whether to try again. Older daemons or workers may reject conditional writes. If the call fails or the response lacks a reference, do not retry without the condition.

Credentials use `secret://namespace/name` references. File, environment, and vault adapters are different deployment options. Do not copy fake demo tokens into real services or expose real values in browser `publicConfig`, tool output, or environment dumps.

An exported [preset definition](../../packages/protocol/schema/preset.json) may set `model.max_tokens` to a positive safe integer, for example `model: { max_tokens: 32768 }`. This sets the primary model's per-request output allowance, independently of catalog capacity. When it is omitted, direct DeepSeek routes use 32768 capped by catalog capacity, Agnes routes use the catalog allowance, and other routes preserve provider defaults. Request hooks may override it, and tree budgets may lower it. Use a value supported by the selected provider. This field belongs to the preset definition, not the profile's `presets` selection or a top-level profile `model` field. Existing sessions retain their resolved preset.

A preset's `tools.output_max_bytes` (integer, 4096 to 1048576, default 32768) sets how much of one tool result the model sees before the output guard cuts it. The guard keeps a preview from both ends; each stored text artifact retains up to 16 MiB (larger outputs retain the first 3 MiB, an omission notice and a tail), and the cut result names it by an `artifact://…` path that `read` and `grep` accept, so the rest can be read back. The note names only those of these tools the request can use: offered ones, those a code-mode preset calls from `run_code`, and, when the request cannot say, both; a deferred one is named with loading it through `tool_describe`. When neither can be used (a subagent given neither, for example), the note says the stored text cannot be read in this session and to work from what is shown. When stored, the result's `structured` carries `artifact_uri`, `total_bytes`, `offset`, `length` and `next_cursor` in bytes (append `&cursor=<next_cursor>` to `artifact_uri` and pass it to `read` for another UTF-8 page; a null cursor marks the end; the base URI also supports line-based `read` and `grep`). The cut also reaches machine readers via `structured.truncation: { totalBytes, totalLines, shownBytes, shownLines, storedBytes, uri }` beside the tool's own fields, for `shell`, `job_output`, `web_fetch` and the other built-in tools that return guarded text, except results whose `structured` is a list of path references (`ls`, `find`, `grep`) and MCP results. `totalBytes` and `totalLines` are the figures in the note, `shownBytes` and `shownLines` count the displayed text on both sides of the notice, including any stderr preview, and `storedBytes` and `uri` describe the stored copy (`storedBytes` is 0 and `uri` absent when it could not be stored); an uncut result has no `truncation`. A process job captures up to 3 MiB of stdout and 1 MiB of stderr independently. A stream that overflows keeps a prefix and a rolling tail, each up to half its budget. For a cut result, `truncation.capture` identifies the affected streams and their byte limits, and `captureLimitBytes` sums those limits. Child jobs retain the latest 65,536 UTF-16 code units of transcript and report `capture.limitCodeUnits` when that window overflows. When `job_output` returns a cursor slice or just the rolling stream tail, `truncation.cursorSlice` gives the actual stdout and stderr byte counts in that read. The artifact stores the tool's text for that read. `read` pages by `tools.output_max_bytes`. A larger value gives the model more per result and puts more into the context and the session ledger until compaction, so raise it deliberately; a smaller one, down to the 4096 floor, keeps results short. Sessions that are already open keep the value they resolved at the start.

`tools.collapse_repeated_output` (boolean, default `false`) optionally collapses adjacent identical command-output lines or lines differing only in numeric fields (including counters, percentages and timestamps), for `shell` and `job_output`. It keeps each distinct error-looking line's first occurrence, status/exit lines, distinct lines, and the final 40 lines verbatim. Output is left as it is when stdout or stderr is one complete JSON object or array, when `job_output` reads from a `cursor`, and when the capture limit already dropped part of the output. The original is saved at the returned `artifact://…?size=…` path before collapse; one `read` call opens it (large artifacts still use normal paging). If storage fails, collapse is skipped. The existing byte/line head-and-tail truncation runs after collapse and can further shorten the view. Omission or `false` preserves existing output.

`job_output` always returns `structured.cursor` and `structured.gap`. Supply `cursor` with the same `jobId` to receive only new stdout/stderr; status is still returned. Without it, the current captured output is returned. Cursors are authenticated and bound to the session, lane, job and registry generation; foreign, tampered or pre-restart cursors are refused (read without a cursor to start again). UTF-8 characters remain whole. Discarded unread buffer data produces an explicit output-gap note and `gap: true`; a capture-limit marker still describes the job's lifetime capture state.

A preset's `tools.timeout_ms` (integer, at least 1000, default 120000) bounds ordinary tool calls; `tools.timeouts` overrides that bound by tool name. The shipped base preset sets `web_fetch` to 30000 ms, `skill_helper_import` to 240000 ms, `shell` to 600000 ms, `job_output` to 310000 ms (so one `job_output` wait can use its full 5 minutes), `generate_image` to 180000 ms, and `generate_video` to 900000 ms. The shell's `timeoutMs` selects its foreground wait within the admitted deadline. When both `tools.shell_observation_ms` and `timeoutToBackground` are omitted, a foreground timeout kills the process group with exit code `124` (`SHELL_TIMEOUT`) without the 5-minute cap. Continuing as a background job requires explicit `timeoutToBackground: true` (which caps the foreground wait at 5 minutes) or opting into `tools.shell_observation_ms` on the preset. `background: true` starts a background job immediately, and `timeoutToBackground: false` requests termination even when `tools.shell_observation_ms` is set. Inspect the returned job identity and actual state with `job_output`; a tool response is not proof that a background process finished. Cancellation and session close kill owned processes. Existing sessions retain their resolved preset. See [default tools](default-tools.md).

For the official Agnes China gateway, the adapter explicitly sends the built-in models' catalog allowance of 65536 as `max_tokens` when no request override is present. Official specifications list 65536 for [3.0 Flash](https://agnes-ai.com/zh-Hans/docs/agnes-30-flash), [2.5 Pro](https://agnes-ai.com/zh-Hans/docs/agnes-25-pro), and [Pro Alpha](https://agnes-ai.com/zh-Hans/docs/agnes-25-pro-alpha), and a 256K maximum with a 1M context window for [3.0 Pro](https://agnes-ai.com/zh-Hans/docs/agnes-30-pro) (configured here with the same 65536 per-request allowance and its 1M window). [Pro Beta](https://agnes-ai.com/en/docs/agnes-25-pro-beta) and [Pro Theta](https://agnes-ai.com/zh-Hans/docs/agnes-25-pro-theta) use the Pro family allowance of 65536. The [2.5 Flash](https://agnes-ai.com/zh-Hans/docs/agnes-25-flash) and [2.0 Flash](https://agnes-ai.com/zh-Hans/docs/agnes-20-flash) docs publish a rounded 65.5K, interpreted here as 65536. Deprecated models remain registered for configuration compatibility; gateway availability still applies. Explicit request allowances take precedence. Catalog metadata alone does not set the raw OpenAI-compatible stream's request allowance. Large generated files should still be built across multiple small write/edit calls; the default is an allowance, not a guarantee that an arbitrarily large call completes.

The additional completion contract review has been removed. The legacy `completion_gate.contract_review` key is accepted for configuration compatibility but ignored, including when true. It cannot inject an additional review or impose review-specific budgets or capability restrictions. Historical review error codes and result display remain readable. Before upgrading, finish or reconcile unfinished sessions that contain review records with their original runtime; the new runtime refuses to resume those sessions instead of silently discarding their old limits. Start a new session for new work.

The existing plan gate remains controlled by `completion_gate.enabled` and `completion_gate.min_items`. Normal verification, repair, cancellation and effect reconciliation remain in place.

Two independent opt-in preset fields support controlled runs. Setting `tools.logical_changes: true` adds a coding-doctrine rule to verify one logical change across edits/files as a unit, allows independent reads/searches/checks in one reply, and selects matching sequential batch guidance for `edit`; omission or `false` preserves the original prompt and edit description. Setting `tools.shell_observation_ms: 10000` (integer 1000-30000) opts foreground `shell` calls into continuing as background jobs after that observation window (unless `timeoutToBackground: false` requests termination). Omission keeps the default foreground termination contract (exit code `124` and `SHELL_TIMEOUT` without the 5-minute cap), while explicit `timeoutToBackground: true` keeps the 300-second cap. Ten seconds allows ordinary commands to finish and gives early feedback on long commands; the 30-second ceiling bounds a single observation without changing the tool execution budget. Explicit shorter `timeoutMs` and turn deadlines still win; `timeoutToBackground: false` keeps its termination contract, and the executor without a jobs backend keeps its existing timeout behavior. A running job returns captured stdout/stderr through the existing bounded head/tail output guard, with truncation markers and an artifact when needed, regardless of the observation switch. This only exposes output already available through `job_output`; ownership, lifetime and service survival are unchanged.

`model.untrusted_envelope: false` sends tool output, file contents, fetched pages and messages from other systems without the `<untrusted …>` envelope, under a shorter rule in its place. Which results are untrusted is still recorded, and approvals that depend on it still ask. Requests get shorter, but an instruction hidden in such text is easier to mistake for a real one, so keep the envelope for repositories and sites you do not trust. Omission keeps the envelope. The field is refused with `E_PRESET_UNSUPPORTED` in a preset that comes from the workspace itself: a plugin in its `.agh/plugins`, or an `agh run --bundle` file inside it.

`model.unattended: result` asks a run nobody attends (`agh -p`, `agh run`, a schedule or webhook whose unattended policy is `refuse`, and the child agents these open) for its result only. The final reply is a few sentences on the outcome, what could not be completed or verified, and the assumptions that affect it. The model carries over the steps the request and its materials state and adds none of its own. When the turn has limits, the reminders ask for a working version early and for checks in the time that is left. No title or reply suggestion is requested: the session list shows the first sentence of the prompt, and renaming works as usual. When nothing can ask for approval, that is under `full-access` with no command rules, `shell` is shown without its `description` argument and still accepts one. An attended turn is unchanged, and so is every turn when the key is omitted.

These keys belong in an exported preset, including a [bundle-provided preset](../extend/bundles-and-profiles.md), rather than at the profile top level. A package contributes a preset by exporting `presets` from the module entry named by `exports` or `main`. That package does not also need an `agnes.plugins` row. A static bundle declared in `agnes.bundles` without `agnes.plugins` is not executed. For a headless run, select that bundle in the profile's `bundles`, set `presets: { default: trial, allowed: [trial] }`, and run `AGNES_PROFILE=trial agh --preset trial -p 'your request'`. Define `trial` with `extends: standard` and enable only the desired fields above. Start a fresh session after changing configuration. No environment variable changes these switches.

### Restore role model following in Superagent

Older Superagent releases selected role models without saving a receipt. The session ledger records that the selection happened, and both the old automatic write and a manual write have the same form. Superagent keeps the current selection until the operator explicitly asks it to follow the role again. This also applies to sessions already marked as externally managed.

1. In the same AGH home and profile, run `agh export SESSION_ID --format agnes -o session.jsonl` from the local owner client. In the export, find the latest trusted system `x/core/model-switch` event with `data.slot` equal to `primary`. Review its selection and check for later `x/core/preset-switch` events. If a preset change is newer or no primary switch exists, deliberately select the intended primary model in the session, export again, and use the resulting model-switch event.
2. In the Superagent `stateDir` shown on its **Deployment** page, save `follow-role-model.json` for that session. Use `orchestrator` for the main session or `worker` for a ticket session. Copy the event’s exact `seq` and `id`.

   ```json
   { "sessionId": "superagent:orchestrator", "role": "orchestrator", "modelSwitch": { "seq": 42, "id": "EVENT_ID" } }
   ```

3. Restart Superagent. It applies the configured role model, or the AGH default when the role has no model, when the registered session is used again. For a ticket, you can also re-save the **Executor** model settings to sync the role. Verify the new primary switch in a fresh export and remove the recovery file. The new receipt persists across restarts. A later manual selection or preset switch makes a conflicting recovery fail. Review the current session again before submitting a fresh receipt.

### Model retries and turn time limits

The model request timeout applies to one request. After a retryable failure, Core waits for the larger of the provider’s `Retry-After` and the preset’s retry backoff, within the configured attempt count. Cancellation or the turn deadline can end that wait. Waits above 2,147,483,647 ms are refused with the provider error preserved. Pi hands a valid server wait beyond its in-request retry window back to Core when another attempt is available.

## Task step limits

Normal tasks have no cumulative step ceiling. The Core default and the shipped `base`, `standard`, and `claw` presets use `budget.max_steps: null`; they no longer stop after 50, 80, or 200 steps. A step is one primary model iteration and may contain multiple tool calls. Completion, cancellation, provider failures, per-request timeouts, credit checks, and loop-hygiene checks still apply. The frozen `minimal-rl` evaluation preset retains its explicit 100-step ceiling.

In an exported preset definition, `budget: { max_steps: null }` disables the ceiling, including an inherited ceiling. A positive integer such as `budget: { max_steps: 80 }` opts into a per-turn ceiling and still ends with `max_steps` when exhausted. Zero, negative numbers, fractions, and strings are invalid. Omission inherits the parent's setting; without an inherited setting, the default is no ceiling. This is a preset field, not a profile `limits` key.

Already-open sessions keep their in-memory resolved preset. Restart the service and reopen the session, or start a new session, to resolve the updated defaults. Custom presets with explicit numeric ceilings keep those ceilings. Extensions replacing the Budget segment must handle `maxSteps: null` as an absent step ceiling. The internal run-loop guard bounds consecutive edges without a committed program-counter change rather than total task steps, so a progressing task does not spend its allowance.

Progress checks (see [headless](../guide/headless.md#progress-checks)) are off by default. `loop: { progress_check_steps: 20 }` turns them on for turns that run unattended or under a prompt limit, with that many model steps between checks; omitted or `0`, they are off. It has no effect on ordinary interactive turns.

<a id="skills-同名优先级覆盖"></a>

## Same-name Skill priority overrides

Default source priorities are workspace 500, runtime 450, AGH user 400, agents 300, claude 200, codex 100, and package 50. Users can set integer overrides from 50 to 500 for non-runtime candidates, or `null` to restore the source default. This data is stored by profile/resourceId in the resource-control journal and applied through worker control snapshots. It is not a new profile YAML field; do not edit the journal manually.

Saving compares content `expectedRevision` and current `expectedPriority`, without changing trust/desired. Name resolution selects a winner by priority, then evaluates its own authorization. Disabling a higher-priority item does not automatically activate a lower-priority one. See [Skills](../guide/skills.md#change-same-name-candidate-priority) and the [resource schema](../../packages/protocol/schema/resource-control.json).

<a id="插件配置不是-profile-顶层任意键"></a>

## Plugin configuration has its own contract

Ordinary plugin defaults come from `agnes.plugins[].config` and are validated by the exported `Config`. Assembly interfaces handle deployment/user/workspace row overrides. Do not invent a top-level `plugins:` key that the parser does not support. See the [plugin tutorial](../develop/plugins.md) for package entry points, configuration, and inject/provide shapes.

Source: [input merging](../../packages/host/src/runtime/profile/inputs.ts), [resolution](../../packages/host-common/src/profile/resolve.ts), [configuration store](../../packages/host-infrastructure/src/configuration.ts), [daemon identity](../../packages/daemon/src/supervisor/scope.ts), [daemon limits](../../packages/daemon/src/supervisor/config.ts).
