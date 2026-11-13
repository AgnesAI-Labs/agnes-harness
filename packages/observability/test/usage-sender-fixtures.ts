import { join } from 'node:path'
import { encodeIngestManifest } from '../src/ingest-contract.js'
import type {
  UsageDeliveryOwner,
  UsageManifest,
  UsageReceipt,
  UsageRecovery,
} from '../src/usage-delivery-contract.js'
import { createUsageHomeScheduler } from '../src/usage-home-scheduler.js'
import { createUsageSender } from '../src/usage-sender.js'
import { openUsageReceiverFixture } from './fixtures/ingest-fixture.js'
import { fixture, grant, record } from './usage-store-fixtures.js'

export function present<T>(value: T | undefined): T {
  if (value === undefined) throw Error('missing fixture value')
  return value
}
export const now = Date.parse('2026-11-01T00:00:00.000Z')
export const signal = () => new AbortController().signal
export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
export const receipt = (
  manifest: UsageManifest,
  indices = manifest.records.map((_pair, i) => i),
): UsageReceipt => ({
  version: manifest.version,
  channel: 'usage',
  destinationId: manifest.destinationId,
  streamId: manifest.streamId,
  epoch: manifest.epoch,
  batchId: manifest.batchId,
  durable: true,
  accepted: indices.map((i) => present(manifest.records[i])),
})
/** Cooperative owner double. No production issuer, network admission or ledger authority is claimed. */
export async function senderFixture() {
  const f = await fixture()
  const store = await f.open()
  await store.put(record(1))
  await store.put(record(3))
  const receiver = await openUsageReceiverFixture(join(f.root, 'receiver'), { now: () => now })
  const requests: { manifest: UsageManifest; body: Uint8Array }[] = []
  const states: string[] = []
  let recovery: UsageRecovery = { kind: 'empty' }
  const owner: UsageDeliveryOwner = {
    ready: async () => {},
    recover: async () => recovery,
    prepared: async (_grant, manifest) => {
      recovery = { kind: 'prepared', manifest }
    },
    deliver: async (_grant, manifest, body) => {
      requests.push({ manifest: structuredClone(manifest), body: body.slice() })
      const response = await receiver.receive(encodeIngestManifest(manifest), body)
      if (response.status !== 200) return { kind: 'blocked', reason: 'usageDeliveryConflict' }
      recovery = { kind: 'empty' }
      return { kind: 'committed', receipt: response.body }
    },
  }
  const options = {
    sessionId: 's',
    store,
    owner,
    scheduler: createUsageHomeScheduler(),
    state: (value: string) => {
      states.push(value)
    },
    now: () => now,
    random: () => 0,
  }
  const sender = createUsageSender(options)
  return {
    ...f,
    store,
    owner,
    options,
    sender,
    receiver,
    requests,
    states,
    recover: (value: UsageRecovery) => {
      recovery = value
    },
    close: async () => {
      await sender.stop()
      await receiver.close()
    },
  }
}
export { grant }
