import type { EventEnvelope } from '@agnes/protocol'
import type { ObserverReadPort } from './observer-contract.js'

export type ObserverExportProof = Readonly<{ throughSeq: number; integrityDigest: string }>
/** One page from the ORIGINAL verified snapshot. Result is unavailable until that lease closes. */
export async function readDetachedObserverPage(input: {
  read: ObserverReadPort
  id: string
  from: number
  through: number
  expected?: Readonly<{ seq: number; digest: string }>
  signal: AbortSignal
  local(events: readonly Readonly<EventEnvelope>[]): Promise<void>
}) {
  const { read, id, signal, through } = input
  const lease = await read.snapshot?.(id, through, signal)
  const integrity = (seq: number) =>
    lease ? lease.integrityAt(seq, signal) : read.integrityAt(id, seq, signal)
  try {
    if (input.expected && (await integrity(input.expected.seq)) !== input.expected.digest)
      throw Error('observerSourceMismatch')
    const initial = await integrity(through)
    if (!/^[a-f0-9]{64}$/.test(initial)) throw Error('observerIntegrityUnavailable')
    const query = {
      fromSeq: input.from,
      toSeq: through,
      limit: 64,
      maxBytes: 1024 * 1024,
      maxEventBytes: 4 * 1024 * 1024,
    }
    const page = lease ? await lease.scan(query, signal) : await read.scan(id, query, signal)
    if (
      !page.events.length ||
      page.events.length > 64 ||
      page.nextSeq !== input.from + page.events.length ||
      page.nextSeq > through + 1 ||
      page.events.some((row, i) => row.seq !== input.from + i) ||
      page.sourceBytes > (page.events.length === 1 ? 4 : 1) * 1024 * 1024
    )
      throw Error('observerSourceUnsupported')
    await input.local(page.events)
    if ((await integrity(through)) !== initial) throw Error('observerSourceMismatch')
    return {
      events: page.events,
      nextSeq: page.nextSeq,
      proof: { throughSeq: through, integrityDigest: initial } as ObserverExportProof,
    }
  } finally {
    await lease?.close()
  }
}
