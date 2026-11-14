# Persistence providers

English | [简体中文](persistence.zh-CN.md)

[Author kit](README.md) · [Security](../guide/security.md) · [Sessions](../guide/sessions.md)

A complete provider can replace SQLite for the entire Host. Export a `persistenceProvider` created with `definePersistenceProvider` from `@agnes/extension-api`. Declare `state: { effect: 'restart-required' }` and capabilities `{ ledger: true, metadata: true, childControl: true, reclaim: true, integrity: true }`. Supply the corresponding store methods and ports; missing capabilities refuse startup and close the candidate store. SQL remains optional (`sqlite: { dialect: 'sqlite', tables(owner) }`) for extensions that specifically require it.

The [JSONL example](../../examples/persistence/) implements all required ports using Node built-ins and the existing `@agnes/system-node` synchronization helpers for Windows, macOS and Linux. Its native dependency must be included when packaging it independently. Install and enable the package before selecting `providers.persistence: { provider: jsonl }` in the user profile. Omitted selection stays on SQLite. Settings → Advanced → Run diagnostics → Technical details → Plugin types displays the selected backend and capabilities. Selection takes effect after restart; existing sessions and files stay with their provider.

Providers may return optional `open().recovery: { diagnosticId, quarantineFile, validThroughSeq }` only after durably quarantining damaged bytes and preserving the valid prefix. Persist a no-replay cancellation/failure fence in the same recovery transaction: a crash before Host handles the report must not make pending effects replayable. Host closes outstanding effects and records a localized recovery diagnostic. Never discard checksum-valid successors or use this path for format migration.

Core checks sequence/chain structure and hashes only the tail during cold open, then automatically hashes the full prefix in the background without gating ordinary work. A verified-head checkpoint is written only after full hashing succeeds. Evidence-bearing decisions, final verifier gates and audit exports wait; corruption seals the session, removes the checkpoint and retains evidence. Providers may persist known corruption with `readIntegrityFailure` / `writeIntegrityFailure`, so later opens refuse even before another background pass. See [sessions](../guide/sessions.md) for audit RPC, status fields and the precise guarantee.

## Package storage and compatibility

Default usage accounting, MCP indexing, approval grants and locked-package receipts use owner-scoped metadata. A package seam receives `adapters.storage.namespace(name)`; the Host binds the owner, so packages cannot choose another owner through that handle. Values must be JSON serializable and reads return detached values. `transaction(fn)` is synchronous and atomic; throwing or returning a Promise rolls back its writes. Child identity and tree budget accounting remain on `childControl`, while expired leases and operation-state inspection remain on `reclaim`.

