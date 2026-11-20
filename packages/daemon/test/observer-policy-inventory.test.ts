import type { ObserverReadPort } from '@agnes/observability/contract'
import { expect, it } from 'vitest'
import { createObserverPolicyInventory } from '../src/supervisor/observer-policy-inventory.js'
import { inventoryPolicyRevision } from '../src/supervisor/observer-policy-namespace.js'

const binding = 'c'.repeat(64)
const digest = 'd'.repeat(64)

it('inventories a home holding a session with no committed rows without opening a zero cut', async () => {
  const snapshots: [string, number][] = []
  const read: ObserverReadPort = {
    list: async () => ({
      items: [
        { sessionId: 'a-empty', lastSeq: 0 },
        { sessionId: 'b-plain', lastSeq: 1 },
      ],
    }),
    async snapshot(sessionId, toSeq) {
      // The storage adapter refuses a zero cut the same way.
      if (toSeq < 1) throw new RangeError('observer snapshot requires a positive cut')
      snapshots.push([sessionId, toSeq])
      return {
        scan: async () => ({
          events: [
            { seq: 1, type: 'session/start', origin: 'system', trust: 'trusted', lane: 'main' },
          ] as never,
          nextSeq: 2,
          sourceBytes: 1,
        }),
        integrityAt: async () => digest,
        close: async () => {},
      }
    },
    scan: async () => {
      throw Error('the inventory reads through one snapshot lease')
    },
    integrityAt: async () => digest,
    privacy: async () => {
      throw Error('the inventory reads no privacy facts')
    },
  }
  const inventory = createObserverPolicyInventory({
    read,
    signal: new AbortController().signal,
    binding: async () => binding,
    barrier: async () => 'barrier',
    admit: async () => {},
  })
  await expect(inventoryPolicyRevision(inventory.port, binding)).resolves.toEqual({
    maximum: 0,
    genuinelyFresh: false,
  })
  expect(snapshots).toEqual([['b-plain', 1]])
})
