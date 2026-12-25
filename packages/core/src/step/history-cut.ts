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
  type UIProjectionCell,
} from '@agnes/core-ledger/project/ui'
import { fillInlinePage } from '@agnes/core-ledger/project/ui-inline-slots'
import { rpcError, UI_HISTORY_DEFAULT_LIMIT, UI_PROJECTION_DEFAULT_MAX_BYTES } from '@agnes/protocol'
import { type probeWebChildren, webTurns } from './history.js'

const MAX_ROWS = 10_000
const MAX_BYTES = 8 * 1024 * 1024
const BATCH_ROWS = 128
const BATCH_BYTES = 512 * 1024
const IDLE_MS = 10_000

/** The server binds a cache reader to its Owner grant and can admit cancellation independently. */
export type HistoryReadAccess =
  | { reader: string; signal?: AbortSignal }
  | { reader?: string; signal: AbortSignal }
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
type CutEntry = { cut: Seq; reader: string; stamp: symbol; invalidated: boolean; batches?: Snapshot }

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
      // Preserve session and ledger refusals when a projection is also cancelled.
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
    opts: HistoryPageOptions,
    signal?: AbortSignal,
  ): Promise<T> {
    const eligible = () =>
      reader.length > 0 &&
      !log.parent &&
      cut > 0 &&
      cut < log.lastSeq &&
      cut <= MAX_ROWS &&
      log.historyVerified
    const sample = async () => {
      check()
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

    let next: CutEntry | undefined
    const readPage = async () => {
      const stamp = await sample()
      if (!stamp) return render(await scan())

      const entry = this.#entry
      const sameCut = entry?.cut === cut && entry.reader === reader ? entry : undefined
      const invalidated = !!sameCut && sameCut.stamp !== stamp
      let batches = invalidated ? undefined : sameCut?.batches
      const events = batches ? restore(batches) : await scan()
      if ((await sample()) !== stamp) return render(await scan())
      // After consecutive invalidations keep just the marker until writes settle. Dynamic
      // fills still need an isolated prefix for the post-fill check without replaying them.
      const moving = invalidated && sameCut?.invalidated
      if (!batches && (!moving || opts.fills || opts.inlineFills || opts.liveFills)) {
        batches = snapshot(events, cut)
        if (!batches) return render(events)
      }

      const result = await render(events)
      const after = await sample()
      if (after === stamp) {
        next = { cut, reader, stamp, invalidated, ...(batches ? { batches } : {}) }
        return result
      }
      const fresh = await scan()
      if (!filled) return render(fresh)
      // An append or rollback may invalidate a stamp without changing the requested prefix.
      // If it did change, refuse the page rather than run already-invoked fill callbacks again.
      if (!after || !batches || !matchesSnapshot(fresh, batches) || (await sample()) !== after)
        throw new CoreError('E_STORAGE_FAULT', 'history changed while filling the UI page')
      return result
    }

    check()
    try {
      const result = await readPage()
      check()
      this.clear()
      if (next) {
        this.#entry = next
        this.#expiry = setTimeout(() => this.clear(), IDLE_MS)
        this.#expiry.unref()
      }
      return result
    } catch (error) {
      // Cancellation leaves the previously admitted cut and its original expiry in place.
      if (!signal?.aborted) this.clear()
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

export async function historyHeadPage(
  ui: UIProjectionCell,
  cut: Seq,
  beforeIndex: number,
  { limit, maxBytes }: { limit: number; maxBytes: number },
  opts: HistoryPageOptions,
  children?: Awaited<ReturnType<typeof probeWebChildren>>,
  check?: () => void,
): Promise<CoreUIHistoryPage> {
  const embed = children && webTurns(children)
  const page = await fillInlinePage(
    ui.history(cut, beforeIndex, limit, maxBytes, embed?.bytes),
    opts,
    limit,
    maxBytes,
    embed && turnCharge(ui.turnList, embed.bytes),
  )
  if (beforeIndex > page.totalNodes)
    throw new CoreError('E_ENVELOPE', 'UI history cursor is outside the captured timeline')
  const turns = turnsForNodes(page.turns, page.nodes, false)
  check?.()
  return { ...page, turns: embed ? turns.map(embed.take) : turns }
}

export async function historicalPage(
  full: CoreUITimeline,
  cut: Seq,
  beforeIndex: number,
  limit: number,
  maxBytes: number,
  probe?: () => ReturnType<typeof probeWebChildren>,
  check?: () => void,
): Promise<CoreUIHistoryPage> {
  check?.()
  if (beforeIndex > full.nodes.length)
    throw new CoreError('E_ENVELOPE', 'UI history cursor is outside the captured timeline')
  const embed = probe && webTurns(await probe())
  check?.()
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
