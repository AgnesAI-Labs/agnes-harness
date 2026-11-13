# Usage projection storage

`usage-store.ts` keeps canonical UTF-8 record bytes plus LF in immutable, bounded
record segments. Preparation history and its separate owner witness determine
identity and the original retry time; acknowledgement segments determine delivery.
The store owns one writer lock and serial queue. Closing cancels and drains its
work before releasing that lock. Source retention pins remain the owner's concern.

`usage-index.ts` provides a private, disposable B+tree for record locations,
physical record order, identities, and preparation/acceptance by exact grant.
`metadata-v1-0000000001.page` and subsequent page files have a versioned header,
at most 64 sorted rows, and at most 1 MiB. Keyset traversal reads one bounded page
at a time; a split stages one additional row and a bounded path of page IDs.
Page payloads bind a rebuild generation and immutable page ID. Each verified
parent supplies its child's expected digest, anchored in one current root digest
held by the owner. A page edit fails even if its own checksum is recomputed;
surviving files never establish that trusted root.
Pending results contain at most 64 pairs. Retention walks whole segments and each
record's grant history without collecting historical records in memory.
Directory cleanup, quota measurement, and recovery enumerate entries incrementally,
check cancellation, yield after 5 ms, and close directory handles on every exit.

Mutations use private, exclusively created copy-on-write pages. The store reserves
candidate pages, root replacement, and authoritative append bytes before appending
authority. It syncs the authority, then atomically publishes the synced root and
removes superseded pages. A pre-append failure rolls back candidate metadata;
failure after an authoritative append blocks delivery until recovery reconciles
that evidence. Local canonical reads remain available for delivery-only failures.
Every page, root, temporary file, and interrupted write shares the store quota;
data writes preserve the 1 MiB control reserve. Full capacity refuses work rather
than discarding pending history or falling back to an in-memory history cache.

Every open rebuilds the derived index from validated, synced authority before
exposing the store. Surviving index roots/pages are never trusted. Consequently,
derived page contents need no individual durability barrier; unpublished rebuilds
batch root/directory publication until recovery and retention finish. Canonical,
preparation, acknowledgement, and witness durability barriers are independent.
Rejected preparation candidates are discarded before canonical recovery and do
not supply identities or clocks. Missing enrolled preparation blocks delivery.

Rebuild cleanup requires the recognized store format, admitted private directory,
and held writer lock. Only the exact version-one metadata root/page/temp filename
namespace is disposable; files must pass the existing private owner, type, link,
and permission checks even if their contents are corrupt. Unknown filenames and
future format versions are preserved. The immutable record/journal formats are
unchanged, so earlier implementations can still read them.

Startup remains a sequential historical rebuild. This library does not establish
integrated runtime performance, source-pin ownership, or backend authority wiring.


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

Default executable composition has no verified external receiver, so usage stays
local and reports `receiverUnverified` before preparing a delivery. Synthetic
process/TLS fixtures demonstrate composition and restart behavior; controlled
loopback routing does not establish a public route, actual service approval,
180-day deduplication evidence, performance, or maintained-platform readiness.
