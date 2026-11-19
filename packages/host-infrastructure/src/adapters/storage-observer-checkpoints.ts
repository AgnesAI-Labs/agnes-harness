import type { DatabaseSync } from 'node:sqlite'
import { CoreError } from '@agnes/core'
import type { IntegrityState } from '@agnes/core-ledger/log/integrity'
import {
  type Cooperate,
  integrityFailure,
  OBSERVER_EVENT_BYTES,
  OBSERVER_PAGE_BYTES,
} from './storage-observer-encoding.js'
import type { SourceRange } from './storage-observer-retention.js'
import { page, rowIntegrity, type SourceRow, verify } from './storage-observer-scan.js'

type RowIntegrity = SourceRow['integrity']
/** A chain state and the stored integrity of its last row. */
type Chain = { state: IntegrityState; head?: RowIntegrity }
type Point = { state: IntegrityState; head: RowIntegrity; binding: string }
export type ObserverCheckpointScope = {
  /** Called once the transaction's read snapshot exists: the file must still be the same one. */
  confirm(): void
  resume(db: DatabaseSync, key: string, sources: readonly SourceRange[], limit: number): Chain | undefined
  record(key: string, sources: readonly SourceRange[], chain: Chain): void
}

const KEYS = 256
const POINTS = 16
const EMPTY: IntegrityState = { lastSeq: 0, legacyThroughSeq: 0, headDigest: null }
const binding = (sources: readonly SourceRange[], seq: number) =>
  JSON.stringify(
    sources.filter((s) => s.fromSeq <= seq).map((s) => [s.key, s.fromSeq, Math.min(s.throughSeq, seq)]),
  )
/**
 * Keeps the highest and the newest point (the next read of a sequential walk resumes there) and
 * otherwise drops the one whose removal leaves the smallest gap, so older resume points thin out
 * instead of disappearing behind a long walk.
 */
function thin(points: Point[], newest: number): Point[] {
  while (points.length > POINTS) {
    let drop = 0
    let gap = Number.POSITIVE_INFINITY
    for (let i = 0; i < points.length - 1; i++) {
      const at = points[i]?.state.lastSeq
      if (at === newest) continue
      const span = (points[i + 1]?.state.lastSeq ?? 0) - (points[i - 1]?.state.lastSeq ?? 0)
      if (span < gap) {
        gap = span
        drop = i
      }
    }
    points.splice(drop, 1)
  }
  return points
}
const integrityError = (error: unknown): boolean =>
  (error instanceof CoreError && error.code === 'E_LEDGER_INTEGRITY') ||
  (error instanceof AggregateError && error.errors.some(integrityError))

/**
 * Process-local verified resume points of one source file. A point is recorded only after this
 * reader hashed every row up to it, from seq 1 or from an older point. A later transaction resumes
 * from one only while the file is the same generation, the ancestry up to it is unchanged and its
 * row still stores the same integrity; otherwise verification starts at seq 1. Nothing is persisted:
 * a restart or a replaced file always verifies from seq 1. Any integrity failure drops every point.
 */
