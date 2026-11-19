import type { PersistenceObserverReadPort } from '@agnes/extension-api'
import { type ObserverReadCall, observerReadAdmission } from './storage-observer-admission.js'
import { observerPrivacyParents } from './storage-observer-ancestry.js'
import { observerCheckpoints, observerVerification } from './storage-observer-checkpoints.js'
import { integrityFailure, OBSERVER_EVENT_BYTES, OBSERVER_PAGE_BYTES } from './storage-observer-encoding.js'
import { observerSources, page } from './storage-observer-scan.js'
import { openObserverSnapshot } from './storage-observer-snapshot.js'
import { strictObserverReads } from './storage-observer-walk.js'

export { observerSources } from './storage-observer-scan.js'

const positive = (n: number) => Number.isSafeInteger(n) && n > 0
/** Read-only snapshots never share a transaction with the session writer, including across yields. */
export function observerRead(
  file: string,
  lifetime: AbortSignal,
): Omit<PersistenceObserverReadPort, 'pin' | 'release'> & { drain(): Promise<void> } {
  const pending = new Set<Promise<unknown>>()
  const leases = new Set<{ close(): Promise<void> }>()
  const admission = observerReadAdmission(file, lifetime)
  const snapshot: ObserverReadCall = (signal, operation, strict) => {
    const work = admission.run(signal, operation, strict)
    pending.add(work)
    void work.then(
      () => pending.delete(work),
      () => pending.delete(work),
    )
    return work
  }
  const strict = strictObserverReads(snapshot, lifetime, admission.unavailable)
  // Integrity argument: verified resume points never outlive this process or the original file.
  const checkpoints = observerCheckpoints(admission.generation)
  const checked = <T>(work: Promise<T>): Promise<T> =>
    work.catch((error: unknown) => {
      checkpoints.failed(error)
      throw error
    })
  async function openLease(key: string, cut: number, signal: AbortSignal) {
    signal.throwIfAborted()
    const release = admission.enter()
    const scope = checkpoints.begin()
    let original: Awaited<ReturnType<typeof openObserverSnapshot>>
    try {
      original = await openObserverSnapshot(
        admission,
        lifetime,
        key,
        cut,
        signal,
        () => {},
        (db, failure) => {
          admission.quarantine({ connection: db, failure })
        },
        scope,
      )
    } catch (error) {
      release()
      throw error
    }
    let closing: Promise<void> | undefined
    const lease = {
      scan: (...args: Parameters<typeof original.scan>) => checked(original.scan(...args)),
      integrityAt: (seq: number, signal: AbortSignal) => checked(original.integrityAt(seq, signal)),
      close() {
        if (!closing)
          closing = Promise.resolve()
            .then(() => original.close())
            .then(() => {
              signal.removeEventListener('abort', cancel)
              lifetime.removeEventListener('abort', cancel)
              leases.delete(lease)
              release()
            })
            .catch((error) => {
              admission.quarantine()
              throw error
            })
        return closing
      },
    }
    const cancel = () => {
      void lease.close().catch(() => undefined)
    }
    leases.add(lease)
    signal.addEventListener('abort', cancel, { once: true })
    lifetime.addEventListener('abort', cancel, { once: true })
    if (signal.aborted || lifetime.aborted) {
      await lease.close()
      signal.throwIfAborted()
      lifetime.throwIfAborted()
    }
    return lease
  }
  return {
    ...strict.methods,
    snapshot: openLease,
    async drain() {
      const results = await Promise.allSettled([strict.close(), ...[...leases].map((lease) => lease.close())])
      while (pending.size) await Promise.allSettled([...pending])
      try {
        admission.close()
      } catch (error) {
        results.push({ status: 'rejected', reason: error })
      }
      const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason)
      const uncertain = admission.uncertainty()
      if (uncertain) errors.push(uncertain.failure ?? Error('Observer source original drain unavailable'))
      if (errors.length) throw new AggregateError(errors, 'Observer source drain failed')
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
      const scope = checkpoints.begin()
      return checked(
        snapshot(signal, async (db, cooperate) => {
          scope.confirm()
          const sources = observerSources(db, key, query.toSeq)
          const verification = observerVerification(db, key, sources, cooperate, scope)
          await verification.advance(query.fromSeq - 1)
          const read = await page(db, sources, bounded, cooperate)
          await verification.returned(read.rows)
          return { ...read, rows: read.rows.map(({ key: _key, ...row }) => row) }
        }),
      )
    },
    async integrityAt(key, seq, signal) {
      if (!positive(seq)) throw new RangeError('observer integrity requires a positive cut')
      const scope = checkpoints.begin()
      return checked(
        snapshot(signal, async (db, cooperate) => {
          scope.confirm()
          const sources = observerSources(db, key, seq)
          const state = await observerVerification(db, key, sources, cooperate, scope).advance(seq)
          if (!state.headDigest) integrityFailure('missing digest at source cut')
          return state.headDigest
        }),
      )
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
