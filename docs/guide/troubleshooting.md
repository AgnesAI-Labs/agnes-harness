# Troubleshooting: choose the next useful check

English | [简体中文](troubleshooting.zh-CN.md)

<a id="排错找到下一步可以检查的事"></a>

[Documentation](../README.md) · [Known limitations](../reference/limitations.md)

Identify whether the problem occurs during building, connection, model configuration, or plugin execution. The checks below aim to preserve evidence while locating the cause.

Record the current commit, Node version, command, error code, and home/profile. Do not dump the full environment or credentials. These commands continue to use your selected isolated AGH_HOME.

```sh
node agnes.mjs --version
node agnes.mjs daemon status
node agnes.mjs doctor platform --json
node agnes.mjs doctor storage --json
node agnes.mjs doctor provider --json
```

`doctor storage` creates and cleans up a temporary probe database; it does not repair existing data. `doctor provider --probe` calls a model, so do not add it unintentionally.

`doctor credentials` inspects metadata for the home, secrets, authentication and lock directories without reading credential values or changing permissions. It shows current and required POSIX modes and quotes a `chmod` suggestion only for an owned ordinary file or directory. Review the named target before applying it; links and foreign ownership need separate investigation.

When exporting a Web diagnostic ZIP with logs selected, `logs/daemon-runtime.jsonl` contains bounded runtime output from the live and previous rotated log, separately from request audit in `logs/daemon-request-audit.jsonl` and Host logs. Missing logs are reported explicitly. Older daemons are retried without the runtime option only when they reject its parameters.

Web session diagnostic ZIPs redact cloud Keys and the ticket segment of cloud connection paths. The route and endpoint remain visible in the exported files and the offline viewer. Complete JSON records are decoded for redaction and written back as JSON with their original number literals.

