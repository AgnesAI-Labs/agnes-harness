import type { DatabaseSync } from 'node:sqlite'
import type { ContextPageStorage } from './context-ref-reader.js'
import type { HistoryScope } from './history-authorizer.js'

/** Size probes use keyed rows and octet_length (SQLite can answer it without loading the payload).
 * The Host owns the two read-only connections and the private projection's restricted page port. */
export function sqliteContextPageStorage(
  ledger: DatabaseSync,
  bindings: DatabaseSync,
  readPage?: ContextPageStorage['readPage'],
): ContextPageStorage {
  const row =
    ledger.prepare(`SELECT 128 + octet_length(e.session_key) + octet_length(e.ts) + octet_length(e.id)
    + octet_length(e.type) + octet_length(e.lane) + octet_length(e.actor) + octet_length(e.origin) + octet_length(e.trust)
    + coalesce(octet_length(e.register),0) + coalesce(octet_length(e.surface_op),0)
    + coalesce(octet_length(e.source_event_seqs),0) + octet_length(e.data)
    + coalesce(octet_length(e.integrity_digest),0) + coalesce(octet_length(e.integrity_prev),0)
    + coalesce(octet_length(c.fields),0) AS bytes
    FROM events e LEFT JOIN ledger_context_rows_v2 c USING(session_key,seq) WHERE e.session_key=? AND e.seq=?`)
  const session = ledger.prepare(`SELECT s.boundary_seq, s.head_seq, s.parent_key,
    json_extract(m.metadata,'$.parentAnchor.parentKey') AS anchored_parent,
    json_extract(m.metadata,'$.parentAnchor.boundarySeq') AS anchored_cut,
    coalesce(octet_length(m.metadata),0) AS bytes FROM sessions s
    LEFT JOIN ledger_context_sessions_v2 m USING(session_key) WHERE s.session_key=?`)
  const owner = bindings.prepare(`SELECT 128+octet_length(o.session_id)+octet_length(o.principal_id)
    +coalesce(octet_length(o.parent_session_id),0)+octet_length(w.workspace_id)+octet_length(w.canonical_root)
    +coalesce(octet_length(w.roots),0) AS bytes FROM context_active_owners o
    JOIN context_workspace_bindings w ON w.session_key=o.session_id WHERE o.session_id=?`)
  function size(key: string, seq: number) {
    return Number(row.get(key, seq)?.bytes ?? 0)
  }
  function authorityBytes(scope: HistoryScope) {
    const seen = new Set<string>()
    const probes = new Set([scope.cut])
    let key = scope.session
    let rows = 0,
      metadata = 0
    for (;;) {
      if (seen.size >= 64 || seen.has(key)) return Infinity
      seen.add(key)
      const header = session.get(key)
      if (!header) break
      const first = Number(header.boundary_seq ?? 0) + 1
      const head = Number(header.head_seq)
      probes.add(first)
      if (Number.isSafeInteger(head) && head > 0) probes.add(head)
      for (const seq of probes) {
        if (seq < first) continue
        rows += size(key, seq)
        probes.delete(seq)
      }
      metadata += Number(header.bytes) + Number(owner.get(key)?.bytes ?? 0) + 128
      const parent = header.anchored_parent ?? header.parent_key
      if (typeof parent !== 'string') break
      probes.add(Number(header.anchored_cut ?? header.boundary_seq))
      key = parent
    }
    // Each authority hop inspects and verifies the remaining immutable path twice. Also reserve
    // the projection's pre/post head observations and the synchronous binding refreshes.
    return (rows + metadata) * (2 * seen.size + 12)
  }
  return {
    authorityBytes,
    rowBytes: (e) => size(e.origin.session, e.origin.seq),
    ...(readPage ? { readPage } : {}),
  }
}
