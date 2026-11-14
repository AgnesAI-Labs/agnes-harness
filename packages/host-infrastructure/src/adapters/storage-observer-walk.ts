import type { DatabaseSync } from 'node:sqlite'
import type { IntegrityState } from '@agnes/core-ledger/log/integrity'
import type {
  PersistenceObserverAnchoredRange,
  PersistenceObserverReadPort,
  PersistenceObserverVerifiedWalk,
} from '@agnes/extension-api'
import type { ObserverReadCall, ObserverSourceIdentity } from './storage-observer-admission.js'
import {
  type Cooperate,
  integrityFailure,
  OBSERVER_EVENT_BYTES,
  OBSERVER_PAGE_BYTES,
} from './storage-observer-encoding.js'
import type { SourceRange } from './storage-observer-retention.js'
import { page, rowIntegrity, strictObserverSources, verify } from './storage-observer-scan.js'

type Metadata = {
  identity: ObserverSourceIdentity
  sources: SourceRange[]
  ancestry: { key: string; boundary: number | null }[]
  endpoint: string
  state: IntegrityState
  seeded: boolean
}
type Selection = { key: string; fromSeq: number; toSeq: number; endDigest?: string }
function rangeSelection(key: string, input: unknown): Selection {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
  )
    throw RangeError('invalid strict range input')
  const properties = Object.getOwnPropertyDescriptors(input)
  const fields = ['fromSeq', 'toSeq', 'endDigest']
  if (
    Reflect.ownKeys(input).length !== 3 ||
    fields.some((field) => {
      const descriptor = properties[field]
      return !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')
    })
  )
    throw RangeError('invalid strict range input')
  const endDigest: unknown = properties.endDigest?.value
  if (typeof endDigest !== 'string' || !/^[0-9a-f]{64}$/.test(endDigest))
    throw RangeError('invalid strict range input')
  return { key, fromSeq: properties.fromSeq?.value, toSeq: properties.toSeq?.value, endDigest }
}
const positive = (n: number) => Number.isSafeInteger(n) && n > 0
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function bounded<T>(value: T, selection: Selection): T {
  if (Buffer.byteLength(JSON.stringify({ selection, metadata: value })) > 32 * 1024)
    integrityFailure('strict metadata limit')
  return value
}
function digestAt(db: DatabaseSync, sources: SourceRange[], seq: number): string {
  const source = sources.find((s) => s.fromSeq <= seq && seq <= s.throughSeq)
  if (!source) integrityFailure('strict source cut unavailable')
  return rowIntegrity(db, source.key, seq).digest
}
function current(db: DatabaseSync, selection: Selection, metadata: Metadata) {
  const { sources, ancestry } = strictObserverSources(db, selection.key, selection.toSeq)
  if (
    !same(sources, metadata.sources) ||
    !same(ancestry, metadata.ancestry) ||
    digestAt(db, sources, selection.toSeq) !== metadata.endpoint
  )
    integrityFailure('strict source binding changed')
  if (
    metadata.seeded &&
    metadata.state.lastSeq >= selection.fromSeq &&
    digestAt(db, sources, metadata.state.lastSeq) !== metadata.state.headDigest
  )
    integrityFailure('strict source frontier changed')
}
async function advance(db: DatabaseSync, cooperate: Cooperate, selection: Selection, metadata: Metadata) {
  current(db, selection, metadata)
  const next = metadata.state.lastSeq + 1
  if (next > selection.toSeq) {
    const digest = metadata.state.headDigest
    if (!digest || digest !== (selection.endDigest ?? metadata.endpoint))
      integrityFailure('strict source endpoint mismatch')
    return {
      metadata,
      result: { state: 'verifiedEnd' as const, fromSeq: selection.fromSeq, toSeq: selection.toSeq, digest },
    }
  }
  const read = await page(
    db,
    metadata.sources,
    {
      fromSeq: next,
      toSeq: selection.toSeq,
      limit: 64,
      maxBytes: OBSERVER_PAGE_BYTES,
      maxEventBytes: OBSERVER_EVENT_BYTES,
    },
    cooperate,
  )
  if (!read.rows.length || read.nextSeq !== next + read.rows.length)
    integrityFailure('strict source nonprogress')
  let state = { ...metadata.state }
  if (!metadata.seeded) {
    const first = read.rows[0]?.integrity
    if (!first) integrityFailure('strict source integrity unavailable')
    if (selection.fromSeq === 1 && first.mode !== 'anchor')
      integrityFailure('strict source anchor unavailable')
    state = {
      ...state,
      headDigest: first.mode === 'chain' ? first.previousDigest : null,
      legacyThroughSeq: first.mode === 'anchor' ? selection.fromSeq - 1 : 0,
    }
  }
  state = await verify(read.rows, state, cooperate)
  if (!state.headDigest) integrityFailure('strict source digest unavailable')
  const rows = read.rows.map(({ key, ...row }) => ({ ...row, sessionKey: key }))
  const result = { rows, nextSeq: read.nextSeq, sourceBytes: read.sourceBytes }
  return {
    metadata: bounded({ ...metadata, state, seeded: true }, selection),
    result:
      selection.endDigest === undefined
        ? { ...result, state: 'verifiedPrefix' as const, digest: state.headDigest }
        : { ...result, state: 'unverifiedPage' as const },
  }
}

