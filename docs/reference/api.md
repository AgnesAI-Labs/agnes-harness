# API and schema reference

English | [简体中文](api.zh-CN.md)

<a id="api-与-schema-参考"></a>
[App Server v1](app-server.md) · JSONL, generated schemas, authentication and error envelopes.
[Protocol tiers](protocol-tiers.md) · which methods are the stable client contract and which are the evolving admin contract.

[Documentation](../README.md) · [Plugin boundaries](../develop/plugins.md)

When integrating AGH into an application, choose an entry point for your runtime first, then consult methods and schemas. This page lists traceable interface contracts. For your first plugin, start with the [tutorial](../develop/plugins.md).

APIs evolve with the source. `@agnes/*` packages currently resolve through the repository workspace. Use interfaces and examples matching your source revision.

Validation errors identify the rejected field with `data.code`, `data.key` and `data.path`.
Union diagnostics use a field failure from a compatible shape or a constraint shared by all
compatible shapes; a mismatched literal discriminator cannot supply another shape's field hint.
Ambiguous shapes retain `ENUM`. A missing field reports its parent path and the missing key.
These diagnostics refine error locations without changing which payloads validate, and descriptions
do not echo rejected values.

<a id="选择正确入口"></a>

## Choose an entry point

| Consumer | Entry point | Typical operations |
| --- | --- | --- |
| Node client | Node conditional export of `@agnes/sdk` | createClient, session, config, packages, resources, skills, mcp |
| Browser host | `@agnes/sdk/browser` | Sessions and browser-allowed protocol methods, without Node management capabilities |
| Browser plugin | Host-supplied ClientContext | slots, session, theme, locale, commands, agnes.services |
| Backend Cordis plugin row | `@agnes/plugin-runtime` / Cordis Context | Config, inject/provide, effect, and the `tools`/`hooks`/`projections`/`services`/`slots`/`resources`/`eventLog`/`providers`/`profileRuntime`/`sessionWork`/`self` facets (plus declaration-only `sideCall`) |
| Plugin context facets | `PluginContextFacets` from `@agnes/extension-api` | Tools, hooks (all 17 events), projections, services, slots, resources, ledger events (`eventLog`), providers, `profileRuntime`, `sessionWork`, plugin identity (`self`), and declaration-only `sideCall` |

A manifest row can also request Host-provided Cordis services through `inject`, including `skills` for skill registration and `loopEvents` for loop event subscriptions. Declare each service the row uses. `PluginContextFacets` describes the shared context interface. Additional services depend on Host assembly.

Current SDK exports: [index.node.ts](../../packages/sdk/src/index.node.ts) and [index.browser.ts](../../packages/sdk/src/index.browser.ts). Consume only package `exports`; source links explain behavior and do not authorize deep imports.

<a id="sdk-调用顺序"></a>

## SDK call sequence

A Node client with trusted connection configuration can follow this sequence. The deployment supplies `options`, including address and authentication:

```ts
import { createClient, type CreateClientOptions } from '@agnes/sdk'

async function listSessions(options: CreateClientOptions) {
  const client = createClient(options)
  try {
    await client.initialize()
    return await client.session.list({})
  } finally {
    await client.close()
  }
}
```

Create sessions with `client.session.new({ cwd, preset?, sessionKey? })`, or load them with `client.session.load(id, { cwd? })`. Execute with `session.prompt(text)` and cancel with `session.cancel()`. `session.prompt(input, { creditLimit?, maxSteps?, timeLimitMs? })` lowers that one turn's credit ceiling and model-step ceiling, and sets a server-tracked deadline. The server can interrupt active work at the deadline. Each limit needs the matching server capability and is refused otherwise (see [app server](app-server.md)). Register the workspace and handle permission requests according to current server requirements before business use. Closing the client cleans up the connection; it does not cancel backend tasks.

Use `await session.joinEventStream()` when an additional view needs the event subscription on the same SDK `Session`. The method takes no arguments and returns `Promise<void>`. It reuses an active subscription or shares the success or failure of a pending attach. If neither exists, it starts an attach with the default filter and the saved journal cursor, if present. If `events(options)` begins while the SDK is choosing that starting position, the iterator can supply the opening cursor and filter. Callers that choose a cursor or filter still use `attach(options)` or `events(options)`.

The ordinary attach RPC and its authorization checks apply. Joining adds no event iterator or write command. Ending an iterator or removing a notification listener leaves the shared subscription available to other views. For compatibility with older SDKs, check whether `joinEventStream` exists before using it. If the method exists and rejects, handle that error without falling back to `attach()`. A refusal, timeout, or overload response is shared by the callers waiting for that attach.

If the SDK has already observed a newer session generation, it rejects an outgoing attach with an older cursor as `GENERATION_STALE`. An attach reply for an older generation rejects with SDK error kind `protocol-violation` before the subscription state changes. Replay for the reply's own generation can arrive before the reply and still complete the attach.

Read pending messages from the UI projection's `pendingInputs`; each item carries the `commandId` that delivered it, when it had one. `session.removeQueued(itemId, { commandId? })` removes one pending message and returns its committed sequence through `_agnes/v1/submit` with kind `removeQueued`; `session.sendNow(itemId, { commandId? })` stops the current turn and prioritizes that queued message. Both require session ownership and reject an already claimed or missing item with `QUEUED_INPUT_GONE`. Removal preserves the other messages and does not start or stop a turn. Reuse the same command ID when retrying an unknown outcome.

Node transports include unix, stdio, and ws. Deployment contracts determine authentication, named-pipe process identity, TLS, and Origin checks. Start with automatic discovery through CLI/Web when possible. Embedders must retain handshake and server identity checks. The runnable [documentation smoke](../../tools/public-docs/smoke.mjs) demonstrates connections and package management using local fixture credentials and models. [Shared local acceptance](../../tools/acceptance/shared-local-delivery.e2e.test.ts) covers flows including distribution relocation. See [verification](../maintainers/verification.md) for reproduction and coverage.

<a id="协议方法分组"></a>

The in-process Core/Host session also exposes read-only `isRunning`, which reflects live run, step or resume work; a persisted turn awaiting recovery alone is not running. The daemon uses this state when refusing workspace removal.

## Protocol method groups

`client.session.open(id, { cwd?, signal?, onPermissionRequest?, onProgress? })` admits a session without replaying ACP history. It uses `_agnes/v1/session.open` (`sessionId`, optional workspace hint `cwd`, unique `requestId`) when `initialize.agentCapabilities._meta["ai.agnes.harness"].sessionOpen` is `true`; older daemons use `session/load`. A refusal never triggers fallback. Workspace, ownership, plugin recovery and complete history verification are the same as `session/load`. Ordinary ACP load still replays its full transcript. SDK recovery remembers the handle's opening mode.

ACP replay derives `_meta["ai.agnes.harness"].promptTurnId` from the historical `turn/start` sequence, preserving turn attribution across replay pages. Each load reconstructs its own metadata independently of the live feed; subsequent live updates retain their live turn attribution.

Web creates its SDK connection with `sessionRestoreHistory: 'none'` so newly created, forked and attached handles with a retained workspace hint also use admission-only recovery after worker reclamation. Other SDK clients default to `'full'`; an explicit `session.load` retains full replay for that handle even when the connection has a different recovery default.

