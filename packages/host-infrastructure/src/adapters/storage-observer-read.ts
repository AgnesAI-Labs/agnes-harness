import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import type { Event } from '@agnes/core'
import { type IntegrityState, verifyIntegrityRowCooperatively } from '@agnes/core-ledger/log/integrity'
import type { PersistenceObserverReadPort } from '@agnes/extension-api'
import {
  type Cooperate,
  encodedSize,
  encodeStoredRow,
  integrityFailure,
  OBSERVER_EVENT_BYTES,
  OBSERVER_PAGE_BYTES,
} from './storage-observer-encoding.js'
import { assertObserverPinState, type SourceRange } from './storage-observer-retention.js'
import { assertStoredHead } from './storage-sqlite-head.js'

type Query = Parameters<PersistenceObserverReadPort['scanBounded']>[1]
type EncodedRow = Awaited<ReturnType<PersistenceObserverReadPort['scanBounded']>>['rows'][number]
type SourceRow = EncodedRow & { key: string }
const positive = (n: number) => Number.isSafeInteger(n) && n > 0

/** Oldest physical source first. The same 64-level ancestry boundary is used by ordinary ledger reads. */
export function observerSources(db: DatabaseSync, key: string, cut?: number): SourceRange[] {
  assertStoredHead(db, key)
  const result: SourceRange[] = []
  const seen = new Set<string>()
  let upper = cut
  let requiredParentSeq = 0
  for (;;) {
    if (seen.has(key) || seen.size >= 64) integrityFailure('invalid ancestry')
    seen.add(key)
    if (db.prepare('SELECT 1 FROM ledger_integrity_failure_v1 WHERE session_key = ?').get(key))
      integrityFailure('source has a persisted verification failure')
    const row = db
      .prepare(`SELECT
        CASE WHEN typeof(format_version) = 'integer' AND format_version = 1 THEN format_version END AS format_version,
        parent_key,
        CASE WHEN typeof(boundary_seq) = 'integer' AND boundary_seq BETWEEN 0 AND 9007199254740991 THEN boundary_seq END AS boundary_seq,
        (boundary_seq IS NULL OR (typeof(boundary_seq) = 'integer' AND boundary_seq BETWEEN 0 AND 9007199254740991)) AS boundary_valid,
        CASE WHEN typeof(last_seq) = 'integer' AND last_seq BETWEEN 0 AND 9007199254740991 THEN last_seq END AS last_seq
        FROM (SELECT format_version, parent_key, boundary_seq,
          COALESCE((SELECT MAX(seq) FROM events WHERE session_key = sessions.session_key), boundary_seq, 0) AS last_seq
          FROM sessions WHERE session_key = ?)`)
      .get(key) as
      | {
          format_version: number | null
          parent_key: string | null
          boundary_seq: number | null
          boundary_valid: number
          last_seq: number | null
        }
      | undefined
    if (row?.format_version !== 1 || row.boundary_valid !== 1 || row.last_seq === null)
      integrityFailure('session unavailable or invalid source metadata')
    const throughSeq = upper ?? row.last_seq
    const boundary = row.parent_key ? row.boundary_seq : 0
    if (
      !Number.isSafeInteger(throughSeq) ||
      throughSeq < 0 ||
      throughSeq > row.last_seq ||
      row.last_seq < requiredParentSeq ||
      boundary === null ||
      !Number.isSafeInteger(boundary) ||
      boundary < 0 ||
      (row.parent_key === null && row.boundary_seq !== null)
    )
      integrityFailure('invalid source cut or ancestry')
    if (throughSeq > boundary) result.unshift({ key, fromSeq: boundary + 1, throughSeq })
    if (!row.parent_key) return result
    upper = Math.min(throughSeq, boundary)
    requiredParentSeq = boundary
    key = row.parent_key
  }
}

