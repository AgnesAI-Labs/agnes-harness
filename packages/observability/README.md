# Usage projection storage

`usage-store.ts` keeps canonical UTF-8 record bytes plus LF in immutable, bounded
record segments. Preparation history and its separate owner witness determine
identity and the original retry time; acknowledgement segments determine delivery.
The store owns one writer lock and serial queue. Closing cancels and drains its
work before releasing that lock. Source retention pins remain the owner's concern.

The store's metadata (record locations, physical record order, identities, and
preparation/acceptance by exact grant) lives in the disposable resident index of
`usage-resident-index.ts`, as does the ordinary control index (`usage-control.ts`).
Pages hold at most 64 sorted rows and 1 MiB and stay in memory up to a fixed 4 MiB
bound; above it, least recently used pages are deflated into private
`projection-v1-0000000001.page` files whose length and digest stay in memory. A
spilled page is accepted back only on an exact match, so an edited page fails even
when its payload is self-consistent; surviving files are never trusted.
Pending results contain at most 64 pairs. Retention walks whole segments and each
record's grant history without collecting historical records in memory.
Directory cleanup, quota measurement, and recovery enumerate entries incrementally,
check cancellation, yield after 5 ms, and close directory handles on every exit.

The store reserves the authoritative append bytes, then begins an index
transaction. The index writes only there, by spilling pages before any mutation,
and charges those bytes first. Staged metadata changes stay in memory, the
authority is appended and synced, and the transaction then commits in memory.
A failure before the append bytes may reach their file rolls the metadata back.
Once they may have reached it, delivery is blocked until reopen rebuilds from the
journals. Local canonical reads remain available for delivery-only failures.
Every spill, interrupted spill and journal byte shares the store quota; data writes
preserve the 1 MiB control reserve. Full capacity refuses work rather than
discarding pending history. Superseded and interrupted spill files are removed by
the next transaction or by close, which drains that cleanup before releasing the
writer lock.

Every open rebuilds the derived index from validated, synced authority before
exposing the store, so no index root is published and derived pages need no
durability barrier. Canonical, preparation, acknowledgement, and witness
durability barriers are independent. Rejected preparation candidates are discarded
before canonical recovery and do not supply identities or clocks. Missing enrolled
preparation blocks delivery.

Rebuild cleanup requires the recognized store format, admitted private directory,
and held writer lock. Only the exact derived index filename namespaces
(`projection-v1-*` and the earlier version-one metadata root/page/temp names) are
disposable; files must pass the existing private owner, type, link, and permission
checks even if their contents are corrupt. Unknown filenames and future format
versions are preserved. The immutable record/journal formats are unchanged, so
earlier implementations can still read them.

`usage-index.ts` remains the on-disk copy-on-write B+tree behind the checkpointed
trajectory catalog (see below), whose root publication is part of that protocol.

Startup remains a sequential historical rebuild. This library does not establish
integrated runtime performance, source-pin ownership, or backend authority wiring.

The per-event usage projection (`openUsageProjection`) uses the same resident index.
Every open removes earlier derived files and the owner rebuilds from verified source.
A refused spill reservation fails the next transaction before it mutates anything.
Each transaction keeps an undo snapshot of the pages it changes, so a failed event
leaves no partial state.


`usage-sender.ts` drains eligible canonical bytes through one home scheduler (one
request per session, two per home, and 1,024 coalesced session keys). Receiver
verification precedes preparation. `preparationPage` reads original ordered
selections from the existing enrolled journal and rebuildable metadata tree;
it does not create another selection journal. Recovery settles source-verified,
witnessed receipts before retrying an original batch or selecting fresh rows.
Partial positive receipts settle that batch, while remaining records preserve
their original preparation times. Retries never renew the 90-day window.

The daemon composes this sender with its existing store, source budget and
continuity owner. The authenticated Worker delivery lane scopes one-use proof
checks to the original Host writer execution; cancellation replies wait for that
execution and its witness work to drain. Uncertain private sequences fence the
delivery lane until reconciliation drains it and rotates its incarnation.
Conversation Workers are not restarted to repair telemetry. The final one-use
request fence is checked after secret resolution, DNS and TLS. Only a verified
receiver acknowledgement followed by the source receipt and continuity witness
permits local acceptance. A wire validator or HTTP success alone grants nothing.

The Observer is off by default: usage is recorded locally only while the owner has
enabled usage recording or another Observer channel. Default executable composition
has no verified external receiver, so usage stays local and reports
`receiverUnverified` before preparing a delivery. Synthetic
process/TLS fixtures demonstrate composition and restart behavior; controlled
loopback routing does not establish a public route, actual service approval,
180-day deduplication evidence, performance, or maintained-platform readiness.

## Checkpointed control

The internal `openCheckpointedControl` helper accepts a namespace and the owning
backend's verified committed prefix. A null prefix is an explicit first-enrollment
precondition; local file absence does not establish it. The empty header is a
pending candidate until the owner's durable compare-and-set succeeds. Candidates
are immutable and belong to their original helper instance. Pending publication
refuses reads and new preparation before enqueueing, without blocking publication
behind a waiting read.

Transactions contain at most three closed changes and 32 KiB including the chain
wrapper and LF. Canonical catalog bytes use JCS UTF-8 plus LF; ordinary control and
preparation bytes retain their existing formats. Numeric segment replay retains
one bounded segment, rebuilds the existing disposable index, and requires the
exact outside prefix plus at most one known candidate. Unknown gaps, tails or
publication evidence refuse rather than becoming a fresh catalog. All files,
locks, index pages and slot replacements share the supplied budget; retirement
credits wait for the directory barrier. Abort and close retain owned work and
locks until original writes, CAS and cleanup drain.

This helper does not install a source owner, grant, spool or sender. Those owners
remain responsible for verified initialization, current policy and source proof,
outside continuity, and recovery of an uncertain CAS result.

## Trajectory spool library

The internal trajectory spool stores one original selection in its checkpointed
catalog and bounded derivative payload files. It streams the shared mandatory
privacy filter/projector, preserves exact preparation identities and times, and
closes the original source iterator and snapshot before publishing a batch. A
source preparation and witness mark the whole batch prepared; a source receipt
and witness or verified whole-grant abandonment permit cleanup. Trajectory
frame-stored/HTTP202 responses leave the whole batch unresolved.

Construction requires the same owning continuity writer, complete private-file
inventory and shared channel budget, current grant/context/source proof, actual
provider pins and a trusted finite queue seek. Cursors survive ordinary catalog
prefix advances and bind the exact grant and catalog generation. Missing proof,
unknown I/O or uncertain source cleanup blocks progress and retains charges.

Complete catalog loss is reconstructable only with outside count zero/no intent,
positive complete source and continuity proof, and verified physical absence.
The same enrollment marker remains in intent while real header and per-batch
compare-and-set operations rebuild original preparations. One source-ordered
walk and indexed batch lookups resume the same generation after interruption.
Original context and an eligible target within the authenticated original source
prefix must be re-proven; matching payload bytes alone supply no permission.
Unknown old payloads remain charged. Partial or unknown surviving catalogs block.

The original reconstruction gate closes each source lease before storage work,
fences operator revocation immediately, and retains its original work through
close. The same ordinary control owner drains and repairs an interrupted ready
marker before release. This library has synthetic owner/failure tests; it does
not install a production source owner, activation path, receiver or sender.
