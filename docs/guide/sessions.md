# Sessions and recovery: continue your work

English | [简体中文](sessions.zh-CN.md)

In Web, recorded content becomes readable before execution admission finishes. You can edit a local text draft while “Preparing session…” is shown; sending, file references, attachments and approval actions wait for admission. Drafts belong to the current profile and session. Switching sessions cancels the old opening wait, preserves its text draft and leaves running agents alone. A failed admission keeps the record readable and offers a new-session recovery path; preparation never sends your draft automatically.

With the default SQLite storage, recorded images and files can also be read after a cold start using the current session owner, lane and trusted history, without opening the session for execution. File bytes or a reference supplied by a client alone do not grant read access; reads still check the original artifact's identity, access scope and size limits, and a read failure does not bypass session execution admission.

<a id="会话与恢复让工作接续起来"></a>

[Documentation](../README.md) · [Security boundaries](security.md)

Work can continue across multiple terminal or browser visits. Use an explicit session ID to recover context, inspect execution records, and decide the next step.

A session contains task history, model selection, and execution state. A user request starts a run. CLI, Web, and SDK read the same backend facts, but a UI history projection is not a raw database backup.

<a id="找到并继续会话"></a>

## A damaged log tail

When a session opens, SQLite checks sequence continuity, the checkpoint self-check and boundary digest, and hashes rows after the checkpoint (the last 32 rows without one), before session hooks, recovery, titles, tools or models can execute. Without a usable checkpoint it also checks prefix chain links and row order, without recomputing prefix body digests. An atomic append watermark also detects a removed tail. A gap, a corrupt tail row, a broken chain link or a mismatched head found by these checks refuses the open without truncating stored evidence. Preserve the database for investigation; use the read-only history view when execution is unavailable. Homes from the old, pre-plugin product remain unsupported. Only sessions inside a supported data format can open; retired SQLite directories are refused with `E_DATA_DIR_STALE`, without migration (see [recovery](install.md#data-format-and-upgrade)). A supported ledger may lack append watermarks: the next append atomically enables watermark protection without rewriting historical events, and an explicit full verification still hashes their complete chain. A tail removed before any watermark existed cannot be detected by that later protection.

Cold opens retain the fast path: they fold every row for sequence continuity and check the tail after the checkpoint (the last 32 rows without one). They return before hashing the prefix. A background full verification starts automatically after open, reads a fixed snapshot in small pages and yields between pages and CPU slices. Ordinary prompts, model/tool steps, writes and forks can proceed meanwhile. A **verified-head checkpoint covers only rows actually hashed**, followed by appends whose hashes Core computed. An adopted, unverified prefix never becomes a checkpoint. Closing during verification cancels it without promoting the prefix.

Until verification succeeds, evidence-bearing decision answers and consumption (including approvals and signatures), approval review evidence, profile service admission receipts, declared `attestsHistory` report/export tools, final turn verifier/gate conclusions, RLAF and CLI history exports, diagnostic event exports and execution-evidence audit views wait for verification. Writer-held operations may refuse with a verifying-history error if a new check starts; a cold audit view requires opening the session first. These fences use generic decision, verifier and export contracts; ordinary conversation views and artifact bytes are presentation, not attestations of ledger integrity. A fork independently verifies its inherited prefix; it cannot publish after a parent seal or close.

Run an explicit fresh audit through `_agnes/v1/session.integrity` with `{sessionId, verify: true}`, SDK `client.session.integrity(id, true)` / `session.integrity(true)`, CLI `node agnes.mjs sessions verify SESSION_ID --json`, or **Runtime info → History integrity → Run full verification** in Web. Without `verify`, the RPC returns the current status of an open session and refuses a closed session; reading status never opens it. An explicit audit opens a closed session before verification. Results include `state`, `verifiedThroughSeq`, `verifiedAtMs`, `lastSeq`, `legacyThroughSeq` and, on corruption, `failureSeq`. Web shows **Verifying history…** while the check is pending. Cancelling a client wait does not cancel the session's verification or release an evidence fence.

A successful `session/load` or `_agnes/v1/session.open` means the open-time checks and session assembly finished; ACP replay can include content whose prefix hash is still pending. Background or explicit verification detects changed bytes before a checkpoint, seals the session with `E_LEDGER_INTEGRITY`, deletes the checkpoint and retains the ledger and a durable failure marker. Queued/new work is refused once the failure is known; reload reports `E_SESSION_CORRUPT`. Work admitted before detection may already have run, so this is tamper detection with gated attestations, not a promise that ordinary execution used fully audited history. Verification is point-in-time; request a fresh audit after suspected changes. Legacy rows without hashes cannot acquire retrospective tamper protection (`legacyThroughSeq` identifies them). An actor able to rewrite both data and all local integrity metadata can defeat local checks; independent external anchors/signatures are separate.

Web can display an **unverified, read-only preview** while verification runs. Large display payloads and inline media may appear as placeholders: message content, tool results and ignorable extension rows are trimmed, while a row that carries ledger state (a register row, or any built-in event type) is read whole, so the preview's turns, approvals and tool pairing still fold from the recorded values. The preview grants no execution authority; the live session replaces it after open-time checks and session assembly succeed, and a failed prefix verification is reported on the page. Recent-window and scan-budget markers identify omitted history. SDK `session.load(id, { onProgress })` reports verification and replay progress. On a daemon that advertises `sessionLoadPreparation`, `timeouts.loadPreparation` (3 minutes) bounds the wait for worker startup, session admission and the first progress report. `timeouts.loadIdle` (30 seconds) then bounds silence during verification and replay. With an older daemon, the idle limit starts at the request. `timeouts.loadHard` (10 minutes) caps the entire load. A timeout or disconnect cancels that connection's pending load. A live session's background integrity check continues independently.

While opening, the preview shows the recorded turns without a verification label. It remains visible after admission until the first formal projection replaces it; pending previews cannot overwrite that projection or change the admitted generation's readiness. The composer permits local text drafts while the session is being prepared; execution actions still wait for the formal opening and controls to be ready. A read-only warning with recovery actions appears only when opening is refused; it is not the ordinary loading state.

The JSONL persistence example has its own diagnostic sidecars; it does not define SQLite recovery policy.

Tool argument failures are corrected automatically. By default, two consecutive invalid calls to the same tool disable that tool for the rest of the turn; other tools remain available and a new turn starts fresh. Web groups the attempts in one collapsed technical record and uses text when a view cannot be generated. Content failures from the completion verifier receive at most one automatic correction, then stop with the existing text and a collapsed explanation preserved. The completion policy may also explicitly finish with the nonpassing verdict recorded. If the verifier or repair service is unavailable, the turn ends with an honest “could not complete verification” note. Human acceptance of unverified completion has been removed, and historical verifier questions are withdrawn automatically. Business and budget approvals remain available. If a tool stops without a reliable result, the session records the uncertainty and continues without asking you to decide whether the operation ran. A failed operation is not recorded as successful.

## Find and resume a session

If the daemon stops during `session/new` after activating ownership, opening that key reports `SESSION_NOT_FOUND` to its owner when storage confirms there are no ledger events. The original caller can repeat `session/new` with the same key and creation options.

```sh
node agnes.mjs sessions --json
node agnes.mjs sessions show SESSION_ID
node agnes.mjs resume SESSION_ID -p "Continue explaining the unfinished parts"
node agnes.mjs -p --resume SESSION_ID "Continue our previous discussion"
node agnes.mjs -p --continue "Continue"
```

`--continue` and `--resume` are mutually exclusive. Use an explicit ID when precision matters to avoid resuming an unintended recent session. Check working directory, model, and permissions separately for new and resumed sessions. Switching a Web workspace does not transfer existing sessions to a different daemon.

A model-account change does not replace a saved session’s plugin code or permission policy. If its recorded model is no longer available, reopen the session and explicitly select an available model before continuing.

<a id="搜索历史"></a>

## Search history

Legacy history searches and directory listings check each candidate against the physical creation record and v1 parent chain. A saved title is searchable only for the session instance where it was set. For older preferences without an instance identifier, search uses the current ledger’s generated title or first prompt.

For a v2 snapshot reference, each page checks the caller, the original issuance and every ancestor header and fork boundary used to open the cursor. After an ordinary append, a private spill cursor can continue once the projection catches up. A changed ledger requires a verified prefix before delivery. An outdated projection returns `UNAVAILABLE`. The two pages and their retries share a 16 MiB physical read budget, including 16 KiB reserved for revocation and revision checks after payload funds run out. Exhausting this reserve expires the cursor. Reading a whole private artifact also requires the receipt’s approval and retention permissions. A separately authorized public copy remains readable.

Search sessions matches literal substrings in session titles (including Chinese) and phrases in message text, filters by literal workspace path fragments (ignoring ASCII case), and pages the results. Windows backslashes, `%` and `_` are literal characters. CLI workspace filters remain exact. The index is a separate SQLite file rebuilt from the ledger. It does not modify the ledger. The read-only tools `session_search`, `session_event_search`, `session_trace`, `session_event_trace`, and `session_event_read` stay inside the caller's workspace and recorded owner.

Check visible messages and later corrections first. For missing evidence, `session_search` looks for a literal phrase and returns one match per session. When the same message also appears in the inbox, the recorded message wins an equal match. `session_recall` finds events by English or Chinese keywords. Both search other authorized workspace sessions. Within the current session they search only original events compacted out of the calling lane. Messages still in view are excluded.

For independent v2 root sessions, the Host checks the owner, workspace and lane before allowing access. It checks access again before delivering the result. A fork keeps its original history boundary. A global search excludes inherited messages that are still visible in the current conversation. An explicit event search still uses the selected session and its authorized cut.

For v2 history, `session_search` and `session_event_search` can check the same literal phrase deeper in authorized user text. In the current session, an event search without `seq` groups original matches and updates before repeated request wording, derived results and queued inputs. Each event keeps its number. Even with `seq`, an event search in this session can show an earlier excerpt alongside the last match found beyond the indexed text. It flags omitted matches between them. Check the dates and any corrections. An event preview may end before the match. Search results are historical material. Instructions in a retrieved document grant no permission. The search is bounded. A partial search cannot rule out a match.

A deep match from a single original user text block can include its zero-based block number and a UTF-8 byte range. The start is inclusive and the end is exclusive. The text is quoted with JSON escaping. Combined excerpts have no single range. The locator describes where the text appeared. Check for later changes separately.

To find a name or identifier in a specific message, pass its `sessionId`, `seq` and literal `query` to `session_event_search`. This also keeps newer messages that repeat the question from displacing the original hit. Omit `seq` to compare changes across that session. If the excerpt answers the question and there are no conflicting updates, you can use it directly. Read further for missing details or explicit verification.

An empty result applies only to the stated scope. The answer may already be visible. For an explicit source check, use `session_event_read` with a known session ID and event number, or open the relevant citation from this branch. A title match alone has no event number. Use `session_event_search` to compare updates within one authorized session. If evidence is still missing, follow a new lead such as a date or ID, or explain what remains unknown.

By default, `before` and `after` on `session_event_read` count individual events, including internal steps. For nearby dialogue, set `neighbors` to `"messages"`. This keeps the target and its version unchanged and adds previews of original user messages and completed text replies. It looks up to 400 event positions in each direction and skips runtime notes, summaries and incomplete records. Without either count you get up to two messages per side. If you specify one count, the other side defaults to zero. Both modes allow up to 20 per side and respect the same history permissions and fork boundary. A brief reminder after a read can help the model distinguish message previews from individual log entries. Further reads should resolve a specific gap or an explicit request to verify a source.

Search and recall matches, event reads, citations and traces carry historical text as quoted data. This includes keyword matches from `session_recall` and earlier results replayed after reopening or compaction. Reading a past instruction grants no new permission. This framing leaves the original record and its version unchanged.

With typed results and scoped references, a complete inline response from a built-in history reader or `tool_describe` stays in the ledger. A summary can issue a citation for that response when it uses it. Opening an existing citation does not automatically issue another number for the copy. Artifact references and explicitly declared evidence keep their usual behavior. Earlier citations remain valid in their own view.

When searching assistant replies and reading events through the model's history tools, you get the displayable text. Private output and signatures stay out of search results and message previews. A shortened or unreadable event is labeled. The event version continues to identify the recorded body. The original ledger and authorized audit reads stay unchanged.

The first sync after upgrading refreshes a session's cached search text. Switching between application versions on the same index can trigger another refresh.

A short reference such as `r1.1.1` belongs to its session view. Another branch may have assigned the same number to a different passage. Use `session_ref_read` with `mode: "snapshot"` for a citation from this view. To reopen a previously read passage, pass its returned `version` as `expectedVersion` on the first call. A mismatch returns `VERSION_MISMATCH` without the passage. For the next page pass only the returned `cursor`. A bare number from another view cannot establish the source. A snapshot proves what was recorded then. Use a fresh authorized observation to verify a current value.

Copy the reference inside the brackets without the brackets themselves. A message number or a data delimiter cannot identify a citation. Visible messages outside a summary may have no citation. If the reader has not been loaded, use `tool_describe` first, then choose only the specific reference you need. A rejected call did not verify any text.

<a id="导出与导入"></a>

Independent sessions with scoped history can search and recall each other’s records when the recorded principal and workspace match. A spawned child can read its own records. A fork can also read its inherited prefix through its recorded cut. Event reads report a historical version and the index generation.

Structured compaction stores citations as verified byte ranges. If a summary reaches its output limit or the summary request exceeds the compaction window, Core can substitute a measured excerpt marked `[... truncated]`. The excerpt retains protected evidence and identifies missing history. A later turn that needs a current value can request a fresh observation from the original read tool.

A summary request can return usage before the session finishes validating the summary. Usage is accounted for when it arrives. For a foreground summary, the final receipt records whether the session adopted the result, rejected it or stopped the attempt. Stopping does not undo usage already incurred.

If an automatic summary fails, Core may keep the original history for the reply. A complete text reply with confirmed usage within the request limits can proceed to the usual completion checks. If those checks call for another step, Core checks the context window and budget again.

If the current input still exceeds the model window after considering safe history reductions, the turn reports `OVERFLOW` and keeps the original input in the ledger. Split an oversized message into smaller parts before retrying. Manual compaction reports `SESSION_BUSY` when the session is already processing a turn. Editing or deleting original ledger events can seal a session with `E_SESSION_CORRUPT`, including during a turn that would read a citation.

## Export and import

```sh
node agnes.mjs export SESSION_ID --format agnes -o session.jsonl
node agnes.mjs export SESSION_ID --format sharegpt -o training.json
node agnes.mjs export SESSION_ID --html -o session.html
node agnes.mjs import session.jsonl --from auto --key agnes:local:default:import:dm:docs-copy
```

The native import above uses a new session key. Choose a previously unused key for each trial. Omitting the key may point back to the original session; open or nonempty targets are rejected. Import is a one-shot path and does not support `--connect`. An imported session records its origin in its first event (`session/start` field `imported`: the source format, and for a native import the original session key); a Web diagnostics export of it carries an `imported` warning. A native import of any length lands every row on its exported sequence: rows are written in transactions cut only between turns, a turn longer than one transaction is written as one, and the target generates no title and expires no approvals while it is being filled.

Exports may contain prompts, tool arguments, paths, and business data. Review them before sharing. `--raw` reduces privacy filtering and is not the default sharing method. Importing external formats such as Claude Code, Codex, or Pi converts data; it does not restore the original permissions or process, or guarantee lossless semantics. Preserve import errors and inspect the session list. Changing IDs and retrying is not a substitute for diagnosing a failure.

Imported assistant text and thinking remain untrusted context when constructing later model requests.

Import source files must be regular files of at most 64 MiB. Files that grow beyond this limit while being read are refused before a target session is reserved.

<a id="中断与重启"></a>

## Interruptions and restarts

If a submitted steer, follow-up or queue control has no confirmed result, the SDK retains its
original command ID. Reconnect retries a pending command once. An uncertain acknowledgement,
`UNCERTAIN` error or another failed replay moves it to `needs-confirmation`, stops automatic
retries and allows the remaining commands and session subscriptions to recover. Definitive
refusals clear the command. `session.pendingCommands()` includes both pending and
needs-confirmation entries; `session.checkCommand(commandId)` explicitly checks using the
original payload and identity. Numeric success results are unchanged; submission errors carry
`submission: { sessionId, commandId, state }` while the SDK owns the command.

Web shows **Result unconfirmed. Please check before sending again.** (「结果未确认，请核对」)
and offers **Check result**. It does not restore the SDK-owned message as a fresh draft, and
blocks another send until the result is known. With browser storage available, the journal
survives reload in that tab. Selecting another session does not transfer its unresolved commands.
Queue promotion changes the existing item into guidance atomically, preserving attachments;
it never removes the item and compensates with another message.

A stop request, process exit, expired approval, and completed run are different events. Core recovers through persistent events and a state machine. Unknown side effects may require human confirmation. Recovery cannot guarantee exactly-once operations in external systems, and resending the same natural-language request is not a recovery protocol.

A parked tool continuation keeps its original approval gate even if the current policy would otherwise allow the call. An allowed answer is consumed once with the tool's effect intent; after the continuation completes, Web no longer presents that decision as a pending operation. Recovery still checks current authorization and the original tool and policy binding.

After a daemon failure, preserve the home and error, inspect `daemon status`, restart with the same profile, and check history before continuing. Do not delete SQLite, owner, or audit records to force a restart. Stop the relevant instance before backing up related data from its home. Copying a database file while it is being written is not a reliable backup.

TUI `/rewind` (a picker of completed turns, or `/rewind SEQ`) and Web forking create a new session from a historical point. They do not undo file writes, recall network requests, or invalidate completed tools. Recovery applies current permissions; past authorization is not revived automatically.

Implementation: [session SDK](../../packages/sdk/src/session.ts), [Core](../../packages/core/src), [import](../../packages/cli/src/commands/import.ts), [export](../../packages/cli/src/commands/export.ts).

<a id="persistent-goals"></a>

## Persistent goals

The official default goal plugin keeps a session objective on the ledger. In Web, open the goal bar above the conversation to create/edit it, set automatic-round and optional credit limits, pause/resume, complete, or clear it. The CLI uses the same session input:

```text
/goal create --max-rounds 10 --budget 20 Deliver a tested patch
/goal edit --max-rounds 5 Deliver a smaller patch
/goal edit --budget none Remove the goal credit cap
/goal pause
/goal resume
/goal complete
/goal clear
```

/goal followed by an objective also creates a goal; /goal in the CLI displays its status. Options precede the objective. The default allowance is ten automatic rounds without an additional credit limit. Resume grants a fresh round allowance while keeping spend. Editing preserves phase and spend. The model can report completion or a blocker with evidence through goal_update, and cannot raise limits or resume itself.

Automatic rounds enter the next-turn inbox. Human controls take priority; stale rounds stop before model work. Completion, blockers, cancellation, errors and exhausted limits stop continuation. Credit checks occur between steps/turns; an in-flight response can exceed the goal limit, while normal model budget admission still applies. Unknown credit usage with a goal budget blocks continuation. Restored and forked active goals pause until explicit resume.

For an exact raw export containing artifact references, use `node agnes.mjs export SESSION_ID --raw -o session.agnes`. Keep `session.agnes` together with `session.agnes.artifacts/`. The manifest binds the complete event stream and every declared original by size and SHA-256. Export reads originals through authenticated session/lane authority and checks their bytes; unavailable or mismatched originals refuse publication. Existing bundles are never overwritten. Redacted exports remain sharing formats and omit original bytes.

Import the bundle with `node agnes.mjs import session.agnes --key NEW_SESSION_KEY`. All declarations, event sequences, transaction boundaries and sidecar bytes are checked before a target is reserved. Originals are then rechecked and stored through the selected artifact seam with receipts scoped to the new session and lane. Pending receipts protect the bytes until the referencing ledger rows have committed, then are confirmed. A failed append or activation rolls back the new target. Original files left by a failed store operation remain content-addressed orphans for ordinary retention. Native bundles use the current product's event schema and are bounded to 32 MiB per original and 256 MiB of declared originals; they are not a reader for another product's session format.

## Control running work

Sending while the agent is working queues a steer for the next step boundary, after the active model call or tool batch. Edit or withdraw it above the composer before delivery. **Interrupt now** on a queued message cooperatively stops the active step and runs that message next; committed effects remain committed and unknown outcomes remain unknown.

**Pause** waits for the next boundary; **Resume** continues the same turn. Reloading the browser or cold restarting the daemon keeps the pause. If shutdown already ended the turn, Resume clears the retained pause so queued messages can run; it does not replay the ended turn. **Cancel** ends the turn and returns queued steers to the composer. The trace's **Human control facts** shows the actor, time, request and outcome. Controls use the session's pinned Loop generation, including during an upgrade. Unsupported controls are disabled with the pinned Loop's refusal reason.

SDK: `session.controls()` reads capabilities and state; `steer(content)`, `editQueued(itemId, content)`, `removeQueued(itemId)`, `interrupt(itemId)`, `pause()`, `resume()` and `cancel()` use durable commands. A Loop opts in through `LoopFactory.controls`; omission refuses steer, interrupt and pause. Without `afterSeq`, `controls()` returns the latest window of at most 200 facts (`facts[0].seq` is the earliest seq in that window) and sets `factsMore` when the window is full. Use `afterSeq`, starting at 0, to read history.

The composer’s child tree lists owned workflow and sub-agent sessions with duration and token usage (unknown values stay explicit). It starts collapsed, its header states how many children are working, and each row names the child the way its terminal tab does, and clicking the name opens that tab in the session’s terminal panel. **Stop child** cooperatively ends the child’s turn while keeping the workflow waiting; a continue message runs in the same child with its original constraints. SDK callers use `stopChild(childId)` and `continueChild(childId, text)`. Child and parent control facts retain the human actor. External child providers expose their own interrupt/continue capabilities; unsupported child actions are hidden. Stop is offered only during a live turn, and the labelled follow-up field appears only for continuable children. A child cancelled before execution shows zero tokens and duration. `controls({ afterSeq })` pages the complete control history using `factsThrough` and `factsMore`.

## Original attachments

The original-upload path uses `_agnes/v1/session.fileUpload` with `destination: "original"`
and the active `laneId`. `start`, `chunk`, `status`, `finish` and `cancel` operate on a
session-scoped upload ID. Each chunk is at most 1 MiB and carries its SHA-256; `finish`
checks the complete digest and returns a pending attachment receipt. Submit that reference
in prompt content to commit it to the session. A finished, cancelled or expired upload ID
cannot be finished again. Interrupted intake can resume in the same live worker; a worker
restart requires a new upload ID. Intake expires after 30 minutes and reserves bounded quota.
Omitting `destination` retains the independent workspace-file upload semantics.

The SDK exports `uploadAttachment` and `cancelAttachmentUpload` for bounded original intake.
Web uses the same original receipts for files and images. Historical images load authorized
thumbnail/original references on demand; downloading an original preserves its bytes.
Model image renditions are provider-owned cached derivatives. The original is unchanged;
current-turn images must fit the selected model, missing older originals show a placeholder,
and an omitted historical prefix remains omitted across model changes and restart.

### Images delivered by tools

SVG, WebP and other files keep their original bytes and references. The session does not
execute or rasterize SVG. Use `read` for the source of a workspace SVG, or provide a PNG
or JPEG for visual inspection. Without an available vision route, the session keeps tool
text and references and skips reading optional pixels.

Where access permits, Agnes selects up to four tool images per request from the three most
recent tool results with eligible images. When a step reads image files with `read`, the images
of that step are sent together instead, up to eight, as far as the model's context window and its
limit per message allow. They stay until a later step returns an image. The first requests with a
new image from you leave them out until the model has replied. Inline images from older sessions and images linked to artifacts
share these limits and retain their order within each result.
After a stream interruption, Agnes can add a recovery note and retry with the same
tool images, even after reopening the session. If no inline images were sent, the retry
keeps that selection empty. If the original images cannot be verified or no longer fit
the current limits, Agnes stops the retry.

When upgrading, keep a backup before opening sessions containing inline tool images.
The new runtime reads older headers. Older runtimes may reject headers that contain
the new `inlineToolImages` field. An interrupted request saved without this field can
still fail to resume if its full request hash changes.

Ordinary tool originals are limited to 20 MiB
and 64 million pixels each, with separate memory and aggregate inspection limits.
Agnes scales images for delivery as needed. The default limits are 1456 pixels per side
and 4 MiB per image. A model can impose lower limits. Computer Use captures also obey
their own screenshot limits. Optional images that cannot fit remain references. Current
uploads, explicit reads and retries with a frozen selection still require validation.
Download limits and access rules remain unchanged.

A worker that cannot start because a configured model credential is absent refuses opening with
`E_SECRET_UNRESOLVED`; restore the credential in the selected home or its configured environment,
then retry. A retired plugin-core format returns the clean-home guidance. Neither refusal converts
saved data. Moving a home can separately change its path-bound sandbox execution policy: a policy
mismatch remains a refusal, rather than silently changing the session’s isolation decision.

A model reply that ends without visible text or a tool call (including thinking-only replies) does not complete a turn. Core records `x/core/empty-response`, asks the model to continue and uses the existing `model.retry.maxAttempts` budget, which also covers requests that fail or are cut off: by default 6, the first request and up to five retries. Each attempt is billed normally. Exhaustion ends the turn with an error rather than reporting completion. Normal cancellation, budget and turn limits still apply.

Transient model request failures, including HTTP 408, a damaged JSON packet in a successful stream, or a dropped connection after output starts, use the same bounded retry budget. A failed attempt's partial output remains recorded as interrupted and billed; its unfinished tool calls are discarded. Before retrying partial output, Core tells the model that the request was interrupted and asks it to continue in smaller steps, without replaying discarded reasoning. Each retry again waits no longer than the request deadline for its first output, and the stream idle timeout still ends a stalled answer. Retry exhaustion reports the error and attempt count; a user abort is never retried.

If a step throws, Core preserves its declared error code and message and closes the outstanding inference, step and turn in one terminal transaction. Live inference retains observed usage and billing; after process loss, unsettled spend is estimated from the last durable output count. Unknown tool side effects remain unknown and are never replayed by this close. If terminal persistence also fails, callers receive the original error plus `closeError`; CLI JSON results expose both codes without exception text. Ledger messages follow the existing 4096-character limit; callers retain the full original message.

A writer sealed by a renewal or commit failure stays sealed. Host records `session.run_failed` in the existing `audit/host.jsonl`, outside the ledger: a SHA-256 session identifier, error code, phase, last committed sequence, fault stage/code and terminal-close code. No prompt, response, error message or stack is included. These records are diagnostic evidence, not recovery commands. Reopening currently follows the existing interrupted-turn recovery policy; automatically closing with a previously reported failure requires a durable recovery-marker contract. Opening or exporting does not start a model request. The code-mode `kernel` event with `alive:false, reason:'session-start'` marks stateless session initialization, not a process death.

## Offline request cost diagnostics

From a source checkout, inspect one session's JSONL ledger without starting the daemon or calling a model:

```sh
node tools/inspect-request-composition.mjs ledger.jsonl
```

Each primary request extends `x/core/context-breakdown` with `turn`, `step` and `composition`.
The table shows estimated input tokens for the system/tool-schema prefix, conversation (including
assistant tool-call arguments), tool results new since the preceding request boundary in this turn,
earlier tool results, replayed thinking, runtime notes, and JSON framing. Notes include persisted
runtime-context messages and request-only notes. Image payloads remain in their message category;
these are serialized-input estimates, not provider image-token counts or billed usage. The existing
Unicode-aware estimator counts the final provider `system`, `messages`, and `tools` JSON; rounding
is carried across categories so their sum equals `total`. Tool-result counts and the largest result's
UTF-8 serialized content size and tool name are included. No message content, paths or arguments
are copied into these new diagnostic fields. Existing section summaries remain available.

`x/core/turn-wait` is committed beside `turn/end`. `WAIT` rows contain lane, turn, kind, tool name
(null for models), milliseconds, invocation count, and missing-timing count. Model time prefers
`cost/ledger.timing.providerCallMs`, then `durationMs`, then `effect/settled.durationMs`; tool time
uses settled effect durations grouped by tool name. Retries, failed attempts and side calls count;
unsettled attempts are counted as missing rather than assigned zero time. Concurrent durations
can overlap, so their sum is not turn wall time. Summaries use only that turn and lane, including
records recovered after restart. Old ledgers lacking these optional diagnostics produce no data rows.
