# Headless runs and model replay

English | [简体中文](headless.zh-CN.md)

[Documentation](../README.md) · [CLI reference](../reference/cli.md) · [Use a local model](local-model.md)

Run one fresh session without a TUI, browser, web listener or shared daemon:

```sh
agh run --bundle PACKAGE_ID#BUNDLE_ID --input prompt.txt --json > events.jsonl
cat prompt.txt | agh run --bundle ./bundle.json --input - --json
agh run --bundle ./bundle.json --input ./prompts --batch --json > batch.jsonl
```

`agh` means the CLI from your source build (see [installation](install.md)). The selected profile must already contain the installed, trusted plugins and model route needed by the bundle. Bundle ids come from Host's installed bundle catalog. A path is a JSON **BundleDocument**, with the same `extends`, `profile` and `presets` fields as a package's `agnes.bundles` entry. For example, a read-only patch:

```json
{ "profile": { "toolPolicy": { "readOnly": true } } }
```

The CLI sends transient profile inputs through Host composition and its normal validation. It does not save admin bundle selection. Unknown ids and missing dependencies fail before a session starts; no plugins are auto-installed. A Host without bundle composition refuses `--bundle`.

Optional run flags are `--profile`, `--preset`, `--permission LEVEL` (`read-only`, `workspace-write`, `full-access` or `default`; see [permissions and presets](security.md#permissions-and-presets)), `--loop ID@VERSION`, `--model primary=ROUTE/MODEL` and `--cwd`. Options go after `run`. Input is UTF-8 text, limited to 4 MiB; bundle JSON is limited to 1 MiB. `--batch` reads regular files immediately inside the folder in filename order, one session per file, without recursion or symlink traversal. Every record also carries the input path so results can be grouped by input and `runId`. Eligible full-access permissions are recorded automatically. The headless client rejects permission requests delivered to it.

The exit code is 0 for completed runs, 1 for errors or incomplete event drains, 2 for usage/startup failures, 3 for parked, 4 for blocked/budget, 5 for max steps, and 130/143/129 for SIGINT/SIGTERM/SIGHUP. Batch continues after an individual failure and returns the first nonzero status. A signal cancels the current prompt and stops the batch; shutdown has a five-second grace period. Each `agh -p` run saves a new session; for benchmark or batch loops that do not need them later, add `--ephemeral` so runs leave no session behind.

In `json` and `stream-json` modes, the CLI chooses one `agnes-cli-result/v1` frame. A signal handled before that decision sets the reason to `aborted` and the exit code to the signal’s code. A later signal preserves the chosen result and exit code. The session ID can be empty during startup.

In `stream-json` mode, an interrupted observation emits one `agnes-cli-interruption/v1` receipt for each observed tool call still awaiting a result. Its `event.type` is `tool/result`, and `sourceEventSeqs` identifies the original call. The receipt describes the CLI's observation. A remote operation may have taken effect. The terminal result follows the receipts. Its `lastSeq` includes the server cursor confirmed on attach, even if the CLI has received no new events. On signal exit the CLI syncs regular redirected output files after delivery. A second signal or expiry of the shutdown grace gives all pending frames a shared 250 ms to drain. If the deadline expires, output may be incomplete and the CLI reports this on stderr when possible.

Schedules and webhook sessions use their effective permission level. Full access automatically allows and records permission requests before unattended handoff/refusal policy, so no approval prompt parks the run. Other permission levels retain their unattended policy. Explicitly chosen plan/read-only modes retain their behavior.

By default, `agh -p` starts a new session. Use `agh -p --session ID "prompt"` or `--resume ID` to reuse a named session, or `--continue` to resume the previous session. A local owner can pass `--permission read-only` when resuming a cold, idle session for one turn. The daemon records the applied permission and releases the session after the turn. The SDK handle returned by a permission-bound load admits one prompt on that connection and expires after 60 seconds of inactivity. Create a fresh handle for the next turn. After an interrupted turn is cancelled under its recorded ceiling, an ordinary resume uses the original permission. A busy session, an upgrade, or an unsupported daemon or sandbox exits with an error before the prompt runs.

## Unattended turns

Print mode exits with 124 when its wall-clock timeout expires. Every `agh -p` prompt explicitly requests `unattendedApproval: 'refuse'`. Core applies eligible full-access answers first. It immediately refuses remaining Core tool approvals and domain decisions, including outward checkpoints, even when the profile sets `limits."approval.park"`. A refused tool call returns `UNATTENDED_APPROVAL_REFUSED` to the model and the turn can continue. A child reserved by this turn inherits the policy even if it starts after the parent finishes or after recovery.

SDK callers can request the same policy in `runHeadless`. When a prompt requests unattended refusal or a hard server deadline, the SDK checks the capabilities of the connection sending each attempt. Forwarding clients can copy the prompt options and references by value. If the daemon lacks the requested capability, the SDK reports a compatibility error before the turn starts.

`agh run`, `runHeadless` by default, and `agh -p` (every `--mode`) send their prompt as unattended (`session.prompt(input, { unattended: true })` in the SDK): nobody can answer a question before the run ends. The turn that prompt opens offers the model no tool that waits on or addresses a person who is present (`ToolMeta.requiresUser`): `ask_user_question` and the UI surface tools `ui_render`, `ui_update`, `ui_close` and `ui_guide` are left out of its schemas and discovery, and a call to one is refused as an unknown tool.

An SDK caller can pass `onClarification({ questions, context }, signal)` to `runHeadless`. Return an object keyed by question ID with a string or, for multiple choice, a string array. The turn exposes the bundled `ask_user_question` tool. The session records the request and its validated answer before returning it to the model. Permission requests continue to use the unattended policy.

By default, `runHeadless` sends `unattended: true` and installs a handler that rejects permission requests delivered to it. When an unattended approval remains unanswered, Core normally refuses it. Setting `limits."approval.park"` disables this fallback so an unresolved approval can park for a later answer (exit code 3). A plugin's independent `business.confirm` also follows this fallback when full access cannot supply a schema-valid signature. With parking enabled, that confirmation stays pending for the plugin.

An application can say the same about the inputs it adds to a session: `session.steer(input, { unattended: true })` and `session.followUp(input, { unattended: true })` in the SDK, or `unattended: true` on the daemon's `_agnes/v1/submit` with kind `steer` or `followUp`. Superagent sends every input to its sessions this way. The input that opens a turn decides whether the turn is unattended: a follow-up that starts a turn makes it unattended, and a steer into a turn that is already running leaves that turn as it was opened. Such a turn follows the same fallback: an approval or decision nobody answers, such as whether a call cut off by a crash happened, is refused back to the model unless `limits."approval.park"` is set.

The unattended context note tells the model to use only safe read-only inspection when the target or scope is unclear, required recipients, credentials or approvals are missing, or an external or irreversible action lacks explicit authorization. If a required tool is unavailable, the model stops. Its final reply lists the exact alternatives, assumed scope and missing prerequisites for each item that needs confirmation.

For a clear, self-contained, reversible task, the note directs the model to finish the work, verify the result and report what it did and any assumptions. For example, if you ask it to write a new summary in a specified folder under any unused filename, it can choose a name and create the file without overwriting an existing one.

Attendance applies to one prompt. An interactive turn resumed in the TUI or Web has its attended tools again. When Core refuses a decision about a call with an unknown outcome, the model receives the unknown outcome and the turn continues without replaying the call. Refusing an over-budget request ends the turn with `budget` (exit code 4). A plugin can also park the turn from a `before_step` hook.

The same holds for the work such a turn delegates: a sub-agent or child session opened from an unattended turn (through the child-agent tools, a workflow or a role delegation) is unattended too, so it cannot ask a person either. A child opened from an attended turn keeps every tool as before.

Background jobs that such a turn started outlive its answer, and nobody is there to stop them. So when the turn is about to finish with jobs it started still running (`shell` jobs and terminals), the model is shown each one, by job ID and command, once, before the turn may end: it stops with `job_kill` those the task does not need and leaves running what the task asks to stay up, such as a server. Nothing is stopped automatically, because a job does not say whether it is such a server. The jobs listed this way are let go rather than stopped when the session closes, so what the model left running keeps running after `agh -p` exits; its later output is not captured. A job started after the list is still stopped at close. Letting go needs a local POSIX non-PTY process: PTYs/terminals, Windows, and sandbox providers that cannot let a process go still stop listed jobs at close as before. Plugin hooks see the same fact as `HookContext.unattended`; the built-in browser, for example, does not repeat its "failed" or "off" note into an unattended turn, since nobody can re-enable it there.

For daemon-backed sessions, `agh -p --keep-background-jobs` requests detach before writing the terminal result. If the daemon rejects detach or takes more than one second to confirm, the CLI reports that on stderr. The terminal result and process exit code both describe the completed turn.

A schedule or webhook trigger whose unattended policy is **Refuse** (`--unattended refuse`) declares that nobody will answer, so its turns are unattended in the same way. Under the default **Hand off and notify** the owner can answer later in the Web or a bound channel, so those turns stay attended and keep `ask_user_question` and the UI surface tools.

## Turn limits

When a prompt carries a limit of its own, the model is told about the turn's limits in a context note, so it can plan to finish inside them. A prompt's limits are a wall-clock time limit (`agh -p --timeout`, `session.prompt(input, { timeLimitMs })`), a step cap (`--max-turns`, `maxSteps`) and a credit limit (`--max-budget`, `creditLimit`); once one is set, the note reports the effective step ceiling, which includes the preset's `budget.max_steps`. The first request of the turn states every limit that is set, with the deadline as a UTC time. When about 50%, 75% and 90% of the limit nearest its end has been used, the note is replaced once each with how much of it remains and an instruction to put the core requirement in place and verify it, then to finish, then to wrap up with a short summary. The opening note and the first two threshold notes also say that finishing early is expected: once the requested result works and its check passes, the model ends the turn, and what is left of a limit is a ceiling, not a budget for extra confidence checks, broader test sweeps or refinements the request did not ask for. The opening note adds that a result that has never been run has not passed a check, so the model runs it once before ending. Once half the turn has elapsed and at most 60 seconds remain, each request also carries a short `[turn time]` note giving the time measured when that request was assembled: how much of the limit is used and how much is left, to the nearest 10 seconds, and that this figure replaces any earlier one, so the model does not conclude from its own estimate that the time is up. Because it is the newest message of the request, it is framed as harness context in a `<system-reminder>` block that says it is not a message from the user, so the model does not answer it as the user's latest turn. Core records the exact text in a separate `x/core/turn-time` event for each request carrying it. It stays out of conversation history, so later requests do not collect stale figures. The provider adapter keeps its prompt-cache breakpoint on the conversation before the note, so the cached prefix stays intact. A recovered turn reads its deadline back from the ledger and measures against it at its next request. A later turn without a time limit carries no such note. A foreground `shell` command, or a `job_output` wait, in such a turn also stops before the deadline (see [default tools](../reference/default-tools.md)). The notes depend only on time, steps and credits. The limit notes are live context notes: the system prompt and its cache are unchanged, and a recovered turn rebuilds its limits from the ledger (`x/core/turn-time-limit`, `x/core/turn-step-cap`) without repeating a note it already sent. A turn whose prompt sets none of these limits, such as an ordinary interactive turn, gets no note (a preset's step ceiling alone adds none), and the next such turn clears an earlier note. For `agh -p --timeout`, Core cancels at the deadline and records `aborted` with `TIMEOUT`. An ordinary timed turn reaching its deadline between steps may send one tool-free closing request. With `agh -p --max-turns`, the model can send one additional tool-free summary after exhausting the step cap. Its cost is recorded and the exit status stays 5. These Core notes are in English; each one that asks the model to do or write something (the limit and time notes, a progress check, the unattended-run and child-receipt notes) ends with a line naming the language of the turn's prompt, for example `The user writes in English; keep working and replying in English.`, so answering a note does not switch the model's working language. The language is read from the prompt's script alone (Chinese, Japanese, Korean or English, with code skipped); when the prompt is empty, mixed or in another language, the line is `Keep working and replying in the language the user and the task use.`

In unattended `minimal-code` runs with the built-in prompt, the existing time notices guide delivery. At 50%, the model is asked to save a working candidate for a requested artifact. At 75%, it should allow enough time to check any further change. At 90%, it should keep the last verified result and report outstanding requirements. These are recorded reminders. They add no requests, change no deadlines and do not save or restore files themselves. Step and credit notices use the usual wording.

When Core continues an answer after a model output limit, `agh -p` joins the visible parts before printing, writing `--output-file`, or validating `--output-schema`.

### Progress checks

Progress checks are off by default. A preset turns them on with `loop: { progress_check_steps: N }` (a positive N; absent or 0 means off). Once on, a turn that runs unattended or under a prompt limit (time, steps or credits) is asked now and then to review its progress, so a model that is going in circles notices it. Before its next action the model gets a `[progress check]` note asking for three short lines: the check that proves the request is done and whether it passes now, what changed in that result since the last check, and a decision to FINISH, CONTINUE (with the next concrete step) or SWITCH to a more direct approach, with the reason. A check is due every N model steps, or earlier, at least three steps after the last one, when the official write tool has created 8 new files, 5 tool results in a row have failed, or the loop-hygiene step check has seen the same change repeated or replies that bring no new results; in such a turn that check reads the turn's last few steps. Triggers are ledger facts only, never the model's wording. A check never ends the turn or blocks a tool call. It is never sent once the time-limit note has reached its wrap-up, and a recovered turn finds the checks it already sent in the ledger and does not repeat them. Ordinary interactive turns get none.

### Auditing a headless run

For a fresh `--mode stream-json` run the opening event includes the preset and, when available, the build commit, platform and model settings. The `x/core/request-thinking` event records differences from the preset after loop sampling and request hooks, at dispatch to the provider. An external gateway may apply different settings. The original system text stays in private request snapshots. The digest in `request/header.prompt_prefix_hash` covers `turn`, one LF and the system text, including its exact whitespace.

The log also records the summary bridge in `x/core/summary-bridge`, closing text in `x/core/closing-request`, and tool image labels in `x/core/tool-image-label`. Adapters that add an image heading can include `wireText` in `request/sent`. Treat these as audit records, never as new user instructions. Preserve the untrusted status of tool data.

The `minimal-code` preset sets `model.background_requests` to `off` to skip title generation and reply suggestions after a turn. Other presets keep their previous behavior when the field is absent.

## SDK

Use the public `@agnes/sdk` helper against a client connected to the profile/bundle you assembled through Host. The caller owns client boot, workspace admission and `client.close()`; the helper owns a fresh session, subscription, permission refusal and detach.

```ts
import { runHeadless } from '@agnes/sdk'

await client.workspace.add(cwd)
try {
  const result = await runHeadless(client, {
    cwd,
    input: 'Explain the result.',
    signal: controller.signal,
    write: async (record) => output.write(JSON.stringify(record) + '\n'),
  })
  if (result.reason !== 'completed' || !result.eventsComplete) throw new Error('run failed')
} finally {
  await client.close()
}
```

`write` is awaited in stream order. Supply a Promise that resolves after your sink accepts the record; a rejected write cancels the turn and rejects the run. `preset`, `permission`, `loop`, `model` and `runId` are optional. `drainMs` defaults to 1000: if terminal ledger notifications do not arrive within that bound after the RPC settles, the result declares `eventsComplete: false`.

## JSONL schema v1

The public TypeScript contract is [`HeadlessRecord`](../../packages/sdk/src/headless.ts). Every session record has `schemaVersion: 1`, `runId`, `sessionId` and one of these `type` values:

| Type | Payload |
| --- | --- |
| `start` | Fresh session identity |
| `event` | `event`: the original durable `LedgerEvent`, including `seq`, `ts`, `type`, `data`, optional lane and SDK `_meta`; its payload follows the existing session-v1 protocol |
| `turn-metrics` | `metrics`: `turn`, `lane` (string or null), `reason`, `durationMs` (number or null), `toolCalls`, `tokens` (object or null), `usageRecords` |
| `result` | `reason`, `lastSeq`, `eventsComplete`, optional `error`; `reason` is a protocol turn-end reason or `failed` |

The CLI adds `input` to each row. Failures before the SDK can produce a session result emit an `error` row with `schemaVersion`, `runId`, `input`, `error`, and no invented session id. Command-level startup/usage failures go to stderr with a nonzero exit code.

Metrics cover each lane between its observed `turn/start` and `turn/end`. Duration is the nonnegative difference between ledger timestamps, not adapter playback timing. Tool calls count `tool/call` rows. Tokens sum observed non-adjustment `cost/ledger` rows for that lane/turn, including inference and compaction. Token fields are `input`, `output`, `cacheRead`, `cacheWrite`, `reasoning`; `usageRecords` counts included rows. No usage gives `tokens: null`. Late/background rows after the turn closes remain in the event stream and are not retroactively added to its summary. Child-session costs are available in raw `subagent/cost` rows, not automatically included. Text previews are not durable events and are excluded.

## Record, replay and teach

The optional [`@agnes/model-adapters`](../../packages/model-adapters/README.md) plugin registers `local-openai`, `replay` and `scripted` using `defineModelAdapter`. Recording wraps the **model adapter boundary**, preserving text/thinking deltas, tool calls, media, usage and terminal events. It does not reconstruct replies from UI previews.

For an existing adapter instance:

```ts
import { recordModelResponses } from '@agnes/model-adapters'
const recording = await recordModelResponses(instance, '/absolute/responses.jsonl')
// Use recording in place of instance; await recording.dispose() when done.
```

For a local-compatible route, set `compat.recordFile` as described in [local models](local-model.md). The file is created exclusively with permission 0600; an existing file is never overwritten. JSONL rows carry `schemaVersion: 1`, `sessionKey`, invocation `index`, `request`, raw adapter `events`, and `complete`. Prompts and model content may be sensitive; adapter credentials and auth headers are not recorded. An interrupted invocation writes `complete: false`, which replay refuses. Files are bounded to 64 MiB on read.

Choose `api: replay` and `compat: { file: /absolute/responses.jsonl }` in a configured model route. Keep the model's normal context and tool declarations. Default `match: strict` compares kind, slot, system, messages, tools and sampling; it ignores route/model ids, session id and derived hash. Use explicit `match: sequence` to feed identical replies to changed loops or compaction prompts. This measures those strategies against fixed replies, not whether a live model would produce those replies for changed context. Exhaustion, mismatch and concurrent calls return non-retryable model errors. There is no live-model fallback or latency simulation. Replay reproduces model responses; tools and other effects still execute through their normal backend policies. Whole-session comparisons need controlled workspaces and fixtures for those effects.

A transcript contains one model route. Each new session starts at reply zero; if the recording has several sessions, set `compat.recordedSession`. Auxiliary calls on that route are part of invocation order. Other routes need their own recordings.

For teaching, use `api: scripted` with `compat.file` pointing to a JSON document:

```json
{
  "schemaVersion": 1,
  "replies": [[
    { "type": "text_delta", "delta": "Hello, class." },
    { "type": "usage", "tokens": { "input": 1, "output": 3, "cacheRead": 0, "cacheWrite": 0 }, "creditSource": "estimated" },
    { "type": "done", "reason": "stop" }
  ]]
}
```

The lesson author supplies usage explicitly, labeled `estimated`. Successful replies require one usage event and one terminal `done`; errors may end with `error` instead. This adapter is part of the runtime package and does not import testkit.

Machine-mode status and diagnostics go to stderr. On interruption, the terminal result lists any tools still pending in `cancelledTools`, with their call IDs and names. The CLI drains queued stdout frames in order. If stdout makes no progress for 10 seconds, the command exits with an error. At a turn deadline or signal it gives pending output a short grace period and keeps the deadline or signal exit code. Incomplete output is reported on stderr when the destination can accept it. Shutdown bounds the wait for both streams, including when they share a pipe.

Linux pipe and FIFO output requires the native addon shipped with the current runtime. If the CLI reports a missing or outdated addon, update the runtime or rebuild `@agnes/system-node` before retrying.

A client resuming a single turn with a temporary permission receives a single-use receipt. The client sends it in `_meta["ai.agnes.harness"].permissionReceipt` on `_agnes/v1/session.promptWithPermission`. The SDK handle can cancel that running turn. A new admission is required after completion, expiry or reconnect.
