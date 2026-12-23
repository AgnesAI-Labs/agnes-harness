import { isDeepStrictEqual } from 'node:util'
import { CoreError, type Event, type Seq } from '@agnes/core-common/types'
import type { SessionLogImpl } from '@agnes/core-ledger/log/session-log'
import { SCAN_PAGE_MAX } from '@agnes/core-ledger/log/storage'
import { turnsForNodes } from '@agnes/core-ledger/project/turns'
import {
  boundedTimelinePage,
  type CoreUIHistoryPage,
  type CoreUITimeline,
  type SlotFillRunner,
  turnCharge,
  type UIOptions,
} from '@agnes/core-ledger/project/ui'
import { rpcError, UI_HISTORY_DEFAULT_LIMIT, UI_PROJECTION_DEFAULT_MAX_BYTES } from '@agnes/protocol'
import { type probeWebChildren, webTurns } from './history.js'

const MAX_ROWS = 10_000
const MAX_BYTES = 8 * 1024 * 1024
const BATCH_ROWS = 128
const BATCH_BYTES = 512 * 1024
const IDLE_MS = 10_000

/** The server binds this opaque reader to the connection, principal, session and Owner grant. */
export type HistoryReadAccess = { reader: string; signal?: AbortSignal }
export type HistoryPageOptions = Omit<UIOptions, 'sessionKey' | 'upto' | 'lane'> & {
  limit?: number
  maxBytes?: number
}

export function historyPageBounds(cut: Seq, beforeIndex: number, head: Seq, opts: HistoryPageOptions) {
  const limit = opts.limit ?? UI_HISTORY_DEFAULT_LIMIT
  const maxBytes = opts.maxBytes ?? UI_PROJECTION_DEFAULT_MAX_BYTES
  if (
    !Number.isSafeInteger(cut) ||
    cut < 0 ||
    cut > head ||
    !Number.isSafeInteger(beforeIndex) ||
    beforeIndex < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1
  )
    return undefined
  return { limit, maxBytes }
}

type Snapshot = readonly string[]
type CutEntry = { cut: Seq; reader: string; stamp: symbol; batches: Snapshot }

export async function scanHistoryCut(log: SessionLogImpl, cut: Seq, check?: () => void): Promise<Event[]> {
  const events: Event[] = []
  let fromSeq = 1
  while (fromSeq <= cut) {
    check?.()
    const page = await log.scan({ fromSeq, toSeq: cut, limit: SCAN_PAGE_MAX })
    check?.()
    if (page.length === 0)
      throw new CoreError('E_STORAGE_FAULT', 'UI projection scan ended before its captured cut', {
        fromSeq,
        cut,
      })
    for (const event of page) {
      if (event.seq !== fromSeq)
        throw new CoreError('E_STORAGE_FAULT', 'UI projection scan returned a non-contiguous ledger', {
          expectedSeq: fromSeq,
          actualSeq: event.seq,
          cut,
        })
      events.push(event)
      fromSeq += 1
    }
  }
  return events
}

// Bound the input to each JSON stringify and admit only values that round-trip losslessly.
// The ledger's SQLite rows already contain plain JSON. Other representations stay on the scan path.
function remainingBatchBytes(value: unknown, remaining: number, depth = 0): number {
  if (remaining < 0 || depth === 64) return -1
  if (typeof value === 'string') return remaining - 2 * value.length - 8
  if (value === null || typeof value === 'boolean') return remaining - 12
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? remaining - 24 : -1
  if (typeof value !== 'object') return -1
  const array = Array.isArray(value)
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) return -1
  if ('toJSON' in value) return -1
  if (array && value.length > remaining / 8) return -1
  remaining -= 16
  let index = 0
  for (const key in value) {
    const property = Object.getOwnPropertyDescriptor(value, key)
    if (!property) continue
    if (!('value' in property)) return -1
    if (array && key !== String(index++)) return -1
    remaining = remainingBatchBytes(property.value, remaining - 2 * key.length - 8, depth + 1)
    if (remaining < 0) return -1
  }
  return array && index !== value.length ? -1 : remaining
}

function snapshot(events: Event[], cut: Seq): Snapshot | undefined {
  if (events.length !== cut) return
  const batches: string[] = []
  let bytes = 0
  let start = 0
  let estimated = 0
  const capture = (end: number) => {
    const batch = JSON.stringify(events.slice(start, end))
    // Charge the larger of the UTF-8 representation and the string's UTF-16 upper bound.
    bytes += Math.max(2 * batch.length, Buffer.byteLength(batch))
    if (bytes > MAX_BYTES) return false
    batches.push(batch)
    start = end
    estimated = 0
    return true
  }
  try {
    for (const [index, event] of events.entries()) {
      const remaining = remainingBatchBytes(event, BATCH_BYTES)
      if (remaining < 0) return
      const size = BATCH_BYTES - remaining
      if (index - start === BATCH_ROWS || estimated + size > BATCH_BYTES) {
        if (!capture(index)) return
      }
      estimated += size
    }
    if (capture(events.length)) return batches
  } catch {
    return
  }
}

const decodeBatch = (batch: string): Event[] => JSON.parse(batch) as Event[]