export function observerCheckpoints(generation: () => string | undefined) {
  const keys = new Map<string, { generation: string; points: Point[] }>()
  return {
    failed(error: unknown) {
      if (integrityError(error)) keys.clear()
    },
    /** Called before the transaction's connection is opened. */
    begin(): ObserverCheckpointScope {
      const before = generation()
      let trusted: string | undefined
      return {
        confirm() {
          trusted = before !== undefined && generation() === before ? before : undefined
        },
        resume(db, key, sources, limit) {
          const entry = trusted === undefined ? undefined : keys.get(key)
          const point =
            entry?.generation === trusted
              ? entry?.points.findLast((p) => p.state.lastSeq <= limit)
              : undefined
          if (!point) return undefined
          const seq = point.state.lastSeq
          const source = sources.find((s) => s.fromSeq <= seq && seq <= s.throughSeq)
          let stored: RowIntegrity | undefined
          try {
            stored = source && rowIntegrity(db, source.key, seq)
          } catch {
            stored = undefined // Full verification reports the actual failure.
          }
          if (
            !stored ||
            binding(sources, seq) !== point.binding ||
            stored.mode !== point.head.mode ||
            stored.previousDigest !== point.head.previousDigest ||
            stored.digest !== point.head.digest
          ) {
            keys.delete(key)
            return undefined
          }
          return { state: { ...point.state }, head: point.head }
        },
        record(key, sources, chain) {
          const seq = chain.state.lastSeq
          if (trusted === undefined || !chain.head || !chain.state.headDigest || seq < 1) return
          const entry = keys.get(key)
          keys.delete(key)
          const points =
            entry?.generation === trusted ? entry.points.filter((p) => p.state.lastSeq !== seq) : []
          points.push({ state: { ...chain.state }, head: chain.head, binding: binding(sources, seq) })
          points.sort((a, b) => a.state.lastSeq - b.state.lastSeq)
          keys.set(key, { generation: trusted, points: thin(points, seq) })
          if (keys.size > KEYS) keys.delete(keys.keys().next().value as string)
        },
      }
    },
  }
}

/**
 * Verification inside one read transaction. `advance` moves the verified cut; only its first call
 * may resume, from a point at or below the requested cut. `returned` hashes, in this transaction,
 * every row a scan returns: rows past the cut extend it, and rows at or below a resumed point are
 * hashed on a separate replay chain, which must reach that point with the same digest.
 */
export function observerVerification(
  db: DatabaseSync,
  key: string,
  sources: readonly SourceRange[],
  cooperate: Cooperate,
  scope?: ObserverCheckpointScope,
) {
  let main: Chain = { state: EMPTY }
  let resumed: Chain | undefined
  let started = false
  let hashedFrom = 1
  let replay: (Chain & { base: number }) | undefined
  const start = (limit: number): Chain =>
    (limit > 0 ? scope?.resume(db, key, sources, limit) : undefined) ?? { state: EMPTY }
  const extend = async (chain: Chain, rows: readonly SourceRow[]): Promise<Chain> => {
    const last = rows.at(-1)
    if (!last) return chain
    const next = { state: await verify(rows, chain.state, cooperate), head: last.integrity }
    scope?.record(key, sources, next)
    return next
  }
  const walk = async (chain: Chain, seq: number): Promise<Chain> => {
    while (chain.state.lastSeq < seq) {
      const query = {
        fromSeq: chain.state.lastSeq + 1,
        toSeq: seq,
        limit: 64,
        maxBytes: OBSERVER_PAGE_BYTES,
        maxEventBytes: OBSERVER_EVENT_BYTES,
      }
      chain = await extend(chain, (await page(db, sources, query, cooperate)).rows)
      await cooperate(true)
    }
    return chain
  }
  return {
    get state(): IntegrityState {
      return main.state
    },
    async advance(seq: number): Promise<IntegrityState> {
      if (!started) {
        started = true
        main = start(seq)
        if (main.state.lastSeq) resumed = main
        hashedFrom = main.state.lastSeq + 1
      }
      main = await walk(main, seq)
      return main.state
    },
    async returned(rows: readonly SourceRow[]): Promise<void> {
      const below = rows.filter((row) => row.seq < hashedFrom)
      const first = below[0]
      if (first) {
        if (replay?.state.lastSeq !== first.seq - 1) {
          const origin = start(first.seq - 1)
          replay = { ...(await walk(origin, first.seq - 1)), base: origin.state.lastSeq }
        }
        replay = { ...(await extend(replay, below)), base: replay.base }
        if (replay.state.lastSeq === hashedFrom - 1) {
          if (
            replay.state.headDigest !== resumed?.state.headDigest ||
            replay.state.legacyThroughSeq !== resumed?.state.legacyThroughSeq
          )
            integrityFailure('source frontier changed')
          hashedFrom = replay.base + 1
          replay = undefined
        }
      }
      main = await extend(
        main,
        rows.filter((row) => row.seq > main.state.lastSeq),
      )
    },
  }
}