`client.session.fork(parentId, at, { cwd? })` can retain the parent's known workspace hint for child recovery. Web supplies that hint for both turn and sidebar forks. It stays client-side; the backend derives the child's authority from the parent binding and verifies the hint again when restoring. `session.fork(parentId, at, { additionalDirectories })` (wire: `_agnes/v1/session.fork` and the `fork` submit payload) gives the child its parent's extra directories plus the listed ones; the parent is unchanged. The daemon admits the union as for `session/new` (absolute, registered, not protected, at most 8 in all, refused rather than truncated). The SDK sends it only after `initialize.agentCapabilities._meta["ai.agnes.harness"].forkAdditionalDirectories: true` and otherwise throws `unsupported` without forking.

`client.session.btw(sessionId, question)` answers a side question (1-4000 characters) from the conversation so far, outside the transcript: nothing is written to the ledger except a `side-call` cost row, the model cannot call tools, and during a running turn only the completed turns before it are shown. One side question per session runs at a time (`SESSION_BUSY`); an exhausted per-request or tree budget is `SEMANTIC_REJECTED` with `reason: 'BUDGET'`, a deadline of 60 seconds is `REQUEST_TIMEOUT`. Once the model has been called, a timeout or failure still writes the `side-call` cost row (marked interrupted).

For ACP, check `agentCapabilities._meta["ai.agnes.harness"].sessionBtw` in the `initialize` response. If it is `true`, send `{ sessionId, question }` to `_agnes/session/btw` and read `{ text, model, credits? }`. The same session ownership, concurrency and budget checks apply across ACP and the SDK. On older servers, disable the action so a private question cannot become a regular prompt.

`_agnes/v1/session.voice.transcribe` (`sessionId`, `audio`, optional `language`) turns one recording into text, and `_agnes/v1/session.voice.speak` (`sessionId`, `text`, optional `voice` and `speed`) returns base64 `audio/mpeg`. Both belong to the session's owner and run on the voice account the voice settings choose; `language`, `voice` and `speed` default to the saved settings. `_agnes/v1/voice.status` needs no session and reports `transcribe` and `speech` as `available`, `unconfigured`, `no-model`, `credential-missing` or `ambiguous`, with the chosen `account`, a `reason` when no account is usable, and the saved `settings`; `voice.settings.get` and `voice.settings.save` read and write those settings and accept only the local owner. See [Talk to the agent](../guide/voice.md#cost-and-limits).

- **Input limits.** `audio` is a base64 PCM WAV, 16 kHz mono 16-bit, of 64 to 900,000 base64 characters; `text` is 1 to 120 UTF-16 code units (an emoji counts as 2). A value outside these schema bounds is plain `INVALID_PARAMS` with `code`, `key` and `path`, and no `reason`. Past the schema, the host refuses a WAV in another format as `INVALID_PARAMS` with `reason: 'VOICE_AUDIO_FORMAT'`, and a recording longer than 20 seconds (half a second of tolerance) as `INVALID_PARAMS` with `reason: 'VOICE_TOO_LARGE'`.
- **Errors.** No usable account is `SEMANTIC_REJECTED` with `reason: 'VOICE_UNAVAILABLE'` and the `state` that explains it. The provider's refusal or failure is `SEMANTIC_REJECTED` with `reason: 'VOICE_PROVIDER'`, its `code`, `retryable` and, when known, `retryAfterMs`. The per-request or tree budget is `SEMANTIC_REJECTED` with `reason: 'BUDGET'`. A deadline of 30 seconds is `REQUEST_TIMEOUT`.
- **Rate.** Per session one transcription and two speech calls run at a time (`SESSION_BUSY` with `reason: 'voice.transcribe'` or `'voice.speak'`), and more than 30 admitted calls in a minute is `OVERLOADED` with `reason: 'VOICE_RATE'` and `retryAfterMs`.
- **Cost.** A call that reaches the provider writes one `side-call` cost row labelled `voice.transcribe` (audio seconds, rounded up) or `voice.speak` (UTF-8 bytes of the text); a call refused before that writes nothing. Without a turn in the session the call is accounted without a tree-budget reservation.

Read the bounded `projectUIOpening` after admission and subscribe from that opening's generation and exclusive `upto` cut; the open response is not a projection cursor. Register the permission handler before opening. Aborting the SDK call sends `session.loadingCancel` with the same request ID, releasing only that wait on that connection, without stopping a running turn. Omitting the ID retains the older connection/session-wide loading cancellation behavior. History previews and local drafts never authorize sending or answering approvals.

| Method family | Purpose |
| --- | --- |
| `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel` | Handshake and basic sessions |
| `session/update`, `session/request_permission` | Server notifications and approval requests |
| `_agnes/v1/session.*` | Attach, list, fork, projections, models/presets, controls, and other extensions |
| `_agnes/v1/submit`, `_agnes/v1/submit.ack` | Durable commands, including steering, follow-ups and queued-message edits; reuse commandId for retries |
| `_agnes/v1/config.*` | Configuration summary, testing, saving, and accounts; sensitive inputs must not become ordinary logs |
| `_agnes/v1/packages.*` | Package inspection, installation, governance, updates, and operation queries |
| Resource/Skill/MCP management methods | Separate control-plane permissions and revision checks; see the resource method table |
| `_agnes/v1/clientModules.*` | Rosters and constrained client relay, rather than arbitrary browser RPC |
| `_agnes/v1/extension.call` | Authorized extension-service calls |

Exact method names, directions, params/results, and management permissions are defined by the [method table](../../packages/protocol/src/methods.ts), [package-management table](../../packages/protocol/src/package-admin.ts), and [resource-management table](../../packages/protocol/src/resource-control.ts). Do not derive fields from the shorthand above.

`_agnes/v1/session.runtime` (SDK `client.session.runtime(id)`) answers what a session is actually running: its code generation (and a newer one, if any), composition, loop, the selected provider per kind with any `pending` change, seam bindings, resource revisions (skills, MCP servers, model route fingerprint), the effective approval mode, tool policy and sandbox, and `restartRequired` inputs. A `pending.effect` of `new-sessions` takes effect for sessions opened later; `restart-required` needs a daemon restart. The admin generation list (`plugins.generations`) also lists each generation's bound sessions.

For full recorded tool details, `_agnes/v1/session.readToolDetail` reads the tool call and its matching result on demand. Pass `sessionId` and the tool node's `seq` as `callSeq`; pass its `resultSeq` when available. Optional `offset` and `maxBytes` select a UTF-8 byte chunk, capped at 262,144 bytes per response. The result includes base64 `data`, `totalBytes`, and `nextOffset` (`null` after the last chunk). Decode and concatenate chunks before parsing the JSON object `{call, result?}`. The daemon authorizes access to the session before reading events. Both the RPC and the SDK's `Session.readToolDetail(callSeq, resultSeq?)` limit the complete serialized detail to 64 MiB; pagination does not permit larger records. The RPC rejects an oversized detail with `INVALID_PARAMS` and reason `detail-too-large`. The ordinary UI projection retains bounded previews and exposes `resultSeq` as an optional tool-node field.

