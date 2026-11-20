import { randomBytes } from 'node:crypto'
import type { ObserverReadPort, ObserverReadSnapshot } from '@agnes/observability/contract'
import { validateEvent } from '@agnes/protocol'
import type { ObserverPolicyInventory } from './observer-policy-contract.js'

/** Explicit denied setup traversal over the selected admitted source, with one current lease. */
export function createObserverPolicyInventory(options: {
  read: ObserverReadPort
  signal: AbortSignal
  binding(): Promise<string>
  barrier(): Promise<string>
  admit(): Promise<void>
}) {
  let inventory: string | undefined, binding: string | undefined, barrier: string | undefined
  let page: readonly { sessionId: string; lastSeq: number }[] = [],
    cursor: string | undefined,
    after: string | undefined
  let lease: ObserverReadSnapshot | undefined,
    selected: string | undefined,
    head = 0,
    next = 1,
    previous = 0
  const close = async () => {
    const original = lease
    lease = undefined
    await original?.close()
  }
  const check = async (id: string) => {
    options.signal.throwIfAborted()
    if (id !== inventory || (await options.barrier()) !== barrier) throw Error('observerInventoryIncomplete')
  }
  const port: ObserverPolicyInventory = {
    async begin(expected) {
      await close()
      await options.admit()
      binding = await options.binding()
      if (binding !== expected) throw Error('observerBindingUnsafe')
      barrier = await options.barrier()
      inventory = randomBytes(32).toString('hex')
      page = []
      cursor = undefined
      after = undefined
      selected = undefined
      // Empty enumeration is not a capability proving that a home has never existed before.
      return { inventoryId: inventory, genuinelyFresh: false }
    },
    async sessions(id, expectedAfter, limit) {
      await check(id)
      await close()
      if (expectedAfter !== after || limit !== 64) throw Error('observerInventoryIncomplete')
      const result = await options.read.list(cursor, limit, options.signal)
      await check(id)
      page = result.items
      cursor = result.cursor
      after = page.at(-1)?.sessionId ?? after
      return { keys: page.map((row) => row.sessionId), more: cursor !== undefined }
    },
    async revisions(id, sessionId, expectedAfter, limit) {
      try {
        await check(id)
        if (selected !== sessionId) {
          await close()
          const row = page.find((row) => row.sessionId === sessionId)
          if (!row || !Number.isSafeInteger(row.lastSeq) || row.lastSeq < 0 || expectedAfter !== 0)
            throw Error('observerInventoryIncomplete')
          selected = sessionId
          head = row.lastSeq
          next = 1
          previous = 0
          // A session with no committed rows holds no grant or revoke facts; a snapshot needs a positive cut.
          if (head === 0) return { rows: [], more: false }
          lease = await options.read.snapshot?.(sessionId, head, options.signal)
          if (!lease) throw Error('observerSourceUnsupported')
        }
        if (!lease || previous !== expectedAfter || limit !== 64) throw Error('observerInventoryIncomplete')
        const rows: { seq: number; policyRevision: number }[] = []
        while (next <= head && !rows.length) {
          const result = await lease.scan(
            { fromSeq: next, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 },
            options.signal,
          )
          if (
            !Number.isSafeInteger(result.nextSeq) ||
            result.nextSeq <= next ||
            result.nextSeq > head + 1 ||
            result.events.length > 64
          )
            throw Error('observerInventoryIncomplete')
          let last = next - 1
          for (const row of result.events) {
            if (row.seq <= last || row.seq >= result.nextSeq) throw Error('observerInventoryIncomplete')
            last = row.seq
            if (
              row.origin !== 'system' ||
              row.trust !== 'trusted' ||
              row.lane !== 'main' ||
              (row.type !== 'x/observer/grant' && row.type !== 'x/observer/revoke')
            )
              continue
            if (!validateEvent(row).ok) throw Error('observerInventoryIncomplete')
            const revision = (row.data as { policyRevision: number }).policyRevision
            if (!Number.isSafeInteger(revision) || revision < 0) throw Error('observerInventoryIncomplete')
            rows.push({ seq: row.seq, policyRevision: revision })
          }
          next = result.nextSeq
          await check(id)
        }
        previous = rows.at(-1)?.seq ?? previous
        if (next > head) {
          const digest = await lease.integrityAt(head, options.signal)
          if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('observerInventoryIncomplete')
          await close()
        }
        return { rows, more: next <= head }
      } catch (error) {
        await close()
        throw error
      }
    },
    async finish(id, expected) {
      await close()
      await check(id)
      if (expected !== binding || (await options.binding()) !== binding || cursor !== undefined)
        throw Error('observerInventoryIncomplete')
      inventory = undefined
      page = []
    },
  }
  return { port, close }
}