| Symptom | Check and next action |
| --- | --- |
| Old Node / SQLite module error | Confirm Node >=24.10; your default shell and build may use different Node installations |
| `E_HOME_VERSION` | Unsupported home layout: preserve it and select a new empty private `AGH_HOME` |
| `E_DATA_DIR_STALE` | Stop AGH, back up the named data directory, delete only `sessions.db`, its `-wal`/`-shm` files and `tables/`, keeping `profiles/`. Sessions, schedules, workspace bindings and plugin settings are lost; reinstall your plugins. Nothing is migrated; see [recovery](install.md#data-format-and-upgrade) |
| `E_DATA_DIR_NEWER` | Upgrade AGH to support this data format; the refusal changes nothing |
| Missing `dist/local/agnes.mjs` | Run the complete `build:local` from the repository root; stopping the daemon will not create a missing build |
| Missing or incompatible native helper | Keep the full distribution and rebuild for the current OS/architecture/Node; do not copy a single binary from another platform |
| `listen EPERM` | The execution environment prohibits sockets/loopback listeners; tests need the appropriate environment permissions without bypassing product security policy |
| Daemon exits immediately / `E_DAEMON_SOCKET_PATH` | Check helpers, versions, and home/profile. A short `/tmp/agh-*` trial home can isolate path issues. Long default paths have a short-directory fallback, but excessive explicit paths or invalid directory identity/permissions are refused |
| Port in use | Identify the owning trial Web listener, then stop your service or choose another port |
| Origin/Host mismatch | Match `AGNES_WEB_ORIGIN` exactly; do not mix localhost and 127.0.0.1. Explicitly stop an old instance with incompatible configuration |
| Page asks for a token / guide asks you to copy one | Check for mixed old builds or instructions; current local Web prints a normal URL |
| Missing provider / invalid route/model | Run config or Web settings, test and save, then choose from the current catalog; new defaults do not change existing sessions |
| Qwen account stops offering models after upgrading | If the account still selects `qwen4-max-preview`, retest the saved account in **Settings → Models & accounts**. Select an available model, such as `qwen4-max` if your account lists it, and save. AGH keeps your account and API key but does not use the retired selection or switch it for you. For an existing session pinned to the old model, select a working model before sending another turn. |
| `E_MODEL_UNSUPPORTED` for `--model` | The route/model is not in the running profile. If the error says the change is not active until the daemon restarts, an account or model change was saved with effect `restart-required`: run `agh daemon stop` and retry; the next command starts the daemon with the saved configuration. Otherwise run `agh doctor provider` and choose a listed route |
| `COMPACTION_UNAVAILABLE` / context stays full after compaction | Check the actual model on `cost/ledger` rows with `purpose: compaction` and its credentials; switching the conversation model does not replace a pinned compaction model. Current built-in presets follow the session primary model unless compaction is selected separately. Existing sessions retain their selections: use `session.setModel` to select a working text model for the `compaction` slot before retrying, or correct the default model and start a new session. `TRANSPORT` alone does not establish the underlying HTTP failure |
| `TOOL_ARGS_INVALID` | Read the parameter paths in the error and retry with complete arguments matching the tool schema. `write` requires both `path` and `content`; refused calls do not write files |
| Output ends with `max_tokens` / `OUTPUT_LIMIT` | Core retains the partial answer and discards unfinished calls. For text or reasoning alone it can request one continuation when context, budget and time permit and the tail is progressing. If the turn ends at the limit, ask for smaller parts or adjust the preset’s `model.max_tokens`. |
| `RATE_LIMIT` / HTTP 429 | The model service refused the request with a rate-limit error. Retry later; if persistent, check the account's service limits or contact the provider. This does not establish an input-context or output-token overflow |
| `CONFIG_CREDENTIAL_REJECTED` / inference HTTP 401 or 403 | A saved credential was rejected. Saved API-key authentication failures are permanent and are not automatically retried or backed off. Use **Fix model account** to open the selected account, correct or re-authorize it, test and save, then send a new turn in the same session; no daemon restart is needed |
| Generic backend failure after reading a file | Preserve the diagnostic ID and match it to the daemon audit record. The generic message alone does not establish a token overflow |
| `SANDBOX_UNAVAILABLE` | On Linux, check actual bwrap execution and user namespaces; on macOS, check system sandbox availability. Preserve refusal when unavailable |
| Plugin installed but no tools | Inspect trusted, desired, actual, row errors, dependencies, and manifest. A legacy `agnes.extensions` declaration alone is not a current ordinary backend entry |
| Frontend v2, old or unavailable backend | Check package anchor, web row, services ceiling/allow-list, current session, and runtime revision |
| Package/resource timeout | Query the returned operation ID; a timeout does not mean cancellation |
| Skill missing or shadowed | Inspect source roots, session workspace, revision, trust/desired/actual, winner/stale, then refresh the relevant root |
| Missing Skill deletion or priority action | Use Web management or the Node SDK; shell/TUI has no corresponding command. If Web also lacks the action, verify frontend and backend came from one complete build |
| Skill priority saved but unavailable | Check the winner's own trust/desired state. Priority grants no permission; refresh revision and expectedPriority after a conflict |
| Skill deletion failed / cannot re-enable | Inspect the operation and SKILL_REMOVAL_PENDING. Some files may already be deleted; resolve locks and explicitly retry. Restart/refresh is not undo |
| Empty MCP catalog or failed calls | Inspect definition revision, trust, desired state, connection, tool allow-list, and executable policy. An OAuth server without a usable sign-in reports `MCP_OAUTH_NEEDS_RECONNECT`: sign in with `agh mcp login ID` or from the web MCP page |
| Tool reports E_LEASE_EXPIRED | Check whether its row was unloaded, revoked, or replaced, and verify the build version. Older versions had a default 24-hour expiry; see [supported scope](../reference/limitations.md). Preserve the session and error, then reload according to actual state |
| Browser disconnected / task still running after stopping a client | Closing a client and canceling/stopping backend work are different actions; inspect backend history for the final state |
| Import failure | Preserve input and error and reproduce with a redacted minimal fixture; do not directly edit the database |

When a retryable main-model `RATE_LIMIT` includes a valid positive wait hint, AGH uses the longer of the provider's wait and its exponential backoff. The session preset's `model.timeout_ms` (600,000 ms by default) caps each such wait. A wait equal to the cap can proceed if the next request can start before the turn deadline. If the wait exceeds the cap, the turn ends with `RATE_LIMIT` and reports the wait and the cap. A soft or hard turn deadline that falls at or before both the required wait and the cap takes precedence and ends the turn with `TIMEOUT`. The provider's earliest retry time still applies.

Catalog output capacity and a request's output allowance are different. The [DeepSeek Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/) defaults to 8K in non-thinking mode when `max_tokens` is omitted. AGH therefore sends an explicit default of 32768 tokens for direct DeepSeek routes (root, `/v1` or `/beta`), capped by the model's catalog capacity. A model in AGH's known-model table (DeepSeek V4 flash and pro, and V4.1 flash builds such as `deepseek-v4.1-flash-1017`) served through any other OpenAI-compatible endpoint is sent the table's output limit, 256,000 tokens (DeepSeek lists 384K as the maximum), capped the same way, in the `max_tokens` field unless the model's `compat.maxTokensField` names another: a gateway that is sent no allowance applies its own default, and may ignore `max_completion_tokens`. A preset's explicit `model.max_tokens`, request hook, tree permit or compaction limit still takes precedence. This does not raise catalog capacity, conservative child-budget holds or compaction reservations. For a different allowance, use a supported value in the [preset definition](../reference/configuration.md).

macOS daemon identity uses the kernel boot-session UUID, PID and the process's saved start timestamp; calendar-clock adjustments do not change it. Old owner/discovery records remain readable. An exact legacy identity match creates a private boot-bound migration witness without rewriting the old daemon's records. After that verification, status and stop remain valid across clock adjustments. If an old record has already drifted before verification, its boot cannot be established: status conservatively reports running and discovery/stop refuse unknown identity. No PID-only match, time tolerance or lock bypass is used.

The local launcher includes a child's startup refusal (such as `daemon or package mutation lock is held`) in the early-exit error when the child can publish its private startup diagnostic. The receipt is removed after startup succeeds or fails.

A session that cannot continue on this build answers `E_SESSION_VERSION_NEWER` (upgrade AGH), `E_SESSION_VERSION_OLDER` (start a new session, or an administrator switches it with `agh sessions migrate <key> <kind> ...`) or `E_SESSION_CORRUPT`, with the session id and where its raw ledger lives. The ledger and the pin are never changed by such a refusal; see [Seams](../extend/seams.md). The Web UI still shows such a session read-only from its recorded rows (transcript, trace and deliverables), with a banner explaining why and a disabled composer; `_agnes/v1/session.view` is the method behind it. A damaged ledger shows the rows that decode safely plus the integrity notice.

`E_SEAM_INIT` session initialization failures return `INTERNAL_ERROR` with a stable `data.code`: `E_SEAM_INIT`, or the specific `E_PROVIDER_*` cause when a provider fails to register or initialize. The daemon audit records that code without exception messages or request parameters. For a missing loop, check that its exact id/version is installed, enabled, and selected by the session bundle.

If a worker fails before `hello` three consecutive times with the same deterministic boot code, the daemon stops spawning that worker. Requests return `INTERNAL_ERROR` with `data.code: WORKER_BOOT_BLOCKED`, `bootCode`, `failures` and `retryable: false`. Concurrent requests share one startup attempt. Correct the configuration or publish a changed package target to reset the breaker; restarting the daemon is an explicit retry. Transient exits retain the capped retry backoff.

Unexpected daemon errors may include a `diagnosticId`. Match it against `audit/daemon.jsonl` under the selected dataDir. Failed audit writes may instead return `diagnosticUnavailable`; this does not prove there was no error. Records should contain safe method/code/time fields, but still review them for private context before sharing.

If AGH reports an unsupported layout, choose a new empty private directory with AGH_HOME; existing files remain untouched.

<a id="linux-diagnostics"></a>

## Linux diagnostics

`doctor` distinguishes bubblewrap installation from a verified L1 boundary, and reports the Landlock ABI (zero means unavailable/disabled, `unknown` means it could not be established). Landlock availability alone grants no isolation. Check the actual sandbox refusal rather than assuming that `bwrap --version` proves usability. In a restricted container, command refusal is expected unless the complete boundary works; explicit full-access remains unconfined.

Linux daemon identity binds `/proc/sys/kernel/random/boot_id`, PID and `/proc/<pid>/stat` start ticks. Clock adjustments cannot change that identity. PID reuse and reboot change it; unreadable or malformed records remain unknown. Zombies/dead tasks retain a PID but cannot run a daemon and are reported dead. Never repair an unknown identity by matching only PID or by deleting locks.

Missing native helpers require a rebuild for the current Node and architecture. Linux development builds use the host compiler; portable builds explicitly select `AGNES_NATIVE_BUILDER=glibc228` and require Docker; see [Linux builds](install.md#linux-build). A system-node GLIBC loader failure identifies the native cause; install a compatible build rather than upgrading system libc in place. For a browser launch failure, provision Chromium with `playwright install --with-deps chromium` before the gate; do not download a browser during tests. Computer Use currently refuses Linux platform admission; installing a desktop alone does not establish driver evidence. Do not inject fake desktop capabilities.

## First-run checks

See [first run](getting-started.md) for the single supported home layout. `agh home info` inspects that layout read-only. `agh doctor --json` runs local checks without contacting model services, and `agh doctor --probe` contacts configured model services only when requested.

## Deferred invocation chain corruption

`E_LEDGER_INTEGRITY` with `kind: deferred-invocation-chain` means the saved deferred queue cannot be reconstructed safely. The error includes `sessionKey`, `lane`, `invocationId`, the offending `seq`, and `reason`: `previous-seq-mismatch` (broken predecessor), `invocation-changed` (binding changed or wrong session/lane), `not-queued-first` (missing initial queued record), or `terminal-reset` (a completed/failed invocation was reused). The queue stops; it is never silently skipped.

Stop using the affected session. Preserve the error and [export its records](sessions.md), stop the local service, and back up its data directory before a maintainer investigates. Inspect the invocation's tool receipts and reconcile any uncertain external effect before manually submitting work in a new session. Do not edit/delete ledger rows, reset a terminal invocation, or keep retrying the corrupt queue. This version has no automatic repair command; maintainer-guided recovery must preserve the original evidence.

## Recovering a quarantined SQLite database

If opening a database reports that offline recovery is required, stop every daemon and worker using that data directory. Preserve the database, its existing `-wal` and `-shm` files, and any `.fault-*` capture together before attempting repair. The marker next to the database is named `.agnes-quarantine-` followed by the lowercase SHA-256 of its canonical basename in UTF-8.

Restore a known-good backup to an isolated directory, or recover a separate copy. Run SQLite's `PRAGMA integrity_check` on the recovered copy and require the single result `ok`. Verify the expected session history and last committed write. With all writers still stopped, install the verified database with its matching sidecars, remove only its matching quarantine marker, and start one writer. Retain the original evidence for investigation.

## Check runtime status and version

Open **Settings → Advanced & diagnostics → Status check**. A full-width row above the four diagnostic groups shows the running build's embedded commit and the version-check status, with the same indicator dots as the diagnostic groups. The row does not display a check timestamp. There is no separate version card or check button. Changing the source checkout does not change the identity of an already running daemon; builds without Git metadata show an unknown commit.

Choose **Check** to run the status checks and compare the full running commit with official `AgnesAI-Labs/agnes-harness` `main`. The local backend anonymously reads Git's HTTPS reference advertisement; checking requires neither an installed Git executable nor a GitHub Token. It does not use the GitHub REST API, though network failures and Git service limits remain possible. Both checks run independently; each result remains visible if the other check fails. The shared button stays busy until both finish. The version result appears in the top row. A **Visit the official repository** link appears alongside the message only for different or unknown commits, or a failed check. It is hidden before checking and after a matching result. There is no update-notes dialog or credential selector. A difference does not determine which branch is newer.

The GitHub reference query has a 15-second total timeout and a 1 MiB response limit; redirects and malformed advertisements are refused. A failed check never means the running version is current. After each check, the card refreshes local runtime metadata and displays only an observation bound to that snapshot; this local read makes no additional GitHub request. If the service or observation changes between requests, check again. If runtime metadata cannot be refreshed, use **Check** to retry that local read before a version result is displayed. A failed check shows only its current failure, so an earlier successful observation cannot appear as the current status. Opening settings does not contact GitHub, and concurrent checks share one query. There is no result-cache window or cooldown.

Each browser management request has a 60-second limit covering daemon reconnection, SDK initialization, the local RPC and response delivery; this does not extend the GitHub query deadline. Closing the page cancels the browser wait.

Local-read retries retain the original check identifier or failure until the runtime snapshot can be verified. They do not contact GitHub again or turn an earlier success into a successful latest check. A changed connection discards the previous connection's pending check context.

This feature checks metadata only and does not change the official main publication workflow. Update manually using the [installation guide](install.md); the check does not fetch source, build, stop or restart services.
