import type { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { type ObserverCheckpointScope, observerVerification } from './storage-observer-checkpoints.js'
import { type Cooperate, OBSERVER_EVENT_BYTES, OBSERVER_PAGE_BYTES } from './storage-observer-encoding.js'
import { assertObserverPinState, type SourceRange } from './storage-observer-retention.js'
import { observerSources, page, type Query } from './storage-observer-scan.js'

const positive = (n: number) => Number.isSafeInteger(n) && n > 0
/** The admission's connection handoff: a read-only connection, and its return after the lease. */
export type ObserverConnections = {
  connect(): { db: DatabaseSync; generation: string | undefined }
  disconnect(connection: { db: DatabaseSync; generation: string | undefined }, clean: boolean): void
}
export async function openObserverSnapshot(
  connections: ObserverConnections,
  lifetime: AbortSignal,
  key: string,
  cut: number,
  signal: AbortSignal,
  onClose: (lease: { close(): Promise<void> }) => void,
  onUncertain: (db: DatabaseSync, failure: unknown) => void,
  checkpoints?: ObserverCheckpointScope,
) {
  if (!positive(cut)) throw new RangeError('observer snapshot requires a positive cut')
  const controller = new AbortController(),
    joined = AbortSignal.any([signal, lifetime, controller.signal])
  joined.throwIfAborted()
  const connection = connections.connect(),
    db = connection.db
  let active: Promise<unknown> | undefined,
    closed = false,
    disposed = false,
    cleanupFailure: unknown,
    closing: Promise<void> | undefined,
    nextRead: number | undefined,
    failed = false,
    yieldedAt = performance.now()
  let sources: SourceRange[]
  try {
    db.exec('BEGIN')
    assertObserverPinState(db)
    sources = observerSources(db, key, cut)
    checkpoints?.confirm()
  } catch (error) {
    try {
      connections.disconnect(connection, false)
    } catch (cleanup) {
      const failure = new AggregateError([error, cleanup], 'Observer snapshot construction failed')
      onUncertain(db, failure)
      throw failure
    }
    throw error
  }
  const cooperate: Cooperate = async (force = false) => {
    joined.throwIfAborted()
    if (force || performance.now() - yieldedAt >= 5) {
      await setImmediate(undefined, { signal: joined })
      yieldedAt = performance.now()
    }
    joined.throwIfAborted()
  }
  const dispose = () => {
    if (cleanupFailure) throw cleanupFailure
    if (!disposed) {
      try {
        // A transaction that ended cleanly hands its connection back for the next read.
        let clean = !failed
        try {
          db.exec('ROLLBACK')
        } catch {
          clean = false
        }
        connections.disconnect(connection, clean)
      } catch (error) {
        cleanupFailure = error
        onUncertain(db, error)
        throw error
      }
      disposed = true
      onClose(lease)
      joined.removeEventListener('abort', stop)
    }
  }
  const stop = () => {
    closed = true
    if (!active) {
      try {
        dispose()
      } catch {
        /* Original close retains the failure; an abort listener never throws. */
      }
    }
  }
  const run = <T>(operationSignal: AbortSignal, operation: () => Promise<T>): Promise<T> => {
    if (closed || joined.aborted || operationSignal.aborted || active)
      return Promise.reject(new Error('observer snapshot closed or busy'))
    const cancel = () => controller.abort(operationSignal.reason)
    operationSignal.addEventListener('abort', cancel, { once: true })
    const finish = () => {
      operationSignal.removeEventListener('abort', cancel)
      active = undefined
      if (closed) dispose()
    }
    const work = Promise.resolve()
      .then(operation)
      .then(
        (value) => {
          finish()
          return value
        },
        (error) => {
          closed = true
          failed = true
          try {
            finish()
          } catch (cleanup) {
            throw new AggregateError([error, cleanup], 'Observer snapshot operation failed')
          }
          throw error
        },
      )
    active = work
    return work
  }
  // One verification cursor per transaction, separate from the scan read cursor.
  const verification = observerVerification(db, key, sources, cooperate, checkpoints)
  const lease = {
    scan(query: Omit<Query, 'toSeq'>, signal: AbortSignal) {
      return run(signal, async () => {
        if (
          !positive(query.fromSeq) ||
          query.fromSeq > cut ||
          !positive(query.limit) ||
          !positive(query.maxBytes) ||
          !positive(query.maxEventBytes) ||
          (nextRead !== undefined && query.fromSeq !== nextRead)
        )
          throw Error('observer snapshot sequence mismatch')
        await verification.advance(query.fromSeq - 1)
        const read = await page(
          db,
          sources,
          {
            ...query,
            toSeq: cut,
            limit: Math.min(query.limit, 64),
            maxBytes: Math.min(query.maxBytes, OBSERVER_PAGE_BYTES),
            maxEventBytes: Math.min(query.maxEventBytes, OBSERVER_EVENT_BYTES),
          },
          cooperate,
        )
        await verification.returned(read.rows)
        nextRead = read.nextSeq
        await cooperate(true)
        return { ...read, rows: read.rows.map(({ key: _key, ...row }) => row) }
      })
    },
    integrityAt(seq: number, signal: AbortSignal) {
      return run(signal, async () => {
        if (!positive(seq) || seq < verification.state.lastSeq || seq > cut)
          throw Error('observer snapshot digest unavailable')
        const state = await verification.advance(seq)
        if (!state.headDigest) throw Error('observer integrity unavailable')
        await cooperate() // A resumed digest reads no page: still observe cancellation.
        return state.headDigest
      })
    },
    close(): Promise<void> {
      closed = true
      closing ??= Promise.resolve().then(async () => {
        await active?.catch(() => undefined)
        dispose()
      })
      controller.abort()
      return closing
    },
  }
  joined.addEventListener('abort', stop, { once: true })
  return lease
}
