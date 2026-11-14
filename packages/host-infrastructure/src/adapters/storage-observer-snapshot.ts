import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import type { IntegrityState } from '@agnes/core-ledger/log/integrity'
import { type Cooperate, OBSERVER_EVENT_BYTES, OBSERVER_PAGE_BYTES } from './storage-observer-encoding.js'
import { assertObserverPinState, type SourceRange } from './storage-observer-retention.js'
import { observerSources, page, type Query, verify } from './storage-observer-scan.js'

const positive = (n: number) => Number.isSafeInteger(n) && n > 0
export async function openObserverSnapshot(
  file: string,
  lifetime: AbortSignal,
  key: string,
  cut: number,
  signal: AbortSignal,
  onClose: (lease: { close(): Promise<void> }) => void,
  onUncertain: (db: DatabaseSync, failure: unknown) => void,
) {
  if (!positive(cut)) throw new RangeError('observer snapshot requires a positive cut')
  const controller = new AbortController(),
    joined = AbortSignal.any([signal, lifetime, controller.signal])
  joined.throwIfAborted()
  const db = new DatabaseSync(file, { readOnly: true })
  let state: IntegrityState = { lastSeq: 0, legacyThroughSeq: 0, headDigest: null }
  let active: Promise<unknown> | undefined,
    closed = false,
    disposed = false,
    cleanupFailure: unknown,
    closing: Promise<void> | undefined,
    nextRead: number | undefined,
    yieldedAt = performance.now()
  let sources: SourceRange[]
  try {
    db.exec('BEGIN')
    assertObserverPinState(db)
    sources = observerSources(db, key, cut)
  } catch (error) {
    try {
      db.close()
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
        db.close()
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
  const advance = async (seq: number) => {
    while (state.lastSeq < seq) {
      const read = await page(
        db,
        sources,
        {
          fromSeq: state.lastSeq + 1,
          toSeq: seq,
          limit: 64,
          maxBytes: OBSERVER_PAGE_BYTES,
          maxEventBytes: OBSERVER_EVENT_BYTES,
        },
        cooperate,
      )
      state = await verify(read.rows, state, cooperate)
      await cooperate(true)
    }
  }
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
        await advance(query.fromSeq - 1)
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
        state = await verify(
          read.rows.filter((row) => row.seq > state.lastSeq),
          state,
          cooperate,
        )
        nextRead = read.nextSeq
        await cooperate(true)
        return { ...read, rows: read.rows.map(({ key: _key, ...row }) => row) }
      })
    },
    integrityAt(seq: number, signal: AbortSignal) {
      return run(signal, async () => {
        if (!positive(seq) || seq < state.lastSeq || seq > cut)
          throw Error('observer snapshot digest unavailable')
        await advance(seq)
        if (!state.headDigest) throw Error('observer integrity unavailable')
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
