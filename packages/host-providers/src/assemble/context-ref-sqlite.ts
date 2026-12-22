import { DatabaseSync } from 'node:sqlite'
import { type IntegrityRow, Kernel, verifyIntegrityRows } from '@agnes/core'
import { sqliteHistoryRows } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import type { ContextPageStorage } from './context-ref-reader.js'
import type { HistoryWitness } from './history-authorizer.js'

function verifyRow(row: IntegrityRow) {
  const { event, integrity } = row
  if (!integrity) throw new Error('missing protected row')
  verifyIntegrityRows([row], {
    lastSeq: event.seq - 1,
    headDigest: integrity.previousDigest,
    legacyThroughSeq: integrity.mode === 'anchor' ? event.seq - 1 : 0,
  })
}

/** Size probes use keyed rows and octet_length (SQLite can answer it without loading the payload).
 * The Host owns the two read-only connections and the private projection's restricted page port. */
export function sqliteContextPageStorage(
  ledger: DatabaseSync,
  _bindings: DatabaseSync | undefined,
  readPage?: ContextPageStorage['readPage'],
): ContextPageStorage {
  const physical = sqliteHistoryRows(ledger)
  const dataVersion = ledger.prepare('PRAGMA data_version')
  const confirmed = new WeakMap<HistoryWitness, number>()
  const creation = ledger.prepare(`SELECT e.seq FROM sessions s JOIN events e ON e.session_key=s.session_key
    AND e.seq=coalesce(s.boundary_seq,0)+1 WHERE s.session_key=? AND e.type='session/start' AND e.id=?`)
  const sameDomain =
    ledger.prepare(`SELECT 1 FROM sessions s JOIN events e ON e.session_key=s.session_key AND e.seq=?
    LEFT JOIN ledger_context_sessions_v2 m ON m.session_key=s.session_key
    WHERE s.session_key=? AND e.type='session/start' AND e.id=? AND s.parent_key IS ? AND (m.metadata IS NULL)=?
    AND s.format_version=? AND coalesce(s.boundary_seq,0)+1=e.seq AND NOT EXISTS(SELECT 1 FROM ledger_integrity_failure_v1 f WHERE f.session_key=s.session_key)`)
  const sameCut = ledger.prepare(
    'SELECT 1 FROM events WHERE session_key=? AND seq=? AND id=? AND integrity_digest=?',
  )
  const original = ledger.prepare(
    'SELECT surface_op IS NULL AS ordinary FROM events WHERE session_key=? AND seq=? AND lane=?',
  )
  const sameHeader =
    ledger.prepare(`SELECT 1 FROM sessions s LEFT JOIN ledger_context_sessions_v2 m USING(session_key)
    WHERE s.session_key=? AND s.format_version=? AND s.parent_key IS ? AND s.boundary_seq IS ?
    AND m.metadata IS ? AND NOT EXISTS (SELECT 1 FROM ledger_integrity_failure_v1 WHERE session_key=s.session_key)`)
  function confirm(witnesses: HistoryWitness[], reserve: (bytes: number) => boolean) {
    ledger.exec('BEGIN')
    try {
      // A read-only connection's data_version changes on external commits. Reuse proofs only
      // while SQLite still observes the very commit on which their physical rows were verified.
      const version = Number(dataVersion.get()?.data_version)
      const rows = witnesses.filter((w) => confirmed.get(w) !== version)
      const identities =
        witnesses.length <= 64 &&
        rows.every(
          (w) =>
            sameDomain.get(
              w.first,
              w.session,
              w.incarnation,
              w.parent,
              Number(w.metadata === null),
              w.metadata === null ? 1 : 2,
            ) && w.verifiedRows?.length,
        )
      if (!identities) return false
      const checked = new Set<string>()
      for (const w of rows) {
        if (!w.headers?.length) return false
        for (const h of w.headers) {
          if (!reserve(16 + Buffer.byteLength(h.metadata ?? '')))
            throw new Error('history read budget exhausted')
          if (!sameHeader.get(h.session, h.format_version, h.parent_key, h.boundary_seq, h.metadata))
            return false
        }
        for (const cut of w.verifiedRows!) {
          const coord = JSON.stringify([cut.session, cut.seq, cut.eventId, cut.digest])
          if (checked.has(coord)) continue
          if (!sameCut.get(cut.session, cut.seq, cut.eventId, cut.digest)) return false
          const row = physical.own(cut.session, cut.seq, reserve)
          if (!row?.integrity) return false
          try {
            verifyRow(row)
          } catch {
            return false
          }
          checked.add(coord)
        }
      }
      for (const w of rows) confirmed.set(w, version)
      return true
    } finally {
      ledger.exec('ROLLBACK')
    }
  }
  return {
    confirm,
    peerCut: (key) =>
      Number(ledger.prepare('SELECT max(seq) AS head FROM events WHERE session_key=?').get(key)?.head ?? 0),
    async peerPrefix(base, scope, reserve, signal) {
      const file = ledger
        .prepare('PRAGMA database_list')
        .all()
        .find((d) => d.name === 'main')?.file
      if (typeof file !== 'string' || !file) throw new Error('history authority unavailable')
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        db.exec('BEGIN')
        const reader = sqliteHistoryRows(db).prefixStorage(base, reserve, () => {})
        return await Kernel.contextHistory.readContextPrefix(reader, scope.session, scope.cut, signal)
      } finally {
        db.close()
      }
    },
    creationSeq: (key, incarnation) => Number(creation.get(key, incarnation)?.seq ?? 0),
    readBlock(entry, reserve) {
      ledger.exec('BEGIN')
      try {
        const { origin } = entry
        const r = physical.own(origin.session, origin.seq, reserve)
        if (!r) return { code: 'NOT_FOUND' }
        if (!creation.get(origin.session, origin.incarnation)) return { code: 'VERSION_MISMATCH' }
        if (!r.integrity || !entry.objectDigest) return { code: 'UNVERIFIED' }
        const { event, integrity } = r
        const source = original.get(origin.session, origin.seq, Buffer.from(origin.lane))
        if (
          event.id !== origin.eventId ||
          Buffer.from(origin.lane).toString() !== origin.lane ||
          !source ||
          integrity.digest !== entry.objectDigest
        )
          return { code: 'VERSION_MISMATCH' }
        if (!source.ordinary || !['user/message', 'assistant/message', 'tool/result'].includes(event.type))
          return { code: 'UNVERIFIED' }
        verifyRow(r)
        const selected = (event.data as { content?: { type: string; text?: string }[] }).content?.[
          entry.block
        ]
        return selected?.type === 'text' && typeof selected.text === 'string'
          ? { text: selected.text }
          : { code: 'UNAVAILABLE' }
      } catch (error) {
        if (error instanceof Error && error.message === 'history read budget exhausted')
          return { code: 'UNAVAILABLE' }
        throw error
      } finally {
        ledger.exec('ROLLBACK')
      }
    },
    ...(readPage ? { readPage } : {}),
  }
}
