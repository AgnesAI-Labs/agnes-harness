# Usage projection storage

`usage-store.ts` keeps canonical UTF-8 record bytes plus LF in immutable, bounded
record segments on this device. Nothing in this package sends a usage record
anywhere: external usage sending and trajectory sharing were removed (design 16.10).
The store owns one writer lock and serial queue. Closing cancels and drains its
work before releasing that lock. Source retention pins remain the owner's concern.

The store's metadata (record locations and physical record order) lives in the
disposable resident index of `usage-resident-index.ts`, as does the ordinary control
index (`usage-control.ts`). Pages hold at most 64 sorted rows and 1 MiB and stay in
memory up to a fixed 4 MiB bound; above it, least recently used pages are deflated
into private `projection-v1-0000000001.page` files whose length and digest stay in
memory. A spilled page is accepted back only on an exact match, so an edited page
fails even when its payload is self-consistent; surviving files are never trusted.
Retention walks whole segments without collecting historical records in memory.
Directory cleanup, quota measurement, and recovery enumerate entries incrementally,
check cancellation, yield after 5 ms, and close directory handles on every exit.

The store reserves the authoritative append bytes, then begins an index
transaction. The index writes only there, by spilling pages before any mutation,
and charges those bytes first. Staged metadata changes stay in memory, the
authority is appended and synced, and the transaction then commits in memory.
A failure before the append bytes may reach their file rolls the metadata back.
Once they may have reached it, no record is pruned or discarded until reopen
rebuilds from the journal; local canonical reads remain available.
Every spill, interrupted spill and journal byte shares the store quota; data writes
preserve the 1 MiB control reserve. Full capacity refuses work rather than
discarding records. Superseded and interrupted spill files are removed by the next
transaction or by close, which drains that cleanup before releasing the writer lock.

Retention and owner discard remove a record only with the owner's never-authorized
evidence (retention also waits 30 days); any other or missing answer keeps it, and
one such record keeps its whole segment.

Every open rebuilds the derived index from validated, synced authority before
exposing the store, so no index root is published and derived pages need no
durability barrier. Canonical record lines need their own durability barrier.
Older homes may still hold `prepared-v1-*` and `accepted-v1-*` journals from
external sending; they are never read again and stay charged until removed.

Rebuild cleanup requires the recognized store format, admitted private directory,
and held writer lock. Only the exact derived index filename namespaces
(`projection-v1-*` and the earlier version-one metadata root/page/temp names) are
disposable; files must pass the existing private owner, type, link, and permission
checks even if their contents are corrupt. Unknown filenames and future format
versions are preserved. The immutable record/journal formats are unchanged, so
earlier implementations can still read them.

Startup remains a sequential historical rebuild. This library does not establish
integrated runtime performance, source-pin ownership, or backend authority wiring.

The per-event usage projection (`openUsageProjection`) uses the same resident index.
Every open removes earlier derived files and the owner rebuilds from verified source.
A refused spill reservation fails the next transaction before it mutates anything.
Each transaction keeps an undo snapshot of the pages it changes, so a failed event
leaves no partial state.

The Observer is off by default: usage is recorded locally only while the owner has
enabled usage recording or operator export.