function restore(batches: Snapshot): Event[] {
  const events: Event[] = []
  for (const batch of batches) events.push(...decodeBatch(batch))
  return events
}

function matchesSnapshot(events: Event[], batches: Snapshot): boolean {
  let start = 0
  for (const batch of batches) {
    const decoded = decodeBatch(batch)
    const end = start + decoded.length
    if (!isDeepStrictEqual(events.slice(start, end), decoded)) return false
    start = end
  }
  return start === events.length
}

/** Keeps only a complete parent prefix in private, immutable batches for later reads. */
export class HistoryCutCache {
  #entry: CutEntry | undefined
  #expiry: ReturnType<typeof setTimeout> | undefined
  #authorization = 0

  clear(): void {
    this.#entry = undefined
    clearTimeout(this.#expiry)
    this.#expiry = undefined
  }

  authorizationChanged(): void {
    this.#authorization++
    this.clear()
  }

  readGuard(guard: () => void, signal?: AbortSignal): () => void {
    const authorization = this.#authorization
    return () => {
      guard()
      signal?.throwIfAborted()
      if (authorization !== this.#authorization)
        throw rpcError('CAPABILITY_DENIED', { reason: 'history read authorization changed' })
    }
  }

  async read<T>(
    log: SessionLogImpl,
    cut: Seq,
    reader: string,
    check: () => void,
    project: (events: Event[], beforeFill: () => void) => Promise<T>,
  ): Promise<T> {
    const eligible = () =>
      reader.length > 0 &&
      !log.parent &&
      cut > 0 &&
      cut < log.lastSeq &&
      cut <= MAX_ROWS &&
      log.historyVerified
    const sample = async () => {
      let stamp: symbol | undefined
      if (eligible()) {
        try {
          stamp = await log.storage.historyReadStamp?.(log.key)
        } catch {
          // The normal scan owns storage error reporting.
        }
      }
      check()
      return eligible() && typeof stamp === 'symbol' ? stamp : undefined
    }
    const scan = () => scanHistoryCut(log, cut, check)
    let filled = false
    const render = async (events: Event[]) => {
      check()
      const result = await project(events, () => {
        check()
        filled = true
      })
      check()
      return result
    }

    check()
    try {
      if (this.#entry && (this.#entry.cut !== cut || this.#entry.reader !== reader)) this.clear()
      const stamp = await sample()
      if (!stamp) {
        this.clear()
        return await render(await scan())
      }

      const hit = this.#entry?.stamp === stamp ? this.#entry : undefined
      if (!hit) this.clear()
      let events: Event[] | undefined
      let batches = hit?.batches
      if (!batches) {
        events = await scan()
        batches = snapshot(events, cut)
        if (!batches) return await render(events)
      }
      if ((await sample()) !== stamp) {
        this.clear()
        return await render(await scan())
      }

      // A miss already owns the scanned rows. Its encoded copy is isolated before any fill runs.
      const result = await render(events ?? restore(batches))
      const after = await sample()
      if (after !== stamp) {
        this.clear()
        const fresh = await scan()
        if (!filled) return await render(fresh)
        // An append or rollback may invalidate a stamp without changing the requested prefix.
        // If it did change, refuse the page rather than run already-invoked fill callbacks again.
        if (!after || !matchesSnapshot(fresh, batches) || (await sample()) !== after)
          throw new CoreError('E_STORAGE_FAULT', 'history changed while filling the UI page')
        return result
      }

      check()
      this.clear()
      this.#entry = { cut, reader, stamp, batches }
      this.#expiry = setTimeout(() => this.clear(), IDLE_MS)
      this.#expiry.unref()
      return result
    } catch (error) {
      this.clear()
      check()
      throw error
    }
  }
}

/** Check cancellation and authority at the boundary to each dynamic callback. */
export function withHistoryFillChecks<T extends Omit<UIOptions, 'sessionKey'>>(
  opts: T,
  check: () => void,
): T {
  const wrap =
    (fill: SlotFillRunner): SlotFillRunner =>
    (surface, trigger) => {
      check()
      return fill(surface, trigger)
    }
  return {
    ...opts,
    ...(opts.fills ? { fills: wrap(opts.fills) } : {}),
    ...(opts.inlineFills ? { inlineFills: wrap(opts.inlineFills) } : {}),
    ...(opts.liveFills ? { liveFills: wrap(opts.liveFills) } : {}),
  }
}

export async function historicalPage(
  full: CoreUITimeline,
  cut: Seq,
  beforeIndex: number,
  limit: number,
  maxBytes: number,
  probe?: () => ReturnType<typeof probeWebChildren>,
): Promise<CoreUIHistoryPage> {
  if (beforeIndex > full.nodes.length)
    throw new CoreError('E_ENVELOPE', 'UI history cursor is outside the captured timeline')
  const embed = probe && webTurns(await probe())
  const page = boundedTimelinePage(
    full.nodes,
    beforeIndex,
    limit,
    maxBytes,
    embed && turnCharge(full.turns, embed.bytes),
  )
  const turns = turnsForNodes(full.turns, page.nodes, false)
  return {
    sessionId: full.sessionId,
    cut,
    ...page,
    turns: embed ? turns.map(embed.take) : turns,
  }
}