For session deliverables, `_agnes/v1/session.deliverables` returns the sources a deliverables view needs without the full UI projection. It includes `present`, `generate_image`, and `generate_video` tool calls that have a result. Pass `sessionId`, an exclusive `afterSeq` (default 0) and `limit` (1–200, default 100). Each item carries `callSeq`, `resultSeq`, `toolUseId`, the projection turn `turnId` whose seq range holds the call (when there is one), and `structured`, the result's structured data as recorded (absent when the result has none); validate it as you would a `readToolDetail` result. Calls and results pair exactly as the UI projection pairs tool nodes on the session's main lane, including continued and inherited turns, and the daemon reads only tool and turn rows to find them. Items are ordered by `resultSeq` and `upto` is the ledger seq the page covers. Truncated pages stop at a result boundary; pairing, result replacement and turn attribution are projected through that page's `upto`. A later page can return the same call with a newer result. Replacements also count toward the page's read budget, so a page may contain fewer than `limit` items. A page holds at most `limit` items and 262,144 bytes of JSON; when more remain, `nextAfterSeq` (equal to `upto`) is where the next page starts. To pick up later results, pass the last page's `upto` as `afterSeq`: a call whose result was replaced is returned again with the newer result, so keep items by `callSeq`. The daemon authorizes the session owner before reading. An `afterSeq` past the session's last seq is rejected with `INVALID_PARAMS` and reason `after-seq-out-of-range`, and a single item larger than a page with reason `deliverable-too-large`; read such a result with `readToolDetail`. The SDK method is `Session.deliverables({ afterSeq?, limit? })`.

For session navigation cards, `_agnes/v1/session.navigationCards` returns paged read-only inline navigation cards (built-in `detail-card` or declared read-only custom Intelligent UI components) recorded after an exclusive `afterSeq` (default 0), up to `limit` (1–100, default 100). Each item carries `seq`, `completedSeq`, `turnId`, `packageId`, `source` (`tool` or `wake`), `surface`, and `navigation` (`label`, `pageId`, optional `selection`), ordered ascending with `upto` and optional `nextAfterSeq` when more items remain.

Writes commonly use clientId/commandId and expected revision/integrity to return a persistent operation receipt, followed by a final-state query. Receiving a receipt does not mean an effect succeeded. Do not change commandId to repeat an external effect with an unknown outcome.

<a id="skills-写接口"></a>

## Owner Web input count

`_agnes/v1/managedInput.count` is a private admin request for the owner’s local Web page. The daemon advertises `agentCapabilities._meta['ai.agnes.harness'].managedInputCount === true` in `initialize` only on an authenticated owner Web connection with the count handler registered. A caller uses the capability from its current connection through the page’s private caller. When that connection’s initialization omits the capability, the compatibility path uses one ordinary `_agnes/v1/managedInput.list` request per count read. A refused, timed-out, or invalid count response is a failed read. The detail page uses `managedInput.list`.

The request accepts `{}` and the response is exactly `{ count }`, with an integer from 0 through 512. The daemon takes the first 256 attention entries before checking session ownership on each entry. It keeps the first 256 parked receipts in their original order, including receipts whose `sessionId` maps to `null` in the list. Both reads use the same authorization, list construction and complete list validation. The count is `inputs.length + parkedReceipts.length` from that bounded list. The count response carries only the total over the daemon-to-Web connection. The daemon reads parked receipts from the Worker through the existing request.

## Skill write interfaces

The Node SDK and server expose these management methods, subject to control-plane permissions:

| Node SDK / RPC | Inputs and result |
| --- | --- |
| `client.skills.remove` / `_agnes/v1/skills.remove` | profile, clientId, commandId, resourceId, expectedRevision; returns ResourceOperationReceipt |
| `client.skills.prioritySet` / `_agnes/v1/skills.priority.set` | The same fields plus expectedPriority and priority (integer 50–500 or null); returns ResourceOperationReceipt |

Both require admin authority and `resources.skills.write`. `remove` accepts only deletable workspace/user sources; `prioritySet` rejects runtime sources. Web BFF routes are `/admin/resources/api/skills/remove` and `/admin/resources/api/skills/priority`. They do not add direct resource-management permission to the browser SDK. Shell/TUI has no new commands with these names.

Use `client.resources.operation.get({ profile, operationId })` to wait for succeeded/failed, retain errors, and inspect actual state. Accepted deletion cannot be canceled. Saving priority does not change trust or enablement. See [Skills](../guide/skills.md) for deletion scope, persistent markers, and candidate replacement. Sources: [schema](../../packages/protocol/schema/resource-control.json), [method/permission table](../../packages/resource-control-contracts/src/resource-control.ts), [Node facade](../../packages/sdk/src/resource-control.node.ts).

<a id="schema-导航"></a>

## Schema navigation

| Contract | Handwritten source |
| --- | --- |
| Core protocol / sessions | [agnes-v1](../../packages/protocol/schema/agnes-v1.json), [session-v1](../../packages/protocol/schema/session-v1.json) |
| Profiles / presets / models | [profile](../../packages/protocol/schema/profile.json), [preset](../../packages/protocol/schema/preset.json), [model](../../packages/protocol/schema/model.json) |
| Tools / extensions / hooks | [tooldef](../../packages/protocol/schema/tooldef.json), [extension-manifest](../../packages/protocol/schema/extension-manifest.json), [hooks](../../packages/protocol/schema/hooks.json) |
| Extension services / projections | [extension-service](../../packages/protocol/schema/extension-service.json), [projection](../../packages/protocol/schema/projection.json) |
| Package / resource control | [package-admin](../../packages/protocol/schema/package-admin.json), [resource-control](../../packages/protocol/schema/resource-control.json), [lockfile](../../packages/protocol/schema/lockfile.json) |
| Identity / deployment / surfaces | [authz](../../packages/protocol/schema/authz.json), [deploy-manifest](../../packages/protocol/schema/deploy-manifest.json), [surface](../../packages/protocol/schema/surface.json), [navigation-card](../../packages/protocol/schema/navigation-card.json) |
| ACP provenance and deviations | [UPSTREAM](../../packages/protocol/schema/acp/UPSTREAM.md), [DEVIATIONS](../../packages/protocol/schema/acp/DEVIATIONS.md) |

Generated types are under [gen/ts](../../packages/protocol/gen/ts). Passing schema validation establishes shape. Implementations still verify cross-object relationships, authorization, transactions, and execution.

Model records optionally carry pi-ai `inputLimits`: `maxRequestBytes` and `images` (`maxPerMessage`, `maxPerRequest`, `resize`). `resize.maxBytes` counts Base64 bytes; `jpegQuality` uses 1–100. Omitted limits do not remove product caps. Image support still requires `image` in `input`.

`_agnes/v1/apis.list` includes `input` and optional `inputLimits` in each `profile.models` entry, so clients use the resolved model capabilities. Older servers may omit both fields; clients must not infer image support from a model name.

`ToolContext.session.readImages` is an optional Core-owned capability used by the built-in `read` tool. It accepts `{ path, offset?, limit? }` and returns a `ToolResult`. `session-image://list` pages the current session lane’s image originals; `session-image://<message-seq>/<image-index>` reads one original, and comma-separated references read a batch. Offsets and image indexes are one-based. Listing defaults to 20 entries and caps at 100. Reads cannot select another session or lane, observe future rows, or bypass model and runtime media limits. Tool cancellation also cancels image reads. Older runtimes omit the capability and `read` reports reloading as unavailable.

`ToolContext.fs.read` uses a zero-based byte offset and a maximum byte count enforced by the underlying read. Host's legacy line-window adapter remains one-based unless `unit: 'bytes'` is selected; providers without bounded reads refuse that mode rather than loading the whole file. `ToolContext.net.fetch` combines call cancellation, an optional caller signal and a deadline bounded by the call and remaining writer lease. An omitted timeout uses the call's default deadline; an explicit timeout cannot extend the call or lease. Expired calls refuse before opening a connection. Fetch providers must honor the supplied signal for the connection and response body, including locked readers; the default provider does so. Unread response bodies are also canceled when their call ends.

