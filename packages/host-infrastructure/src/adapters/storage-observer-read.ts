import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import type { IntegrityState } from '@agnes/core-ledger/log/integrity'
import type { PersistenceObserverReadPort } from '@agnes/extension-api'
import { observerPrivacyParents } from './storage-observer-ancestry.js'
import {
  type Cooperate,
  integrityFailure,
  OBSERVER_EVENT_BYTES,
  OBSERVER_PAGE_BYTES,
} from './storage-observer-encoding.js'
import { assertObserverPinState, type SourceRange } from './storage-observer-retention.js'
import { observerSources, page, verify } from './storage-observer-scan.js'
import { openObserverSnapshot } from './storage-observer-snapshot.js'

export { observerSources } from './storage-observer-scan.js'

const positive = (n: number) => Number.isSafeInteger(n) && n > 0
/** Read-only snapshots never share a transaction with the session writer, including across yields. */
export function observerRead(
  file: string,
  lifetime: AbortSignal,
): Omit<PersistenceObserverReadPort, 'pin' | 'release'> & { drain(): Promise<void> } {
  const pending = new Set<Promise<unknown>>()
  const leases = new Set<{ close(): Promise<void> }>()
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
  async function openLease(key: string, cut: number, signal: AbortSignal) {
    const lease = await openObserverSnapshot(file, lifetime, key, cut, signal, (lease) =>
      leases.delete(lease),
    )
    if (signal.aborted || lifetime.aborted) {
      await lease.close()
      signal.throwIfAborted()
      lifetime.throwIfAborted()
    }
    leases.add(lease)
    return lease
  }
  return {
    snapshot: openLease,
    async drain() {
      await Promise.all([...leases].map((lease) => lease.close()))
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
    async privacyParents(key, signal) {
      return snapshot(signal, async (db) => observerPrivacyParents(db, key))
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