function rowIntegrity(db: DatabaseSync, key: string, seq: number): EncodedRow['integrity'] {
  // Even corrupt metadata is transferred with fixed bounds; source payload columns are never selected here.
  const row = db
    .prepare(`SELECT substr(integrity_mode, 1, 7) AS mode,
    substr(integrity_prev, 1, 65) AS previousDigest, substr(integrity_digest, 1, 65) AS digest,
    octet_length(integrity_mode) AS modeBytes, octet_length(integrity_prev) AS prevBytes, octet_length(integrity_digest) AS digestBytes
    FROM events WHERE session_key = ? AND seq = ?`)
    .get(key, seq) as
    | {
        mode: string | null
        previousDigest: string | null
        digest: string | null
        modeBytes: number
        prevBytes: number | null
        digestBytes: number
      }
    | undefined
  if (
    !row ||
    row.modeBytes > 6 ||
    row.digestBytes !== 64 ||
    (row.prevBytes !== null && row.prevBytes !== 64) ||
    (row.mode !== 'anchor' && row.mode !== 'chain') ||
    !row.digest ||
    !/^[0-9a-f]{64}$/.test(row.digest) ||
    (row.previousDigest !== null && !/^[0-9a-f]{64}$/.test(row.previousDigest))
  )
    integrityFailure('missing or malformed integrity evidence')
  return { mode: row.mode, previousDigest: row.previousDigest, digest: row.digest }
}

async function page(db: DatabaseSync, sources: SourceRange[], query: Query, cooperate: Cooperate) {
  const rows: SourceRow[] = []
  let sourceBytes = 0
  let nextSeq = query.fromSeq
  while (nextSeq <= query.toSeq && rows.length < query.limit) {
    const source = sources.find((range) => range.fromSeq <= nextSeq && range.throughSeq >= nextSeq)
    if (!source) integrityFailure('source sequence unavailable')
    const size = await encodedSize(db, source.key, nextSeq, query.maxEventBytes, cooperate)
    if (rows.length > 0 && sourceBytes + size > query.maxBytes) break
    const encoded = await encodeStoredRow(db, source.key, nextSeq, size, cooperate)
    rows.push({ key: source.key, seq: nextSeq, encoded, integrity: rowIntegrity(db, source.key, nextSeq) })
    sourceBytes += size
    nextSeq++
    if (sourceBytes >= query.maxBytes) break
  }
  return { rows, sourceBytes, nextSeq }
}

async function verify(
  rows: readonly SourceRow[],
  state: IntegrityState,
  cooperate: Cooperate,
): Promise<IntegrityState> {
  for (const row of rows) {
    let event: Event
    try {
      event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(row.encoded)) as Event
    } catch {
      integrityFailure('stored event cannot be decoded')
    }
    state = await verifyIntegrityRowCooperatively(
      { sessionKey: row.key, event, integrity: row.integrity },
      state,
      cooperate,
    )
    await cooperate()
  }
  return state
}

