# Observability and issue diagnostics

English | [简体中文](observability.zh-CN.md)

AGH includes an official `observability:otel` plugin in `@agnes/base`, implemented by `@agnes/observability` as a process-scoped service kind. Export is **off by default**. Setting a collector endpoint alone does not enable it. Core has no exporter dependency.

## The Observer is off by default

The Observer has three channels: operator OTLP export (channel 1), usage recording (channel 2) and trajectory sharing (channel 3). Until the owner enables at least one of them, nothing runs: the daemon starts no Observer timer, writes no usage journal, control, index or projection files under `AGH_HOME/observability/`, reads no session source, and new sessions get no `x/observer/*` facts.

In the Web app, open **Settings → Advanced → Run diagnostics**, choose **Set up Observer** (setup leaves every channel off), then turn on only the channels you want in their cards (see [Web diagnostics](#web-diagnostics)). Clients use the owner policy methods under `_agnes/v1/admin.observer.*`, which require the expected policy namespace and revision. `configure` with `channel: "usage"` and `enabled: true` enables usage recording; without a `destinationId` it records locally only. Sending usage records to a receiver remains a separate per-session grant (`activate`) that also needs a verified receiver. Operator export is enabled through the OTLP settings below. Trajectory sharing needs a verified receiving service and a destination (see [Trajectory sharing](#trajectory-sharing)). There is no environment variable or other switch.

While a channel is enabled, sessions created from then on receive their local facts at creation and are recorded. Sessions created while every channel was off are not recorded; only an explicit owner rebuild covers them, and a rebuild never authorizes upload. When the last channel is disabled, new sessions stop being admitted at once, and background work runs only until fenced deliveries and source holds have drained, then stops. Records already written stay on disk under the usual retention rules. `AGH_TELEMETRY_DISABLED=1` or `true` denies external usage sending and trajectory sharing, and keeps local usage recording available.

## Enable OTLP export

Export runs only through the daemon owner. It needs the Observer set up, export turned on in the OTLP settings (the Web **Export settings** under **Operator export (OTLP)**, or `_agnes/v1/admin.observability`), which records the collector in the owner policy, and a grant for each session (**Grant** in the card, or `_agnes/v1/admin.observer.activate` with `channel: "otlp"`). Only turns that start after a grant are exported. Change the settings through these interfaces rather than by hand: export uses only the settings recorded in the owner policy.

The settings are stored in private `AGH_HOME/observability.json` (normally `~/.agh/observability.json`):

```json
{
  "enabled": true,
  "endpoint": "http://127.0.0.1:4318",
  "redaction": "metadata",
  "headers": { "authorization": { "secretRef": "env:AGH_COLLECTOR_AUTH" } },
  "batchSize": 512,
  "batchMs": 5000,
  "queueSize": 1024,
  "timeoutMs": 3000,
  "shutdownPolicy": "flush"
}
```

Headers accept only `env:NAME` secret references; put the value in the service process environment, never in configuration. Missing secrets cause safe delivery backoff. Endpoints must be HTTP(S), without user credentials, query or fragment. Optional `tracesEndpoint`, `metricsEndpoint`, `logsEndpoint` are full signal URLs; `endpoint` is a base URL with `/v1/traces`, `/v1/metrics`, `/v1/logs` appended. There is no ambient plaintext OTLP header input. `OTEL_SDK_DISABLED=true` forces export off.

By default, sending is scheduled when 512 records are queued or the oldest pending record has waited 5000 ms, whichever comes first. Empty queues send nothing; an active request or retry backoff takes precedence. These are dispatch thresholds, not delivery deadlines. Batch interval and timeout are 10–30000 ms. Queue size defaults to 1024 records and accepts 1–16384; batch size is 1–queue size. Each request contains at most 512 records; signal/resource grouping can produce smaller batches. Delivery is also bounded to 1 MiB including in-flight records. Shutdown policy is `flush` (default) or `discard`; the timeout stops further shutdown attempts; unproved original scoped cleanup can remain pending and charged afterward. Queue overflow, permanent refusal and partial rejection increment drop counters. Retryable collector failures retain records with jittered exponential backoff capped at 30 seconds. Delivery runs asynchronously and never awaits the collector from an agent turn.

The default child factory records a local origin only when Core can prove the original tool or loop invocation. Missing or expired association proof leaves ordinary conversation usable. While the Observer is on, local continuity repair runs in the background, including when only local usage recording is enabled; it may wait for original work to drain. Origin metadata does not inherit a parent grant, open content previews, or turn a delegated fork into a root. Imported or copied history requires explicit new enrollment and a fresh grant.

## OTLP export for subagents

A subagent started with `subagent_spawn` runs as its own child session. While operator export is on, the owner can grant OTLP export to a live subagent separately from its parent. The Web **Observer** block does not offer this: its session picker lists the sessions in your session list, which does not include subagents. There is no CLI command for it either. As the owner of the parent session, call the owner methods with the subagent's session ID:

1. `_agnes/v1/admin.observer.enrollContinuation` with `reason: "fork"` records the subagent's own local identity.
2. `_agnes/v1/admin.observer.activate` with `channel: "otlp"` and the OTLP `destinationId` that `get` reports grants it.
3. `_agnes/v1/admin.observer.revoke` with `channel: "otlp"` ends the grant. `get` shows the state: `blocked` before enrollment, `local` after it and `active` while granted.

Like other owner changes, `enrollContinuation`, `activate` and `revoke` carry the expected policy namespace and revision.

- A subagent is exported only under its own grant and never inherits its parent's grant. Granting or revoking the parent does not change the subagent's grant, and the reverse.
- Only OTLP. Usage and trajectory activation, and the usage record methods (`usagePage`, `status`, `rebuild`, `discard`), are refused for a subagent. A subagent's own subagents cannot be granted.
- The grant lasts while the subagent is live. Only turns that start after the grant are exported: the turn the subagent ran when it was spawned is not, while later turns, such as those started by `subagent_send_message`, are. After a revoke, a subagent that is still live can be granted again. When the subagent ends, its grant ends with it. A subagent ID granted before a Worker or daemon restart cannot be granted again.
- Every span and log record a subagent exports carries the resource attribute `session.parent_id`. Its value is the parent's opaque session identity for that destination: the same destination-salted value as the parent's own `session.id`, so a collector can join the two without any raw ID. It is present even when the parent itself is not exported. Root sessions and ordinary forks carry no `session.parent_id`.
- As for other sessions, the export is structural metadata (see [What is exported](#what-is-exported)).
- None of this runs while operator export is off. While every channel is off, nothing runs and no subagent is looked up.

## Upgrade notes

- **The Observer is off by default.** Upgrading turns no channel on. Nothing is recorded or exported until the owner sets up the Observer and turns a channel on.
- **Turn OTLP export on again.** Export now runs only through the daemon owner policy and per-session grants. An existing `observability.json` with `"enabled": true` keeps its settings but exports nothing, and the Web shows it as **Saved, not active**. Set up the Observer, open **Export settings**, turn export off and on again, then grant each session.
- **Logs no longer carry trace correlation.** Host log entries and Host audit records no longer include `traceId` and `spanId` fields.
- **Session Log upload is a separate setting.** **Upload Session Log when using model APIs** under **Settings → General** (`telemetry.json`, `_agnes/v1/admin.telemetry`) is unchanged and independent of the Observer.
- **Legacy consent is unchanged.** `agh consent` saves `telemetry.consent` in the same format as before. `ANON` and `FULL` turn on no Observer channel; the command says that Observer permissions are managed separately.

## What is exported

Committed eligible events generate session → turn → step → model/tool spans and correlated OTLP logs. Recorded event boundaries use ledger timestamps. Resources contain service/version and destination-scoped hashes of workspace/session/pin/generation identities. Arbitrary version aliases and paths are omitted. Exporters remain replaceable through the process-scoped `observabilityKind`; existing required SPI methods remain compatible. The Host applies mandatory privacy filtering before any selected exporter receives events. Core does not perform network export.

The official runtime requires a live server-owned scope for the destination, grant epoch and original logical turn. Enabling settings alone does not grant session export: absent owner admission or send hooks keep the production exporter nonsending. Each queued record retains its original scope. The scope gate is a reusable, read-only current-authority predicate checked at capture and again for each send attempt; it never consumes a per-request ticket. After header resolution and asynchronous authorization, the transport checks current destination/configuration and that strictly synchronous gate immediately before starting the request. Revocation cancels that scope's queued/in-flight work where possible; held requests retain their capacity reservation until settlement. A destination change cannot redirect an old scope. A supported synthetic connection probe sends no session data and does not establish session admission. The current daemon owner reports connection testing unavailable.

`metadata` is mandatory unless the current destination scope's reusable local `contentAllowed()` predicate synchronously returns true. Missing, refused, throwing or asynchronous content permission yields only closed structural metadata for every selected exporter; a content setting alone grants nothing. The official exporter's `redaction: "content"` is an additional cap. Channel 1 treats the complete `event.data` as one preview value, including arbitrary request, argument, result and extension payloads: at most 16,384 raw JSON characters before the first scrub, 4,096 redacted characters before the selected SPI, depth 64 and 65,536 nodes. Oversized previews are omitted whole; arbitrary actor attributes and department payloads are withheld. Raw local facts and the separate full-trajectory filter are unchanged. Content policy invalidation aborts the old scope; queued official content also rechecks its live permission after asynchronous authorization before dispatch. Credential fields, recognized secret patterns, referenced header values, credential environment values and private state roots are always scrubbed. Connected parent/child taint is reconstructed before export after restart; unknown memory/privacy remains structural. Exporters do not read private files. The current default daemon path does not have an owning whole-family privacy-current proof for queued content. It therefore exports structural metadata even when `redaction` is `content`; a grant, configuration and physical policy check do not open previews. A legitimate trusted library/custom scope may still supply its own supported live content proof.

A private 32-byte random seed in `AGH_HOME/observability/identity.seed` derives destination-specific salts and identifier hashes. It is never exported. Unsafe or unreadable seed state blocks capture; there is no unsalted fallback. Losing the seed loses identity continuity. Standalone explicit `createObservability(config, { home })` callers may provide their trusted private home; without it, identity is ephemeral and has no restart-stability promise. This standalone API does not establish harness grant admission.

Generation leases in one process/home share watermarks and delivery queues. Disabling, changing destination, or changing redaction purges/counts old queued records and resets open captures/associations. Old request completion cannot mark a new configuration successful. Same-destination generation overlap retains sequence watermarks. Queue, association and session-binding state are bounded; unavailable canonical cuts or evicted metadata can be dropped with counters. Process crashes may lose the queue. An authenticated scoped request with unproved original network cleanup retains its request, byte and scope reservations and does not retry behind that unknown execution; legacy unscoped best-effort requests retain their ordinary retry behavior. This best-effort channel does not replace the ledger or durable consent/receipt mechanisms.

The Host consumes trusted exact-cut canonical call views and invokes the single `mapGenAiAttributes` adapter before the optional `observeCanonical` SPI. The official exporter never counts raw `cost/ledger` token fields. The mapping is pinned to [GenAI semantic conventions e6658f1](https://github.com/open-telemetry/semantic-conventions-genai/blob/e6658f14c9d9ea0760825f029cb82e7673f48fab/model/gen-ai/spans.yaml): input includes cache reads/writes once, output already includes reasoning, unknown numbers are omitted, and canonical charge units/sources/completeness are retained without estimating charges. Corrections emit replacement gauges and correlated accounting logs at the original call identity; they do not add replacement totals twice. Missing exact model association falls back to the original turn, never a guessed current model. The optional accounting-only `observeCanonicalRevision` lane accepts a new authenticated semantic revision with stable destination-salted original call/turn IDs. After original span association eviction it omits unavailable trace/span IDs and historical resources, and does not replay old spans or add replacement totals twice.

The public-identifier allowlist v1 contains the exact canonical model strings `gpt-4.1`, `gpt-4.1-mini` and `gpt-4.1-nano`; it is a conservative privacy allowlist, not a complete model catalog or provider evidence. Unknown provider/operation facts are omitted. Reviewed tool-label revision v1 covers default `read`, `write`, `edit`, `shell` and `todo` definitions from `@agnes/base@0.0.0` only when an independent owner proof matches the original SHA-256 definition fingerprint. Name matches, different package versions/configurations and arbitrary aliases do not establish builtin identity. Raw labels/fingerprints are withheld from selected exporters; canonical semantic tool categories remain owned by the original immutable rules.

## Export a support bundle

```sh
node agnes.mjs diagnostics export --out diagnostics.json
node agnes.mjs diagnostics export --session SESSION_ID --out diagnostics.json
```

The daemon must be reachable through the local owner connection. A selected session is checked against that owner's session authority. The CLI writes the file locally with private permissions and an atomic rename; an output path is never sent to the server.

The versioned bundle contains AGH/Node/platform versions, profile and composition hashes when available, generation states/counts, safe doctor statuses, recent error IDs and the last 100 permitted audit metadata entries. Session exports add only its hash, last sequence and hashed loop/generation pins. It contains no conversation ledger, file contents, credentials, exception messages, stacks or raw audit detail. An unavailable worker is reported explicitly and exporting does not start one.

App Server clients use `_agnes/v1/diagnostics.export` with optional `sessionId`, `limit` (1–500 audit entries) and `diagnosticId`. Errors normalized at the App Server boundary enter a 4096-record process buffer. CLI and production daemon owners persist safe error metadata in `AGH_HOME/diagnostics/errors.jsonl`, including early startup errors. Export merges the journal with the process buffer; an exact `diagnosticId` query filters the retained process buffer and a bounded recent journal window. It does not scan the complete durable history. No exception payload is persisted. Independent SDK embeddings should install a durable sink with the public `observeDiagnostics` contract if they need restart-persistent diagnostics for errors generated in that process. A sink failure marks the error `diagnosticUnavailable`.

The process buffer retains up to 4096 errors. Journal reads clamp record limits to 1–1000 and scan at most `limit × 4096` recent bytes; an exact-ID query uses limit 1. An older ID can therefore be unavailable after restart while its row still exists. Audit files are read within their separate last-1-MiB bound. Deleting the home or its journal removes that history. Review even a redacted bundle before posting it publicly: timestamps, versions, hashes, platform and operational counts can reveal deployment metadata.

See [troubleshooting](troubleshooting.md), [CLI reference](../reference/cli.md) and [App Server](../reference/app-server.md) for related interfaces.

## Web diagnostics

Open **Settings → Advanced → Run diagnostics** to view recent safe error records, copy a diagnostic ID, or find an older record by its exact ID. **Export diagnostic bundle** downloads the redacted JSON bundle; after a search, it selects that error. The page also shows worker health, generation counts and bound session counts. Technical details start collapsed.

**Status check** groups the runtime, data and security, isolation, and connection checks into compact cards. The service strip shows versions and the age of the last check. Unavailable workers use a hollow dot and are excluded from group totals. Checks that need attention show repair guidance and a direct link when available. **Check again** refreshes local checks; **Test model accounts** also tests model connections and shows the result on the account line.

The **Observer** block on the same page shows whether any channel is on, offers **Set up Observer** when the home is not set up, and selects the session that the per-session rows apply to (the open session by default). Three independent cards follow. A disabled channel shows **Off** even when its queue is empty.

- **Operator export (OTLP)** shows the effective state from the owner policy, the collector host, the last success, and the pending and dropped records of the App Server and session Worker exporters together. For the selected session it shows the grant with **Grant** and **Revoke**. **Export settings** opens the settings described below. Saved settings that the owner policy has not turned on show as **Saved, not active**.
- **Usage summaries**: **Record on this device** turns local recording on or off. **Send to a receiving service** shows **Unavailable** until a verified receiving service is configured. **Local records** opens the selected session's stored records exactly as stored, at most 100 records or 1 MiB per page, with **Rebuild** and **Discard** after a confirmation. Both carry the record status revision the page read and are refused if it has changed; Discard keeps records still authorized for sending.
- **Trajectory sharing** shows **Unavailable** when no verified receiving service is configured, which is the case in the standard installation. With one, **Share with the receiving service** turns the channel on toward that service and shows its host, and the selected session's row offers **Grant** and **Revoke**, with the session's state (granted, waiting to send, or blocked with its reason).

Each owner change carries the policy namespace and revision the page last read. A conflict or refusal shows its reason and the current settings. Read-only connections see the states without the controls. These settings are separate from **Upload Session Log** under **Settings → General**.

The export settings edit enable, endpoint, content policy, batch/queue limits, timeout, shutdown policy and header secret references. **Test connection** is unavailable on the current daemon owner, and the page says so; nothing is sent and no settings are saved. Supported standalone administration adapters may send synthetic traces, metrics and logs without session content or saved edits. **Save settings** persists private configuration and verifies the actual selected provider before acknowledging enabled settings. Last success, queue depth, failures and drops describe the App Server and the running session Worker separately. A missing or unreachable Worker is reported explicitly; health reads never start one. The local-owner administration method is `_agnes/v1/admin.observability`. Diagnostic bundles remain content-free.

## Trajectory sharing

Trajectory sharing (channel 3) sends redacted session events to a verified receiving service. It needs that service: the standard installation configures none, so the channel stays unavailable and the Web card says **No verified receiving service is configured, so nothing is shared.** The owner methods refuse it with fixed reasons: `configure` with `channel: "trajectory"`, `enabled: true` and no `destinationId` returns `observerDestinationRequired`, and a destination that is not a verified receiver returns `receiverUnverified`. An enabled channel 3 always has a destination.

Where an installation supplies a verified receiving service, the owner turns the channel on toward that service and then grants each session with `activate` (`channel: "trajectory"` and the same `destinationId`). Each session needs its own grant. Sharing starts with the next logical turn that starts after the grant. Earlier turns are never sent: a turn already in progress at the grant, its approval resumes and its later settlements stay history. Inside a range that is sent, such a history row, an Observer control fact or a feedback record appears only as a marker with its sequence and a fixed reason (`history`, `control` or `feedback`), never its content. Events pass the mandatory Observer filter: secrets and private roots are scrubbed, and sessions with memory, private-root access or related sessions are shared as structure only. Attachments and private files are never read.

Delivery is durable and sequential per session. The redacted batch (at most 64 source events, sent as frames of at most 256 KiB) is written to a private spool under `AGH_HOME/observability/trajectory/` and recorded in the session ledger before the first request. Only a durable acknowledgement from the receiver that names the batch becomes a ledger receipt; the spool bytes are deleted after that receipt. Lost connections, HTTP 429 and 5xx responses retry the same bytes with a capped backoff, and a lost response is retried without a second acknowledgement. A conflict (HTTP 409) or another refusal blocks the session's sharing and keeps the batch; the session row shows it as blocked. After a daemon restart the same grant resumes the same retained batch. Revoking the session's grant deletes its unsent bytes; bytes the receiver already acknowledged cannot be recalled. Turning channel 3 off revokes the grants that hold unsent bytes in the same way and deletes those bytes; turning it on again needs a fresh grant per session, and earlier turns are still never sent.

## Model-call timing and auxiliary usage

Call details distinguish the enclosing turn duration from provider-call observations. All new fields are optional milliseconds measured on one provider clock; missing observations and old records remain unknown.

| Field | Observation |
| --- | --- |
| `prepareMs` | Provider entry to completion of its local request preparation, before initial capture; excludes Core context preparation. |
| `dispatchMs` | Offset from provider entry to the first observed transport dispatch, after request capture. An offset, not an extra stage duration. |
| `firstOutputMs` | Offset from provider entry to the first decoded output visible to the caller, including reasoning, tools or media; not pure service-side TTFT. |
| `outputMs` | First visible output to the adapter terminal event. |
| `finalizeMs` | Adapter terminal event through adapter and trace cleanup. |
| `providerCallMs` | Provider entry through cleanup, not the whole turn. |
| `captureMs` | Union of time spent awaiting capture hooks, including failures and overlapping callbacks; overlaps the other fields and must not be added again. |

Existing `ttftMs` and `durationMs` retain their sampling points after initial capture and at first decoded text/tool output and usage respectively. They include local adapter work and are not provider-service-only measurements. No new stages are reconstructed from old samples or ledger timestamps.

`usage` is delivered as soon as observed so cancellation cannot discard a known bill while cleanup waits. Normal `done` may carry final timing; errors remain immediately visible with only known timing, and cleanup runs in `finally`. Terminal timing is validated and no subsequent event is emitted. Core uses the same ModelExecution transport and settlement for default and generic Loops: it retains usage immediately and merges terminal timing into the same cost record, with one billing record. Cancellation settles known real usage without waiting for provider cleanup. Background title accounting also merges terminal timing into its existing cost record. Cancellation before completion leaves unobserved final fields unknown.

The usage panel labels background title calls separately from numbered reply calls, including in the collapsed summary. Their real tokens, credits and charges remain part of totals; a title call is not a second reply inference round.

The local runtime writes bounded lifecycle facts to `data/audit/runtime.jsonl` (2 MiB plus one rotated file). Worker stderr is represented by a bounded byte count, never raw text. Local-owner clients may request `_agnes/v1/diagnostics.collect` with `{"runtimeLog": true}` to include it; requests without that option retain the original daemon/host log pair. The Web log bundle requests the optional log and falls back for older servers.

## Observed usage and public text latency

Token buckets now carry optional observation metadata: `reported`, `derived` with its versioned rule,
`unsupported`, or `unknown`. Legacy numeric totals stay available for compatibility. A zero without
presence metadata is unknown, while an explicitly reported zero is measured zero. The canonical
projection uses integer-or-null buckets; one unknown contributing call makes that bucket unknown.
Known partial totals remain local explanations. Credits and USD micro-dollar billing are separate units;
credits are converted only with an explicit credits-per-USD factor. Local billing, credits, budgets
and the usage panel estimate from the token counts the wire reported, whatever their observation
state. The canonical projection counts such an estimate only when every token bucket is proven;
otherwise that charge is unknown, not zero. Real gateway billing, including a zero charge, remains
authoritative even when tokens are unknown.

The bundled Pi wire library normalizes absent usage fields to numeric zero before AGH receives them.
It does not preserve per-bucket presence, so these numbers currently retain unknown observations:
local spend is still estimated from them, while the canonical projection reports the charge unknown.
Custom adapters may publish explicit observations when
their wire contract proves them. Old ledger rows are never upgraded by guessing from their zeros.

`firstPublicTextMs` measures provider invocation entry to the first nonempty public assistant text on
one backend monotonic clock. Reasoning, tool calls and media do not count as public text. It excludes
browser rendering and network latency to the browser. `firstOutputMs` keeps its broader output meaning.
The logical-turn summary selects the earliest invocation that produced public text, with its call
ordinal. Unknown presence in an earlier invocation or missing timing in the selected invocation leaves
the scalar unknown; a later measured call cannot replace it. Tool-only turns report `no_public_text`.
Approval resumes retain the original logical turn. No text is retained to calculate this measurement.

Timing may be refined by a trusted, schema-valid `cost/ledger` adjustment referencing the original
cost row; a timing-only adjustment has zero monetary delta. It preserves that call's original
invocation order and updates live and replay summaries at the same source cut. Generic extension
payloads cannot finalize timing or create a canonical revision.

The shared pure accounting projection deduplicates effects, applies adjustments only to their original
rows, and keeps background and child own-spend separate from an exported turn's own spend. A local
session view may explicitly include additional lanes in its totals and show their breakdown. Immutable
rules and their digest bind each canonical revision; rebuilding requires the original rules, committed
billing facts and supported deterministic implementations. These data contracts do not enable external
Observer delivery. External receiver verification remains a separate prerequisite.

The v1 side-call API still requires numeric credits. When usage names no credits, the call is priced at its frozen legacy quote, which carries `creditObservation: 'quote'`, including a legacy zero for an unpriced quote. Local billing and the tree budget settle with that number like any other spend; canonical charge completeness stays false. The terminal and cost row must agree with the committed original quote.

The daemon policy owner currently refuses positive OTLP save/test operations when the authenticated context lane is unavailable; disabled drafts remain available through the guarded legacy method. Usage and trajectory have separate policy floors. The standard installation supplies no external receiver approval, so external usage and trajectory sharing remain unavailable until the executable has verified the actual receiver contract. Cold policy reads do not start a Worker or perform recovery. Starting with `AGH_TELEMETRY_DISABLED=1` or `true` durably invalidates prior usage/trajectory grants when the owner checkpoint transition succeeds; removing it requires fresh activation. Another nonempty value is a configuration error. See [backend authority](../develop/observer-authority.md) for restart, quota and failure boundaries.
