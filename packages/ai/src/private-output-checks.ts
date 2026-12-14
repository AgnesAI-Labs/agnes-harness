import type { AdapterStreamOptions } from './adapter.js'

type Check = NonNullable<AdapterStreamOptions['checkPrivateDelta']>
type Kind = Parameters<Check>[0]

/** Joined UTF-8 size, including a surrogate pair split between consecutive chunks of one stream. */
class StreamBytes {
  total = 0
  private readonly high = new Set<Kind>()
  add(stream: Kind, delta: string) {
    if (!delta.length) return
    const first = delta.charCodeAt(0)
    if (this.high.delete(stream) && first >= 0xdc00 && first <= 0xdfff) this.total -= 2
    this.total += Buffer.byteLength(delta)
    const last = delta.charCodeAt(delta.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) this.high.add(stream)
  }
}

export function privateOutputChecks(check: Check) {
  let producer: StreamBytes | undefined
  const decoded = new StreamBytes()
  return {
    atProducer(stream: Kind, delta: string) {
      check(stream, delta)
      producer ??= new StreamBytes()
      producer.add(stream, delta)
    },
    beforeDecode(stream: Kind, delta: string) {
      if (!producer) return check(stream, delta)
      decoded.add(stream, delta)
      if (decoded.total > producer.total) throw new Error('Adapter output exceeded its admitted bytes.')
    },
  }
}
