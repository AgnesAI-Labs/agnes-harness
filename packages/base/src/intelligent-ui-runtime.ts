/** Process-local serial tail and cursor MAC for the official plugin. Not a package export. */
import { createHmac, randomBytes } from 'node:crypto'
import type { OwnerLedgerPort } from '@agnes/extension-api'
import { UI_EVENTS } from '@agnes/intelligent-ui-contract'
import type { EventEnvelope } from '@agnes/protocol'

interface SharedRuntime {
  tail: Promise<unknown>
  secret: Buffer
}

const runtimes = new Map<string, SharedRuntime>()

/** Cursor secret and action serialization survive a new bind of the same session. */
export function uiSerial(ports: {
  binding: {
    readonly generationId?: string
    readonly session?: { readonly key?: string; readonly lane?: string }
  }
}): { serial: <T>(work: () => Promise<T>) => Promise<T>; secret: Buffer } {
  const session = ports.binding.session
  const key = `${ports.binding.generationId ?? ''}\0${session?.key ?? ''}\0${session?.lane ?? ''}`
  let slot = runtimes.get(key)
  if (!slot) {
    slot = { tail: Promise.resolve(), secret: randomBytes(32) }
    runtimes.set(key, slot)
  }
  const shared = slot
  return {
    serial<T>(work: () => Promise<T>): Promise<T> {
      const result = shared.tail.then(work, work)
      shared.tail = result.then(
        () => undefined,
        () => undefined,
      )
      return result
    },
    secret: shared.secret,
  }
}

/** Fold the ordered prefix as pages arrive. Only a scan covering the cut can be reused. */
export async function scanOwnUiEvents(
  ledger: OwnerLedgerPort,
  through: number,
  apply: (event: EventEnvelope) => void,
): Promise<boolean> {
  const cursors = new Set<string>()
  let cursor: string | undefined
  let watermark: number | undefined
  let last = 0
  let complete = true
  do {
    const page = await ledger.scanOwn({
      names: UI_EVENTS,
      limit: 256,
      ...(cursor === undefined ? {} : { cursor }),
    })
    watermark ??= page.asOfSeq
    complete &&= Number.isSafeInteger(watermark) && watermark >= through && page.asOfSeq === watermark
    for (const event of page.events) {
      if (!Number.isSafeInteger(event.seq) || event.seq <= last) throw new Error('UI event page is unordered')
      if (event.seq > page.asOfSeq) complete = false
      if (event.seq > through) return complete
      last = event.seq
      apply(event)
    }
    cursor = page.nextCursor
    if (cursor && cursors.has(cursor)) throw new Error('UI event cursor did not advance')
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return complete
}

export function uiCursorMac(secret: Buffer, body: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url')
}