A package seam must receive `adapters.storage.namespace(name)`: the Host always supplies it, and a hand-built seam view must too. Package state lives in that namespaced metadata store; there is no SQL fallback (`storage.sql` was removed in extension API 5.0.0; see the [changelog](../../packages/extension-api/docs/CHANGELOG.md)). `adapters.storage.table(name)` remains only for extensions that declare SQL support, and a non-SQL backend refuses that operation explicitly. The built-in SQLite provider versions the whole data directory through `sessions.db` (`PRAGMA user_version`), covering ledger, child-control and package tables. `E_DATA_DIR_STALE` and `E_DATA_DIR_NEWER` refuse incompatible storage before opening; see [reset and upgrade](../guide/install.md#data-format-and-upgrade). Nothing is copied from legacy tables: usage, refine, approval-grant and locked-package-receipt state is read only from metadata, and MCP indexes rebuild at startup. A store that finds a legacy layout refuses to open with a message that names what to delete or reset, instead of migrating it. Old data is never converted, so back it up before removing it.

Run `persistenceContract` and `persistenceHostContract` from `@agnes/extension-api/testkit/persistence-contract`. Run `persistenceSqliteContract` only when declaring SQL. Also use `persistenceConformance` through a real Host registration port and verify a complete Host turn and fresh-process resume. Ordinary ledger persistence methods have no `AbortSignal`; report cancellation as unsupported and still verify draining unload.

## Move sessions between providers

Migration transfers session history through supported export/import. It does not copy provider files or grant authority to the destination. Quiesce the source, retain a backup of its complete home, and export each desired session with the source provider selected:

```sh
AGH_HOME=/path/to/source-home node agnes.mjs export SESSION_ID --format agnes -o session.jsonl
```

Stop the source process. Prepare a separate destination home, enable the target provider and configure it there. Import with a previously unused key:

```sh
AGH_HOME=/path/to/destination-home node agnes.mjs import session.jsonl --from auto --key agnes:local:default:import:dm:migrated
```

Open the imported session, inspect its messages and import warnings, run a synthetic follow-up, stop and restart the destination, then verify that history persists. Keep the original export and source home until acceptance. To roll back, stop the destination and restart the retained source home with its original provider/configuration. Switching an id in the same directory is not migration.

Native session import records its source and creates a new session. It does not recreate live writers, approvals, permanent grants, child budget/reservation identities, plugin generation pins, or workspace ownership. Export child sessions separately if their history is needed. Copy required artifact bytes through the supported artifact workflow; a transcript export alone is not an attachment backup. Reauthorize operations at the destination. A byte-for-byte full-provider migration needs a provider-specific offline converter covering those domains; the example does not claim such a converter.

## Optional Observer source capability

Extension API 5.5.0 adds the independent optional `observer` capability and
`PersistenceSessionStore.observer: PersistenceObserverReadPort`. It does not change the required
Host persistence capabilities. A provider may omit it and remain usable for execution; presentation
`scanLean`, ordinary `scan`, and full-session reads are not substitutes for Observer source access.

The port requires stable keyset discovery, `scanBounded` over original encoded bytes, verified
`integrityAt`, immutable ancestry ownership, and source `pin` / `release`. Every method receives an
`AbortSignal`. Enforce row and byte limits before decoding or allocating a whole page: normally at
most 64 rows and 1 MiB, with a single larger row alone up to 4 MiB. Never truncate an oversized event
or advance past it. Pins must participate in every supported source-deletion admission path. Missing
Observer support must leave source recording unavailable instead of falling back to presentation rows.
The read, writer, retention and continuity contracts are exported from `@agnes/observability/observer`;
they provide no second ledger writer or arbitrary append permission.

The built-in SQLite provider supplies this port. It reads original stored columns through bounded
16 KiB chunks in a separate read-only snapshot, counts the complete encoded envelope before allocating
a row, and checks at most 64 levels of nesting and 65,536 JSON values before decoding. The root is
at depth zero; object property names are not additional values. Integrity checks hash the entire
prefix through each returned page, or the requested `integrityAt` cut, using each fork row's physical source owner. Missing evidence,
recorded integrity failures and invalid ancestry refuse Observer reads without a presentation fallback.

SQLite keeps source pins in additive private tables in the ledger database. Persistent mutation
triggers mark pin state unverified; the owning synchronous transaction validates its affected binding
and clears that marker before committing with full synchronization. An interrupted transaction rolls
back both changes together. Unexpected pin mutations, unknown schemas or missing state refuse Observer
and cleanup; they are never repaired to an empty pin set. Deletion triggers protect pinned physical
prefixes and logical sessions, including cleanup by older format-compatible binaries. Closing a provider
handle cancels and drains its reads but preserves durable pins. Deliberately removing this state or
clearing its verification marker with external SQL is outside that protection.

These source operations do not enable external delivery. Ordinary stateless reads rehash the
prefix per request; explicit snapshots retain their WAL read transaction until original close. It yields between
pages and after approximately 5 ms of cooperative work, but an individual SQLite call or bounded JSON
parse is not interruptible. Source size bounds alone do not establish end-to-end throughput or latency.

### Optional strict continuations

`PersistenceObserverReadPort` may independently implement `openVerifiedWalk(key, toSeq, signal)` and
`openAnchoredRange(key, { fromSeq, toSeq, endDigest }, signal)`. Without the actual method, that
capability is unavailable; ordinary persistence and Observer access remain usable, with no switch
to SQLite. Strict reads require protected nonnull integrity, keys of at most 256 UTF-8 bytes and
at most 64 ancestry levels. Rows retain original encoded bytes and their physical owning sessionKey.

A walk verifies forward from sequence 1 and returns `verifiedPrefix` pages. Range pages are
`unverifiedPage` until a separate `verifiedEnd` certifies the whole range. The caller must already
have authenticated endDigest as the original ledger chain endpoint, distinct from a payload hash.
The last page, early close, lost result and cancellation never substitute for endpoint verification;
even success still requires original `close()`. This proof does not establish historical privacy
context, current permission or rows outside the range, and does not enable trajectory delivery.

Each constructor and next closes its original read transaction and connection before returning.
Between calls, each selected instance retains at most two metadata handles of at most 32 KiB each,
with no idle connection. Existing snapshots and other source reads share local admission: handles
may alternate calls, snapshots must close first, and direct overlapping admission refuses.
Uncertain original close retains ownership and blocks subsequent source reads. Unload cancels and
drains original calls and close. This local bound does not install the application's home budget,
continuity or current-owner checks.