The default Host filesystem authorizes canonical names and executes reads, writes, metadata queries, enumeration, creation and removal through no-follow directory/file handles. An allowed symlink is resolved before authorization; a component replaced with a link afterwards is refused, with no path-based fallback. Local operations require the current `@agnes/system-node` native artifact. On POSIX, native entry points and the remote adapter reject paths containing unpaired Unicode surrogates with `EINVAL` before UTF-8 encoding can change the filename. The POSIX remote adapter requires Python 3 descriptor-relative filesystem operations and uses the transport's `exec` port, including stdin for binary writes, rather than path-based upload/download. Custom filesystem providers own the same boundary. Recursive removal refuses ancestors of hard-denied paths, including under full file access. This boundary covers filesystem tools; commands and MCP processes retain their separate sandbox contracts.

## Session approval grants

`client.approval.sessionGrants(sessionId)` (`_agnes/v1/approvalGrants.forSession`) lists every grant that lets the session's tools run without asking, for the session's owner. No tool, scope or policy version is named:

```json
{ "grants": [
  { "grantId": "dec-41", "lifetime": "session", "toolId": "shell", "scope": "tool:shell:execute", "createdAt": "2026-10-14T02:11:09.000Z", "issuer": { "id": "local", "org": "local", "role": "user", "deptPath": [], "attrs": {} } },
  { "grantId": "grant-9f2c", "lifetime": "always", "toolId": "write", "scope": "tool:write:execute", "policyVersion": "v1", "createdAt": "2026-10-12T08:00:00.000Z", "issuer": { "id": "local", "org": "local", "role": "user", "deptPath": [], "attrs": {} } }
] }
```

A `session` grant is an "allow for this session" answer still in force; an `always` grant belongs to the session's actor under its policy and also applies to that actor's other sessions. `client.approval.revokeSessionGrant(sessionId, grantId)` (`_agnes/v1/approvalGrants.revokeForSession`) revokes either kind by the listed id and returns the grant with `revokedAt`; an id that is not listed is refused with `APPROVAL_REJECTED`. Revocation is durable, including for a session grant after the session is reopened, and applies to later calls: the tool asks again. The fully-bound `approvalGrants.list` and `approvalGrants.revoke` remain for callers that already hold a tool, scope and policy version.

## Session list pagination

When `session.list` returns `next`, pass it unchanged as `cursor` to fetch the next page. Both fields accept up to 4096 characters, with or without `sidebar`.

To look up a known session ID, send `q.exactSessionId` only when `initialize` reports `agentCapabilities._meta['ai.agnes.harness'].sessionExactLookup === true`. Without this capability on the current connection, the SDK’s `client.session.list()` rejects exact lookups locally with `Unsupported`. The daemon accepts ID strings of 1 to 512 UTF-16 code units. Omit `sidebar`, `cursor`, `q.cwd`, `q.prefix` and `q.text` even if empty. You can still set `limit` (1 to 500) and `includePromptTitles`. The server returns at most one matching session visible to the signed-in account and no `next` cursor. A match does not grant permission to run the session.

Use `q.archivedOnly: true` for archive-only pages. Send it only when `initialize` on the current connection reports `agentCapabilities._meta['ai.agnes.harness'].sessionArchivedList === true`. It can accompany `q.cwd`, `q.prefix`, `q.text`, `cursor`, `limit` and `includePromptTitles`. Combining it with `sidebar` or `q.exactSessionId`, or supplying any value other than `true`, returns `INVALID_PARAMS`.

The default SQLite daemon advertises this capability when the list, ownership and preferences use the same database. It applies ownership and the archive preference before selecting a page. If ownership or archive status changes during the read, the server rechecks the page and looks for replacement rows. The continuation cursor comes from the last returned session and is included only if another eligible row was found. If a row or the continuation becomes invalid at handoff, the server returns `CAPABILITY_DENIED`. A caller can request the same page to read the current list.

When the connection omits the capability, select ordinary pagination before sending a request. A daemon that recognizes the field without supporting archive pages returns `SEMANTIC_REJECTED` with `data.code` set to `SESSION_ARCHIVED_LIST_UNAVAILABLE`. Surface the refusal directly to the caller.

For ordinary flat pages, the server checks session ownership for the signed-in account before paging and again before returning the page. If the account loses access to a session during the read, the server omits that session when the page has no continuation cursor. If the page has a continuation cursor, the server reads the same page once more with current ownership. If a row on that page loses access again or access is lost before delivery, the server returns `CAPABILITY_DENIED` without rows or a cursor. The caller can request the same page again. If the ownership store fails or contains invalid active records for this account, the server rejects even an empty page in either flat pagination mode.

## Workspace folders in reference search

`_agnes/v1/session.references.search` takes `{ sessionId, query }`, and `_agnes/v1/session.references.searchCancelable` also requires `requestId`. For a file browse query, send `includeFolders: true` only if `initialize` on the current connection reports `agentCapabilities._meta['ai.agnes.harness'].sessionReferenceFolders === true`. Omit the field for ordinary searches. Both methods reject other values of `includeFolders` with `INVALID_PARAMS`. With folder results enabled, they also reject queries outside file browsing.

Both methods still return `items` and `truncated` for reference candidates. A supported, explicitly selected browse returns `folders: { paths, truncated }` alongside them, including an empty `paths` array when there are no matches. `paths` contains up to 40 nonempty slash-separated paths relative to the current workspace, with a daemon limit of 4096 UTF-16 code units per path. `folders.truncated` reports clipping of directory results independently of the top-level `truncated`. Both fields within `folders` are required, and the object is closed to extra fields.

The daemon advertises this capability when its shared session worker is ready and declares support. A connection initialized before that worker is ready, or with an older worker, may omit the capability. Use the separate search and `_agnes/v1/session.workspace.browse` calls only if the connection is known to lack the capability before sending the search.

For a combined request, the daemon checks ownership for both search and workspace browsing, then rechecks both before releasing results. The response is bound to the session and worker authorized for the request. A request without matching negotiation can fail with `SEMANTIC_REJECTED` and `data.code: 'SESSION_REFERENCE_FOLDERS_UNAVAILABLE'`. After a worker replacement, initialize a new connection to negotiate support again. Treat a missing `folders` field as a protocol failure. Surface refusals, cancellations and connection failures directly.

To cancel a `session.references.searchCancelable` request, send `_agnes/v1/session.references.cancel` with `{ sessionId, requestId }`. The daemon checks session ownership for the cancel request and matches the search on the same connection and session. Use a fresh `requestId` for each search. If an explicit cancel wins, the search returns `SEMANTIC_REJECTED` with `data.code` `SESSION_READ_CANCELLED` without waiting for the worker to finish. This applies to ordinary results and to searches with `includeFolders: true`. The cancel call itself returns `{}`, including when no matching search is active. A late cancel leaves the earlier result, refusal, or failure in effect.

## Workspace read negotiation on attach

The default daemon and SDK can negotiate workspace reads on the first eligible event attachment when no shared business Worker was admitted at connection initialization. The SDK sends the opt-in on the ordinary `_agnes/v1/session.attach` request. The request follows the usual authorization, cursor and replay rules and does not wait for a Worker to be admitted. This uses the original connection and requires no second handshake.