/** Metadata-only original handles; selected createSqliteStorage owns their append-only source. */
export function strictObserverReads(
  call: ObserverReadCall,
  lifetime: AbortSignal,
  unavailable: () => boolean,
) {
  const handles = new Set<{ close(): Promise<void> }>()
  async function open(selection: Selection, caller: AbortSignal) {
    selection = { ...selection }
    if (
      typeof selection.key !== 'string' ||
      !selection.key ||
      Buffer.byteLength(selection.key) > 256 ||
      !positive(selection.fromSeq) ||
      !positive(selection.toSeq) ||
      selection.fromSeq > selection.toSeq ||
      (selection.endDigest !== undefined && !/^[0-9a-f]{64}$/.test(selection.endDigest))
    )
      throw RangeError('invalid strict source selection')
    caller.throwIfAborted()
    lifetime.throwIfAborted()
    if (handles.size >= 2) throw Error('strict source metadata limit')
    const controller = new AbortController(),
      signal = AbortSignal.any([caller, lifetime, controller.signal])
    let metadata: Metadata | undefined, active: Promise<unknown> | undefined
    let closed = false,
      ended = false,
      closing: Promise<void> | undefined
    const close = (): Promise<void> => {
      if (!closing) {
        closed = true
        closing = Promise.resolve().then(async () => {
          await active?.catch(() => undefined)
          if (unavailable()) integrityFailure('source original drain unavailable')
          handles.delete(handle)
          signal.removeEventListener('abort', cancel)
          metadata = undefined
        })
        controller.abort()
      }
      return closing
    }
    const cancel = () => {
      void close().catch(() => undefined)
    }
    const handle = {
      next(caller: AbortSignal) {
        if (closed || ended || active) return Promise.reject(Error('strict source closed or busy'))
        const joined = AbortSignal.any([signal, caller])
        const cancelNext = () => {
          void close().catch(() => undefined)
        }
        joined.addEventListener('abort', cancelNext, { once: true })
        const work = Promise.resolve()
          .then(async () => {
            joined.throwIfAborted()
            const original = metadata
            if (!original) throw Error('strict source closed')
            const result = await call(
              joined,
              (db, cooperate) => advance(db, cooperate, selection, original),
              { identity: original.identity },
            )
            joined.throwIfAborted()
            metadata = result.metadata
            ended = result.result.state === 'verifiedEnd'
            return result.result
          })
          .catch((error) => {
            closed = true
            throw error
          })
          .finally(() => {
            joined.removeEventListener('abort', cancelNext)
            active = undefined
          })
        active = work
        return work
      },
      close,
    }
    handles.add(handle)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const work = call(
        signal,
        async (db, _cooperate, identity) => {
          if (!identity) integrityFailure('strict source binding unavailable')
          const binding = strictObserverSources(db, selection.key, selection.toSeq)
          return bounded(
            {
              identity,
              ...binding,
              endpoint: digestAt(db, binding.sources, selection.toSeq),
              state: { lastSeq: selection.fromSeq - 1, legacyThroughSeq: 0, headDigest: null },
              seeded: selection.endDigest === undefined,
            },
            selection,
          )
        },
        {},
      )
      active = work
      metadata = await work
      active = undefined
      signal.throwIfAborted()
      return handle
    } catch (error) {
      active = undefined
      try {
        await close()
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'Strict source open failed')
      }
      throw error
    }
  }
  const methods: Pick<PersistenceObserverReadPort, 'openVerifiedWalk' | 'openAnchoredRange'> = {
    openVerifiedWalk: (key, toSeq, signal) =>
      open({ key, fromSeq: 1, toSeq }, signal) as Promise<PersistenceObserverVerifiedWalk>,
    openAnchoredRange: async (key, input, signal) => {
      return open(rangeSelection(key, input), signal) as Promise<PersistenceObserverAnchoredRange>
    },
  }
  return {
    methods,
    close: async () => {
      const results = await Promise.allSettled([...handles].map((handle) => handle.close()))
      const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
      if (errors.length) throw new AggregateError(errors, 'Strict source handles failed to drain')
    },
  }
}
