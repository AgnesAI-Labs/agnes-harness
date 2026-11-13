import { setImmediate as yieldControl } from 'node:timers/promises'
import type { EventEnvelope } from '@agnes/protocol'
import { validateEvent } from '@agnes/protocol'
import type { HostSession } from '../lifecycle/host.js'

/** Owning-writer control reconstruction only, not an admitted original-byte export source. */
export function createControlReader(session: HostSession, head: number, signal: AbortSignal) {
  async function* rows(types: readonly string[], fromSeq = 1, order: 'asc' | 'desc' = 'desc') {
    let lower = fromSeq,
      upper = head,
      yieldedAt = performance.now()
    while (lower <= upper) {
      signal.throwIfAborted()
      const page = await session.scan({ type: [...types], fromSeq: lower, toSeq: upper, order, limit: 1 })
      signal.throwIfAborted()
      const row = page[0]
      if (!row) return
      if (page.length !== 1 || row.seq < lower || row.seq > upper || !Number.isSafeInteger(row.seq))
        throw new Error('observerInvalidHistory')
      if (order === 'asc') lower = row.seq + 1
      else upper = row.seq - 1
      if (row.origin === 'system' && row.trust === 'trusted' && row.lane === 'main') {
        if (!validateEvent(row).ok) throw new Error('observerInvalidHistory')
        yield row
      }
      if (performance.now() - yieldedAt >= 5) {
        await yieldControl()
        signal.throwIfAborted()
        yieldedAt = performance.now()
      }
    }
  }
  const find = async (
    types: readonly string[],
    match: (row: EventEnvelope) => boolean = () => true,
    fromSeq = 1,
    order: 'asc' | 'desc' = 'desc',
  ) => {
    for await (const row of rows(types, fromSeq, order)) if (match(row)) return row
    return undefined
  }
  return { rows, find }
}
