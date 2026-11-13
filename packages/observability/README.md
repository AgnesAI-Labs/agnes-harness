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