The daemon advertises `agentCapabilities._meta['ai.agnes.harness'].workspaceReadOnAttach === true` in `initialize` only on a connection authenticated with a local credential outside a bundled app, using the default persistence and actor resolution, with no admitted shared business Worker at initialization. The SDK sends `workspaceReadOnAttach: true` in `SessionAttachParams` only with local authentication and that marker recorded from the actual `initialize` reply on the same connection. It omits the field if the marker is absent, if workspace reads or read cancellation were already negotiated at initialization, or for custom handles and permission-scoped sessions. Older SDKs omit the field and use ordinary attach.

A connection has one opportunity to opt in on an eligible attach. A successful `SessionAttachResult` includes `generation`, `lastSeq` and `resolvedProfileHash` as usual. The daemon omits `workspaceReadOnAttach` when the request omits the opt-in, the connection is ineligible or already has a negotiated read binding, the session is in a permission-scoped turn, or no capability can be granted. If the attach succeeds without a grant, the ordinary subscription is available and clients can use ordinary reads. An eligible attempt can use up the opportunity even when no grant is returned.

| Field | Workspace read | Cancellation method |
| --- | --- | --- |
| `workspaceListBatch` | `_agnes/v1/session.workspace.listBatch` | `session.workspace.list` |
| `workspaceReadIfChanged` | `_agnes/v1/session.workspace.readIfChanged` | `session.workspace.read` |
| `workspaceChangeSummary` | `_agnes/v1/session.workspace.changeSummary` | `session.workspace.changes` |

When returned, `workspaceReadOnAttach` is a nonempty closed object limited to the entries in the table that the admitted Worker and current session binding support, including the corresponding cancellation method. Each included field is `true`. The object rejects `null`, `{}`, extra keys, and separate cancellation lists. Each granted cancellation method uses `_agnes/v1/session.read.cancel` for that attachment and also applies to the corresponding ordinary list, file or changes read. Browsing, UI projection and other cancellation methods are outside the grant.

Immediately before sending the reply, the daemon synchronously rechecks ownership, the live session and generation, the feed and subscription options, the admitted Worker and its read bindings, and the original connection. A successful reply handoff commits the grant. The grant applies only to that session and attachment. Replacing or detaching the subscription, losing the feed to overflow, or changing the session generation or Worker invalidates the binding. Other sessions on that cold connection use ordinary reads. A connection initialized after Worker admission can negotiate batch support for eligible sessions.

The SDK rejects unsolicited or invalid grants and uses a valid grant only on the still-current Session handle and attachment that opted in. It keeps the original `InitializeInfo`, and the daemon's `apis.list` output is unaffected by the attach grant. Reads dispatched before the grant keep their original request and cancellation behavior. After reconnect, the SDK uses the new connection's `initialize` result and, if eligible, can opt in on its ordinary reattach. Pending reads and late replies cannot carry a grant or result into a replacement attachment, and the SDK does not resend those reads.

## Workspace directory batch contract

`_agnes/v1/session.workspace.listBatch` lists multiple directories in one session. In ordinary `initialize` negotiation, the daemon advertises `agentCapabilities._meta['ai.agnes.harness'].workspaceListBatch === true` when the admitted shared session worker supports directory batches and `session.workspace.list` cancellation. The daemon includes the batch method in `apis.list` on that connection while the binding remains valid. After the ordinary list ownership check, a valid batch without matching negotiation fails with `SEMANTIC_REJECTED` and `data.code` `SESSION_WORKSPACE_LIST_BATCH_UNAVAILABLE`. Use ordinary `_agnes/v1/session.workspace.list` if the capability is absent before dispatch. A current attach grant for `workspaceListBatch` also permits batches on that attachment. The Web workbench batches directory requests within the active SDK attachment when either negotiation path provides support.

`SessionWorkspaceListBatchParams` accepts exactly `{ sessionId, items }`, with a session ID of 1–512 characters and one to four items. Each item requires exactly `{ path, requestId }`. A path is a canonical `/`-separated workspace-relative path of up to 4096 characters. Use `''` for the root. Absolute paths, drive prefixes, backslashes, NUL, and empty, `.` or `..` segments are invalid. A request ID follows `SessionReadCancelParams` and is 1–128 characters long. Paths and request IDs must each be unique within the batch. A request with JSON-RPC envelope metadata `_meta['ai.agnes.harness'].readRequestId` is invalid. Cancel an individual item through `_agnes/v1/session.read.cancel` with its `sessionId` and `requestId`. Its batch outcome is `SESSION_READ_CANCELLED` if cancellation takes effect before the reply is sent. The worker shares one Git status read across the batch when Git status is needed.

`SessionWorkspaceListBatchResult` accepts exactly `{ items }`, with one to four items. Each item is either `{ index, result }`, where `result` is the ordinary `SessionWorkspaceListResult`, or `{ index, error }`, where `error` is `WORKSPACE_PATH_DENIED`, `WORKSPACE_PATH_INVALID`, `WORKSPACE_PATH_NOT_FOUND` or `SESSION_READ_CANCELLED`. The two item shapes are mutually exclusive and closed to extra fields. `index` is an integer from 0 to 3.

The runtime enforces path and request ID uniqueness separately and applies the ordinary list session and workspace access checks. The response has exactly one item per request, in request order, with each index matching its zero-based position and each successful result's `path` matching the requested path. The runtime caps directory work at four concurrent listings and the serialized batch response at 4 MiB (4,194,304 UTF-8 bytes). It refuses the entire batch if the session or worker binding or the batch's overall authorization changes. If the runtime returns `SESSION_WORKSPACE_LIST_BATCH_UNAVAILABLE` for a negotiated batch, the SDK reports the batch as unsupported for that session so the workbench can start ordinary directory listings. Other refusals, cancellation and connection failures surface directly.

## Conditional workspace file reads

`_agnes/v1/session.workspace.readIfChanged` takes exactly `{ sessionId, path, revision }`. The session ID and file path use the same limits as `_agnes/v1/session.workspace.read`. The revision must be a SHA-256 digest encoded as exactly 64 lowercase hexadecimal characters.

A successful response has one of two forms. If the file matches the strong revision, the result is `{ unchanged: true, path, revision }`, with the same digest format. Otherwise, the result is `{ unchanged: false, file }`, where `file` has the existing `SessionWorkspaceReadResult` shape, including its revision rules. Each form requires all its fields and rejects extra fields.

Conditional reads require the same session ownership and workspace access as ordinary reads. The client needs `agentCapabilities._meta['ai.agnes.harness'].workspaceReadIfChanged === true` from `initialize` or `workspaceReadIfChanged: true` in the current attach grant. With initialization negotiation, cancellation is available if `sessionReadCancellation` includes `session.workspace.read`. The attach grant for this method includes that cancellation capability. Both paths use the request ID metadata and cancellation RPC described below.

`Session.workspaceReadIfChanged(path, revision, { signal })` returns `SessionWorkspaceReadIfChangedResult`. The SDK wraps an ordinary file read as `{ unchanged: false, file }` when it has neither an initialization capability nor a current attach grant for conditional reads. The SDK also reads the full file once if the negotiated request returns `SESSION_WORKSPACE_READ_IF_CHANGED_UNAVAILABLE`, using the original connection and session. Other refusals, timeouts, disconnections and invalid results surface directly.

Make a conditional read only when you still hold complete text from the same permission-bearing session object and the same workspace-relative path returned by the earlier read, with a strong revision. An empty string is complete text. Use `Session.workspaceRead(path)` for binary files, truncated results, weak revisions or when you lack a complete local copy. On a revision match, the daemon omits the file body from its response to the client. Workers that support compact reads also omit the body from their response to the daemon and skip UTF-8 decoding. Both older and newer Workers read the entire file from disk and recheck access.

