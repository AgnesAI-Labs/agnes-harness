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

/** Read within a single SQLite snapshot. Measure the complete envelope, including private fields. */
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
  const header = db.prepare(`SELECT format_version,parent_key,boundary_seq,m.metadata
    FROM sessions s LEFT JOIN ledger_context_sessions_v2 m USING(session_key) WHERE s.session_key=?`)
  const headerSize =
    db.prepare(`SELECT 128+octet_length(format_version)+coalesce(octet_length(boundary_seq),0)
    +coalesce(octet_length(parent_key),0)+coalesce(octet_length(metadata),0) AS bytes
    FROM sessions LEFT JOIN ledger_context_sessions_v2 USING(session_key) WHERE session_key=?`)
  function pay(reserve: Reserve, bytes: number) {
    if (!reserve(bytes)) throw new Error('history read budget exhausted')
  }
  function own(key: string, seq: number, reserve: Reserve, maxBytes = Infinity) {
    pay(reserve, 16)
    const size = measure.get(key, seq)
    if (!size) return
    if (typeof size.bytes !== 'number') throw new Error('invalid physical row size')
    if (size.bytes > maxBytes) return
    pay(reserve, size.bytes)
    const row = block.get(key, seq) as unknown as Row | undefined
    return row && rowToIntegrity(row)
  }
  function snapshot(reserve: Reserve, witness?: (row: IntegrityRow) => void) {
    type Header = {
      format_version: number
      parent_key: string | null
      boundary_seq: number | null
      metadata: string | null
    }
    const headers = new Map<string, Header>()
    function getHeader(key: string) {
      const prior = headers.get(key)
      if (prior) return prior
      if (headers.size >= 64) throw new Error('invalid history ancestry')
      pay(reserve, 16)
      const size = headerSize.get(key)?.bytes
      if (typeof size !== 'number') throw new Error('missing session header')
      pay(reserve, size)
      const result = header.get(key) as Header | undefined
      if (!result) throw new Error('missing session header')
      headers.set(key, result)
      return result
    }
    function owner(key: string, seq: number) {
      for (let depth = 0; depth < 64; depth++) {
        const h = getHeader(key)
        if (h.parent_key === null || seq > Number(h.boundary_seq)) return key
        key = h.parent_key
      }
      throw new Error('invalid history ancestry')
    }
    function read(key: string, seq: number) {
      const row = own(owner(key, seq), seq, reserve)
      if (row?.integrity) witness?.(row)
      return row
    }
    const verifier = sqliteContext(db, read, (key) => {
      const h = getHeader(key)
      // inspect reads this header and its metadata again on its own statements.
      pay(reserve, 128 + Buffer.byteLength(h.parent_key ?? '') + Buffer.byteLength(h.metadata ?? ''))
    })
    return { headers, getHeader, owner, read, verifier }
  }
  function node(key: string, cut: number, reserve: Reserve) {
    db.exec('BEGIN')
    try {
      function coordinate(r: IntegrityRow) {
        return {
          session: r.sessionKey,
          seq: r.event.seq,
          eventId: r.event.id,
          digest: r.integrity!.digest,
          lane: r.event.lane ?? 'main',
        }
      }
      const witnesses = new Map<string, ReturnType<typeof coordinate>>()
      const { headers, getHeader, read, verifier } = snapshot(reserve, (row) => {
        witnesses.set(JSON.stringify([row.sessionKey, row.event.seq]), coordinate(row))
      })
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
      const witnessedCut = physical(key, cut)
      // An unanchored v1 fork can route its boundary through several more v1 headers.
      // Verify and retain those edges without granting any additional readable range.
      for (const [session, h] of headers) {
        if (h.format_version !== 1) continue
        const start = read(session, (h.boundary_seq ?? 0) + 1)
        if (
          !start ||
          start.sessionKey !== session ||
          start.event.type !== 'session/start' ||
          (start.event.data as { key?: string })?.key !== session
        )
          throw new Error('missing legacy creation')
        checkPhysicalRow(start)
        if (h.parent_key) physical(h.parent_key, Number(h.boundary_seq))
      }
      return {
        identity,
        incarnation,
        parent,
        first,
        cut: witnessedCut,
        parentCut,
        verifiedRows: [...witnesses.values()],
        headers: [...headers].map(([session, h]) => ({ session, ...h })),
      }
    } finally {
      db.exec('ROLLBACK')
    }
  }
  /** Supply the Core prefix verifier exclusively from this caller-owned SQLite read transaction. */
  function prefixStorage(base: StorageAdapter, reserve: Reserve, observe: (row: IntegrityRow) => void) {
    const { verifier: context, owner } = snapshot(reserve)
    const scanIntegrity: StorageAdapter['scanIntegrity'] = async (key, q) => {
      const rows: IntegrityRow[] = []
      let pageBytes = 0
      const measurePage: Reserve = (bytes) => {
        pageBytes += bytes
        return reserve(bytes)
      }
      for (let seq = q.fromSeq; seq <= q.toSeq && rows.length < Math.min(q.limit, 500); seq++) {
        const limit = rows.length ? 8 * 1024 ** 2 - pageBytes : Infinity
        const row = own(owner(key, seq), seq, measurePage, limit)
        if (!row) {
          if (rows.length) break
          throw new Error('incomplete physical prefix')
        }
        observe(row)
        rows.push(row)
      }
      return rows
    }
    return Object.create(base, {
      scanIntegrity: { value: scanIntegrity },
      contextV2: {
        value: {
          inspect: async (key: string) => context.inspect(key),
          boundary: async (key: string, cut: number) => context.boundary(key, cut),
        },
      },
    }) as StorageAdapter
  }
  return { own, node, prefixStorage }
}
