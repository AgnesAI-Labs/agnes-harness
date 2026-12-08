import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { type Event, verifyIntegrityRows } from '@agnes/core'
import type { ContextPageStorage } from './context-ref-reader.js'
import type { HistoryScope, HistoryWitness } from './history-authorizer.js'

/** Decode the measured row from this connection's read snapshot and rehash the complete signed envelope. */
function verifiedData(r: Record<string, SQLOutputValue>, lane: string) {
  const event = {
    seq: Number(r.seq),
    id: r.id,
    ts: r.ts,
    type: r.type,
    lane,
    v: r.v,
    origin: r.origin,
    trust: r.trust,
    actor: JSON.parse(String(r.actor)),
    data: JSON.parse(String(r.data)),
    ...(r.register ? { register: r.register } : {}),
    ...(r.ignorable ? { ignorable: true } : {}),
    ...(r.source_event_seqs ? { sourceEventSeqs: JSON.parse(String(r.source_event_seqs)) } : {}),
    ...(r.fields ? { ledgerContext: JSON.parse(String(r.fields)) } : {}),
  } as Event
  const mode = r.integrity_mode
  if (mode !== 'anchor' && mode !== 'chain') throw new Error('invalid integrity metadata')
  const previousDigest = r.integrity_prev === null ? null : String(r.integrity_prev)
  verifyIntegrityRows(
    [
      {
        sessionKey: String(r.session_key),
        event,
        integrity: {
          mode,
          previousDigest,
          digest: String(r.integrity_digest),
        },
      },
    ],
    {
      lastSeq: event.seq - 1,
      headDigest: previousDigest,
      legacyThroughSeq: mode === 'anchor' ? event.seq - 1 : 0,
    },
  )
  return event.data as { content?: { type: string; text?: string }[] }
}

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
    + coalesce(octet_length(c.fields),0) AS bytes, e.type
    FROM events e LEFT JOIN ledger_context_rows_v2 c USING(session_key,seq) WHERE e.session_key=? AND e.seq=?`)
  const creation = ledger.prepare(`SELECT e.seq FROM sessions s JOIN events e ON e.session_key=s.session_key
    AND e.seq=coalesce(s.boundary_seq,0)+1 WHERE s.session_key=? AND e.type='session/start' AND e.id=?`)
  const block = ledger.prepare(
    `SELECT e.*, c.fields FROM events e LEFT JOIN ledger_context_rows_v2 c USING(session_key,seq) WHERE e.session_key=? AND e.seq=?`,
  )
  const session = ledger.prepare(`SELECT s.boundary_seq, s.parent_key,
    json_extract(m.metadata,'$.parentAnchor.parentKey') AS anchored_parent,
    json_extract(m.metadata,'$.parentAnchor.boundarySeq') AS anchored_cut,
    coalesce(octet_length(m.metadata),0) AS bytes FROM sessions s
    LEFT JOIN ledger_context_sessions_v2 m USING(session_key) WHERE s.session_key=?`)
  const owner = bindings.prepare(`SELECT 128+octet_length(o.session_id)+octet_length(o.principal_id)
    +coalesce(octet_length(o.parent_session_id),0)+octet_length(w.workspace_id)+octet_length(w.canonical_root)
    +coalesce(octet_length(w.roots),0) AS bytes FROM context_active_owners o
    JOIN context_workspace_bindings w ON w.session_key=o.session_id WHERE o.session_id=?`)
  const retention = ledger.prepare(
    "SELECT seq + json_extract(data,'$.sourceOffset') AS seq FROM events WHERE session_key=? AND seq=?",
  )
  function authorityRowBytes(key: string, seq: number) {
    const measured = row.get(key, seq)
    const bytes = Number(measured?.bytes ?? 0)
    if (measured?.type !== 'x/core/tool-retention') return bytes
    if (bytes > 16 * 1024 ** 2) return Infinity
    const source = Number(retention.get(key, seq)?.seq)
    return Number.isSafeInteger(source) && source > 0 && source < seq ? bytes + size(key, source) : Infinity
  }
  function size(key: string, seq: number) {
    return Number(row.get(key, seq)?.bytes ?? 0)
  }
  function authorityBytes(scope: HistoryScope, bindingsOnly = false) {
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
      probes.add(first)
      for (const seq of probes) {
        if (seq < first) continue
        if (!bindingsOnly) rows += authorityRowBytes(key, seq)
        probes.delete(seq)
      }
      metadata += Number(header.bytes) + Number(owner.get(key)?.bytes ?? 0) + 128
      const parent = header.anchored_parent ?? header.parent_key
      if (typeof parent !== 'string') break
      probes.add(Number(header.anchored_cut ?? header.boundary_seq))
      key = parent
    }
    // Each authority hop inspects and verifies the remaining immutable path twice. Also reserve
    // the keyed binding refreshes. The spill head is checked using fixed-size metadata only.
    return (rows + metadata) * (2 * seen.size + 12)
  }
  const sameDomain =
    ledger.prepare(`SELECT 1 FROM sessions s JOIN events e ON e.session_key=s.session_key AND e.seq=?
    LEFT JOIN ledger_context_sessions_v2 m ON m.session_key=s.session_key
    WHERE s.session_key=? AND e.type='session/start' AND e.id=? AND s.parent_key IS ? AND m.metadata IS ?
    AND coalesce(s.boundary_seq,0)+1=e.seq AND NOT EXISTS(SELECT 1 FROM ledger_integrity_failure_v1 f WHERE f.session_key=s.session_key)`)
  const sameCut = ledger.prepare(
    'SELECT 1 FROM events WHERE session_key=? AND seq=? AND id=? AND integrity_digest=?',
  )
  function confirm(rows: HistoryWitness[]) {
    ledger.exec('BEGIN')
    try {
      return (
        rows.length <= 64 &&
        rows.every(
          (w) =>
            sameDomain.get(w.first, w.session, w.incarnation, w.parent, w.metadata) &&
            (!w.cut || sameCut.get(w.cut.session, w.cut.seq, w.cut.eventId, w.cut.digest)),
        )
      )
    } finally {
      ledger.exec('ROLLBACK')
    }
  }
  return {
    authorityBytes,
    confirm,
    creationSeq: (key, incarnation) => Number(creation.get(key, incarnation)?.seq ?? 0),
    readBlock(entry, reserve) {
      ledger.exec('BEGIN')
      try {
        const { origin } = entry
        const bytes = size(origin.session, origin.seq)
        if (!bytes) return { code: 'NOT_FOUND' }
        if (!reserve(bytes)) return { code: 'UNAVAILABLE' }
        if (!creation.get(origin.session, origin.incarnation)) return { code: 'VERSION_MISMATCH' }
        const r = block.get(origin.session, origin.seq)
        if (!r) return { code: 'NOT_FOUND' }
        if (!r.integrity_digest || !entry.objectDigest) return { code: 'UNVERIFIED' }
        if (
          r.id !== origin.eventId ||
          Buffer.from(origin.lane).toString() !== origin.lane ||
          !(r.lane instanceof Uint8Array) ||
          !Buffer.from(r.lane).equals(Buffer.from(origin.lane)) ||
          r.integrity_digest !== entry.objectDigest
        )
          return { code: 'VERSION_MISMATCH' }
        if (
          r.surface_op !== null ||
          !['user/message', 'assistant/message', 'tool/result'].includes(String(r.type))
        )
          return { code: 'UNVERIFIED' }
        const selected = verifiedData(r, origin.lane).content?.[entry.block]
        return selected?.type === 'text' && typeof selected.text === 'string'
          ? { text: selected.text }
          : { code: 'UNAVAILABLE' }
      } finally {
        ledger.exec('ROLLBACK')
      }
    },
    ...(readPage ? { readPage } : {}),
  }
}