## Conditional session job reads

The client opts in at `initialize` with `clientCapabilities._meta['ai.agnes.harness'].jobsReadIfChanged: true`. On an authenticated connection with session ownership resolution and job services, the daemon acknowledges the offer with `agentCapabilities._meta['ai.agnes.harness'].jobsReadIfChanged: true`. The daemon lists `_agnes/v1/session.jobs.readIfChanged` in `apis.list` while the connection retains that negotiation and its credential. Direct calls require the same negotiation. Access still requires session ownership and admission to the job service. The daemon also checks the permission turn and rechecks the credential, ownership and permission turn before sending either kind of successful reply.

The request accepts exactly `{ sessionId, jobId?, ifVersion? }`. Both IDs use the ordinary read limits of 1–512 characters. `ifVersion` and the returned `version` are opaque values of exactly 64 lowercase hexadecimal characters. The version covers the session, the optional job filter and the complete public snapshot, including order and changes that preserve its length. An omitted or different version returns `{ changed: true, version, snapshot }`, with the complete `SessionJobsReadResult`. A match returns `{ changed: false, version }` and echoes the requested version. Both variants require all listed fields and reject extras.

On every admitted conditional read, the daemon makes the ordinary extension call and validates the full snapshot, even on a match. It keeps `ifVersion` at the daemon and omits the snapshot only from the matching reply to the client. The method adds no server-side cache, polling frequency guarantee or job controls. Ordinary `_agnes/v1/session.jobs.read` and `Session.jobsRead(jobId?)` continue to return `jobs`, `completions` and optional `job` without version fields. Older clients keep using ordinary reads, and a current client can select an ordinary read before dispatch when an older daemon omits the capability.

Use `changed: false` only if the returned version matches the request and you still hold the complete baseline for the same connection, authorization binding, session and job filter. Discard the baseline on disconnect, revocation, invalidation or read failure. The next negotiated read without a valid baseline omits `ifVersion`. Refusals, timeouts, disconnections and invalid replies from a dispatched conditional read are surfaced without retrying it as an ordinary read.

For repeated SDK reads, the optional `createSessionJobsPoller(session)` is available in Node and browser. Call `read(jobId?)` on a poller dedicated to one session handle. It returns `{ changed, snapshot }`, reusing its read-only conditional snapshot on a valid match. It uses the capability from the actual handshake and keeps only the current target's baseline. Reconnect, closure, session generation changes and read failures clear that baseline. A new read supersedes a pending one. Call `dispose()` when the consumer stops to end its wait and discard late replies. The caller schedules reads.

On a native `Session` with the original `jobsRead` method, if the capability was not negotiated, the poller sends the ordinary `_agnes/v1/session.jobs.read` through `client.request`, bound to the current handshake. For a custom session handle, a handle with an overridden `jobsRead`, or a one-turn permission view, the poller calls that handle's own `jobsRead`. Both ordinary paths return `changed: true` with the snapshot.

The built-in Web workbench terminal uses the SDK poller through a private factory available only through the Host binding for that panel's session view. The restricted session view given to plugins retains its existing permissions and does not expose the factory. Conditional requests still require SDK capability negotiation and daemon authorization. The terminal skips updates on a valid version match and surfaces access refusals without a list retry.

When the visible terminal receives `JOB_NOT_FOUND` from a conditional detail read, it can make a separate list read. The bundled jobs service can throw `JOB_NOT_FOUND` internally for missing details. If the response carries `data.code` equal to `INTERNAL`, the terminal first shows the error with any valid diagnostic ID. On the next visible poll for the same job and read binding, it checks the list separately. If the list contains that job or reaches the 128-job limit, the terminal keeps the original error. A successful recovery uses the returned snapshot only as list data.

## Workspace change summary contract

`_agnes/v1/session.workspace.changeSummary` reads the session-wide summary. Clients may select it with `agentCapabilities._meta['ai.agnes.harness'].workspaceChangeSummary === true` from `initialize` or `workspaceChangeSummary: true` in the current attach grant. With initialization negotiation, cancellation is available if `sessionReadCancellation` includes `session.workspace.changes`. The attach grant for this method includes that cancellation capability. Both paths use `_agnes/v1/session.read.cancel`.

`SessionWorkspaceChangeSummaryParams` accepts exactly `{ sessionId, mode }`. `sessionId` is a string of 1–512 characters and `mode` is `count` or `marks`. The request covers the entire session and rejects `scope`, `path` and `expectedRevision`.

`SessionWorkspaceChangeSummaryResult` has two closed forms. `count` mode returns `{ mode: 'count', count, truncated, unrecorded }`. `marks` mode returns the same fields with `mode: 'marks'` and a required `files` array of up to 50 entries. Each entry carries `path` and `kind` from `SessionWorkspaceChange` and may include the nonnegative integer `added` and `removed` line counts. Unavailable line counts are omitted and zero line counts are preserved. Both modes carry an integer `count` from 0 to 50 and boolean `truncated` and `unrecorded`. A zero count can coexist with `unrecorded: true`. The SDK also checks that the response mode matches the request and that `count === files.length` for `marks`.

The summary uses the authorized, ordered, and truncated result of an unfiltered `session`-scope `_agnes/v1/session.workspace.changes` read. It preserves the handling of unreadable entries and both coverage flags. A detail request can promote its selected path and clip more entries because of the selected diff. Use an unfiltered read for the session-wide count.

The summary reduces the daemon-to-client response. The daemon negotiates the read path for the current Worker binding at initialization or on the eligible attach. A Worker with compact summary support sends only the requested summary to the daemon. An older Worker must support the existing cancellable workspace changes read. On that path, the daemon receives the full result and produces the summary. The daemon rejects a stale binding or a failed read. On both paths, the Worker still scans and computes the full unfiltered result within the existing read budgets.

Use `Session.workspaceChangeSummary('count', { signal })` for a label count, or `Session.workspaceChangeSummary('marks', { signal })` when you also need file marks. The SDK checks the capability captured at initialization and the grant on the current attachment. If neither provides summary support, the SDK uses the ordinary `{ sessionId, scope: 'session' }` request and validates the full response before projecting it. A negotiated request that returns `SESSION_WORKSPACE_CHANGE_SUMMARY_UNAVAILABLE` uses the same ordinary path once. The SDK surfaces access refusals, cancellation, timeouts, disconnection and invalid results directly.

On the same attached Session handle, connection, permission binding, generation and event watermark, count can share an in-flight marks request, and either mode can share an in-flight unfiltered full-list request. For a shared read, aborting one caller ends that caller's wait. The SDK requests cancellation of a tagged RPC when its last caller leaves. An untagged shared RPC stays in flight until it settles. An untagged independent call continues to wait for the actual response, timeout or connection failure once dispatched.

## Session read cancellation

`initialize` can advertise `agentCapabilities._meta['ai.agnes.harness'].sessionReadCancellation`. The array contains the cancellation methods offered by the admitted shared session worker for that connection, drawn from `session.workspace.browse`, `session.workspace.list`, `session.workspace.read`, `session.workspace.changes`, `session.projectUIOpening`, `session.projectUIHistory`, and `session.projectUIPatch`. The daemon lists `_agnes/v1/session.read.cancel` in `apis.list` while the admitted worker generation still supports a method from that array.

