import type { DatabaseSync } from 'node:sqlite'
import type { IntegrityRow, StorageAdapter } from '@agnes/core'
import { checkPhysicalRow } from '@agnes/core-ledger'
import { sqliteContext } from './sqlite-context.js'
import { type Row, rowToIntegrity } from './sqlite-event-codec.js'

type Reserve = (bytes: number) => boolean

type ContextPort = NonNullable<StorageAdapter['contextV2']>
const nodeReaders = new WeakMap<ContextPort, ReturnType<typeof sqliteHistoryRows>['node']>()

/** Bind metered authority reads to the same ledger connection as the authoritative context port. */
export function bindSqliteHistoryReader(db: DatabaseSync, port: ContextPort) {
  let rows: ReturnType<typeof sqliteHistoryRows> | undefined
  nodeReaders.set(port, (key, cut, reserve) => {
    rows ??= sqliteHistoryRows(db)
    return rows.node(key, cut, reserve)
  })
  return port
}
export function sqliteHistoryNode(port: ContextPort) {
  return nodeReaders.get(port)
}

/** Only used on a synchronous read transaction. Measure the complete envelope, including private fields. */
export function sqliteHistoryRows(db: DatabaseSync) {
  const measure =
    db.prepare(`SELECT 128 + octet_length(e.session_key) + octet_length(e.ts) + octet_length(e.id)
    + octet_length(e.type) + octet_length(e.lane) + octet_length(e.actor) + octet_length(e.origin) + octet_length(e.trust)
    + coalesce(octet_length(e.register),0) + coalesce(octet_length(e.surface_op),0)
    + coalesce(octet_length(e.source_event_seqs),0) + octet_length(e.data)
    + octet_length(e.v) + coalesce(octet_length(e.ignorable),0) + coalesce(octet_length(e.integrity_mode),0)
    + coalesce(octet_length(e.integrity_digest),0) + coalesce(octet_length(e.integrity_prev),0)
    + coalesce(octet_length(c.fields),0) AS bytes FROM events e LEFT JOIN ledger_context_rows_v2 c USING(session_key,seq)
    WHERE e.session_key=? AND e.seq=?`)
  const block = db.prepare(
    `SELECT e.session_key,e.seq,e.ts,e.id,e.type,e.lane,e.v,e.actor,e.origin,e.trust,e.register,e.ignorable,
      e.surface_op,e.source_event_seqs,e.data,e.integrity_mode,e.integrity_prev,e.integrity_digest,c.fields
      FROM events e LEFT JOIN ledger_context_rows_v2 c USING(session_key,seq) WHERE e.session_key=? AND e.seq=?`,
  )
  const header = db.prepare('SELECT format_version,parent_key,boundary_seq FROM sessions WHERE session_key=?')
  const headerSize =
    db.prepare(`SELECT 128+octet_length(format_version)+coalesce(octet_length(boundary_seq),0)
    +coalesce(octet_length(parent_key),0)+coalesce(octet_length(metadata),0) AS bytes
    FROM sessions LEFT JOIN ledger_context_sessions_v2 USING(session_key) WHERE session_key=?`)
  function pay(reserve: Reserve, bytes: number) {
    if (!reserve(bytes)) throw new Error('history read budget exhausted')
  }
  function own(key: string, seq: number, reserve: Reserve) {
    pay(reserve, 16)
    const size = measure.get(key, seq)
    if (!size) return
    if (typeof size.bytes !== 'number') throw new Error('invalid physical row size')
    pay(reserve, size.bytes)
    return rowToIntegrity(block.get(key, seq) as unknown as Row)
  }
  function node(key: string, cut: number, reserve: Reserve) {
    db.exec('BEGIN')
    try {
      function beforeHeader(session: string) {
        pay(reserve, 16)
        const size = headerSize.get(session)?.bytes
        if (typeof size !== 'number') throw new Error('missing session header')
        pay(reserve, size)
      }
      function getHeader(session: string) {
        beforeHeader(session)
        const h = header.get(session)
        if (!h) throw new Error('missing session header')
        return h
      }
      const witnesses = new Map<string, ReturnType<typeof coordinate>>()
      function read(session: string, seq: number) {
        for (let depth = 0; depth < 64; depth++) {
          const h = getHeader(session)
          if (typeof h.parent_key !== 'string' || seq > Number(h.boundary_seq)) {
            // Keep the physical rows used to establish the cut, including its creation and paired receipt.
            const row = own(session, seq, reserve)
            if (row?.integrity) witnesses.set(JSON.stringify([session, seq]), coordinate(row))
            return row
          }
          session = h.parent_key
        }
        throw new Error('invalid history ancestry')
      }
      function coordinate(r: IntegrityRow) {
        return {
          session: r.sessionKey,
          seq: r.event.seq,
          eventId: r.event.id,
          digest: r.integrity!.digest,
          lane: r.event.lane ?? 'main',
        }
      }
      const verifier = sqliteContext(db, read, beforeHeader)
      const identity = verifier.inspect(key)
      const h = getHeader(key)
      const first = Number(h.boundary_seq ?? 0) + 1
      const parent = h.parent_key as string | null
      function physical(session: string, seq: number) {
        return coordinate(verifier.cut(session, seq))
      }
      let incarnation = identity?.incarnation
      if (!incarnation) {
        const start = read(key, first)
        if (
          !start ||
          start.event.type !== 'session/start' ||
          (start.event.data as { key?: string })?.key !== key
        )
          throw new Error('missing legacy creation')
        checkPhysicalRow(start)
        incarnation = start.event.id
      }
      const edge = identity?.metadata.parentAnchor
      const parentCut = edge
        ? physical(edge.parentKey, edge.boundarySeq)
        : parent
          ? physical(parent, first - 1)
          : undefined
      return {
        identity,
        incarnation,
        parent,
        first,
        cut: physical(key, cut),
        parentCut,
        verifiedRows: [...witnesses.values()],
      }
    } finally {
      db.exec('ROLLBACK')
    }
  }
  return { own, node }
}