/** Read-only snapshots never share a transaction with the session writer, including across yields. */
export function observerRead(
  file: string,
  lifetime: AbortSignal,
): Omit<PersistenceObserverReadPort, 'pin' | 'release'> & { drain(): Promise<void> } {
  const pending = new Set<Promise<unknown>>()
  function snapshot<T>(
    signal: AbortSignal,
    operation: (db: DatabaseSync, cooperate: Cooperate) => Promise<T>,
  ): Promise<T> {
    const work = readSnapshot(signal, operation)
    pending.add(work)
    void work.then(
      () => pending.delete(work),
      () => pending.delete(work),
    )
    return work
  }
  async function readSnapshot<T>(
    signal: AbortSignal,
    operation: (db: DatabaseSync, cooperate: Cooperate) => Promise<T>,
  ): Promise<T> {
    const joined = AbortSignal.any([signal, lifetime])
    joined.throwIfAborted()
    const db = new DatabaseSync(file, { readOnly: true })
    let yieldedAt = performance.now()
    const cooperate: Cooperate = async (force = false) => {
      joined.throwIfAborted()
      if (force || performance.now() - yieldedAt >= 5) {
        await setImmediate(undefined, { signal: joined })
        yieldedAt = performance.now()
      }
      joined.throwIfAborted()
    }
    try {
      db.exec('BEGIN')
      assertObserverPinState(db)
      const result = await operation(db, cooperate)
      await cooperate(true)
      return result
    } finally {
      db.close()
    }
  }
  async function prefix(
    db: DatabaseSync,
    sources: SourceRange[],
    cut: number,
    cooperate: Cooperate,
  ): Promise<IntegrityState> {
    let state: IntegrityState = { lastSeq: 0, legacyThroughSeq: 0, headDigest: null }
    while (state.lastSeq < cut) {
      const read = await page(
        db,
        sources,
        {
          fromSeq: state.lastSeq + 1,
          toSeq: cut,
          limit: 64,
          maxBytes: OBSERVER_PAGE_BYTES,
          maxEventBytes: OBSERVER_EVENT_BYTES,
        },
        cooperate,
      )
      state = await verify(read.rows, state, cooperate)
      await cooperate(true)
    }
    return state
  }
  return {
    async drain() {
      while (pending.size) await Promise.allSettled([...pending])
    },
    async list(cursor, limit, signal) {
      if (!positive(limit)) throw new RangeError('observer discovery requires a positive limit')
      return snapshot(signal, async (db) => {
        const items = db
          .prepare(`SELECT key,
          CASE WHEN typeof(lastSeq) = 'integer' AND lastSeq BETWEEN 0 AND 9007199254740991 THEN lastSeq END AS lastSeq
          FROM (SELECT session_key AS key,
            COALESCE((SELECT MAX(seq) FROM events WHERE session_key = sessions.session_key), boundary_seq, 0) AS lastSeq
            FROM sessions ${cursor === undefined ? '' : 'WHERE session_key > ?'} ORDER BY session_key LIMIT ?)`)
          .all(...(cursor === undefined ? [] : [cursor]), Math.min(limit, 64)) as {
          key: string
          lastSeq: number
        }[]
        if (items.some((item) => !Number.isSafeInteger(item.lastSeq)))
          integrityFailure('invalid discovery source head')
        const last = items.at(-1)
        return { items, ...(last && items.length === Math.min(limit, 64) ? { cursor: last.key } : {}) }
      })
    },
    async scanBounded(key, query, signal) {
      if (
        !positive(query.fromSeq) ||
        !positive(query.toSeq) ||
        query.toSeq < query.fromSeq ||
        !positive(query.limit) ||
        !positive(query.maxBytes) ||
        !positive(query.maxEventBytes)
      )
        throw new RangeError('observer scan requires an explicit bounded source cut')
      const bounded = {
        ...query,
        limit: Math.min(query.limit, 64),
        maxBytes: Math.min(query.maxBytes, OBSERVER_PAGE_BYTES),
        maxEventBytes: Math.min(query.maxEventBytes, OBSERVER_EVENT_BYTES),
      }
      return snapshot(signal, async (db, cooperate) => {
        const sources = observerSources(db, key, query.toSeq)
        const state = await prefix(db, sources, query.fromSeq - 1, cooperate)
        const read = await page(db, sources, bounded, cooperate)
        await verify(read.rows, state, cooperate)
        return { ...read, rows: read.rows.map(({ key: _key, ...row }) => row) }
      })
    },
    async integrityAt(key, seq, signal) {
      if (!positive(seq)) throw new RangeError('observer integrity requires a positive cut')
      return snapshot(signal, async (db, cooperate) => {
        const state = await prefix(db, observerSources(db, key, seq), seq, cooperate)
        if (!state.headDigest) integrityFailure('missing digest at source cut')
        return state.headDigest
      })
    },
    async ancestry(key, signal) {
      return snapshot(signal, async (db) =>
        observerSources(db, key)
          .filter((source) => source.key !== key)
          .map((source) => ({ key: source.key, throughSeq: source.throughSeq })),
      )
    },
  }
}