When the array on the current connection includes the exact method, or the current session attachment grants the corresponding cancellation method, a client can set `_meta['ai.agnes.harness'].readRequestId` on the top-level JSON-RPC request. Each method uses its usual `params` and result schema. Use a fresh identifier for each read. These methods share the same active identifiers within a connection and session, and duplicates return `INVALID_PARAMS`. Omit the metadata when cancellation for that method is unavailable or unnecessary. Ordinary RPC requests still run independently, even when their parameters are identical. Each tagged RPC can be cancelled individually.

To cancel, send `_agnes/v1/session.read.cancel` with exactly `{ sessionId, requestId }`. The strings must be 1–512 and 1–128 characters long, respectively. Both requests independently check session ownership. Workspace reads also check workspace access. A cancellation targets the matching read on the same connection, session instance and worker. The daemon rechecks ownership and the session and worker bindings before sending a read result. A successful cancellation request returns `Empty` (`{}`), including for duplicate or late cancellations. An explicitly cancelled read returns `SEMANTIC_REJECTED` with `data.code` `SESSION_READ_CANCELLED`. Reference searches use `_agnes/v1/session.references.cancel`.

A read tagged with `readRequestId` requires the exact method to be supported by the current connection's negotiated offer, the admitted worker generation and the session bound to that worker. When admitting a tagged read or a cancellation request, the daemon returns `SEMANTIC_REJECTED` with `data.code` `SESSION_READ_CANCELLATION_UNAVAILABLE` if the required negotiation is missing or stale. A failed send-time check returns `CAPABILITY_DENIED`. After worker replacement, initialize a new connection to negotiate support again. Closing the connection cancels its pending opted-in reads. Outside a permission-scoped session view or turn, the SDK can retry a negotiated read once in its ordinary form after this specific negotiation refusal, while the original connection, session and read scope are still current. It records the refused method for that session on that connection or attachment. Ordinary workspace directory, browse, file and change reads and UI opening, history and patch reads omit the request ID on that path. The daemon authorizes the new request independently. Access refusals, explicit cancellation, timeouts and connection failures surface directly.

### Cancel workspace reads in the SDK

Pass an optional final `{ signal }` from an `AbortController` to `Session.workspaceList(path, { signal })`, `Session.workspaceRead(path, { signal })` or `Session.workspaceReadIfChanged(path, revision, { signal })`. `workspaceList` lists one directory and includes Git status when available. Omit `path` or pass `''` to list the workspace root. `workspaceRead` takes a file path. `Session.workspaceBrowse(path, { signal })` lists one directory with stricter ignore checks and skips Git status.

Use `Session.workspaceChanges({}, { signal })` to read recorded workspace changes with cancellation. The first argument is optional and accepts `scope`, `path` and `expectedRevision`. Pass the signal in the second argument.

For these methods, a signal that is already aborted or aborts while waiting for initialization rejects the call with `signal.reason` before the workspace request is sent. When cancellation is negotiated for the exact method, the SDK can tag the request for cancellation on the same connection. Aborting an individual opted-in read after dispatch rejects the call with `signal.reason` and requests cancellation without waiting for confirmation.

Concurrent SDK `workspaceChanges` callers can share a read when the connection, attached session, generation, event watermark and valid input all match. Each caller receives its own result copy. Aborting one caller ends its wait. The SDK requests cancellation of the tagged RPC only when its last caller leaves. A caller without a signal keeps the shared read active. A read originally dispatched as an ordinary RPC stays ordinary if a caller with a signal joins later.

If the current connection did not negotiate cancellation for the corresponding method, as can happen with an older server or worker, the SDK sends the selected RPC without cancellation metadata. Once dispatched, independent calls to `workspaceList`, `workspaceRead`, `workspaceReadIfChanged` and `workspaceChanges` keep waiting for the actual response, request timeout or connection failure, even if the signal aborts. A shared `workspaceChanges` read also stays in flight until its RPC settles, even when a caller ends its own wait. For `workspaceBrowse`, abort still ends the local wait with `signal.reason` and the server can continue processing the request. An independent call without a signal uses the same completion behavior as an untagged RPC.

The Web workbench's Files panel runs at most four directory listings at a time. Each dispatched listing without negotiated cancellation occupies a slot until its RPC settles.

### Cancel a UI opening in the SDK

Pass `Session.projectUIOpening(opts, { signal })` an `AbortSignal` to stop waiting for a bounded UI opening. Use `{}` as the first argument for default bounds. An abort before dispatch rejects with `signal.reason` and sends no opening request. After dispatch, abort still rejects with `signal.reason` and requests server-side cancellation if the current connection negotiated `session.projectUIOpening`. Each opening uses its own request. Omitting the signal uses the ordinary request frame.

Without the exact capability, the SDK also uses the ordinary frame and keeps the same-session opening slot on that connection until the original response, request timeout or disconnect. The server can continue processing an ordinary request after the caller stops waiting. Use a successful opening's cut as the baseline for live patches. A cancelled, superseded or unauthorized opening cannot publish or replace a baseline on servers that implement cancellation for this method.

### Cancel a UI history page in the SDK

Pass `Session.projectUIHistory(cursor, opts, { signal })` an `AbortSignal` to stop waiting for an older page. The cursor comes from a successful opening or history page. Pass `{}` for the default page limits. An abort before dispatch rejects with `signal.reason` and sends no history request. After dispatch, abort still rejects with `signal.reason`. If the current connection negotiated `session.projectUIHistory`, the SDK also requests cancellation of that specific read.

The SDK uses an ordinary request frame when the signal is omitted or the connection lacks this exact capability. An older server can continue processing an ordinary request after the caller stops waiting. The original RPC settles with its response, request timeout or disconnect. The caller can request the same cursor again after cancellation. The SDK surfaces access refusals, timeouts and cursor errors directly.

### Cancel a UI patch in the SDK

Pass an optional fourth argument to `Session.projectUIPatch(after, upto, opts, { signal })`. Use `undefined` for `upto` to read through the current head and `{}` for the default projection options. Aborting before dispatch rejects with `signal.reason` and sends no patch request. Aborting after dispatch also rejects with `signal.reason`. The SDK requests server-side cancellation for that read only if the current connection negotiated `session.projectUIPatch`.

If the signal is omitted or the current connection lacks this method's cancellation capability, the SDK sends an ordinary request. An older server may continue processing after the caller stops waiting. The original RPC settles with its response, request timeout or disconnect. The SDK surfaces access refusals, timeouts, disconnections and `UI_PROJECTION_RESYNC_REQUIRED` to the caller. The projection synchronizer can establish a fresh opening after a resync signal. It backs off after transient read failures from 500 ms to at most 8 seconds. An access refusal, explicit cancellation or rejected cancellation binding stops timer retries until a refresh, new event or reconnect.

## Session bookmarks

A session keeps a list of bookmarked user prompts with its other presentation preferences, so every device sees the same list. `client.session.setBookmarks(sessionId, bookmarks)` (`_agnes/v1/session.bookmarks.set`, params `{ sessionId, bookmarks: string[] }`) replaces the whole list and returns `SessionPreferences`:

```json
{ "title": "Quarterly review", "archived": false, "bookmarks": ["01JABCDEFGHJKMNPQRSTVWXYZ0", "01JABCDEFGHJKMNPQRSTVWXYZ7"] }
```

Each id is the `id` of a `kind: "user"` node in the session's UI projection (`session.projectUI` / `session.view` `nodes`). It is the ledger id of the `user/message` event, a 26-character ULID that does not change across reloads, daemon restarts or forks. The list keeps the order given, drops repeats after their first place, holds at most 200 ids of 1–128 characters without control characters, and an empty list clears it; `bookmarks` is absent when nothing is bookmarked. Ids are not checked against the transcript, so a bookmark whose prompt is not shown is simply never matched. The call is idempotent and has the same owner and local-credential checks as `session.rename`; an unknown session is refused with `SESSION_NOT_FOUND`.

`session.list` rows (`SessionMeta`) carry the same `bookmarks` field next to `title` and `archived`. A fork copies the bookmarks whose prompt lies inside the history it inherits (at or before the fork boundary), in their order; the parent keeps its list. There is no session delete; an archived session keeps its bookmarks. A `session.list` row also carries `additionalDirectories` (the session's extra directories, in binding order, as paths on the daemon's machine) when it has any, and omits it otherwise.

## Pinned sessions

`client.session.pin(sessionId, pinned)` (`_agnes/v1/session.pin`, params `{ sessionId, pinned: boolean }`) pins a session to the top of the sidebar and returns `SessionPreferences` with `pinnedAt`. Pinning an already pinned session keeps its original time; `pinned: false` clears it. An archived session is refused with `SESSION_ARCHIVED`, and archiving a session, including through `workspace.remove`, unpins it. The owner and local-credential checks are those of `session.rename`. `session.groups` lists a `pinned` group first; `session.list` with `sidebar: { groupId: "pinned" }` pages its sessions newest pin first, and workspace groups leave pinned sessions out. `SessionMeta` rows carry `pinnedAt`.

## Auxiliary model defaults

The local Node SDK exposes `client.config.modelSlots.get()` and `client.config.modelSlots.save({ revision, slots })`. Both return `{ revision, slots, auto? }`; `slots` accepts only `fast` and `verifier`, each an explicit `{ route, model }` or `null` (none). An omitted `verifier` retains preset-defined behavior. The save replaces the auxiliary-default map, checks the shared configuration revision and validates the exact route/model against the live Host catalog. Unsupported models and stale revisions are refused.

An omitted `fast` slot follows the default account. The result then carries `auto: { fast: { accountId, route, model } }`, and new sessions use that model for the fast slot:

```json
{ "revision": 4, "slots": { "verifier": null }, "auto": { "fast": { "accountId": "account-1f0c", "route": "agnes-ai", "model": "agnes-2.5-flash" } } }
```

The model is chosen from the default account's own models in their saved order: the lowest input plus output price when the provider publishes prices, otherwise the first model whose id names a light tier (`flash`, `mini`, `lite`, `haiku`, `nano`, `fast`, `small`). `auto.fast` is absent when the slot is set or `null`, when there is no enabled default account, or when neither rule finds a model; the preset's own fast slot then applies, as it does on a Host that does not serve the chosen model. `auto` is read-only: a save accepts and ignores it. The verifier slot is never automatic.

These methods are deployment-local administration, blocked in the browser SDK. Web uses the same-origin `/admin/api/model-slots` GET/POST bridge with the existing read/activate permissions and recovery read-only checks. Both responses contain only `{ revision, slots, auto?, canSave }`. Model options are fetched independently from `/admin/api/model-adapters` (read permission), so a slow or unavailable catalog does not block displaying or clearing saved slots. Saving still validates selected targets against the live catalog once; it does not fetch the catalog again for the response. Defaults are captured for new sessions; existing sessions use `Session.setModel({ slot, route, model })` for explicit overrides. See [reviewer setup](../guide/security.md).

## Agent resolution and launch

The SDK accepts `client.session.new({ cwd, agent: '@acme/kit#review' })`; embedders need no Bundle composition knowledge. `client.agents.resolve(ref)` (RPC `_agnes/v1/agents.resolve`) returns the exact selection, models, permission summary, source identities and a digest of the final effective configuration. Reviewed callers can pass `agentDigest` to refuse drift. An agent cannot be combined with `loop`, `bundles` or `preset`. Ordinary session/workspace authorization still applies; ordinary sessions keep their existing model fallback.

`session/new` accepts `_meta['ai.agnes.harness'].systemPromptAppend` (SDK: `client.session.new({ cwd, systemPromptAppend })`), owner text added to that one new session's system prompt. It is 1 to 8192 characters without NUL, and it is appended only: it is merged into the closing instruction `personaSuffix` (existing text, a blank line, then the append), so it appears in the `session/start` row's `systemPrompt.config` and hash, survives resume and fork, and adds no ledger event. It is refused (`SEMANTIC_REJECTED`, nothing created) when combined with `agent`, when the session already exists, when the package control plane reports configuration read-only (`E_ADMIN_READ_ONLY`, the same check as `systemPrompt.save`; an embedded endpoint has none to lock), when the deployment uses `fullOverride`, or when the merged `personaSuffix` would pass 8192 characters. A daemon without this field ignores it silently, so a client that needs the text reads `_agnes/v1/systemPrompt.get` with the new `sessionId` before its first prompt and checks the sections.

`session/new`, `session/load` and `_agnes/v1/session.open` also accept `_meta['ai.agnes.harness'].environment` (SDK:
`environment` in `client.session.new` and `client.session.load`), the session's own environment: at most 8 absolute
directories put first on `PATH` (`pathPrepend`), at most 32 variables to set (`set`) and 32 to remove (`unset`). It is
kept with the session in the profile and applied to every command, job and process the session runs, after the
platform has reduced the daemon's environment to its floor; it holds across a reload and a daemon restart. Only the
bundled application's own client may give it (that client proves itself with a key the daemon sends the shared worker
over IPC), and only for the bundled application's own sessions (keys starting `superagent:`). Any other caller, the Web
page, the owner's own client, another SDK user or a plugin, and any other session key, is refused with
`CAPABILITY_DENIED` and `data.code` `SESSION_ENVIRONMENT_DENIED`. `set` may name only `GIT_CONFIG_GLOBAL`,
`GIT_CONFIG_NOSYSTEM`, `GIT_TERMINAL_PROMPT`, `GIT_ASKPASS` (empty only), `LANG` and `LC_*`; `unset` may not name
`PATH`, `SystemRoot`, `ComSpec`, `PATHEXT` (in any case), `AGNES_*` or `AGH_*`. Any other name, a name in both lists, or a value past the bounds is refused with
`SEMANTIC_REJECTED` and `SESSION_ENVIRONMENT_INVALID`. On Windows, where variable names compare without case, the
directories go first on the command's existing `Path` (one entry, in the spelling it had), a set variable replaces
every spelling of its name, and a removed variable is absent from the started process in any spelling.

The host launch facade uses prepare → review → start(ticket, operationId). Start returns only a session ID and an optional reviewed draft. The user's edited draft goes through ordinary submit with its own commandId; retrying start never sends text. Failed or uncertain operations are not redispatched. Ordinary launches grant no install, trust or removal authority; example management remains restricted by a dependency-version-validated `exampleOf` relation.

The review binds the published execution configuration as well as package identities; raw row configuration stays in the backend. Its tool summary reflects admitted capabilities. After a lost start response, Web retains the ticket and operationId and reads the original receipt. A separate action explicitly warns that starting another session may create a duplicate.

At automation creation, `schedules.upsert` can accept a top-level `agent`. The backend lowers it into the existing new-session target (loop, bundle refs, preset, model). The saved target contains neither AgentRef nor launch. Runs never read launch again: each admits the saved selection against current trusted Bundle/Preset definitions and deployment configuration, then pins that session. Existing saved targets remain unchanged.
